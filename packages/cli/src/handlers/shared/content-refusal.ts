/**
 * #1828 — a provider's content-moderation refusal: shared classification,
 * labeled turn and countable marker for every translated lane.
 *
 * Measured on the hub, 2026-12-20: a non-last sonnet cascade step
 * (`qwen-token-plan@deepseek-v4.1-flash-1214`) answered HTTP 400 with a body
 * that is an SSE error frame, not JSON —
 *
 *   event:error
 *   data:{"request_id":"<uuid>","code":"DataInspectionFailed",
 *         "message":"Input text data may contain inappropriate content."}
 *
 * — and the discriminator is the payload's TOP-LEVEL `code`. The frame says
 * something about THIS request's text: the step is healthy, and the same
 * session's next request (another text) fits it again. Before this module the
 * frame failed `JSON.parse`, was wrapped as a generic `api_error`, and the
 * cascade loop read that as a non-quota DEATH of the step — benched for the
 * whole fleet after a few episodes, for one conversation's wording.
 *
 * The contract, in order:
 *  1. structured identity first — the provider's own code token, read from a
 *     JSON body, from the single SSE error frame a non-JSON body may be, or
 *     from that frame re-wrapped inside an error envelope's `message`;
 *  2. only where NO structure carries a token: the exact literal
 *     `"code":"DataInspectionFailed"` the text still holds (plain, or
 *     JSON-escaped inside a string);
 *  3. never the message. The CODE is the contract (the #679 doctrine), and
 *     the provider's prose never reaches the docker log (#739 b): the marker
 *     and the labeled turn carry the code alone. A body whose structure names
 *     another code is trusted over any wording it also carries.
 *
 * What it is NOT: a #65 policy refusal (`invalid_prompt`, retried on the
 * identical body because that classifier is probabilistic — moderation is
 * deterministic for the same text, a retry buys nothing), a quota wall, a
 * concurrency refusal. Status 400 — the measured one — and a measured code:
 * a 401/402/403/404, a 429 (1302, 1308, quota) or a 5xx never matches,
 * whatever the body says.
 */

import { log } from "../../logger.js";
import { sseDataPayload } from "./anthropic-error.js";

/** The measured status. Another status on a real body is a new measurement,
 * not a widening of this gate. */
const CONTENT_REFUSAL_STATUS = 400;

/**
 * Provider code tokens read on a REAL body. The list is closed on purpose: a
 * code that was never observed can mean anything, and a wrong match here
 * benches nothing but also stops benching a step that really died. Add a code
 * when a capture shows it, with the capture as the fixture.
 */
export const CONTENT_REFUSAL_CODES: readonly string[] = ["DataInspectionFailed"];

export interface ContentRefusal {
  /** The provider's code token — the only thing the marker and the turn carry. */
  code: string;
  /** `json`: a JSON body's own token; `sse`: the (possibly re-wrapped) error
   *  frame's; `literal`: the exact token a structure-less text still holds. */
  source: "json" | "sse" | "literal";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * v15 port: `sseDataPayload` on this base anchors its guard to the START of
 * the text and knows two opening fields, `event` and `data` (release review,
 * v10.0.2 — an ordinary sentence merely CONTAINS " data:", and an unanchored
 * detector sliced it there). A frame that opens with a legal `id:` or `retry:`
 * sibling is therefore turned away before its `data:` line is read; main's
 * reader takes it. Those siblings carry no payload (SSE specification), so the
 * leading ones are dropped here and the shared reader sees the frame as it
 * knows it. Nothing else changes: the guard that protects that reader's two
 * other callers stays the stricter one.
 */
function framePayload(body: string): string | undefined {
  if (!/^\s*(id|retry):/.test(body)) return sseDataPayload(body);
  return sseDataPayload(body.replace(/^\s*(?:(?:id|retry):[^\n]*\n?)+/, ""));
}

/**
 * Open a single SSE error frame and hand back its `data:` payload as
 * structure — the unwrap the measured body needs. Accepts both shapes
 * `sseDataPayload` knows: the real frame (line breaks intact) and the same
 * frame once its newlines became spaces (an envelope's `message` re-wraps it
 * so). Null for anything that is not a frame carrying ONE JSON object: two
 * frames, a bare scalar, plain text — never a guess.
 */
export function unwrapSseErrorFrame(body: string): Record<string, unknown> | null {
  let payload: string | undefined;
  try {
    payload = framePayload(body);
  } catch {
    return null;
  }
  if (!payload) return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The identity tokens a provider object carries: `code` then `type`, under
 *  `error` first, then at top level. Strings only — a numeric `code` (vLLM's
 *  400) is a status echo, not an identity. */
function identityTokens(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  const holders = [isRecord(obj.error) ? obj.error : undefined, obj];
  for (const holder of holders) {
    if (!holder) continue;
    for (const key of ["code", "type"] as const) {
      const v = holder[key];
      if (typeof v === "string" && v.length > 0) out.push(v);
    }
  }
  return out;
}

function tokenIsMeasured(token: string): boolean {
  return CONTENT_REFUSAL_CODES.includes(token);
}

/**
 * Is this (status, body) a provider content-moderation refusal? Returns the
 * code and where it was read, or null. Never throws, never reads `message`:
 * see the module header for the ladder (structure, then the frame, then the
 * exact literal where no structure speaks) and the status gate.
 */
export function classifyContentRefusal(status: number, body: string): ContentRefusal | null {
  if (status !== CONTENT_REFUSAL_STATUS) return null;

  const parsed = parseJsonOrUndefined(body);
  const tokens = structuredTokens(parsed, body);
  const structured = tokens.find((t) => tokenIsMeasured(t.token));
  if (structured) return { code: structured.token, source: structured.source };

  // Structure spoke and named something else: trusted over any wording.
  if (tokens.length > 0) return null;

  // 2. No structure anywhere — the exact literal, plain or JSON-escaped.
  const literalSpace = body.replace(/\\"/g, '"');
  const literal = CONTENT_REFUSAL_CODES.find((code) =>
    new RegExp(`"code"\\s*:\\s*"${code}"`).test(literalSpace)
  );
  return literal ? { code: literal, source: "literal" } : null;
}

interface StructuredToken {
  token: string;
  source: "json" | "sse";
}

function parseJsonOrUndefined(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * Every identity token a body's structure carries: 1a. a JSON body's own
 * tokens; 1b. the frame itself (a non-JSON body), or the frame an error
 * envelope re-wrapped in its `message` — the proxy's own non-JSON fallback
 * shape.
 */
function structuredTokens(parsed: unknown, body: string): StructuredToken[] {
  const tokens: StructuredToken[] = [];
  if (isRecord(parsed)) {
    for (const token of identityTokens(parsed)) tokens.push({ token, source: "json" });
  }

  const frameHolders: string[] = [];
  if (!isRecord(parsed)) frameHolders.push(body);
  else {
    const inner = isRecord(parsed.error) ? parsed.error.message : parsed.message;
    if (typeof inner === "string") frameHolders.push(inner);
  }
  for (const holder of frameHolders) {
    const frame = unwrapSseErrorFrame(holder);
    if (frame) {
      for (const token of identityTokens(frame)) tokens.push({ token, source: "sse" });
    }
  }
  return tokens;
}

/**
 * Labeled surfacing text — the code alone. A fact, never the provider's
 * sentence (#739 b), and worded so `isQuotaExhaustion` never matches: a
 * moderation refusal is not a wall.
 */
export function contentRefusalNotice(code: string): string {
  return `[Upstream content refusal — ${code}]`;
}

/** Skip detail for the #431 wire — the countable marker's payload. */
export function contentRefusalSkipDetail(code: string): string {
  return `code=${code}`;
}

/**
 * Counting marker: one line per detected refusal, forceConsole so it is
 * visible without --debug, carrying lane + provider + the CODE and where it
 * was read. Never the message (module rule 3).
 */
export function logContentRefusal(opts: {
  model: string;
  provider?: string;
  code: string;
  source: ContentRefusal["source"];
}): void {
  log(
    `[ContentRefusal] model=${opts.model}${
      opts.provider ? ` provider=${opts.provider}` : ""
    } code=${opts.code} source=${opts.source} — labeled turn, no retry (#1828)`,
    true
  );
}

/**
 * `CLAUDISH_FAILOVER_CONTENT_SKIP=0` restores the pre-#1828 behavior: the
 * refusal is not classified, the generic error path owns it, the cascade loop
 * marks the step as a non-quota death and advances. Read per request, same
 * "only an explicit 0 disarms" convention as every house kill switch.
 * Independent of `CLAUDISH_FAILOVER_STEP_SKIP` (#431): each switch is complete
 * for its own class, so a content skip still advances when #431 is switched
 * off, and a context/busy/media skip still respects its switch when this one
 * is off.
 */
export function contentSkipDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_CONTENT_SKIP || "").trim() === "0";
}
