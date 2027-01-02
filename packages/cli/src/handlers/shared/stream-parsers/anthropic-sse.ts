/**
 * Anthropic SSE passthrough stream parser.
 *
 * For providers that speak native Anthropic format (MiniMax, Kimi, Z.AI),
 * this is a near-identity transform — the response is already in Claude SSE format.
 * Only light fixups are needed (e.g., ensuring message IDs, merging usage data).
 *
 * When `filterThinking` is enabled (via adapter.shouldFilterThinking()), thinking
 * blocks are stripped from the stream and content block indices are re-numbered.
 */

import type { Context } from "hono";
import type { BaseAPIFormat } from "../../../adapters/base-api-format.js";
// Capture pipeline (#641 blocker-2 port): resp-*.sse tap + [ttft]/[resp]
// stdout markers, correlated by the request number frozen at ingestion.
import { requestNumberFor } from "../../../fork/middleware/request-logger.js";
import { log } from "../../../logger.js";
import { redactForClient } from "../../../redact.js";
// #1098 — the first-event watchdog records its expiry on the response it
// wrapped; the finalization below reads it to label a confined stream.
import { firstEventExpiryMs } from "../first-event-watchdog.js";
import { createResponseCapture } from "../response-capture.js";
import type { UsageCacheDetail } from "../token-tracker.js";
import { ttftMarkerLine } from "../traffic-markers.js";
import { passthroughFrame, reconcileFrame } from "./frame-coherence.js";
import { messageStartUsage } from "./message-start-usage.js";
import {
  POLICY_RETRY_BACKOFF_MS,
  isPolicyRefusal,
  logPolicyRefusal,
  policyRefusalNotice,
} from "./policy-refusal.js";
import { sseDataPayload } from "./sse-line.js";
import { type UpstreamReaderSlot, cancelEndsUpstreamWork } from "./upstream-cancel.js";

/**
 * Kill switch for the frame-coherence repair (#772), re-read per stream (the
 * caller resolves it once per request). The repair rewrites client-visible
 * frames on the hottest path of every anthropic-wire lane, so it must be
 * removable without a deploy — `=0` relays every frame exactly as the upstream
 * sent it. Absent/empty = enabled.
 *
 * Ported to this base with the repair itself (#641): the module was here, but
 * nothing called it — the parser wrote the upstream's `event:` line verbatim
 * (flushPendingEvent), so an incoherent pair reached the client as it did
 * before #772.
 */
function frameCoherenceEnabled(): boolean {
  return process.env.CLAUDISH_FRAME_COHERENCE !== "0";
}

/**
 * Backoff ladder for the pre-visible transparent re-forward (#170).
 *
 * Short on purpose. This fires when the upstream died before emitting anything,
 * which on the relay lane means the hub was restarting: a few hundred ms is the
 * difference between "the container is back" and "it is not coming back soon",
 * and a request that has already paid its header latency should not pay seconds
 * more before degrading to the notice it would have got anyway.
 */
const PRE_VISIBLE_REFORWARD_BACKOFF_MS: readonly number[] = [400, 1_200];

/**
 * Bound AND kill switch for the pre-visible re-forward, re-read per stream.
 *
 * `0` disables the behavior entirely, which is the positive control that the
 * gate is real in both directions — a hot-path recovery added to every
 * anthropic-wire lane needs a way to be taken back out without a deploy.
 * Values above the ladder length clamp to it (the ladder is the real bound).
 */
function preVisibleReforwardMax(): number {
  const raw = process.env.CLAUDISH_PREVISIBLE_REFORWARD_MAX;
  if (raw === undefined || raw.trim() === "") return PRE_VISIBLE_REFORWARD_BACKOFF_MS.length;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return PRE_VISIBLE_REFORWARD_BACKOFF_MS.length;
  return Math.min(Math.floor(n), PRE_VISIBLE_REFORWARD_BACKOFF_MS.length);
}

interface AnthropicPassthroughOpts {
  modelName: string;
  onTokenUpdate?: (input: number, output: number, detail?: UsageCacheDetail) => void;
  /** Optional adapter — used to check shouldFilterThinking(). */
  adapter?: BaseAPIFormat;
  /**
   * True when the CLIENT's original request asked for thinking — `enabled` OR
   * `adaptive` (`clientRequestedThinking()`, #239). A thinking filter declared
   * by the adapter must not strip the blocks of a client that asked for them:
   * MiniMax honors what the client sends, so those blocks are its answer, not
   * a leak. Absent or false keeps the filter: unrequested thinking is still
   * removed, which is what the filter exists for (#237).
   */
  clientRequestedThinking?: boolean;
  /**
   * Called once per `tool_use` block start, for the token tracker's tool count.
   * Tool-argument interception is not this parser's job: it happens at the hook
   * response seam, above every parser.
   */
  onToolCallObserved?: (name: string) => void;
  /**
   * When false, no response capture is written (default true). Used by the
   * relay's nominal forward (#641 G2, fork extension): the hub captures
   * centrally, so the sidecar must not double-capture. Live since the
   * capture-pipeline port (#641 blocker 2) — createResponseCapture consults
   * it through `opts.capture !== false`.
   */
  capture?: boolean;
  /**
   * #1578 B — the wire framing of the stream being relayed. `openai` = a
   * relayed /v1/chat/completions stream: the keepalive is a bare SSE comment
   * (`: ping`) and the end-of-stream finalisation is `data: [DONE]`. Every
   * Anthropic frame this parser can emit (`event: ping`, message_delta,
   * message_stop, the synthetic turn and its notices) is then forbidden — an
   * OpenAI client renders them as garbage in its chunk stream (measured
   * through the ai-01 sidecar, 08/12). Absent = `anthropic`, the historical
   * behaviour, byte-for-byte.
   */
  framing?: "anthropic" | "openai";
  /**
   * Bounded retry of a refused/dead upstream, expected to arrive already
   * wrapped in `boundRetryUpstream()` (the replacement stream needs its own
   * first-event watchdog). Powers the #65 policy-refusal transparent retry and
   * the #170 pre-visible re-forward; absent = both inert (tests, bare
   * handlers).
   */
  retryUpstream?: () => Promise<Response | null>;
  /** Backoff before each policy-refusal retry — tests inject millisecond delays. */
  retryBackoffMs?: readonly number[];
  /** Provider id for the [PolicyRefusal] counting marker (#65 AC2). */
  providerName?: string;
  /** Feeds the [ttft] marker (fork traffic analysis). Inert until that grain lands. */
  headerLatencyMs?: number;
  /** Last request's context size — seeds a synthetic message_start after an error. */
  priorInputTokens?: number;
}

/**
 * Pass through an Anthropic-format SSE stream with minimal fixups.
 * The response body is already Claude-compatible SSE events.
 *
 * When adapter.shouldFilterThinking() returns true, thinking blocks are
 * stripped and content block indices are re-numbered so downstream consumers
 * see a contiguous sequence (0, 1, 2, ...).
 */
export function createAnthropicPassthroughStream(
  c: Context,
  response: Response,
  opts: AnthropicPassthroughOpts
): Response {
  const encoder = new TextEncoder();
  // `let`: re-created on a policy-refusal / pre-visible reader swap — a
  // TextDecoder keeps partial multi-byte state across decode(stream:true)
  // calls, and bytes from the OLD stream must not leak into the first chunk
  // of the new one.
  let decoder = new TextDecoder();
  let isClosed = false;
  // Set by `cancel()` only: the client went away (see `endCancelled`).
  let cancelled = false;
  let lastActivity = Date.now();
  let pingInterval: ReturnType<typeof setInterval> | null = null;

  // The dialect declares a filter; the client's own request can waive it
  // (#2071, the second half of #239). MiniMax answers an `enabled` or
  // `adaptive` request WITH thinking blocks: stripping them there lost the
  // reasoning the client asked for, and a Kimi client asking `enabled` got a
  // bare answer on this wire. What the client did not ask for is still removed.
  const filterThinking =
    (opts.adapter?.shouldFilterThinking() ?? false) && opts.clientRequestedThinking !== true;

  // Capture pipeline (#641 blocker-2 port) — TTFT anchors and response capture.
  // Headers arrived when this stream was built; the first upstream `data:` line
  // completes the measurement (see the marker at the parse loop). reqN is
  // resolved from the request object (assigned at ingestion by logRequest) —
  // reading the global counter here would return whichever request is current
  // while this one waited for headers, breaking req-*↔resp-* pairing.
  const tHeaders = performance.now();
  const reqN = requestNumberFor(c.req);
  let ttftLogged = false;
  const openAiFraming = opts.framing === "openai";
  /** The upstream's own `[DONE]` was seen and forwarded (#1578 B). */
  let sawDone = false;
  const cap = createResponseCapture("anthropic", opts.modelName, opts.capture !== false, reqN);

  /**
   * An `event:` line held back until we know whether its `data:` line survives.
   *
   * An SSE frame is `event: X\ndata: {...}\n\n`, and the event line arrives
   * FIRST. Any filter that drops a data line must therefore drop the event line
   * that introduced it, or the client receives an event with no data. Claude
   * Code rejects that outright — the whole turn dies with
   * `Could not parse message into JSON: From chunk: [ "event:content_block_start" ]`.
   * Since the verdict isn't known until the data line is read, the event line is
   * buffered for exactly one line rather than emitted eagerly.
   *
   * Set on BOTH paths. It used to be filter-only, on the reasoning that only
   * the thinking filter ever dropped a frame — which stopped being true once
   * the index layer began dropping orphans, something it does on the unfiltered
   * path as well. Surviving frames are unaffected: `flushPendingEvent` runs
   * immediately before every enqueue, so the bytes leave in the same order they
   * always did. Verified by diffing the whole wire for both production fixtures
   * across both paths: the only difference is the removal of headerless
   * `event:` lines and the stray blank separators of dropped frames.
   */
  let pendingEventLine: string | null = null;
  // #772 — the repair's kill switch, resolved ONCE per stream (= per request):
  // `CLAUDISH_FRAME_COHERENCE=0` relays every frame untouched.
  const coherenceEnabled = frameCoherenceEnabled();

  // ── terminal-event bookkeeping ────────────────────────────────────────────
  // Scoped here rather than inside start()'s try block, because the catch has to
  // be able to FINISH a turn the upstream abandoned, and everything it needs to
  // do that used to live where it could not reach it. One instance per request:
  // createAnthropicPassthroughStream is called per request.
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let stopReason: string | null = null;
  /** Upstream opened the message. If not, a synthetic close needs its own message_start. */
  let sawMessageStart = false;
  /** Upstream already closed the message — never emit a second terminal pair. */
  let sawMessageStop = false;
  /** EMITTED index (post thinking-block renumbering) of an open content block, else null. */
  let openBlockIndex: number | null = null;
  /** Highest EMITTED block index — where a surfaced notice block must land. */
  let lastEmittedIndex: number | null = null;
  /**
   * ANY data line was forwarded to the client. The wire-agnostic half of the
   * pre-visible gates (#170/#286): `sawMessageStart` / `openBlockIndex` are
   * anthropic parser state and never arm on the OpenAI wire, where an error or
   * graceful close can arrive after content chunks this parser cannot classify
   * — retrying then would duplicate what the client already holds.
   */
  let forwardedAnyData = false;
  /**
   * #1098 — a data line that is NOT a ping was forwarded. A ping frame is
   * forwarded (it is a data line) but it is not client-visible CONTENT: the
   * first-event watchdog confines a mute-but-200 upstream whose only output was
   * pings, and the synthetic well-formed turn must still fire for that stream —
   * where the `!forwardedAnyData` gate used to skip it and leave the orphan
   * message_delta+message_stop pair behind (#1030's measurement: 10 pings, no
   * start, no error, nothing marked). Set at the emit chokepoint from the
   * frame's parsed type; a frame with no type stays "content" (conservative —
   * #286 doctrine: what was forwarded is client-visible whatever it is).
   */
  let forwardedNonPingData = false;
  /**
   * #2183 (ported from `main`) — a `data:` line went out and its blank
   * separator has not followed yet. In SSE the blank line is what ends an
   * event: whatever the proxy writes of its own before it (the keepalive,
   * `[DONE]`, the synthetic tail) is read as MORE LINES of the upstream's
   * event, and the client joins two JSON documents into one it cannot parse.
   * The labeled refusal relayed verbatim — the very thing #1578 B is about —
   * is the case in service.
   */
  let frameOpen = false;
  /** Policy-refusal transparent retries spent (#65) — independent of the #170 counter. */
  let policyRetryAttempts = 0;

  /**
   * Hand the turn's usage to the tracker. Anthropic's `input_tokens` counts only
   * what missed the cache, but the tracker's input number is the context occupancy
   * the status line renders and the delta strategy's billing baseline, so it is the
   * three input counters summed. The cached part goes in the third argument, where
   * only the cost arithmetic sees it: the split openai-sse reports for its providers.
   */
  const reportUsage = (): void => {
    opts.onTokenUpdate?.(inputTokens + cacheReadTokens + cacheCreationTokens, outputTokens, {
      cacheReadTokens,
      cacheCreationTokens,
    });
  };

  /**
   * Record just enough of the message lifecycle to close the turn honestly.
   *
   * Called from every site that emits a data frame — there are three, because the
   * thinking filter's renumbering path enqueues directly rather than through
   * `enqueueData`. `emittedIndex` is the index as the CLIENT sees it, which is why
   * it is passed in rather than read off `data`.
   */
  const noteLifecycle = (data: any, emittedIndex: number | null): void => {
    switch (data?.type) {
      case "message_start":
        sawMessageStart = true;
        break;
      case "message_stop":
        sawMessageStop = true;
        break;
      case "content_block_start":
        if (emittedIndex !== null) {
          openBlockIndex = emittedIndex;
          lastEmittedIndex = emittedIndex;
        }
        break;
      case "content_block_stop":
        openBlockIndex = null;
        break;
      default:
        break;
    }
  };

  /**
   * #2183 (ported) — close the upstream's OPEN frame before the proxy writes
   * of its own. A no-op when the upstream closed its own frame: the separator
   * is never doubled.
   */
  const closeOpenFrame = (controller: any): void => {
    if (frameOpen && !isClosed) {
      frameOpen = false;
      controller.enqueue(encoder.encode("\n"));
    }
  };

  /** Emit a held `event:` line. Call immediately before emitting its data line. */
  const flushPendingEvent = (controller: any): void => {
    if (pendingEventLine !== null && !isClosed) {
      // The held header starts an event: it must not land INSIDE the upstream's
      // open one (#2183).
      closeOpenFrame(controller);
      controller.enqueue(encoder.encode(`${pendingEventLine}\n`));
    }
    pendingEventLine = null;
  };

  /**
   * #1578 B — the OpenAI wire's end-of-stream marker, emitted at most once.
   * `data: [DONE]` is what an OpenAI client waits for; `message_stop` is a
   * frame it cannot parse (the defect measured through the ai-01 sidecar).
   */
  const emitDoneTail = (controller: { enqueue(chunk: Uint8Array): void }): void => {
    if (!isClosed && !sawDone) {
      sawDone = true;
      // #2183 (ported) — the tail is an event of its own: the upstream's open
      // frame is closed first, or the client reads the refusal and `[DONE]` as
      // one JSON document.
      closeOpenFrame(controller as any);
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    }
  };

  /**
   * Enqueue a parsed data line, preceded by its held `event:` line.
   *
   * Frame coherence (#772): the held `event:` line and the frame's JSON `type`
   * are reconciled BEFORE either is forwarded. The Anthropic client SDK reads a
   * frame as a PAIR and dies — or silently loses the answer — when the two
   * disagree; the proxy is the last hop before the client, so an incoherent
   * pair it relays is a dead turn. A frame that is already coherent is
   * forwarded byte-for-byte, and `CLAUDISH_FRAME_COHERENCE=0` relays every
   * frame exactly as the upstream sent it (the kill switch, resolved per
   * stream).
   */
  const enqueueData = (controller: any, data: any, line: string): void => {
    if (isClosed) return;
    // #1578 B — never under the OpenAI framing: the #772 repair SYNTHESISES
    // an `event:` line in front of a chunk whose top-level `type` names an
    // Anthropic frame (e.g. `{"type":"ping"}`), which is precisely the
    // foreign line this framing branch exists to keep off that wire.
    // Skipping it here makes "no event line under OpenAI framing" hold by
    // construction, not by the hub translator's behaviour (review nit,
    // pinned by the event-line test in relay.test.ts).
    const frame =
      coherenceEnabled && !openAiFraming
        ? reconcileFrame(pendingEventLine, line)
        : passthroughFrame(pendingEventLine, line);
    if (frame.changed) {
      log(
        `[AnthropicSSE] Frame coherence repair (${frame.reason}): event="${frame.eventName ?? "-"}" json_type="${frame.jsonType ?? "-"}" (model=${opts.modelName})`
      );
    }
    // The repaired/synthesized event line takes the held slot; the flush below
    // emits it BEFORE the data line, in order, as before.
    pendingEventLine = frame.eventLine;
    flushPendingEvent(controller);
    controller.enqueue(encoder.encode(`${frame.dataLine}\n`));
    // #2183 (ported) — the frame is open until its blank separator follows.
    frameOpen = true;
    forwardedAnyData = true;
    // #1098 — only `ping` is forwarded-but-not-content. An absent type (an
    // unparseable pass-through, a synthetic line) stays "content" — the
    // conservative reading of the #286 doctrine.
    if (data?.type !== "ping") forwardedNonPingData = true;
    noteLifecycle(data, typeof data?.index === "number" ? data.index : null);
  };

  /**
   * Close a turn the upstream abandoned.
   *
   * Anthropic's contract is that a message ends with `message_delta` + `message_stop`.
   * When the socket drops mid-answer the proxy used to just close the controller, so
   * Claude Code received a stream that stopped without ever ending and sat on the turn
   * forever. This emits the missing tail.
   *
   * Everything is built with JSON.stringify rather than string interpolation: custom
   * endpoints allow arbitrary model names, and one quote or backslash in a hand-built
   * literal produces JSON the client cannot parse — which would turn a recoverable
   * truncation into a hard failure.
   *
   * `stopReason` is the value upstream actually reported, falling back to a DERIVED one
   * rather than a hardcoded "end_turn": a turn that lost only its terminal frames may
   * still have delivered a complete tool_use block, and reporting "end_turn" there makes
   * the client discard the tool call.
   *
   * `noticeText` (#65) appends one labeled text block before the tail — the only
   * signal of WHAT was refused, so the agent can adapt instead of guessing.
   */
  const finalizeAbandonedStream = (
    controller: any,
    noticeText?: string,
    contentWasForwarded?: boolean
  ): void => {
    if (isClosed) return;
    // #2183 (ported) — the synthetic tail is a set of events of its own: the
    // upstream's open frame is closed first, on BOTH wires.
    closeOpenFrame(controller);
    // #1578 B — no Anthropic frame on the OpenAI wire: the stream ends with
    // `data: [DONE]`, nothing else. This is the one finalizer every terminal
    // path of this parser goes through (in-stream error, read error, clean
    // end), so the rule holds on all three by construction. The hub is the
    // translator and has already spoken; a truncated answer, cleanly
    // terminated, is the passthrough's honest floor (never-hang, never a
    // foreign frame). A no-op when the upstream's own `[DONE]` was forwarded.
    if (openAiFraming) {
      emitDoneTail(controller);
      return;
    }
    if (sawMessageStop) return;
    const send = (event: string, data: unknown): void => {
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    };
    try {
      // #286: a synthetic message_start after a body that was already
      // DELIVERED is a lie — on the OpenAI wire (relayed /v1/chat/completions)
      // sawMessageStart never arms while the real chunks went through. Only a
      // stream that delivered NOTHING opens its turn synthetically; the
      // terminal tail below still closes either way (never-hang intact).
      if (!sawMessageStart && !contentWasForwarded) {
        send("message_start", {
          type: "message_start",
          message: {
            id: `msg_${Date.now()}`,
            type: "message",
            role: "assistant",
            content: [],
            model: opts.modelName,
            stop_reason: null,
            stop_sequence: null,
            usage: messageStartUsage(opts.priorInputTokens),
          },
        });
      }
      if (openBlockIndex !== null) {
        send("content_block_stop", { type: "content_block_stop", index: openBlockIndex });
        openBlockIndex = null;
      }
      if (noticeText !== undefined) {
        const noticeIdx = (lastEmittedIndex ?? -1) + 1;
        send("content_block_start", {
          type: "content_block_start",
          index: noticeIdx,
          content_block: { type: "text", text: "" },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: noticeIdx,
          delta: { type: "text_delta", text: noticeText },
        });
        send("content_block_stop", { type: "content_block_stop", index: noticeIdx });
        lastEmittedIndex = noticeIdx;
      }
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason ?? "end_turn", stop_sequence: null },
        usage: {
          ...(inputTokens > 0 ? { input_tokens: inputTokens } : {}),
          output_tokens: outputTokens,
        },
      });
      send("message_stop", { type: "message_stop" });
      sawMessageStop = true;
    } catch {
      // The controller may already be errored by whatever aborted the stream.
      // Failing to emit the tail must not mask the original error.
    }
  };

  /**
   * The end of a stream the CLIENT cancelled: the upstream reader was cancelled
   * under the loop, so its read ended (or threw) without upstream ending the
   * turn. No turn-end hook, no stream-error log; usage only when upstream sent
   * some (message_start carries input_tokens, so a started turn usually has it).
   */
  const endCancelled = (): void => {
    const sawUsage =
      inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0;
    log(
      `[AnthropicSSE] Client cancelled the stream for ${opts.modelName}; usage ${sawUsage ? "reported" : "not received, not recorded"}`
    );
    if (sawUsage) reportUsage();
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
    // Capture pipeline (#641 blocker-2 port): close the resp-* capture the way
    // the client went away — `closed=false` is how a client abort reads in the
    // [resp] marker (stop=client-cancel).
    cap.done({ closed: false, stop_reason: "client-cancel", path: "cancel" });
  };

  const upstream: UpstreamReaderSlot = {};
  return c.body(
    new ReadableStream(
      cancelEndsUpstreamWork<Uint8Array>(upstream, {
        async start(controller) {
          // Capture pipeline (#641 blocker-2 port): mirror every outgoing byte
          // into the response capture. Overriding enqueue (rather than tapping
          // each of the many emit sites) is what makes the tap exhaustive.
          const _origEnqueue = controller.enqueue.bind(controller);
          controller.enqueue = ((chunk: any) => {
            cap.tap(chunk);
            return _origEnqueue(chunk);
          }) as typeof controller.enqueue;
          const sendPing = () => {
            if (!isClosed) {
              // #2183 (ported) — the keepalive is an event of its own: the
              // upstream's open frame is closed first.
              closeOpenFrame(controller);
              // #1578 B — an OpenAI client must never receive an Anthropic frame;
              // a bare SSE comment is the legal, client-invisible keepalive there.
              controller.enqueue(
                encoder.encode(
                  openAiFraming ? ": ping\n\n" : 'event: ping\ndata: {"type":"ping"}\n\n'
                )
              );
            }
          };

          sendPing();

          pingInterval = setInterval(() => {
            if (!isClosed && Date.now() - lastActivity > 1000) {
              sendPing();
            }
          }, 1000);

          try {
            // `let`: a policy-refusal retry (#65) or pre-visible re-forward
            // (#170) swaps this for the replacement stream's reader — and
            // re-publishes it into `upstream` so a downstream cancel still
            // reaches the LIVE stream, not the dead one it replaced.
            let reader = response.body!.getReader();
            upstream.reader = reader;
            let buffer = "";

            let totalLines = 0;
            let textChunks = 0;
            let toolUseBlocks = 0;

            // Thinking-block filtering state
            let insideThinkingBlock = false;
            /** How many thinking blocks have been suppressed so far. */
            let thinkingBlocksSuppressed = 0;
            /** A frame was just dropped — swallow its trailing blank separator too. */
            let suppressedFrame = false;

            // Content block index tracking — detect out-of-range indices
            // that would cause "Content block not found" on the client side.
            let highestSeenIndex = -1;
            /**
             * Original → remapped index for blocks whose content_block_start
             * index jumped (e.g. z.ai 0 → 2). Every later frame of that block
             * (deltas, stop) still carries the original index, so the remap
             * must follow the block until it closes.
             */
            const remappedBlocks = new Map<number, number>();
            const trackIndex = (idx: number) => {
              if (idx > highestSeenIndex) highestSeenIndex = idx;
            };

            /**
             * THE single index-mapping layer. Every indexed content_block frame
             * goes through here, on both the thinking-filtered and unfiltered
             * paths, because Claude Code's rule is the same either way: a delta
             * or stop may only name an index some `content_block_start` already
             * opened, and the opened indices must run 0,1,2,… with no gaps.
             *
             * Three upstream shapes it repairs:
             *   - a start whose index jumps (z.ai sends 0 then 2) is remapped to
             *     the next sequential slot, and the mapping is remembered so the
             *     block's own deltas and stop follow it;
             *   - a delta or stop naming a block that was never opened (MiniMax
             *     emits an implicit signature block with no start) is DROPPED
             *     whole rather than clamped, since re-attaching it to another
             *     block would corrupt that block's content;
             *   - a suppressed thinking block simply never calls `trackIndex`,
             *     so the next real block lands on the slot the suppressed one
             *     would have taken. That is why no "subtract the suppressed
             *     count" arithmetic is needed: the renumbering falls out of
             *     `highestSeenIndex` instead of being counted separately.
             *
             * Emitting through `enqueueData` with the REWRITTEN object matters:
             * it records lifecycle against the index the client actually saw,
             * which is what `finalizeAbandonedStream` later closes.
             */
            const emitIndexed = (controller: any, data: any, line: string): void => {
              if (typeof data.index !== "number") {
                enqueueData(controller, data, line);
                return;
              }

              if (data.type === "content_block_start") {
                const expected = highestSeenIndex + 1;
                if (data.index !== expected) {
                  log(
                    `[AnthropicSSE] content_block_start index ${data.index} remapped to ${expected} (model=${opts.modelName})`
                  );
                  remappedBlocks.set(data.index, expected);
                  const remapped = { ...data, index: expected };
                  enqueueData(controller, remapped, `data: ${JSON.stringify(remapped)}`);
                } else {
                  enqueueData(controller, data, line);
                }
                trackIndex(expected);
                return;
              }

              const remapped = remappedBlocks.get(data.index);
              if (data.type === "content_block_stop") remappedBlocks.delete(data.index);
              if (remapped !== undefined) {
                const modified = { ...data, index: remapped };
                enqueueData(controller, modified, `data: ${JSON.stringify(modified)}`);
              } else if (data.index > highestSeenIndex) {
                log(
                  `[AnthropicSSE] Dropping orphan ${data.type} at index ${data.index} (no open block — model=${opts.modelName})`
                );
                pendingEventLine = null; // swallow the event: line too
                suppressedFrame = true; // ...and the blank separator that follows it
              } else {
                enqueueData(controller, data, line);
              }
            };

            /**
             * An HTTP-200 in-stream error still needs a valid terminal turn:
             * Claude Code reports a bare `error` event without message_stop as
             * an empty/malformed response. Before any content, synthesize a
             * labeled assistant message; mid-stream, preserve what was sent,
             * close the open block, and append the terminal pair. A policy
             * refusal uses its own label; the generic error gets a rate-limit-
             * aware or provider-error label (#106 no-crash hardening).
             */
            const closeWithTerminalTail = (
              controller: any,
              errMsg: string,
              notice?: string
            ): void => {
              // A ping is data on the relay's OpenAI wire, but it must not
              // suppress the synthetic Anthropic message envelope.
              const contentWasForwarded = sawMessageStart;
              if (!isClosed && !sawMessageStop) {
                const isRateLimit =
                  /rate.?limit|\b1302\b|\b429\b|too many requests|overloaded/i.test(errMsg);
                finalizeAbandonedStream(
                  controller,
                  notice ??
                    (isRateLimit
                      ? "[The model provider is rate limited right now. The proxy retried and exhausted fallback capacity — please try again in a moment.]"
                      : `[Upstream provider error: ${redactForClient(errMsg)}]`),
                  contentWasForwarded
                );
              }
              isClosed = true;
              if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
              }
              try {
                controller.close();
              } catch {
                // already closed
              }
            };

            // ── In-stream error dispatch (#65) ──────────────────────────────
            // Shared by the filterThinking and passthrough detection sites.
            // Policy-class refusals get the arbitrated treatment: bounded
            // transparent retry of the identical body (the flag is
            // probabilistic), then a labeled terminal turn if persistent.
            // Every other in-stream error keeps the generic surface.
            const policyRetryBackoff = opts.retryBackoffMs ?? POLICY_RETRY_BACKOFF_MS;
            const handleInStreamError = async (
              controller: any,
              errObj: any,
              path: string,
              /**
               * #1578 B — the upstream's own `data:` line, forwarded VERBATIM on
               * the OpenAI wire: there the chunk IS the client-facing error
               * shape (`data: {"error":…}`), and an Anthropic notice is a frame
               * the client cannot parse. The refusal stays labeled and never
               * silent (#65), in its dialect.
               */
              rawLine?: string
            ): Promise<"retried" | "surfaced"> => {
              const errCode = typeof errObj?.code === "string" ? errObj.code : "";
              const errMsg = errObj?.message || JSON.stringify(errObj);
              if (isPolicyRefusal(errCode, errMsg)) {
                // "Nothing client-visible" includes "no data line was
                // forwarded" (#286): on the OpenAI wire an error chunk can
                // arrive after content chunks the parser cannot classify, and
                // retrying then would duplicate what the client already holds.
                const nothingVisible =
                  !sawMessageStart &&
                  highestSeenIndex === -1 &&
                  openBlockIndex === null &&
                  !forwardedAnyData;
                const canRetry =
                  !!opts.retryUpstream &&
                  policyRetryAttempts < policyRetryBackoff.length &&
                  nothingVisible;
                logPolicyRefusal({
                  lane: "anthropic",
                  model: opts.modelName,
                  provider: opts.providerName,
                  attempt: policyRetryAttempts + 1,
                  action: canRetry ? "retry" : "surface",
                });
                if (canRetry) {
                  policyRetryAttempts++;
                  const backoffMs =
                    policyRetryBackoff[policyRetryAttempts - 1] + Math.floor(Math.random() * 1_000);
                  log(
                    `[AnthropicSSE] invalid_prompt before any client-visible event — transparent retry ${policyRetryAttempts}/${policyRetryBackoff.length} in ${backoffMs}ms (${path})`,
                    true
                  );
                  await new Promise((resolve) => setTimeout(resolve, backoffMs));
                  let retryResp: Response | null = null;
                  try {
                    retryResp = await opts.retryUpstream!();
                  } catch {
                    // retry fetch failed — fall through to surface
                  }
                  if (retryResp?.ok && retryResp.body) {
                    try {
                      await reader.cancel();
                    } catch {
                      // old upstream body — best-effort release
                    }
                    reader = retryResp.body.getReader();
                    upstream.reader = reader;
                    buffer = "";
                    decoder = new TextDecoder();
                    return "retried";
                  }
                }
                log(`[AnthropicSSE] In-stream error detected: ${errMsg}`);
                // #1578 B — on the OpenAI wire the hub's error chunk goes out
                // as it came, then [DONE] closes the stream: the finalizer
                // below emits nothing else there, this notice included.
                if (openAiFraming && rawLine) enqueueData(controller, errObj, rawLine);
                closeWithTerminalTail(controller, errMsg, policyRefusalNotice(errMsg));
                return "surfaced";
              }
              log(`[AnthropicSSE] In-stream error detected: ${errMsg}`);
              if (openAiFraming && rawLine) enqueueData(controller, errObj, rawLine);
              closeWithTerminalTail(controller, errMsg);
              return "surfaced";
            };

            // ── Pre-visible upstream death → bounded re-forward (#170) ──────
            // An upstream that dies AFTER the response headers but BEFORE a
            // single client-visible event costs the agent a whole turn; the
            // finalization below ends that turn cleanly but with a notice
            // instead of an answer, and nothing was forwarded that would
            // prevent re-issuing the request. The recovery gate is the same
            // "nothing client-visible" predicate as the policy-refusal retry
            // above. Deliberately narrower than "retry on error": only while
            // nothing is visible, only with a caller-supplied closure, bounded
            // by its OWN counter — independent of policyRetryAttempts, so the
            // two compose without either becoming unbounded. When the upstream
            // is genuinely down the re-forward fails in milliseconds and the
            // stream finalizes exactly as it did before. The closure arrives
            // already wrapped in boundRetryUpstream(): the replacement stream
            // needs its own first-event watchdog.
            let preVisibleReforwards = 0;
            const preVisibleReforwardBound = preVisibleReforwardMax();
            const tryPreVisibleReforward = async (reason: string): Promise<boolean> => {
              if (!opts.retryUpstream) return false;
              if (preVisibleReforwards >= preVisibleReforwardBound) return false;
              if (
                sawMessageStart ||
                highestSeenIndex !== -1 ||
                openBlockIndex !== null ||
                forwardedAnyData
              ) {
                return false;
              }
              const backoffMs = PRE_VISIBLE_REFORWARD_BACKOFF_MS[preVisibleReforwards];
              preVisibleReforwards++;
              log(
                `[AnthropicSSE] upstream died before any client-visible event (${reason}) — ` +
                  `transparent re-forward ${preVisibleReforwards}/${preVisibleReforwardBound} ` +
                  `in ${backoffMs}ms (model=${opts.modelName})`,
                true
              );
              await new Promise((resolve) => setTimeout(resolve, backoffMs));
              let resp: Response | null = null;
              try {
                resp = await opts.retryUpstream();
              } catch {
                return false; // re-forward itself failed → surface the original death
              }
              if (!resp?.ok || !resp.body) return false;
              try {
                await reader.cancel();
              } catch {
                // old upstream body — best-effort release
              }
              reader = resp.body.getReader();
              upstream.reader = reader;
              buffer = "";
              decoder = new TextDecoder();
              return true;
            };

            // Wrap the read loop so a mid-stream upstream socket close is
            // caught HERE — where the finalization helpers are in scope. A
            // transparent retry or re-forward swaps the upstream reader and
            // restarts the read at the label.
            readLoop: while (true) {
              let chunk: Awaited<ReturnType<typeof reader.read>>;
              try {
                chunk = await reader.read();
              } catch (readFail) {
                // A socket reset with nothing forwarded yet is recoverable
                // (#170). Otherwise rethrow so the graceful finalization in
                // the outer catch runs unchanged.
                if (await tryPreVisibleReforward(`read error: ${String(readFail).slice(0, 80)}`)) {
                  continue; // bare: no inner loop to escape here
                }
                throw readFail;
              }
              if (chunk.done) {
                // A graceful close having emitted nothing is the SAME lost
                // turn as a reset — `docker stop` on the upstream produces
                // exactly this shape — so it gets the same recovery. A stream
                // that emitted anything fails the gate and falls through to
                // normal end-of-stream handling.
                if (await tryPreVisibleReforward("upstream closed with no event")) {
                  continue; // bare: no inner loop to escape here
                }
                break;
              }
              const value = chunk.value;
              buffer += decoder.decode(value, { stream: true });
              lastActivity = Date.now();
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                totalLines++;

                // Tolerates both `data: {...}` and the bare `data:{...}` form.
                const payload = sseDataPayload(line);

                // Capture pipeline (#641 blocker-2 port) — first-upstream-event
                // marker, once per stream, on the first `data:` line seen.
                // Field order and units are load-bearing for the latency
                // histograms built from `docker logs`.
                if (payload !== null && !ttftLogged) {
                  ttftLogged = true;
                  process.stdout.write(
                    ttftMarkerLine(
                      "anthropic",
                      opts.modelName,
                      reqN,
                      opts.headerLatencyMs,
                      Math.round(performance.now() - tHeaders)
                    )
                  );
                }

                // #1578 B — the OpenAI wire's terminal marker (`[DONE]`, not
                // JSON). Recorded so the finalisation never appends a second one;
                // the line itself is forwarded by the unparseable pass-through.
                if (openAiFraming && payload !== null && payload.trim() === "[DONE]") {
                  sawDone = true;
                }

                // ── Thinking-block filtering ──────────────────────────────
                if (filterThinking && payload !== null) {
                  try {
                    const data = JSON.parse(payload);

                    // ── In-stream error detection (GitHub #106) ──
                    // Some anthropic-compat providers (Z.AI, MiniMax, Kimi) return
                    // HTTP 200 with {"error":{...}} embedded in the SSE payload.
                    // Detect and surface as a proper error event; policy-class
                    // refusals go through the #65 arbitrated dispatch first.
                    if (data.error) {
                      if (
                        (await handleInStreamError(
                          controller,
                          data.error,
                          "in-stream-error-filtered",
                          line
                        )) === "retried"
                      ) {
                        continue readLoop;
                      }
                      return; // surfaced — stop processing further lines
                    }

                    // Track: entering a thinking block
                    if (
                      data.type === "content_block_start" &&
                      data.content_block?.type === "thinking"
                    ) {
                      insideThinkingBlock = true;
                      thinkingBlocksSuppressed++;
                      log(`[AnthropicSSE] Filtering thinking block at index ${data.index}`);
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue; // suppress this line
                    }

                    // Track: exiting a thinking block
                    if (insideThinkingBlock && data.type === "content_block_stop") {
                      insideThinkingBlock = false;
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue; // suppress this line
                    }

                    // Suppress all deltas while inside a thinking block
                    // (thinking_delta, signature_delta)
                    if (insideThinkingBlock) {
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue;
                    }

                    // Renumber whatever survived the thinking filter through the
                    // SAME index-mapping layer the unfiltered path uses. No
                    // `continue` here: frames must fall through to the
                    // usage/text tracking below, which still reads the ORIGINAL
                    // data rather than the rewritten frame.
                    emitIndexed(controller, data, line);
                  } catch {
                    // Unparseable — pass through
                    if (!isClosed) {
                      flushPendingEvent(controller);
                      controller.enqueue(encoder.encode(`${line}\n`));
                      // #2183 (ported) — a data line written outside the
                      // chokepoint opens a frame too.
                      frameOpen = true;
                    }
                  }
                } else {
                  // Non-data lines (event: lines, blank lines) or no filtering
                  if (!filterThinking && payload !== null) {
                    // Parse data lines BEFORE enqueuing to detect in-stream errors
                    try {
                      const data = JSON.parse(payload);

                      // ── In-stream error detection (GitHub #106) ──
                      // Policy-class refusals go through the #65 arbitrated
                      // dispatch first; the generic class keeps its surface.
                      if (data.error) {
                        if (
                          (await handleInStreamError(
                            controller,
                            data.error,
                            "in-stream-error",
                            line
                          )) === "retried"
                        ) {
                          continue readLoop;
                        }
                        return; // surfaced — stop processing further lines
                      }

                      // No error — check index bounds before passing through.
                      emitIndexed(controller, data, line);

                      // Usage/debug tracking, in its OWN try. The outer catch
                      // re-enqueues the raw line, which is right for a data line
                      // that would not parse — but by this point the frame has
                      // already been emitted, rewritten, or deliberately dropped.
                      // Letting a tracking throw reach that catch emits it a
                      // second time: a double frame, or a resurrected orphan
                      // carrying the very index the layer just removed. The
                      // filtered path already isolates its tracking this way.
                      try {
                        if (data.message?.usage) {
                          inputTokens = data.message.usage.input_tokens || inputTokens;
                          outputTokens = data.message.usage.output_tokens || outputTokens;
                          cacheReadTokens =
                            data.message.usage.cache_read_input_tokens || cacheReadTokens;
                          cacheCreationTokens =
                            data.message.usage.cache_creation_input_tokens || cacheCreationTokens;
                        }
                        if (data.usage) {
                          inputTokens = data.usage.input_tokens || inputTokens;
                          outputTokens = data.usage.output_tokens || outputTokens;
                          cacheReadTokens = data.usage.cache_read_input_tokens || cacheReadTokens;
                          cacheCreationTokens =
                            data.usage.cache_creation_input_tokens || cacheCreationTokens;
                        }
                        if (
                          data.type === "content_block_delta" &&
                          data.delta?.type === "text_delta"
                        ) {
                          const txt = data.delta.text || "";
                          textChunks++;
                          log(
                            `[AnthropicSSE] Text chunk: "${txt.substring(0, 30).replace(/\n/g, "\\n")}" (${txt.length} chars)`
                          );
                        }
                        if (
                          data.type === "content_block_start" &&
                          data.content_block?.type === "tool_use"
                        ) {
                          toolUseBlocks++;
                          opts.onToolCallObserved?.(data.content_block.name);
                          log(`[AnthropicSSE] Tool use: ${data.content_block.name}`);
                        }
                        if (data.type === "message_delta" && data.delta?.stop_reason) {
                          stopReason = data.delta.stop_reason;
                        }
                      } catch {
                        // Observation must never change the wire.
                      }
                    } catch {
                      // Unparseable data line — pass through
                      if (!isClosed) {
                        controller.enqueue(encoder.encode(`${line}\n`));
                        // #2183 (ported) — a data line written outside the
                        // chokepoint opens a frame too.
                        frameOpen = true;
                      }
                    }
                  } else {
                    // Non-data line — an `event:` header or the blank separator —
                    // on EITHER path.
                    //
                    // The header is held for exactly one line because its `data:`
                    // line may still be dropped, and a header already on the wire
                    // cannot be recalled. Claude Code rejects a header with no
                    // body outright: `Could not parse message into JSON: From
                    // chunk: [ "event:content_block_start" ]` kills the whole turn.
                    //
                    // This used to be conditional on `filterThinking`, on the
                    // reasoning that only the thinking filter ever dropped a
                    // frame. That stopped being true when the index layer began
                    // dropping orphans, which it does on BOTH paths — and the
                    // unfiltered one is the common case for z.ai, Kimi and qwen,
                    // i.e. exactly the providers whose jumped indices the layer
                    // exists to repair. Measured before this change: an orphaned
                    // delta+stop pair left two bare `event:` lines on the wire.
                    if (line.startsWith("event:")) {
                      // #1578 B — no Anthropic frame on the OpenAI wire: an event
                      // line (older hub, provider quirk) is dropped, with the same
                      // one-frame hold discipline the other drop sites use.
                      if (openAiFraming) {
                        pendingEventLine = null;
                        continue;
                      }
                      pendingEventLine = line;
                    } else if (line.trim() === "" && suppressedFrame) {
                      suppressedFrame = false; // swallow the dropped frame's separator
                    } else if (!isClosed) {
                      // #2183 (ported) — the upstream's own blank separator ends
                      // the event it opened; the proxy's own writes then start
                      // a new one.
                      if (line.trim() === "") frameOpen = false;
                      controller.enqueue(encoder.encode(`${line}\n`));
                    }
                  }
                }

                // ── Usage/debug tracking for filtered path ────────────────
                // We need this even when filtering, but the data was already parsed
                // above in the filterThinking branch. Re-parse for tracking only.
                if (filterThinking && payload !== null) {
                  try {
                    const data = JSON.parse(payload);
                    if (data.message?.usage) {
                      inputTokens = data.message.usage.input_tokens || inputTokens;
                      outputTokens = data.message.usage.output_tokens || outputTokens;
                      cacheReadTokens =
                        data.message.usage.cache_read_input_tokens || cacheReadTokens;
                      cacheCreationTokens =
                        data.message.usage.cache_creation_input_tokens || cacheCreationTokens;
                    }
                    if (data.usage) {
                      inputTokens = data.usage.input_tokens || inputTokens;
                      outputTokens = data.usage.output_tokens || outputTokens;
                      cacheReadTokens = data.usage.cache_read_input_tokens || cacheReadTokens;
                      cacheCreationTokens =
                        data.usage.cache_creation_input_tokens || cacheCreationTokens;
                    }
                    if (data.type === "content_block_delta" && data.delta?.type === "text_delta") {
                      textChunks++;
                    }
                    if (
                      data.type === "content_block_start" &&
                      data.content_block?.type === "tool_use"
                    ) {
                      toolUseBlocks++;
                      opts.onToolCallObserved?.(data.content_block.name);
                      log(`[AnthropicSSE] Tool use: ${data.content_block.name}`);
                    }
                    if (data.type === "message_delta" && data.delta?.stop_reason) {
                      stopReason = data.delta.stop_reason;
                    }
                  } catch {}
                }
              }
            }

            if (cancelled) {
              endCancelled();
              return;
            }

            log(
              `[AnthropicSSE] Stream complete for ${opts.modelName}: ${totalLines} lines, ${textChunks} text chunks, ${toolUseBlocks} tool_use blocks, stop_reason=${stopReason}${filterThinking ? `, filtered ${thinkingBlocksSuppressed} thinking blocks` : ""}`
            );

            reportUsage();

            if (!isClosed) {
              // Claude Code requires message_stop as the terminal event — a
              // body that ended without it gets the synthetic tail (#286 port):
              // full synthetic open only when NOTHING was delivered, otherwise
              // just the terminal pair (a synthetic message_start after a
              // delivered body would be a lie about what the client holds).
              // A stream that delivered nothing also owes the human a readable
              // reason (#286 wording, main's text) — it rides the same notice
              // mechanism as #65's policy refusals, one block before the tail.
              //
              // #1098 — ping frames are forwarded but are not CONTENT (see
              // forwardedNonPingData's declaration): a stream whose only output
              // was pings — the exact shape the first-event watchdog confines —
              // used to skip this trio through the old `!forwardedAnyData` gate
              // and leave the client with an orphan message_delta+message_stop
              // pair and no message_start (#1030 measured: pings forwarded, no
              // start, no error, nothing marked). The label names the
              // confinement ONLY on the watchdog's own expiry signal (see
              // firstEventExpiredMs below — CR: a normal close must never wear
              // it). Both wordings avoid every vocabulary isQuotaExhaustion
              // matches (limit/quota/usage/exhausted): a confinement must never
              // arm a cascade.
              const firstEventExpiredMs = firstEventExpiryMs(response) ?? 0;
              const emptyResponseText =
                firstEventExpiredMs > 0 && forwardedAnyData
                  ? `[Upstream confined — no first useful event within ${firstEventExpiredMs}ms: stream closed, please retry]`
                  : "[Error: The model returned an empty response. This is usually transient — a momentary provider load or rate limit, NOT a context-size problem. Please retry. If it recurs repeatedly on a very large conversation, then try /compact.]";
              finalizeAbandonedStream(
                controller,
                !sawMessageStart && !forwardedNonPingData ? emptyResponseText : undefined,
                forwardedNonPingData
              );
              isClosed = true;
              if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
              }
              controller.close();
            }
            // Capture pipeline (#641 blocker-2 port): normal close. `closed=true`
            // + the upstream-reported stop_reason (or "?" via the marker
            // fallback when none arrived).
            cap.done({ closed: true, stop_reason: stopReason, sawMessageStop, path: "normal" });
          } catch (e) {
            if (cancelled) {
              endCancelled();
              return;
            }
            log(`[AnthropicSSE] Stream error: ${e}`);
            // The upstream socket dropped mid-answer (Z.AI, MiniMax and Kimi all do
            // this under load). Closing the controller here without a terminal event
            // handed Claude Code a stream that stopped but never ended, and the turn
            // hung. Emit the tail first, then close, and still report the tokens so
            // the token file sees a completed turn rather than nothing.
            finalizeAbandonedStream(controller);
            try {
              reportUsage();
            } catch {}
            if (!isClosed) {
              isClosed = true;
              if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
              }
              controller.close();
            }
            // Capture pipeline (#641 blocker-2 port): exception close — the
            // capture records the synthetic tail too (the enqueue override
            // above is still installed when it is emitted).
            cap.note(`stream-exception ${String(e)}`);
            cap.done({
              closed: true,
              stop_reason: "exception",
              path: "catch",
              error: String(e),
            });
          }
        },
        // Downstream went away: cancelEndsUpstreamWork cancels the upstream reader
        // after this and resolves only once the read loop above has settled.
        cancel() {
          cancelled = true;
          isClosed = true;
          if (pingInterval) {
            clearInterval(pingInterval);
            pingInterval = null;
          }
        },
      })
    ),
    {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    }
  );
}
