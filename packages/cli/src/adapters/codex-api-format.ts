/**
 * CodexAPIFormat — Layer 1 wire format for the OpenAI Responses API (Codex models).
 *
 * The Codex Responses API is a distinct wire format from Chat Completions:
 * - Uses 'input' instead of 'messages'
 * - Uses 'instructions' instead of 'system' messages
 * - Uses 'max_output_tokens' instead of 'max_tokens'
 * - Tools are flattened (no 'function' wrapper)
 * - SSE events use different event names (response.output_text.delta etc.)
 *
 * This format handles Codex models only. All other OpenAI models use OpenAIAPIFormat.
 */

import { BaseAPIFormat, type AdapterResult, matchesModelFamily } from "./base-api-format.js";
import { mapToolChoiceToResponsesAPI } from "../handlers/shared/format/openai-tools.js";
import { log } from "../logger.js";
import type { StreamFormat } from "../providers/transport/types.js";

/**
 * The `reasoning.effort` every Codex payload carried before #1302, and still
 * the value sent when CLAUDISH_CODEX_EFFORT is unset, empty or unusable.
 */
export const DEFAULT_CODEX_EFFORT = "medium";

/**
 * Levels the Responses API spells for `reasoning.effort`. Which of them a
 * given backend model ACCEPTS is not known from this list: a level outside a
 * model's range is the backend's to refuse. Measured 30/11 on gpt-6.1-terra
 * (#1302): `none` `low` `medium` `high` accepted (200, effort echoed back),
 * `minimal` refused with 400 `unsupported_value`; `xhigh` and `max` are only
 * LISTED as supported in that 400 body, not sent. Measure a model before
 * setting a level for it on the fleet.
 */
export const CODEX_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * #1302 — the `reasoning.effort` a Codex payload carries, from
 * CLAUDISH_CODEX_EFFORT. Re-read per request, like CLAUDISH_GLM54_EFFORT: the
 * fleet moves this during a quota crunch.
 *
 * Two forms:
 * - a bare level (`low`) applies to every Codex model;
 * - a comma list of `model=level` (`gpt-6.1-terra=low,*=medium`) picks per
 *   model. The model is matched exactly, case-insensitive, on the name
 *   without its provider prefix; `*` is the fallback entry.
 *
 * Anything unusable (an unknown level, an entry without `=`, no entry for this
 * model) falls back to DEFAULT_CODEX_EFFORT, so the variable can never disarm
 * the payload or invent a level the backend has not been shown to accept.
 */
export function resolveCodexEffort(
  model: string,
  raw: string | undefined = process.env.CLAUDISH_CODEX_EFFORT
): string {
  const value = (raw || "").trim().toLowerCase();
  if (!value) return DEFAULT_CODEX_EFFORT;

  if (!value.includes("=")) {
    if (CODEX_EFFORTS.has(value)) return value;
    log(`[CodexAPIFormat] Unrecognized CLAUDISH_CODEX_EFFORT='${value}', using '${DEFAULT_CODEX_EFFORT}'`);
    return DEFAULT_CODEX_EFFORT;
  }

  const wanted = model.trim().toLowerCase();
  let fallback: string | null = null;
  for (const entry of value.split(",")) {
    const eq = entry.indexOf("=");
    if (eq < 0) {
      if (entry.trim()) log(`[CodexAPIFormat] CLAUDISH_CODEX_EFFORT entry '${entry.trim()}' has no '=', ignored`);
      continue;
    }
    const key = entry.slice(0, eq).trim();
    const level = entry.slice(eq + 1).trim();
    if (!CODEX_EFFORTS.has(level)) {
      log(`[CodexAPIFormat] CLAUDISH_CODEX_EFFORT entry '${entry.trim()}' has an unknown level, ignored`);
      continue;
    }
    if (key === wanted) return level;
    if (key === "*" && fallback === null) fallback = level;
  }
  return fallback ?? DEFAULT_CODEX_EFFORT;
}

/**
 * Normalize model name for ChatGPT backend API.
 *
 * The ChatGPT backend accepts most model names directly. This function only
 * strips provider prefixes to avoid passing "cx@gpt-5" or "openai/gpt-5" style
 * names to the API.
 *
 * @param modelId - Original model name (e.g., "gpt-4.5", "cx@gpt-4.5", "openai/gpt-5-codex")
 * @returns Normalized model name for the ChatGPT backend
 */
export function normalizeCodexModel(modelId: string | undefined): string {
  if (!modelId) return "gpt-5.2";

  // Strip provider prefix if present (e.g., "cx@gpt-4.5" → "gpt-4.5", "openai/gpt-5-codex" → "gpt-5-codex")
  const strippedModel = modelId.includes("@")
    ? modelId.split("@").pop()!
    : modelId.includes("/")
      ? modelId.split("/").pop()!
      : modelId;

  return strippedModel.trim();
}

export class CodexAPIFormat extends BaseAPIFormat {
  constructor(modelId: string) {
    super(modelId);
  }

  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "codex");
  }

  getName(): string {
    return "CodexAPIFormat";
  }

  override getStreamFormat(): StreamFormat {
    return "openai-responses-sse";
  }

  override buildPayload(claudeRequest: any, messages: any[], tools: any[]): any {
    const convertedMessages = this.convertMessagesToResponsesAPI(messages);
    const normalizedModel = normalizeCodexModel(this.modelId);

    // Strip IDs from message items (stateless mode doesn't support server-side state)
    const strippedMessages = convertedMessages.map((item: any) => {
      const { id, ...rest } = item;
      return rest;
    });

    const payload: any = {
      model: normalizedModel,
      input: strippedMessages,
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: {
        effort: resolveCodexEffort(normalizedModel),
        summary: "auto",
      },
      text: {
        verbosity: "medium",
      },
    };

    if (claudeRequest.system) {
      // `instructions` is a string on the Responses API. Claude Code sends
      // `system` as an ARRAY of text blocks, and assigning it raw shipped
      // [object Object] upstream — silently ignored (no 4xx ever surfaced), so
      // the lane ran without its system prompt. Every other adapter (Gemini,
      // Ollama) already flattens; Codex was the one that did not.
      payload.instructions = Array.isArray(claudeRequest.system)
        ? claudeRequest.system.map((i: any) => i.text || i).join("\n\n")
        : claudeRequest.system;
    }

    if (claudeRequest.max_tokens) {
      // Codex API doesn't support max_tokens - use default
      // payload.max_tokens = Math.max(16, claudeRequest.max_tokens);
    }

    if (tools.length > 0) {
      payload.tools = tools.map((tool: any) => {
        if (tool.type === "function" && tool.function) {
          return {
            type: "function",
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          };
        }
        return tool;
      });

      // The Responses API spells tool_choice as Chat Completions does, except
      // that the function form is flat. Gated on there being tools, for the
      // same reason Gemini is.
      const toolChoice = mapToolChoiceToResponsesAPI(claudeRequest.tool_choice);
      if (toolChoice !== undefined) {
        payload.tool_choice = toolChoice;
      }
    }

    return payload;
  }

  // ─── Private helpers ───────────────────────────────────────────────

  /**
   * Convert Chat Completions format messages to Responses API format.
   * System messages go to 'instructions' field (handled by buildPayload).
   */
  private convertMessagesToResponsesAPI(messages: any[]): any[] {
    const result: any[] = [];

    for (const msg of messages) {
      if (msg.role === "system") continue; // Goes to instructions field

      if (msg.role === "tool") {
        result.push({
          type: "function_call_output",
          call_id: msg.tool_call_id,
          output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        });
        continue;
      }

      if (msg.role === "assistant" && msg.tool_calls) {
        if (msg.content) {
          const textContent =
            typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
          if (textContent) {
            result.push({
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: textContent }],
            });
          }
        }
        for (const toolCall of msg.tool_calls) {
          if (toolCall.type === "function") {
            result.push({
              type: "function_call",
              call_id: toolCall.id,
              name: toolCall.function.name,
              arguments: toolCall.function.arguments,
              status: "completed",
            });
          }
        }
        continue;
      }

      if (typeof msg.content === "string") {
        result.push({
          type: "message",
          role: msg.role,
          content: [
            {
              type: msg.role === "user" ? "input_text" : "output_text",
              text: msg.content,
            },
          ],
        });
        continue;
      }

      if (Array.isArray(msg.content)) {
        const convertedContent = msg.content.map((block: any) => {
          if (block.type === "text") {
            return {
              type: msg.role === "user" ? "input_text" : "output_text",
              text: block.text,
            };
          }
          if (block.type === "image_url") {
            const imageUrl =
              typeof block.image_url === "string"
                ? block.image_url
                : block.image_url?.url || block.image_url;
            return { type: "input_image", image_url: imageUrl };
          }
          return block;
        });
        result.push({ type: "message", role: msg.role, content: convertedContent });
        continue;
      }

      if (msg.role) {
        result.push({ type: "message", ...msg });
      } else {
        result.push(msg);
      }
    }

    return result;
  }
}

// Backward-compatible alias
/** @deprecated Use CodexAPIFormat */
export { CodexAPIFormat as CodexAdapter };
