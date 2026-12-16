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

import { createHash } from "node:crypto";
import { BaseAPIFormat, type AdapterResult, matchesModelFamily } from "./base-api-format.js";
import { mapToolChoiceToResponsesAPI } from "../handlers/shared/format/openai-tools.js";
import { carriedSignaturesOf } from "../handlers/shared/format/openai-messages.js";
import { codexReasoningReplayEnabled } from "../handlers/shared/thinking-signature.js";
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

/** Every transition line starts with this; `grep -F '[CodexServingNote]'` counts them all. */
export const CODEX_SERVING_NOTE_PREFIX = "[CodexServingNote]";

/**
 * Finish-the-mandate note (user decision 16/12): a text appended to the
 * `instructions` of every Responses-API payload this adapter builds, that is,
 * every request an OpenAI GPT model serves on this proxy. Both the `cx@`
 * Codex lane and the `oai@` GPT lane build their payload here. The proxy
 * cannot tell why a GPT model serves the request, and the note does not
 * depend on it. It reaches every case:
 * - a machine nominal (Terra on the seats that carry `CLAUDISH_MACHINE_NOMINAL`);
 * - a cascade step (Opus → Sol, Fable → Astra, Haiku → Luna);
 * - a one-shot overload walk;
 * - an explicit `cx@` pin (the `terra`/`sol`/`luna` agents).
 * The cascade `_NOTE` cannot cover the nominal serves: a nominal attempt
 * carries no serving note.
 *
 * It is read from CLAUDISH_CODEX_SERVING_NOTE, re-read per request so a flip
 * needs no restart. Unset or blank means inert: the payload is byte-identical
 * to what it was before this knob existed.
 *
 * The note never reaches the client: it is not a banner, it is not in the
 * response, and it is not in assistant history, so nothing echoes it back on
 * the next turn. The proxy's own notice strip has nothing to remove.
 */
export function resolveCodexServingNote(
  raw: string | undefined = process.env.CLAUDISH_CODEX_SERVING_NOTE
): string | null {
  const value = (raw || "").trim();
  return value ? value : null;
}

/**
 * The `instructions` string once the serving note is applied.
 *
 * - The note goes LAST: the Responses API caches by prefix, and a constant tail
 *   keeps every earlier byte of the prompt where it was.
 * - It is added once. When the instructions already contain the exact text, for
 *   instance a cascade `_NOTE` set to the same words, nothing is appended. So
 *   arming both knobs with one text never doubles the instruction.
 */
export function withCodexServingNote<T>(instructions: T, note: string | null): T | string {
  if (!note) return instructions;
  if (instructions === undefined || instructions === null || instructions === "") return note;
  // A non-string `system` is the caller's malformed shape. It is passed
  // through exactly as before this knob existed, and is never a place to
  // throw.
  if (typeof instructions !== "string") return instructions;
  if (instructions.includes(note)) return instructions;
  return `${instructions}\n\n${note}`;
}

let lastServingNoteDigest: string | null = null;

/**
 * One console line per transition of the note: armed, changed or disarmed.
 * Never one per request. This line is what proves a deployment: `docker logs`
 * shows that the process read the knob, and shows its length and digest. The
 * text itself is never printed.
 */
function noteServingNoteTransition(note: string | null, emit: (line: string) => void): void {
  const digest = note ? createHash("sha256").update(note).digest("hex").slice(0, 8) : null;
  if (digest === lastServingNoteDigest) return;
  const wasArmed = lastServingNoteDigest !== null;
  lastServingNoteDigest = digest;
  if (note && digest) {
    emit(`${CODEX_SERVING_NOTE_PREFIX} ${wasArmed ? "changed" : "armed"} len=${note.length} sha256=${digest}`);
  } else {
    emit(`${CODEX_SERVING_NOTE_PREFIX} disarmed`);
  }
}

/** Test hook: forget the last transition so each test starts disarmed. */
export function resetCodexServingNoteTransitionForTest(): void {
  lastServingNoteDigest = null;
}

let servingNoteEmit: (line: string) => void = (line) => log(line, true);

/** Test hook: capture the transition lines instead of printing them. */
export function setCodexServingNoteEmitForTest(emit: ((line: string) => void) | null): void {
  servingNoteEmit = emit ?? ((line) => log(line, true));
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

/**
 * #1208 — the `reasoning` items one converted assistant message replays, or
 * null when it replays none.
 *
 * The lane sends `store: false`, so the backend keeps no reasoning between two
 * requests of a session: a reasoning item that is not handed back in the next
 * `input` is reasoning the model no longer has, and every turn of a tool loop
 * restarts from the visible text and the tool results alone. The item rides
 * the client's own history — the parser wrote `encrypted_content` under the
 * carried namespace of a thinking block's `signature`, the client echoes that
 * block back, and `carriedSignaturesOf` hands the blob to this adapter.
 *
 * Only a CARRIED signature is replay material. Nothing else is read: a MiniMax
 * digest, a genuine Anthropic signature, an absent one and DeepSeek-style
 * `reasoning_content` each belong to another lane's contract.
 *
 * Shape: `summary` is empty (the lane never carries the summary — whether it
 * should is the separate decision of the issue, untouched here) and there is
 * no `id`, by the rule `buildPayload` applies to every item: the wire is
 * stateless, and an item named by a server-side identity was never stored.
 * The backend's answer to this shape is NOT measured — see the PR for what is
 * read on the hub after deployment.
 */
export function replayedReasoningItems(message: unknown): Record<string, unknown>[] | null {
  if (!codexReasoningReplayEnabled()) return null;
  if (!message || typeof message !== "object") return null;
  if ((message as { role?: unknown }).role !== "assistant") return null;
  const blobs = carriedSignaturesOf(message);
  if (blobs.length === 0) return null;
  return blobs.map((encrypted_content) => ({ type: "reasoning", summary: [], encrypted_content }));
}

/**
 * #1208 — how many `reasoning` items an outbound Responses payload replays
 * WITH their `encrypted_content`. The lane's `REASONING` marker prints it as
 * `replayed=`: `encrypted` says what the backend gave, this says what was sent
 * back, and the two together are the measurement read on the hub after
 * deployment.
 */
export function countReplayedReasoningItems(payload: unknown): number {
  const input = (payload as { input?: unknown } | null | undefined)?.input;
  if (!Array.isArray(input)) return 0;
  let count = 0;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as { type?: unknown; encrypted_content?: unknown };
    if (candidate.type !== "reasoning") continue;
    if (typeof candidate.encrypted_content === "string" && candidate.encrypted_content.length > 0) {
      count++;
    }
  }
  return count;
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

    let instructions: any;
    if (claudeRequest.system) {
      // `instructions` is a string on the Responses API. Claude Code sends
      // `system` as an ARRAY of text blocks, and assigning it raw shipped
      // [object Object] upstream — silently ignored (no 4xx ever surfaced), so
      // the lane ran without its system prompt. Every other adapter (Gemini,
      // Ollama) already flattens; Codex was the one that did not.
      instructions = Array.isArray(claudeRequest.system)
        ? claudeRequest.system.map((i: any) => i.text || i).join("\n\n")
        : claudeRequest.system;
    }
    // User decision 16/12: every GPT serve carries the finish-the-mandate note.
    // Inert while CLAUDISH_CODEX_SERVING_NOTE is unset.
    const servingNote = resolveCodexServingNote();
    noteServingNoteTransition(servingNote, servingNoteEmit);
    instructions = withCodexServingNote(instructions, servingNote);
    if (instructions !== undefined) payload.instructions = instructions;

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
      const start = result.length;
      this.appendResponseItemsFor(msg, result);
      // #1208: the reasoning an assistant turn replays goes BEFORE the items of
      // that turn, and only when the turn produced at least one — a reasoning
      // item must be followed by the item it preceded; alone, it is an orphan.
      const replayed = replayedReasoningItems(msg);
      if (replayed && result.length > start) result.splice(start, 0, ...replayed);
    }

    return result;
  }

  /** The Responses items of ONE Chat Completions message, appended to `result`. */
  private appendResponseItemsFor(msg: any, result: any[]): void {
    if (msg.role === "system") return; // Goes to instructions field

    if (msg.role === "tool") {
      result.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
      return;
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
      return;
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
      return;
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
      return;
    }

    if (msg.role) {
      result.push({ type: "message", ...msg });
    } else {
      result.push(msg);
    }
  }
}

// Backward-compatible alias
/** @deprecated Use CodexAPIFormat */
export { CodexAPIFormat as CodexAdapter };
