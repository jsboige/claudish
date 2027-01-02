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

import {
  CLIENT_OPENAI_TOOLS,
  clientToolStrict,
} from "../handlers/shared/format/openai-request-to-anthropic.js";
import { mapToolChoiceToResponsesAPI } from "../handlers/shared/format/openai-tools.js";
import { log } from "../logger.js";
import type { StreamFormat } from "../providers/transport/types.js";
import { type AdapterResult, BaseAPIFormat } from "./base-api-format.js";
import { reasoningForCall } from "./reasoning-cache.js";

/**
 * Normalize model name for ChatGPT backend API.
 *
 * The ChatGPT backend accepts most model names directly. This function only
 * strips provider prefixes to avoid passing "cx@gpt-5" or "openai/gpt-5" style
 * names to the API.
 *
 * @param modelId - Original model name (e.g., "gpt-4.5", "cx@gpt-4.5", "openai/gpt-5-codex")
 * @returns Normalized model name for the ChatGPT backend
 * @throws when no model id is left: a request never gets a model the caller did not name
 */
export function normalizeCodexModel(modelId: string): string {
  // Strip provider prefix if present (e.g., "cx@gpt-4.5" → "gpt-4.5", "openai/gpt-5-codex" → "gpt-5-codex")
  const strippedModel = modelId.includes("@")
    ? modelId.split("@").pop()!
    : modelId.includes("/")
      ? modelId.split("/").pop()!
      : modelId;

  const model = strippedModel.trim();
  if (!model) throw new Error(`no model id for the ChatGPT backend in "${modelId}"`);
  return model;
}

/**
 * #2144 (v15 port of main's #2151) — whether this request replays the cached
 * reasoning at all. `CLAUDISH_CODEX_REASONING_REPLAY=0` (`false`, `off`) turns
 * the replay off; unset or empty = ON. Read per build, never cached: the
 * fleet flips it during a budget crunch. `docker-compose.yml` passes the
 * name, so a seat that sets it must be obeyed.
 */
export function codexReasoningReplayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CLAUDISH_CODEX_REASONING_REPLAY ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off");
}

/**
 * ONE predicate for the counter and the stripper: what one counts is exactly
 * what the other removes. A `reasoning` item carrying `encrypted_content` —
 * on this base, one the converter took from the cache (`reasoningForCall`).
 * A plaintext item (DeepSeek and DashScope reason in the open, and DeepSeek
 * refuses a tool-call continuation that does not pass it back) carries none,
 * so it is neither counted nor removed.
 */
function isReplayedReasoningItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const candidate = item as { type?: unknown; encrypted_content?: unknown };
  return (
    candidate.type === "reasoning" &&
    typeof candidate.encrypted_content === "string" &&
    candidate.encrypted_content.length > 0
  );
}

/** How many `reasoning` items with their `encrypted_content` the payload replays. */
export function countReplayedReasoningItems(payload: unknown): number {
  const record = payload as { input?: unknown } | null | undefined;
  const input = record?.input;
  if (!Array.isArray(input)) return 0;
  let count = 0;
  for (const item of input) {
    if (isReplayedReasoningItem(item)) count++;
  }
  return count;
}

/**
 * #2144 — the same Responses payload WITHOUT the `reasoning` items it replays
 * with their `encrypted_content`: the body the hub measured as served (five
 * sessions refused with the replay, three attempts out of three each, served
 * without it, five out of five).
 *
 * On this base the strip is applied to the BUILT body, not by building it a
 * second time: steps 5–5w of `ComposedHandler.handle` shape the payload after
 * the build and cannot be re-run for a re-issue. The filter removes exactly
 * what the converter's cache replay put in `input` — its only source of such
 * items (pinned in reasoning-cache.test.ts: for an encrypted cached item, a
 * built body, stripped, is the body built with the replay off).
 *
 * A shallow copy on `input` — the caller's payload is never mutated, since it
 * is the body its first attempt sent and what its error paths still describe.
 * Nothing else moves: a reasoning item is removed whole, so none is left an
 * orphan, and every item it preceded stays in place. `removed` is what
 * `countReplayedReasoningItems` counted; at 0 the SAME payload comes back.
 */
export function stripReplayedReasoningItems(payload: unknown): {
  payload: unknown;
  removed: number;
} {
  const record = payload as { input?: unknown } | null | undefined;
  const input = record?.input;
  if (!Array.isArray(input)) return { payload, removed: 0 };
  const kept = input.filter((item) => !isReplayedReasoningItem(item));
  const removed = input.length - kept.length;
  if (removed === 0) return { payload, removed: 0 };
  return { payload: { ...record, input: kept }, removed };
}

export class CodexAPIFormat extends BaseAPIFormat {
  /**
   * `false` builds the GENERIC Responses body every Responses connection
   * accepts (catalog 3.7.0 R8): no `store`, no `include`. Those two are ChatGPT
   * Codex behaviour and stay on the Codex subscription only. The output limit,
   * reasoning and verbosity are not this body's business on a catalog
   * connection either: the wire shaper (`ComposedHandler` step 5w) removes what
   * is written here and writes what the connection publishes.
   */
  private readonly codexExtras: boolean;

  constructor(modelId: string, wireFormat?: StreamFormat, options: { codexExtras?: boolean } = {}) {
    super(modelId, wireFormat);
    this.codexExtras = options.codexExtras ?? true;
  }

  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  /** Never selected by model name: the connection's `wire.api` chooses Responses. */
  shouldHandle(_modelId: string): boolean {
    return false;
  }

  getName(): string {
    return "CodexAPIFormat";
  }

  override getStreamFormat(): StreamFormat {
    return "openai-responses-sse";
  }

  override buildPayload(claudeRequest: any, messages: any[], tools: any[]): any {
    const convertedMessages = this.convertMessagesToResponsesAPI(messages);
    const replayedReasoning = convertedMessages.filter((i: any) => i.type === "reasoning").length;
    if (replayedReasoning > 0) {
      log(`[CodexAPIFormat] replaying ${replayedReasoning} cached reasoning item(s)`);
    }
    // The ChatGPT Codex backend knows bare ids only; every other Responses host
    // gets the connection's exact wire id.
    const model = this.codexExtras ? normalizeCodexModel(this.modelId) : this.modelId;

    // Strip IDs from message items (stateless mode doesn't support server-side state)
    const strippedMessages = convertedMessages.map((item: any) => {
      const { id, ...rest } = item;
      return rest;
    });

    // No output limit, reasoning effort or verbosity here: on a catalog
    // connection those are the wire's (step 5w), and nothing else may choose
    // them. The old name-based effort ladder and its "medium" default are gone.
    const payload: any = {
      model,
      input: strippedMessages,
      stream: true,
      ...(this.codexExtras ? { store: false, include: ["reasoning.encrypted_content"] } : {}),
    };

    // Flattened (a block array joined with "\n\n", as the Chat Completions
    // converter does) and identity-filtered, as Gemini filters its system
    // instruction. Sent raw before, the field carried Claude Code's "You are
    // Claude Code, Anthropic's official CLI" identity to a non-Claude model;
    // the filtered system message convertMessages builds never reaches the
    // Responses payload (convertMessagesToResponsesAPI skips it).
    if (claudeRequest.system) {
      const system = Array.isArray(claudeRequest.system)
        ? claudeRequest.system
            .map((block: { text?: string } | string) =>
              typeof block === "string" ? block : block.text || ""
            )
            .join("\n\n")
        : claudeRequest.system;
      // No identity filter here: `ComposedHandler` step 2a owns that decision.
      // A filter in this adapter cannot know the route, and scrubbed a real
      // Claude model that step 2a had decided to keep.
      payload.instructions = system;
    }

    if (tools.length > 0) {
      // #2027 (port of main's #2028, the tool half) — Responses normalizes an
      // absent strict to strict mode. Bash then echoes all five fields as
      // required, so the model fills in run_in_background. Read per request.
      const defaultNonStrict = process.env.CLAUDISH_CODEX_TOOL_STRICT_FALSE !== "0";
      // The OpenAI ingress rebuilds its tools on the Anthropic shape, which has
      // no `strict`: what the client wrote sits beside the body (#2027, port of
      // main's #2038).
      const clientTools = claudeRequest?.[CLIENT_OPENAI_TOOLS];
      payload.tools = tools.map((tool: any) => {
        if (tool.type !== "function") return tool;
        if (tool.function) {
          // A client may set strict inside `function` (Chat Completions) or on the envelope.
          let own = [tool.function, tool].find((level) => Object.hasOwn(level, "strict"));
          if (!own && clientTools) {
            const carried = clientToolStrict(clientTools, tool.function.name);
            if (carried.has) own = { strict: carried.value };
          }
          return {
            type: "function",
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
            ...(defaultNonStrict ? { strict: own ? own.strict : false } : {}),
          };
        }
        return defaultNonStrict && !Object.hasOwn(tool, "strict")
          ? { ...tool, strict: false }
          : tool;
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
    // #2144 — read once per build: whether this request replays at all.
    const replayEnabled = codexReasoningReplayEnabled();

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
            // Replay the reasoning that produced this call, immediately before
            // it — OpenAI's guidance is to pass reasoning items back alongside
            // function outputs so the model continues its chain of thought
            // instead of re-deriving it (see reasoning-cache.ts for the measured
            // ~6x reduction in reasoning tokens).
            // `CLAUDISH_CODEX_REASONING_REPLAY=0` skips the cache (#2144).
            const reasoning = replayEnabled ? reasoningForCall(toolCall.id) : undefined;
            if (reasoning?.length) result.push(...reasoning);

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
