/**
 * Prepend a one-time failover notice as the FIRST text block of an Anthropic SSE
 * stream, shifting every real content block's `index` by +1.
 *
 * Injected at the HEAD of the first streamed response a session receives under an
 * active budget failover (see fork/failover.ts `consumeStreamNotice`). The
 * substitute model then reads its own prior turn — starting with this notice — on
 * the next turn's history, so it knows it inherited a context built for a
 * different model and resumes its normal working scope. The condensation notice
 * (appendFailoverNoticeToMessage) reinforces this at every /compact.
 *
 * Why index-shift instead of append-at-tail: the notice must lead the message so
 * it is the first thing the model sees when re-reading its prior turn. Anthropic
 * SSE indexes content blocks 0,1,2…; injecting at 0 and rewriting every upstream
 * content_block_start/delta/stop `index` to `index+1` keeps the stream valid —
 * multi-block messages (text + tool_use, thinking + text) are routine.
 *
 * Never-throws (never-hang priority): a malformed stream or parse anomaly degrades
 * to passthrough of the bytes seen so far. A missing notice is a cosmetic loss;
 * a thrown error here would corrupt a working stream for 4 live agents.
 */

import {
  type FailoverRole,
  type ServedStepRecord,
  appendFailoverNoticeToMessage,
  buildFailoverNotice,
  consumeStreamNotice,
  isFailoverActive,
  namedStreamNoticeTextForHeader,
  walkNoticeTextForAnonymous,
} from "../../fork/failover.js";
import { isClientGoneResponse } from "./client-gone.js";
import {
  type NativeSubstitution,
  buildNativeSubstitutionNotice,
  nativeSubstitutionForNotices,
} from "./native-substitute-notice.js";

export function prependNoticeToAnthropicStream(
  source: ReadableStream<Uint8Array>,
  notice: string
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let noticeEmitted = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          // SSE events are separated by a blank line (\n\n). Process only whole
          // events; keep the trailing partial in the buffer for the next chunk.
          let out = "";
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const rawEvent = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            out += transformEvent(rawEvent);
            out += "\n\n";
          }
          if (out) controller.enqueue(encoder.encode(out));
        }
        // Flush any trailing partial event (no closing blank line) verbatim.
        if (buffer) controller.enqueue(encoder.encode(buffer));
        controller.close();
      } catch {
        // Never hang: close cleanly on any error rather than leave the client
        // waiting. The upstream's own finalize still terminates its stream.
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  function transformEvent(rawEvent: string): string {
    try {
      // Locate the `data:` line and parse its JSON payload (if any).
      const lines = rawEvent.split("\n");
      let dataIdx = -1;
      let payload: any = null;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trimStart().startsWith("data:")) {
          const jsonStr = lines[i].slice(lines[i].indexOf("data:") + 5).trim();
          if (jsonStr && jsonStr !== "[DONE]") {
            try {
              payload = JSON.parse(jsonStr);
              dataIdx = i;
            } catch {
              /* not JSON — leave untouched */
            }
          }
        }
      }

      const isContentBlock =
        payload &&
        (payload.type === "content_block_start" ||
          payload.type === "content_block_delta" ||
          payload.type === "content_block_stop");

      // Emit the notice once, immediately BEFORE the first real content block.
      // This places it after message_start and ahead of the model's first block.
      let prefix = "";
      if (isContentBlock && !noticeEmitted) {
        noticeEmitted = true;
        prefix = noticeFrames(notice);
      }

      // Shift the block's index by +1 so the notice can own index 0.
      if (isContentBlock && typeof payload.index === "number" && dataIdx >= 0) {
        lines[dataIdx] = `data: ${JSON.stringify({ ...payload, index: payload.index + 1 })}`;
        return prefix + lines.join("\n");
      }

      return prefix + rawEvent;
    } catch {
      return rawEvent;
    }
  }
}

function noticeFrames(notice: string): string {
  // Three complete SSE events (each terminated by \n\n). The `event:` line equals
  // the `data.type`, matching Anthropic's wire shape so clients that key on the
  // event name dispatch correctly.
  const start = JSON.stringify({
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  const delta = JSON.stringify({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: notice },
  });
  const stop = JSON.stringify({ type: "content_block_stop", index: 0 });
  return (
    `event: content_block_start\ndata: ${start}\n\n` +
    `event: content_block_delta\ndata: ${delta}\n\n` +
    `event: content_block_stop\ndata: ${stop}\n\n`
  );
}

// ─── #229: which ingress carries the notice in content ─────────────────────

/** Response header carrying the notice on the programmatic ingress (#229). */
export const NOTICE_HEADER = "x-claudish-failover-notice";

/**
 * Request header by which ANY client opts into the header channel on ANY route
 * (#1875), with the exact value `header` (trimmed like `x-claudish-no-failover`,
 * #1839). Any other value, or its absence, is inert. A relay copies the inbound
 * headers to the hub, so the choice crosses a sidecar without a relay change.
 */
export const NOTICE_CHANNEL_HEADER = "x-claudish-notice";
export const NOTICE_CHANNEL_MARKER = "header";

/**
 * How a route's consumers receive a failover notice (#229, option A amended;
 * #1875).
 *
 * The notices are written for the Claude Code agent loop: an agent that knows its
 * model changed recalibrates (doctrine 2026-08-23 / #126). A programmatic
 * consumer cannot — for it a notice riding the content IS the answer, measured on
 * 2026-09-23 02:02Z: a sk-agent code-review step whose whole content was the
 * "[claudish] Nominal model restored." notice over an empty model output, so the
 * review "passed" while saying nothing about the code, and an empty-output guard
 * never fired because the content was not empty.
 *
 * The route is the DEFAULT, not the discriminator between consumer classes: the
 * premise that Claude Code is the only client on `/v1/messages` no longer holds
 * (#1875) — roo-state-manager calls `/v1/messages` for its dashboard condensation
 * and stored the walk notice in a shared document (measured 2026-12-22). So
 * `/v1/chat/completions` keeps the header channel by default, `/v1/messages`
 * keeps the in-content block 0 by default for the Claude Code agent loop, and a
 * client on EITHER route asks for the header channel with
 * `x-claudish-notice: header` — an explicit contract of the requester, not a
 * guessed user-agent.
 */
export interface NoticeIngressPolicy {
  /** true: the notice rides the content (block 0 / appended text). */
  inContent: boolean;
}

/**
 * The per-route notice policy, with the requester's opt-in (#1875).
 * Data-driven so the wiring is testable. `noticeChannel` is the raw
 * `x-claudish-notice` request header value, if any; only the exact marker
 * switches the channel.
 */
export function noticePolicyForIngress(
  path: string,
  noticeChannel?: string | null
): NoticeIngressPolicy {
  if ((noticeChannel ?? "").trim() === NOTICE_CHANNEL_MARKER) return { inContent: false };
  return { inContent: path !== "/v1/chat/completions" };
}

/**
 * Header-safe encoding of a notice: base64 of the UTF-8 bytes. Header values are
 * single-line ASCII; the notice is multi-line markdown with non-ASCII punctuation
 * (—, ’). Consumers decode with base64 → UTF-8.
 */
export function noticeToHeaderValue(text: string): string {
  return Buffer.from(text, "utf-8").toString("base64");
}

/** The inverse of noticeToHeaderValue, for consumers and tests. */
export function noticeFromHeaderValue(value: string): string {
  return Buffer.from(value, "base64").toString("utf-8");
}

function responseWithNoticeHeader(response: Response, text: string): Response {
  const headers = new Headers(response.headers);
  headers.set(NOTICE_HEADER, noticeToHeaderValue(text));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Copy NOTICE_HEADER, if present, from the post-notice response onto the
 * response the route actually returns (#229 review, 2026-09-23).
 *
 * The OpenAI ingress translates the Anthropic-shape response AFTER the notice
 * was applied, and every translation rebuilds its headers from scratch —
 * `createOpenAIChatStreamFromAnthropic` starts from a 3-key literal,
 * `c.json()` from nothing. Without this copy the notice is consumed (per-session
 * dedup + recovery-budget side effects fire) and then dropped before any client
 * sees it: a header the route set but never delivered. No-op when `from` carries
 * no notice header.
 */
export function carryNoticeHeader(from: Response, to: Response): Response {
  const value = from.headers.get(NOTICE_HEADER);
  if (!value) return to;
  const headers = new Headers(to.headers);
  headers.set(NOTICE_HEADER, value);
  return new Response(to.body, {
    status: to.status,
    statusText: to.statusText,
    headers,
  });
}

/**
 * #1578 A: the notice for an ANONYMOUS stream on the header-only ingress (#229,
 * `/v1/chat/completions`), for the requests the walk fallback has nothing to say
 * about. A WALL-diverted (or config-armed) anonymous request has no walk record,
 * so before this the header went missing on a stream while the non-streamed
 * branch answered it: the bucket wall DIVERTING this request is as much a model
 * change as a walk, and the header channel needs no session. Same text as that
 * branch.
 *
 * GATED on an ACTIVE diversion or a #1490 machine-nominal stand-in, the way
 * `consumeStreamNotice` gates the named path. `buildFailoverNotice` is not a pure
 * builder: for a RECOVERING role it spends one unit of the recovery budget, which
 * is shared per role|bucket by every session (`RECOVERY_CONDENSATIONS`), and
 * nothing dedups an anonymous stream. Ungated, three anonymous streams deleted
 * the recovery entry and a named session that had not been told yet got null
 * instead of its "back on the nominal" note (coordinator review, measured on
 * 3c4fa630f vs main).
 *
 * The stand-in arm cannot rest on that gate alone: a stand-in writes no wall, so
 * it CAN meet a recovering role (a wall arm clears the role's recovery entries —
 * `armFailover` — which is why the ACTIVE arm never does), and on 37609625c the
 * same three stand-in streams spent the budget again. So the stand-in's text is
 * built with the recovery entries left out AND left untouched: an anonymous
 * stream announces the substitution that serves it, never a recovery.
 *
 * #1588: the same rule for the NON-streamed anonymous response. That branch
 * (`if (!policy.inContent)` below) called `buildFailoverNotice` with no gate at
 * all, so an anonymous `stream: false` response announced the recovery AND spent
 * one unit each — measured on the unmodified branch: five of them deleted the
 * recovery entry and a named session that had not been told yet got null. One
 * builder for both anonymous header channels; a WALK record keeps precedence
 * (#1515: it writes no arm, so neither gate below would open for it).
 */
function anonymousHeaderNoticeText(
  role: FailoverRole,
  nominalBucket: string | undefined,
  served?: ServedStepRecord
): string | null {
  const walk = walkNoticeTextForAnonymous(role, served);
  if (walk) return walk;
  const standIn = served && served.role === role && served.machineNominal ? served : undefined;
  if (!isFailoverActive(role, nominalBucket) && !standIn) return null;
  if (standIn) return buildFailoverNotice(role, nominalBucket, standIn, { skipRecovery: true });
  return buildFailoverNotice(role, nominalBucket, served);
}

/**
 * Inject failover/recovery notices into a successful Anthropic-shape response,
 * per the route's NoticeIngressPolicy.
 *
 * Streaming (`inContent: true`): a one-time-per-session (per resolved depth)
 * notice prepended as block 0, so the substitute/back-to-nominal model reads it
 * from its own prior turn next time. Non-streaming: the condensation notice
 * appended to the collected message (fires every /compact while armed,
 * RECOVERY_CONDENSATIONS times while recovering).
 *
 * `inContent: false` (the OpenAI-compatible ingress, #229; or any route with
 * `x-claudish-notice: header`, #1875): the content is left
 * EXACTLY the model's own — the notice rides the NOTICE_HEADER response header
 * instead, so an empty model output stays visibly empty for a programmatic
 * consumer instead of being masked by the notice-as-answer. On that channel a
 * substitution is announced on EVERY streamed response, named session or not
 * (#1840): the one-notice-per-step dedup above is the in-content banner's rule.
 *
 * Centralized here (not in ComposedHandler) so it also covers NativeHandler
 * responses — the recovery case, where the nominal (Opus) is back, must be
 * announced even though NativeHandler is a thin passthrough. Never throws — a
 * malformed body passes through.
 */
export async function applyFailoverNotices(
  response: Response,
  role: FailoverRole | null,
  sessionKey: string | null,
  wantsStreaming: boolean,
  policy: NoticeIngressPolicy = { inContent: true },
  /** #275: provider bucket of THIS request's nominal — the notice fires only for
   * the diversion the session actually took, never for a sibling bucket's wall. */
  nominalBucket?: string,
  /** #431 CR B1: the step that actually served THIS request (loop-side record).
   * When it matches `role` the notices name IT — the general resolver cannot see
   * request-local skips, so without this a successor-served turn announced the
   * skipped step's name. */
  served?: ServedStepRecord
): Promise<Response> {
  if (!role) return response;
  // #1209 (2/2): the client left — the marked answer is a NON-state. The notice
  // builders have side effects (a recovery condensation is a one-shot budget,
  // `remaining -= 1`); nothing is announced for an answer nobody received.
  if (isClientGoneResponse(response)) return response;
  if (wantsStreaming) {
    // #1515: the header channel is per-response metadata and needs no session
    // — a WALK-served ANONYMOUS request (the OpenAI ingress, whose consumers
    // send no `metadata.user_id`) must still say the model changed, and
    // `consumeStreamNotice` returns null at its no-session skip.
    // #1840: on that channel a substitution is announced on EVERY streamed
    // response, session or not — the per-session, per-step dedup of
    // `announceDepthOnce` bounds the in-content banner alone (there it is the
    // only thing bounding the storm, and the banner keeps its no-session skip),
    // and a header response leaves that mark whole. A recovery stays the one
    // notice keyed on a session: announced to it once, never to an anonymous
    // header (#1578 A, #1588).
    const text = !policy.inContent
      ? sessionKey === null
        ? anonymousHeaderNoticeText(role, nominalBucket, served)
        : namedStreamNoticeTextForHeader(role, sessionKey, nominalBucket, served)
      : consumeStreamNotice(role, sessionKey, nominalBucket, served);
    if (!text) return response;
    if (!policy.inContent) {
      return responseWithNoticeHeader(response, text);
    }
    if (response.body) {
      try {
        const wrapped = prependNoticeToAnthropicStream(
          response.body as ReadableStream<Uint8Array>,
          text
        );
        const headers = new Headers(response.headers);
        return new Response(wrapped as any, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch {
        // Never hang: fall through to the unmodified stream.
      }
    }
    return response;
  }
  if (!policy.inContent) {
    // Same notice text and side effects (recovery-budget decrement) as the
    // content path — only the channel differs. #1515: a walk-served record
    // yields the walk's own text there (no side effect, no dedup — the
    // non-streamed header has never carried one).
    // #1588: that decrement is for a SESSION's notice. Without a session nothing
    // dedups this channel, so an anonymous response takes the streamed rule
    // (anonymousHeaderNoticeText): a recovery is never announced nor spent here;
    // a named session keeps the behaviour above.
    const text =
      sessionKey === null
        ? anonymousHeaderNoticeText(role, nominalBucket, served)
        : buildFailoverNotice(role, nominalBucket, served);
    if (text) return responseWithNoticeHeader(response, text);
    return response;
  }
  try {
    const message = await response.clone().json();
    appendFailoverNoticeToMessage(message, role, nominalBucket, served);
    const headers = new Headers(response.headers);
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(message), { status: response.status, headers });
  } catch {
    return response;
  }
}

/**
 * #1259 C — announce a request the `CLAUDISH_NO_ANTHROPIC` backstop rerouted to
 * a budget model, on the ingress's own channel (`noticePolicyForIngress`):
 * block 0 of the content on `/v1/messages`, the NOTICE_HEADER on
 * `/v1/chat/completions` — or on whichever route asked for it with
 * `x-claudish-notice: header` (#1875).
 *
 * Read off the Context, which the cascade loop writes after the attempt that
 * served (`setNativeSubstitutionForNotices`) — so a response is announced
 * only when a rerouted attempt actually produced it. Separate from
 * `applyFailoverNotices` on purpose: that builder keys on a ROLE, and the ids
 * that reach the backstop usually carry none (`nb-minimax`), where it returns
 * the response untouched before any notice is built.
 *
 * Ordered after `applyFailoverNotices` at both routes, and composes with it:
 * the header channel keeps a failover notice already set and appends this one
 * (one header carries every notice of the response — never an overwrite); the
 * content channel takes this notice as block 0 ahead of any failover notice.
 * An error answer is returned untouched: its own body already says what
 * happened, and a refusal must never be masked (#65). Never throws.
 */
export async function applyNativeSubstitutionNotice(
  response: Response,
  c: object,
  policy: NoticeIngressPolicy = { inContent: true },
  wantsStreaming: boolean
): Promise<Response> {
  const sub: NativeSubstitution | undefined = nativeSubstitutionForNotices(c);
  if (!sub) return response;
  // #1209 (2/2): the client left — the marked answer is a NON-state, nothing
  // is announced for an answer nobody received.
  if (isClientGoneResponse(response) || !response.ok) return response;
  const text = buildNativeSubstitutionNotice(sub);
  if (!policy.inContent) {
    const existing = response.headers.get(NOTICE_HEADER);
    return responseWithNoticeHeader(
      response,
      existing ? `${noticeFromHeaderValue(existing)}\n\n${text}` : text
    );
  }
  if (wantsStreaming) {
    if (!response.body) return response;
    try {
      const wrapped = prependNoticeToAnthropicStream(
        response.body as ReadableStream<Uint8Array>,
        text
      );
      return new Response(wrapped as any, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      });
    } catch {
      // Never hang: fall through to the unmodified response.
      return response;
    }
  }
  try {
    const message: any = await response.clone().json();
    if (!message || typeof message !== "object") return response;
    const own = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : null;
    if (!own) return response;
    message.content = [{ type: "text", text }, ...own];
    const headers = new Headers(response.headers);
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(message), { status: response.status, headers });
  } catch {
    // Never hang: a body that is not a message passes through unannounced.
    return response;
  }
}
