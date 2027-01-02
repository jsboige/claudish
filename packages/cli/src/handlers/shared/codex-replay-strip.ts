/**
 * #2144 — the sessions whose replayed reasoning the backend refused for good
 * (v15 port of main's #2151 and #2155; the strip itself is designed against
 * this base's cache, `adapters/reasoning-cache.ts`).
 *
 * The Codex lane replays each turn's cached reasoning items before the tool
 * call they produced. Since 2026-12-29 OpenAI sometimes answers that replay
 * with `invalid_prompt`, and the #65 recovery re-issues the SAME body, which
 * can never pass: five sessions stayed without an answer for up to 32 h, every
 * shot refused three times out of three. Replayed without those items, the
 * same five bodies were served, five out of five.
 *
 * So a policy refusal of a body that carried replayed items is re-issued ONCE
 * without them (`ComposedHandler`, pre-stream; the turn driver
 * `stream-parsers/responses/responses-turn.ts`, in-stream), and a session
 * whose stripped re-issue was served is REMEMBERED here: its next requests
 * leave without the replay from the first attempt, so a refusal the backend
 * does not withdraw is not paid again on every shot.
 *
 * Process memory only: a recreate forgets it, and the first refused shot of a
 * session then pays one stripped re-issue again — bounded, and never a mute
 * session. Bounded in sessions (the oldest entry leaves first), and nothing
 * here throws.
 */

import { log } from "../../logger.js";

/** Oldest entry leaves first past this many sessions (one Set, per process). */
const MAX_SUSPENDED_SESSIONS = 256;

const suspended = new Set<string>();

/**
 * Kill switch, read per request: `CLAUDISH_CODEX_REPLAY_STRIP=0` (`false`,
 * `off`) returns the whole of #2144 to #65's behaviour — the identical-body
 * retry on a refusal, and the replay on every request. Unset = on.
 */
export function codexReplayStripEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.CLAUDISH_CODEX_REPLAY_STRIP;
  return !(value === "0" || value === "false" || value === "off");
}

/** True once a stripped re-issue of this session was served. */
export function isCodexReplaySuspended(sessionKey: string | null | undefined): boolean {
  return sessionKey !== null && sessionKey !== undefined && sessionKey !== ""
    ? suspended.has(sessionKey)
    : false;
}

/** Remember the session. A null key (no session id on the request) is not remembered. */
export function suspendCodexReplay(sessionKey: string | null | undefined): void {
  if (!sessionKey) return;
  try {
    suspended.delete(sessionKey);
    suspended.add(sessionKey);
    for (const oldest of suspended) {
      if (suspended.size <= MAX_SUSPENDED_SESSIONS) break;
      suspended.delete(oldest);
    }
  } catch {
    // A registry that failed is a request served as before.
  }
}

/** Test seam: drop every remembered session. */
export function resetCodexReplaySuspendForTests(): void {
  suspended.clear();
}

/**
 * The `session8` of a request — the first 8 hex digits of the `session_id` its
 * `metadata.user_id` names, the id the hub's tables count a session by; `-`
 * (null) without one. A client may send `user_id` as an OBJECT, so it is
 * serialized first and read on the text, like main's ledger reader. Never
 * throws: this runs on every composed request, not only on the Codex lane.
 */
export function session8Of(claudeRequest: unknown): string | null {
  try {
    const userId = (claudeRequest as { metadata?: { user_id?: unknown } } | null | undefined)
      ?.metadata?.user_id;
    const text = typeof userId === "string" ? userId : JSON.stringify(userId ?? "");
    const m = text.match(/"session_id"\s*:\s*"([0-9a-fA-F]{8})/);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

export interface CodexReplayStripLine {
  /** The `session8` — the id the hub's tables count by; `-` without one. */
  session: string | null;
  /** How many `reasoning` items left the body. */
  dropped: number;
  /**
   * 1 = the re-issued body was served; 0 = refused again or not issued. Null
   * (printed `-`) = no verdict: an `instream` re-issue whose stream closed
   * before the backend accepted or refused it, and every `memory` line, written
   * before its request leaves (what that one served is its own `[ttft]` line).
   */
  served: 0 | 1 | null;
  /**
   * `prestream` = the re-issue after an HTTP 4xx · `instream` = the re-issue
   * after an SSE error frame · `memory` = a remembered session, first attempt.
   */
  where: "prestream" | "instream" | "memory";
  model: string;
  provider: string;
}

/**
 * The countable line of #2144, one per stripped re-issue and one per request
 * of a remembered session. The re-issues are the lines to count by outcome
 * (`where=prestream`, `where=instream`); `where=memory` says how many requests
 * ran without the replay because of a remembered session, and is not an event.
 */
export function logCodexReplayStrip(fields: CodexReplayStripLine): void {
  try {
    log(
      `[CodexReplayStrip] session=${fields.session ?? "-"} dropped=${fields.dropped} served=${fields.served ?? "-"} where=${fields.where} model=${fields.model} provider=${fields.provider}`,
      true // forceConsole — operational event, countable marker
    );
  } catch {
    // A log line never finalizes (or fails) a request.
  }
}
