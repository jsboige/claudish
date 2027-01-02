/**
 * The turn driver: one downstream Claude message, built from one or more
 * upstream Responses legs.
 *
 * The leg parser (`responses-leg.ts`) turns one upstream body into Claude SSE
 * and reports how it ended; this decides how the MESSAGE ends: the stop_reason,
 * the in-band error text tail, or an SSE `error`, and fires the usage callback
 * that records the request's stats exactly once.
 *
 * ── RETRY WITHIN THE TURN ────────────────────────────────────────────────────
 *
 * About 1% of ChatGPT Codex turns end with a degenerate `parallel` wrapper
 * (parallel-wrapper.ts), usually after a 361-484 s keepalive-only stall. With
 * `retry.stall` armed (stall-guard.ts), a leg with no output item 150 s after
 * its headers is cut off too. When the caller passes `retry`, such a leg is retried
 * by issuing the same body again while the downstream message stays open; the
 * next leg continues at the next block index. A leg is issued only while no
 * tool_use has been emitted in this message:
 *
 *   | state of the message when the trigger fires        | action                    |
 *   |----------------------------------------------------|---------------------------|
 *   | message_start + pings, or closed text/thinking only | retry                     |
 *   | ≥ 1 tool_use stopped with its arguments, none cut   | no retry: end `tool_use`  |
 *   |   off (re-emitting could run a side-effecting Bash  |   for the stopped calls   |
 *   |   twice)                                            |                           |
 *   | any tool_use started but cut off                    | no retry: SSE `error`     |
 *   | retries exhausted                                   | SSE `error`               |
 *
 * NOT done in 7b (the status is already flushed), NOT in FallbackHandler (a
 * model fault must never move a subscription user onto a metered hop), NOT in
 * the transport. After the flush every failure ends with an SSE `error`.
 *
 * ── CODE MODE (`openai-codex`, `codeMode` hooks present) ─────────────────────
 *
 * A leg can end on an exec call (never emitted as a block). The hooks run the
 * script and answer with one of two steps:
 *   - emit-tool-uses: the script blocked on nested tool calls → each becomes a
 *     whole tool_use block, the turn's Responses items are stored, and the
 *     message ends `tool_use` (Claude Code runs them; the next request resumes
 *     the script);
 *   - continue: the script finished without blocking → another leg whose body
 *     is the previous leg's body with this leg's items and the exec call +
 *     output appended to `input`.
 * Bounded by MAX_LEGS_PER_TURN. A retry inside a code-mode turn re-sends the
 * CURRENT leg's body, not the first one.
 *
 * ── REPLAYED REASONING, REFUSED (#2144) ──────────────────────────────────────
 *
 * The converter replays each past call's cached `reasoning` item (its
 * `encrypted_content`) before the `function_call` it produced. A backend that
 * refuses that body (`invalid_prompt`, in-stream on an HTTP 200) is refused
 * again on an identical re-send, so a leg that ends so — before any content
 * block was started, on the PRIMARY body — is replaced ONCE by a re-issue of
 * that body without the replayed items (`issueLeg`: the primary fetch again).
 * `replayStrip` carries the line's session and the session memory; its verdict
 * is written when the new stream's first non-lifecycle event arrives (`served=1`)
 * or it too is refused (`served=0`), and `served=-` when the turn ends before
 * either (a cut, a foreign error, the client gone, retries exhausted). A retry
 * of the re-issue re-sends the STRIPPED body — the replay never comes back —
 * and the verdict is the retried leg's. Refused again, the turn ends with this
 * lane's in-band API error, as every in-stream API error of it does; the
 * refused leg's own ending never follows the one the re-issue wrote. A body
 * that replays nothing is never re-issued here.
 */

import { stripReplayedReasoningItems } from "../../../../adapters/codex-api-format.js";
import {
  type CodeModeTurnHooks,
  type ExecTurnStep,
  type ResponsesItem,
  relayNestedInput,
} from "../../../../code-mode/types.js";
import { formatInBandApiError } from "../../../../in-band-api-error.js";
import { log } from "../../../../logger.js";
import { logCodexReplayStrip } from "../../codex-replay-strip.js";
import type { LegResponse } from "../../responses-leg-issuer.js";
import type { UsageCacheDetail } from "../../token-tracker.js";
import { responsesReasoningMarkerLine } from "../../traffic-markers.js";
import { isPolicyRefusal, logPolicyRefusal, preStreamPolicyRefusal } from "../policy-refusal.js";
import type { ClaudeSseSink } from "./claude-sse-sink.js";
import {
  type LegOutcome,
  type ResponsesLegContext,
  type Usage,
  parseResponsesLeg,
} from "./responses-leg.js";
import { type StallClock, type StallPolicy, systemStallClock } from "./stall-guard.js";

/**
 * #2144 — events that say nothing about whether the backend accepted the body
 * of a stripped re-issue: a 200 only says the body was CARRIED, and a stream
 * can open with `response.created` and refuse on the next frame.
 */
const NO_VERDICT_EVENTS = new Set<string>([
  "response.created",
  "response.in_progress",
  "response.queued",
  "error",
  "response.failed",
]);

/**
 * #2144 — the one stripped re-issue an in-stream policy refusal of a body that
 * replayed reasoning is answered with. The caller (`ComposedHandler`) builds it
 * only for a classic body that replays some; a body that replays none keeps the
 * lane's handling of every in-stream error.
 */
export interface ResponsesReplayStrip {
  /** The `session8` of the request — the id the hub's tables count by; null without one. */
  session: string | null;
  provider: string;
  /** The re-issued body was served: the session is remembered. Never throws. */
  onServed: () => void;
}

/** Retries per leg position: 3 attempts in all. */
export const MAX_LEG_RETRIES = 2;

/**
 * Code mode: upstream legs one downstream message may use — continuations
 * after an exec that did not block AND retries. It also bounds the execs
 * answered inside one message, since each of those adds a leg. Reaching it
 * ends the message with {@link CODE_MODE_STOP_TEXT}.
 */
export const MAX_LEGS_PER_TURN = 6;
export const CODE_MODE_STOP_TEXT = `\n\n[claudish: stopped after ${MAX_LEGS_PER_TURN} upstream requests in one code-mode turn]`;

type RetryDecision =
  | { action: "finish" }
  | { action: "retry" }
  | { action: "end-tool-use" }
  | { action: "stop-attempts" }
  | { action: "error"; message: string };

/** The next leg's response, or undefined when the turn has ended instead. */
type NextLeg = { response: Response; headersAt: number } | undefined;

/** The trigger in words, for the log line and the exhaustion error. */
function triggerLabel(outcome: LegOutcome): string {
  if (outcome.kind === "stall") return `stall ${Math.round(outcome.afterMs / 1000)}s`;
  if (outcome.kind === "degenerate-wrapper") return `degenerate ${outcome.bytes}B`;
  return outcome.kind;
}

function exhaustedMessage(outcome: LegOutcome, attempts: number): string {
  if (outcome.kind === "stall") {
    return `no output for ${Math.round(outcome.afterMs / 1000)} s after ${attempts} attempts`;
  }
  return `degenerate parallel tool wrapper after ${attempts} attempts`;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export interface ResponsesTurnOptions
  extends Omit<ResponsesLegContext, "sink" | "codeMode" | "drainClock" | "onEvent"> {
  /** Code mode for this turn (architecture §5.11). Absent ⇒ exec calls are ignored, as before. */
  codeMode?: CodeModeTurnHooks;
  /**
   * Real per-provider context window (tokens) for the model on THIS backend.
   * Used only to make the overflow message specific; omit/0 → left out.
   */
  contextWindow?: number;
  /** An in-stream API error (it rides an HTTP 200, invisible to status). */
  onApiError?: (code: string, message: string) => void;
  /**
   * Fires the request's stats record; called at most once per turn, LAST, with
   * the final leg's input (the context figure) and the output of every leg.
   */
  onTokenUpdate?: (input: number, output: number) => void;
  /** Absent ⇒ one leg per turn, exactly as before retries existed. */
  retry?: ResponsesRetryOptions;
  /**
   * Fires FIRST at turn end, only when earlier legs of a retried turn reported
   * usage: their summed input (and cache detail). Each was a separate upstream
   * request the provider billed in full; nothing else will ever charge it.
   */
  onExtraBilledInput?: (inputTokens: number, detail?: UsageCacheDetail) => void;
  /** Fires after onExtraBilledInput and before onTokenUpdate. */
  onTurnSummary?: (s: { legs: number; legRetries: number }) => void;
  /**
   * Fires after onTurnSummary and before onTokenUpdate, under the same
   * conditions: the turn's billed usage summed over EVERY leg that reported it,
   * cache detail included, plus the final leg's input (the context figure). The
   * usage ledger reads it; stats and cost keep reading the two callbacks above.
   */
  onTurnBilled?: (u: TurnBilledUsage) => void;
  /**
   * #2144 — an in-stream policy refusal arriving before any content block was
   * started is answered by ONE re-issue of the primary body without the
   * `reasoning` items it replays. Absent for a body that replays nothing: such
   * a refusal ends the turn as before.
   */
  replayStrip?: ResponsesReplayStrip;
  /**
   * #1208 — how many `reasoning` items with their `encrypted_content` the body
   * of this turn replays (the reader leg of the round trip). Printed on the
   * REASONING marker beside what the backend gave.
   */
  replayedReasoning?: number;
  /** The request's number (`[ttft]`/`[resp]`), for the REASONING marker. Absent ⇒ `-1`. */
  reqNumber?: number;
}

/** One Responses turn's billed usage, over every leg. */
export interface TurnBilledUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  finalInput: number;
}

export interface ResponsesRetryOptions {
  /** Issue leg 2..n of this turn: `undefined` body ⇒ the primary request's body. */
  issueLeg: (body: unknown | undefined, signal: AbortSignal) => Promise<LegResponse>;
  /** Retries per leg position. Default {@link MAX_LEG_RETRIES}. */
  maxLegRetries?: number;
  /**
   * Abort a leg with no output item for too long (stall-guard.ts): attempts
   * 1..n-1 use `thresholdMs`, the final attempt `finalThresholdMs`. Absent or
   * `thresholdMs: 0` ⇒ unarmed.
   */
  stall?: StallPolicy;
  /** When the FIRST leg's response headers arrived (the stall clock's zero). */
  firstHeadersAt?: number;
  /** The stall guard's clock; tests inject a fake one. Default wall clock. */
  stallClock?: StallClock;
  /**
   * The primary request's upstream body (an object with an `input` array). A
   * code-mode continuation leg appends to it; absent ⇒ no continuation leg can
   * be built and an exec that did not block ends the message with an error.
   */
  primaryBody?: () => unknown;
}

/** The in-band text for an in-stream API error; context overflow gets an actionable message. */
function apiErrorText(code: string, message: string, opts: ResponsesTurnOptions): string {
  // Context-overflow gets an actionable message (with the real per-backend cap
  // when known) instead of the bare error code — otherwise the user just sees a
  // cryptic `context_length_exceeded` and a stuck session (/compact re-sends the
  // same oversized input). It stays inside the marker, so a session classifier
  // reads it as an api_error like every other in-stream error (MTL-237).
  const isCtxOverflow =
    code === "context_length_exceeded" ||
    /context (length|window)|exceeds? the context|too long|maximum context/i.test(message);
  if (!isCtxOverflow) return formatInBandApiError(code, message);
  const cap =
    opts.contextWindow && opts.contextWindow > 0
      ? ` ~${Math.round(opts.contextWindow / 1000)}K tokens`
      : "";
  return formatInBandApiError(
    code,
    `Context limit reached. This model's backend enforces a smaller context window${cap} than its API spec. ` +
      "Run /clear to start fresh (/compact will also fail — it re-sends the full conversation), " +
      `or route the model via \`oai@${opts.modelName}\` to use the full-size window.`
  );
}

/**
 * The stop_reason for a turn whose last leg completed.
 *
 * A truncated turn must NOT be reported as a finished tool call. OpenAI emits
 * the partial function_call arguments it managed to produce, so "tool_use"
 * makes the client execute a tool with malformed JSON (InputValidationError).
 * Anthropic's contract for a cut-off turn is stop_reason "max_tokens", which is
 * the honest label here.
 *
 * KNOWN GAP: "max_tokens" does not actually stop Claude Code executing the
 * partial block. Verified against 2.1.217 (passflow session, 2026-07-22, six
 * days after v7.12.7 shipped this): the client ran the truncated Write and
 * reported InputValidationError anyway. A mid-stream socket failure uses an
 * `error` event, which does stop it — but that is only safe there because a
 * dead socket is transient. max_output_tokens is deterministic, so an error
 * event would make the client retry a request that truncates again. Capping
 * the budget is the real fix and the codex backend rejects max_output_tokens
 * ("Unsupported parameter"), so the label stays honest and the execution stays
 * unprevented.
 */
function stopReasonFor(incomplete: string | undefined, hasToolUse: boolean): string {
  if (incomplete) return incomplete === "content_filter" ? "refusal" : "max_tokens";
  return hasToolUse ? "tool_use" : "end_turn";
}

class ResponsesTurn {
  /** One entry per leg, in order; undefined for a leg that reported no usage. */
  private readonly legUsages: Array<Usage | undefined> = [];
  /** Retries in the whole turn (telemetry). */
  private legRetries = 0;
  /** Retries at the current leg position (a code-mode continuation starts a new one). */
  private positionRetries = 0;
  private usageReported = false;
  /** The current leg's body; undefined ⇒ the primary request's (`issueLeg(undefined)`). */
  private currentBody: unknown = undefined;
  /** Code mode: the Responses items of earlier legs of this message, interstitial execs included. */
  private readonly turnItems: ResponsesItem[] = [];
  // #1208 — what the RAW Responses wire offered as reasoning over this turn's
  // legs, counted while the events exist (a resp-*.sse capture holds this
  // parser's OUTPUT, which never carries a reasoning item). `reasoningItemIds`
  // dedupes an item the terminal `response.output` repeats.
  private readonly reasoningItemIds = new Set<string>();
  private reasoningItems = 0;
  private reasoningEncrypted = 0;
  private reasoningEncChars = 0;
  private reasoningSummary = 0;
  private reasoningMarkerWritten = false;
  /**
   * #2144 — the turn's one stripped re-issue was issued: never a second one.
   * It also says the marker's `replayed` (none, from then on). Kept beside the
   * body guard below on purpose: with the latch gone, that guard is the only
   * stop, and its mutant then re-issues until the tests time out (bench).
   */
  private stripTried = false;
  /** #2144 — the leg being read IS the stripped re-issue, and the backend has neither accepted nor refused it. */
  private stripVerdictPending = false;
  /** #2144 — how many `reasoning` items the turn's stripped re-issue left out. */
  private stripDropped = 0;

  constructor(
    private readonly sink: ClaudeSseSink,
    private readonly opts: ResponsesTurnOptions
  ) {}

  private get lastUsage(): Usage | undefined {
    return this.legUsages[this.legUsages.length - 1];
  }

  private get totalOutputTokens(): number {
    return sum(this.legUsages.map((u) => u?.outputTokens ?? 0));
  }

  /** Context figure = the final leg's input; output = every leg's output. */
  private get wireUsage(): { input_tokens: number; output_tokens: number } {
    return {
      input_tokens: this.lastUsage?.inputTokens ?? 0,
      output_tokens: this.totalOutputTokens,
    };
  }

  /**
   * Report the turn's usage, once, in this order:
   *  1. `onExtraBilledInput` with the input of EARLIER legs that reported usage;
   *  2. `onTurnSummary`, then `onTurnBilled` (every leg's billed usage);
   *  3. `onTokenUpdate(final leg's input, every leg's output)`, which fires the
   *     request's one stats record — so that record already holds 1 and 2.
   * After a client disconnect nothing fires unless a leg had reported usage:
   * what was billed is billed, but a turn cut off before any usage arrived has
   * no figure worth recording.
   */
  private reportUsage(): void {
    if (this.usageReported) return;
    this.usageReported = true;
    const reported = this.legUsages.filter((u): u is Usage => u !== undefined);
    if (this.sink.isCancelled && reported.length === 0) {
      log("[ResponsesSSE] client disconnected before usage arrived; no token update");
      return;
    }
    const earlier = this.legUsages.slice(0, -1).filter((u): u is Usage => u !== undefined);
    const extraInput = sum(earlier.map((u) => u.inputTokens));
    if (extraInput > 0) {
      const cacheRead = sum(earlier.map((u) => u.cacheDetail?.cacheReadTokens ?? 0));
      const cacheCreation = sum(earlier.map((u) => u.cacheDetail?.cacheCreationTokens ?? 0));
      this.opts.onExtraBilledInput?.(
        extraInput,
        cacheRead > 0 || cacheCreation > 0
          ? { cacheReadTokens: cacheRead, cacheCreationTokens: cacheCreation }
          : undefined
      );
    }
    this.opts.onTurnSummary?.({ legs: this.legUsages.length, legRetries: this.legRetries });
    this.opts.onTurnBilled?.({
      input: sum(reported.map((u) => u.inputTokens)),
      cacheRead: sum(reported.map((u) => u.cacheDetail?.cacheReadTokens ?? 0)),
      cacheWrite: sum(reported.map((u) => u.cacheDetail?.cacheCreationTokens ?? 0)),
      output: this.totalOutputTokens,
      finalInput: this.lastUsage?.inputTokens ?? 0,
    });
    this.opts.onTokenUpdate?.(this.lastUsage?.inputTokens ?? 0, this.totalOutputTokens);
  }

  // ─── replayed reasoning: the tally (#1208) and the stripped re-issue (#2144) ──

  /** #1208 — one reasoning item of the wire, once per id when it states one. */
  private tallyReasoningItem(item: unknown): void {
    if (!item || typeof item !== "object") return;
    const record = item as { type?: unknown; id?: unknown; encrypted_content?: unknown };
    if (record.type !== "reasoning") return;
    if (typeof record.id === "string" && record.id) {
      if (this.reasoningItemIds.has(record.id)) return;
      this.reasoningItemIds.add(record.id);
    }
    this.reasoningItems++;
    const enc = record.encrypted_content;
    if (typeof enc === "string" && enc.length > 0) {
      this.reasoningEncrypted++;
      this.reasoningEncChars += enc.length;
    }
  }

  /**
   * A RETRY replaces its leg: what it gave belongs to a response the client
   * never held, so the tally describes the leg that took its place — the same
   * rule as main's stream (a code-mode continuation is no retry: its legs all
   * stand, and it accumulates).
   */
  private resetReasoningTally(): void {
    this.reasoningItemIds.clear();
    this.reasoningItems = 0;
    this.reasoningEncrypted = 0;
    this.reasoningEncChars = 0;
    this.reasoningSummary = 0;
  }

  /** Every parsed event of every leg, before the leg handles it. Never throws. */
  private readonly onLegEvent = (event: unknown): void => {
    if (!event || typeof event !== "object") return;
    const record = event as { type?: unknown; item?: unknown; response?: { output?: unknown } };
    switch (record.type) {
      case "response.output_item.done":
        this.tallyReasoningItem(record.item);
        break;
      case "response.completed":
      case "response.done":
      case "response.incomplete": {
        const output = record.response?.output;
        if (Array.isArray(output)) for (const item of output) this.tallyReasoningItem(item);
        break;
      }
      case "response.reasoning_summary_text.delta":
        this.reasoningSummary++;
        break;
      default:
        break;
    }
    // #2144 — the verdict on a stripped re-issue: its stream's first event
    // that is not mere lifecycle says the backend accepted the body.
    if (
      this.stripVerdictPending &&
      typeof record.type === "string" &&
      !NO_VERDICT_EVENTS.has(record.type)
    ) {
      this.settleStrip(true);
    }
  };

  /**
   * #2144 — write the verdict on the turn's stripped re-issue, once. `true`:
   * the backend accepted the re-issued body → the session is remembered.
   * `false`: it was refused again, as a policy refusal. `null`: no verdict —
   * the stream closed before either (cut, a foreign error, the client gone);
   * nothing is remembered.
   */
  private settleStrip(served: boolean | null): void {
    if (!this.stripVerdictPending) return;
    this.stripVerdictPending = false;
    const strip = this.opts.replayStrip;
    logCodexReplayStrip({
      session: strip?.session ?? null,
      dropped: this.stripDropped,
      served: served === null ? null : served ? 1 : 0,
      where: "instream",
      model: this.opts.modelName,
      provider: strip?.provider ?? "-",
    });
    if (served === true) {
      try {
        strip?.onServed();
      } catch {
        // A session that cannot be remembered is a request served as before.
      }
    }
  }

  /** #1208 — the turn's reasoning tally, once, on stdout like `[ttft]` and `[resp]`. */
  private writeReasoningMarker(): void {
    if (this.reasoningMarkerWritten) return;
    this.reasoningMarkerWritten = true;
    try {
      process.stdout.write(
        responsesReasoningMarkerLine(
          this.opts.modelName,
          this.opts.reqNumber ?? -1,
          this.reasoningItems,
          this.reasoningEncrypted,
          this.reasoningEncChars,
          this.reasoningSummary,
          // The body the backend saw on this turn's last leg: none of the
          // replay once the stripped re-issue took over.
          this.stripTried ? 0 : (this.opts.replayedReasoning ?? 0)
        )
      );
    } catch {
      // A diagnostic line never finalizes (or fails) a turn.
    }
  }

  async run(firstResponse: Response): Promise<void> {
    try {
      let response = firstResponse;
      let headersAt =
        this.opts.retry?.firstHeadersAt ?? (this.opts.retry?.stallClock ?? systemStallClock).now();
      while (true) {
        const outcome = await parseResponsesLeg(response, {
          ...this.opts,
          sink: this.sink,
          stall: this.stallFor(headersAt),
          codeMode: this.opts.codeMode !== undefined,
          // The drain runs on the stall guard's clock, so one fake clock drives both.
          drainClock: this.opts.retry?.stallClock,
          onEvent: this.onLegEvent,
        });
        this.legUsages.push("usage" in outcome ? outcome.usage : undefined);
        const next =
          outcome.kind === "exec" ? await this.onExec(outcome) : await this.afterLeg(outcome);
        if (!next) return;
        response = next.response;
        headersAt = next.headersAt;
      }
    } catch (error) {
      this.failTurn(error);
    } finally {
      this.sink.close();
      // #2144 — a re-issue that was issued and never judged (its issuer threw):
      // its line is still written, as no verdict — an issued re-issue always has one.
      if (this.stripVerdictPending) this.settleStrip(null);
      this.writeReasoningMarker();
    }
  }

  /**
   * A callback threw (`primaryBody`, `onApiError`, a usage or raw
   * hook); the leg itself never throws. A message with no ending yet still
   * gets one: closed without `message_stop` or `error`, the non-streamed path
   * folded it into a silent 200 partial.
   */
  private failTurn(error: unknown): void {
    log(`[ResponsesSSE] Stream error: ${error}`);
    if (!this.sink.hasEnded && !this.sink.isCancelled) {
      this.sink.endWithError(`claudish: the turn failed: ${error}`);
    }
    try {
      this.reportUsage();
    } catch (err) {
      log(`[ResponsesSSE] reporting usage failed: ${err}`);
    }
  }

  /** A leg that did not end on an exec call: finish, retry, or end the message otherwise. */
  private async afterLeg(outcome: LegOutcome): Promise<NextLeg> {
    if (outcome.kind === "api-error") {
      // #2144 — a policy refusal of a body that replayed reasoning, before any
      // content block: one re-issue without them, in place of the ending below.
      const strip = await this.issueWithoutReplay(outcome);
      // `handled`: this turn ended, or continues on the re-issue — the refused
      // leg's own ending must not follow (it would signal a second failure,
      // and write in-band text after the ending already sent).
      if (strip.handled) return strip.next;
    }
    const decision = this.retryDecision(outcome);
    // #2144 — the leg is over and the re-issue's verdict is still pending. A
    // RETRY replaces the leg with the SAME stripped body: the retry's own
    // stream gives the verdict. Any other end settles it here — a refusal
    // only if the leg ended on a policy error; no verdict at all for any
    // other end (a body cut, a foreign error, retries exhausted).
    if (this.stripVerdictPending && decision.action !== "retry") {
      this.settleStrip(
        outcome.kind === "api-error" && isPolicyRefusal(outcome.code, outcome.message)
          ? false
          : null
      );
    }
    if (decision.action === "finish") {
      await this.finish(outcome);
      return undefined;
    }
    if (decision.action === "end-tool-use") {
      // The calls already stopped stand; the trigger's leg is dropped.
      log(`[ResponsesTurn] ${triggerLabel(outcome)} after tool_use blocks — ending tool_use`);
      this.recordTurn([]);
      await this.finishCompleted("tool_use");
      return undefined;
    }
    if (decision.action === "stop-attempts") {
      await this.stopAttempts();
      return undefined;
    }
    if (decision.action === "error") {
      log(`[ResponsesTurn] ${decision.message} → error event`);
      this.sink.endWithError(decision.message);
      this.reportUsage();
      return undefined;
    }
    return this.issueRetry(outcome);
  }

  /**
   * #2144 — the turn's ONE stripped re-issue (header of this file).
   * `handled: false`: this refusal is not one the turn re-issues, and the
   * caller's own handling follows. `handled: true`: the re-issue was issued —
   * `next` is the leg to read, or undefined when it ended the turn here (every
   * path writes its verdict first).
   */
  private async issueWithoutReplay(
    outcome: Extract<LegOutcome, { kind: "api-error" }>
  ): Promise<{ handled: false } | { handled: true; next: NextLeg }> {
    const strip = this.opts.replayStrip;
    const retry = this.opts.retry;
    if (
      !strip ||
      !retry ||
      this.stripTried ||
      // Only the primary body: a code-mode continuation is not the converter's.
      this.currentBody !== undefined ||
      !isPolicyRefusal(outcome.code, outcome.message) ||
      // Nothing client-visible may exist: a replacement would duplicate it.
      this.sink.hasStartedBlock ||
      this.sink.signal.aborted
    ) {
      return { handled: false };
    }
    let stripped: { payload: unknown; removed: number };
    try {
      stripped = stripReplayedReasoningItems(retry.primaryBody?.());
    } catch {
      return { handled: false };
    }
    if (stripped.removed === 0) return { handled: false };
    this.stripTried = true;
    this.stripDropped = stripped.removed;
    this.currentBody = stripped.payload;
    // The refused leg is replaced: its tally goes with it.
    this.resetReasoningTally();
    log(
      `[ResponsesSSE] policy refusal of a body that replayed ${stripped.removed} reasoning item(s), before any content block — one re-issue without them (#2144)`
    );
    logPolicyRefusal({
      lane: "responses",
      model: this.opts.modelName,
      provider: strip.provider,
      attempt: 1,
      action: "retry",
    });
    // The leg issuer directly — not `issue`, whose error path ends with an SSE
    // `error` before the verdict on the re-issue could be written.
    this.stripVerdictPending = true;
    const leg = await retry.issueLeg(stripped.payload, this.sink.signal);
    if (leg.kind === "ok") {
      // The verdict waits for the new stream's first event that is not mere lifecycle.
      return { handled: true, next: { response: leg.response, headersAt: leg.headersAt } };
    }
    if (leg.kind === "aborted") {
      // The client is gone or the call's deadline fired: no verdict, no ending.
      this.settleStrip(null);
      this.reportUsage();
      return { handled: true, next: undefined };
    }
    if (leg.status === undefined) {
      // The transport failed on the way, the credential changed, or the stream
      // head settled overloaded: no verdict, and the leg's error as before.
      this.settleStrip(null);
      this.sink.endWithError(leg.message);
      this.reportUsage();
      return { handled: true, next: undefined };
    }
    const refused = preStreamPolicyRefusal(leg.status, leg.body ?? "");
    this.settleStrip(refused ? false : null);
    if (refused) {
      // Refused again: the turn ends as every in-stream API error of this lane
      // ends — in-band text and `end_turn`, never an `error` event Claude Code
      // would retry with a body refused the same way.
      await this.finish({
        kind: "api-error",
        code: refused.code ?? "invalid_prompt",
        message: refused.message,
      });
      return { handled: true, next: undefined };
    }
    // A non-ok that is no longer a refusal (a quota wall, say): the leg's error as before.
    this.sink.endWithError(leg.message);
    this.reportUsage();
    return { handled: true, next: undefined };
  }

  private retryDecision(outcome: LegOutcome): RetryDecision {
    if (outcome.kind !== "degenerate-wrapper" && outcome.kind !== "stall") {
      return { action: "finish" };
    }
    const retry = this.opts.retry;
    if (!retry) return { action: "finish" };
    if (this.sink.hasIncompleteToolBlock) {
      // Never a tool_use finish over an incomplete block: the cut-off rule.
      return {
        action: "error",
        message: `${triggerLabel(outcome)} with a tool call cut off`,
      };
    }
    if (this.sink.hasCompletedToolBlock) return { action: "end-tool-use" };
    const max = retry.maxLegRetries ?? MAX_LEG_RETRIES;
    if (this.positionRetries >= max) {
      return { action: "error", message: exhaustedMessage(outcome, this.positionRetries + 1) };
    }
    if (this.opts.codeMode && this.legUsages.length >= MAX_LEGS_PER_TURN) {
      return { action: "stop-attempts" };
    }
    return { action: "retry" };
  }

  // ─── code mode ──────────────────────────────────────────────────────

  /** Store this message's Responses items (code mode); a throwing hook changes nothing. */
  private recordTurn(finalItems: ResponsesItem[]): void {
    const hooks = this.opts.codeMode;
    if (!hooks) return;
    const items = [...this.turnItems, ...finalItems];
    if (items.length === 0) return;
    try {
      hooks.onTurnEnd({
        anchor: this.sink.firstToolUseId,
        items,
        texts: this.sink.textBlocks(),
      });
    } catch (err) {
      log(`[ResponsesTurn] storing the turn record failed: ${err}`);
    }
  }

  /** The legs bound was reached: a visible note, then `end_turn`. */
  private async stopAttempts(): Promise<void> {
    log(`[ResponsesTurn] code-mode bound reached after ${this.legUsages.length} leg(s)`);
    const idx = this.sink.nextIndex();
    this.sink.startBlock(idx, { type: "text", text: "" });
    this.sink.delta(idx, { type: "text_delta", text: CODE_MODE_STOP_TEXT });
    this.sink.stopBlock(idx);
    this.recordTurn([]);
    await this.finishCompleted("end_turn");
  }

  private abandon(callId: string): void {
    try {
      this.opts.codeMode?.onTurnAbandoned(callId);
    } catch (err) {
      log(`[ResponsesTurn] abandoning exec ${callId} failed: ${err}`);
    }
  }

  /** A leg ended on an exec call: run it through the hooks. */
  private async onExec(outcome: Extract<LegOutcome, { kind: "exec" }>): Promise<NextLeg> {
    const hooks = this.opts.codeMode;
    if (!hooks || this.sink.signal.aborted) {
      this.reportUsage();
      return undefined;
    }
    let step: ExecTurnStep;
    try {
      step = await hooks.onExecCall({
        callId: outcome.callId,
        input: outcome.input,
        precedingItems: outcome.precedingItems,
        truncated: outcome.truncated,
      });
    } catch (err) {
      log(`[ResponsesTurn] exec ${outcome.callId} failed in claudish: ${err}`);
      this.sink.endWithError(`claudish could not run the exec call: ${err}`);
      this.reportUsage();
      return undefined;
    }
    if (step.kind === "emit-tool-uses") {
      await this.emitNested(outcome, step.blocks);
      return undefined;
    }
    return this.continueAfterExec(outcome, step.appendItems);
  }

  /** The script blocked: its calls become tool_use blocks and the message ends `tool_use`. */
  private async emitNested(
    outcome: Extract<LegOutcome, { kind: "exec" }>,
    blocks: Extract<ExecTurnStep, { kind: "emit-tool-uses" }>["blocks"]
  ): Promise<void> {
    if (this.sink.signal.aborted) {
      this.abandon(outcome.callId);
      this.reportUsage();
      return;
    }
    if (this.sink.hasIncompleteToolBlock) {
      // A classic block of this leg was cut off: the message ends with an SSE
      // `error` (finishCompleted's rule), so Claude Code never sees this batch
      // and its retry starts a new upstream turn — end the script now.
      log(`[ResponsesTurn] exec ${outcome.callId} blocked beside a cut-off tool_use → error event`);
      this.abandon(outcome.callId);
      this.sink.endWithError("a tool call was cut off before the exec call");
      this.reportUsage();
      return;
    }
    for (const block of blocks) {
      this.sink.emitToolUse(
        block.id,
        block.name,
        relayNestedInput(block, (_name, args) => args)
      );
    }
    log(`[ResponsesTurn] exec ${outcome.callId} relayed as ${blocks.length} tool_use block(s)`);
    this.recordTurn(outcome.precedingItems);
    if (this.sink.isCancelled) {
      // Claude Code never saw the batch: its retry starts a new upstream turn.
      this.abandon(outcome.callId);
      this.reportUsage();
      return;
    }
    await this.finishCompleted("tool_use");
  }

  /** The script finished without blocking: another leg carries its output to the model. */
  private async continueAfterExec(
    outcome: Extract<LegOutcome, { kind: "exec" }>,
    appendItems: ResponsesItem[]
  ): Promise<NextLeg> {
    if (this.sink.hasToolUse) {
      // A stray classic call already went out in this message: no further leg.
      if (this.sink.hasIncompleteToolBlock) {
        // Never a tool_use finish over a cut-off block (the cut-off rule).
        log(`[ResponsesTurn] exec ${outcome.callId} after a cut-off tool_use → error event`);
        this.sink.endWithError("a tool call was cut off before the exec call");
        this.reportUsage();
        return undefined;
      }
      log(`[ResponsesTurn] exec ${outcome.callId} after a tool_use block — ending tool_use`);
      // The exec ran: its call and output belong to this message's history,
      // or the model's next input lacks its own script and that script's result.
      this.recordTurn([...outcome.precedingItems, ...appendItems]);
      await this.finishCompleted("tool_use");
      return undefined;
    }
    this.turnItems.push(...outcome.precedingItems, ...appendItems);
    if (this.legUsages.length >= MAX_LEGS_PER_TURN) {
      await this.stopAttempts();
      return undefined;
    }
    const retry = this.opts.retry;
    const base = (this.currentBody ?? retry?.primaryBody?.()) as
      | { input?: unknown; [field: string]: unknown }
      | undefined;
    if (!retry || !base || typeof base !== "object" || !Array.isArray(base.input)) {
      log("[ResponsesTurn] code-mode continuation has no request body → error event");
      this.sink.endWithError("claudish: the code-mode continuation has no request body");
      this.reportUsage();
      return undefined;
    }
    const body = { ...base, input: [...base.input, ...outcome.precedingItems, ...appendItems] };
    this.currentBody = body;
    this.positionRetries = 0;
    log(
      `[ResponsesTurn] exec ${outcome.callId} finished without tool calls — leg ${this.legUsages.length + 1}`
    );
    return this.issue(body);
  }

  /** Issue a leg with `body` (undefined ⇒ the primary body); undefined when the turn ended instead. */
  private async issue(body: unknown): Promise<NextLeg> {
    const retry = this.opts.retry;
    if (!retry || this.sink.signal.aborted) {
      this.reportUsage();
      return undefined;
    }
    const leg = await retry.issueLeg(body, this.sink.signal);
    if (leg.kind === "ok") return { response: leg.response, headersAt: leg.headersAt };
    if (leg.kind === "error") this.sink.endWithError(leg.message);
    this.reportUsage();
    return undefined;
  }

  /**
   * This leg's stall guard settings: the final attempt (no retry left) gets the
   * longer threshold, so no attempt is unbounded and the last one still has
   * room for a long reasoning phase.
   */
  private stallFor(headersAt: number): ResponsesLegContext["stall"] {
    const retry = this.opts.retry;
    const policy = retry?.stall;
    if (!retry || !policy || !("finalThresholdMs" in policy) || policy.thresholdMs <= 0) {
      return undefined;
    }
    const isFinal = this.positionRetries >= (retry.maxLegRetries ?? MAX_LEG_RETRIES);
    return {
      thresholdMs: isFinal ? policy.finalThresholdMs : policy.thresholdMs,
      headersAt,
      clock: retry.stallClock,
    };
  }

  /** Re-send the current leg's body (the primary one until a code-mode continuation). */
  private async issueRetry(outcome: LegOutcome): Promise<NextLeg> {
    const retry = this.opts.retry;
    if (!retry) return undefined;
    this.legRetries++;
    this.positionRetries++;
    // The replaced leg's reasoning goes with it (#1208: the tally is the turn's
    // as the client holds it).
    this.resetReasoningTally();
    const max = retry.maxLegRetries ?? MAX_LEG_RETRIES;
    log(`[ResponsesTurn] ${triggerLabel(outcome)} — retry ${this.positionRetries}/${max}`);
    return this.issue(this.currentBody);
  }

  /**
   * A completed turn: `message_delta` + `message_stop`, usage, then the raw
   * `providerStreamEnd` hooks. Never a `tool_use` finish over a cut-off block (the cut-off rule),
   * whichever path got here: an SSE `error` instead, so Claude Code runs none
   * of the message's tools and retries.
   */
  private async finishCompleted(stopReason: string): Promise<void> {
    if (stopReason === "tool_use" && this.sink.hasIncompleteToolBlock) {
      log("[ResponsesTurn] tool_use finish over a cut-off tool block → error event");
      this.sink.endWithError("a tool call was cut off mid-arguments");
      this.reportUsage();
      return;
    }
    this.sink.endMessage(stopReason, this.wireUsage);
    this.reportUsage();
    if (this.opts.raw) await this.opts.raw.streamEnd();
  }

  private async finish(outcome: LegOutcome): Promise<void> {
    switch (outcome.kind) {
      case "done": {
        const stopReason = stopReasonFor(outcome.incomplete, this.sink.hasToolUse);
        if (outcome.incomplete) {
          log(
            `[ResponsesSSE] Truncated response (${outcome.incomplete}) → stop_reason=${stopReason}`
          );
        }
        this.recordTurn(outcome.items ?? []);
        await this.finishCompleted(stopReason);
        return;
      }
      case "api-error":
        // Signal the terminal error so the caller records this turn as a
        // failure (the error rides an HTTP 200 stream, invisible to status).
        this.opts.onApiError?.(outcome.code, outcome.message);
        this.sink.endWithText(
          apiErrorText(outcome.code, outcome.message, this.opts),
          this.wireUsage
        );
        this.reportUsage();
        return;
      case "stream-error":
        // A tool block that was open when the socket died had its argument JSON
        // cut mid-object, and `end_turn` makes Claude Code run the tool on it:
        //   InputValidationError: Write was called with input that could not
        //   be parsed as JSON. You sent (first 200 of 9437 bytes): {"file_pa…
        // `max_tokens` does not rescue it either (Claude Code 2.1.217 ran a
        // max_tokens-terminated call anyway). Only an `error` event ends the
        // message with no completed tool_use, and it is the honest report — the
        // turn did fail. devin-connect ends a mid-stream fault the same way.
        // With no tool call in flight the inline text keeps partial prose visible.
        // Code mode: an exec cut mid-input is a tool call in flight too. It was
        // never a block and never ran, so Claude Code's retry is safe — and
        // `end_turn` would stop the agent where classic mode retries.
        if (outcome.openToolBlock || outcome.openExec) {
          log("[ResponsesSSE] tool arguments cut off mid-stream → error event");
          this.sink.endWithError(`Stream error: ${outcome.error}`);
        } else {
          this.sink.endWithText(`\n\n[Stream error: ${outcome.error}]`, this.wireUsage);
        }
        this.reportUsage();
        return;
      case "degenerate-wrapper":
        // Only reached without `retry`. Never shown to Claude Code: the error
        // event makes it discard the message and retry the turn, and no tool_use
        // of it runs.
        log("[ResponsesSSE] degenerate parallel wrapper → error event");
        this.sink.endWithError(
          `degenerate parallel tool wrapper (${outcome.reason}, ${outcome.bytes} bytes)`
        );
        this.reportUsage();
        return;
      case "stall":
        this.sink.endWithError(`no output for ${Math.round(outcome.afterMs / 1000)} s`);
        this.reportUsage();
        return;
      case "cancelled":
        this.reportUsage();
        return;
    }
  }
}

/**
 * Drive one downstream Claude message from `firstResponse`. Never throws; the
 * sink is closed when this resolves.
 */
export function runResponsesTurn(
  sink: ClaudeSseSink,
  firstResponse: Response,
  opts: ResponsesTurnOptions
): Promise<void> {
  return new ResponsesTurn(sink, opts).run(firstResponse);
}
