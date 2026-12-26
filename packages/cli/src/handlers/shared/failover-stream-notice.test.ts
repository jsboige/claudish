import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import {
  type ServedStepRecord,
  armFailover,
  buildFailoverNotice,
  initFailover,
  isFailoverActive,
  isRecovering,
  onNominalSuccess,
  resetFailoverForTests,
  resolveFailoverTarget,
  requestServingNoteEnabled,
  buildRequestServingNote,
  buildRequestWalkNote,
  configuredStepNotes,
  stripLeadingStepNoteEcho,
  stripServingNoticesFromRequestBody,
} from "../../fork/failover.js";
import {
  NOTICE_HEADER,
  applyFailoverNotices,
  noticeFromHeaderValue,
  noticePolicyForIngress,
  noticeToHeaderValue,
  prependNoticeToAnthropicStream,
} from "./failover-stream-notice.js";

/**
 * Pin for the SSE event-boundary loop inside prependNoticeToAnthropicStream.
 *
 * The loop was restructured for lint/noAssignInExpressions (assignment moved
 * out of the while condition, same evaluation sequence) — this file pins the
 * behavior it must keep, which nothing else covers: prependNoticeToAnthropicStream
 * has no other test, and relay.test.ts imports only the header constants.
 */
async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

function chunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[i++]));
    },
  });
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

// A minimal text-only Anthropic SSE stream (one text block at index 0) — the
// bytes a response carries when it has no notice to prepend.
const TEXT_STREAM = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", content: [] } })}\n\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
].join("");

/** The notice the wrapper's own tests prepend. */
const NOTICE = "[claudish] You are a budget substitute.";

describe("prependNoticeToAnthropicStream — SSE boundary loop", () => {
  it("reassembles events whose \\n\\n boundary straddles two chunks, shifts indexes, leads with the notice", async () => {
    const evMessageStart = `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { role: "assistant" },
    })}`;
    // First content block: its opening event is split mid-payload across chunks,
    // so the \n\n that terminates it only arrives with the second chunk.
    const evBlockStart = `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`;
    const evBlockDelta = `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    })}`;

    const splitAt = 40; // inside evBlockStart's data line, before its terminator
    const head = `${evMessageStart}\n\n${evBlockStart.slice(0, splitAt)}`;
    const tail = `${evBlockStart.slice(splitAt)}\n\n${evBlockDelta}\n\n`;

    const out = await collect(
      prependNoticeToAnthropicStream(chunkedStream([head, tail]), "NOTICE-TEXT")
    );

    // STRICT parse: every \n\n-delimited segment must be a well-formed event
    // (starts with "event:"). A boundary loop that consumes too few or too many
    // separator bytes leaves stray "\n" prefixes that this catches and the
    // loose contains-checks do not.
    const segments = out.split("\n\n").filter((s) => s !== "");
    for (const seg of segments) {
      expect(seg.startsWith("event: ")).toBe(true);
    }
    // Exact ordered sequence: message_start passes through untouched, the
    // three notice frames land immediately BEFORE the first real content
    // block (not at the very head), and the real block/delta shift to index 1.
    expect(segments.map((s) => s.split("\ndata:")[0])).toEqual([
      "event: message_start",
      "event: content_block_start", // notice frame (index 0)
      "event: content_block_delta", // notice text
      "event: content_block_stop", // notice frame close
      "event: content_block_start", // real block, shifted to index 1
      "event: content_block_delta", // real delta, shifted to index 1
    ]);
    // The notice frames lead, ahead of the first real content block.
    expect(out).toContain('"text":"NOTICE-TEXT"');
    // The first real content_block event is shifted to index 1 (notice owns 0).
    expect(out).toContain('"type":"content_block_start","index":1');
    // The straddled event kept its payload intact across the chunk split.
    expect(out).toContain('"type":"text_delta","text":"hello"');
  });

  it("flushes a trailing partial event (no closing blank line) verbatim", async () => {
    const evBlockDelta = `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "partial" },
    })}`;
    const partial = `event: content_block_stop\ndata: {"type":"content_block_st`;

    const out = await collect(
      prependNoticeToAnthropicStream(
        chunkedStream([`${evBlockDelta}\n\n${partial}`]),
        "NOTICE-TEXT"
      )
    );

    // Same strict segment parse on the whole events only.
    const segments = out.split("\n\n").filter((s) => s !== "");
    for (const seg of segments) {
      expect(seg.startsWith("event: ")).toBe(true);
    }
    // Whole event processed (shifted), partial byte-for-byte at the tail.
    expect(out).toContain('"type":"content_block_delta","index":1');
    expect(out.endsWith(partial)).toBe(true);
  });

  // #1515 review (non-blocking finding 3): the walk newly routes streams
  // through this wrapper, so its failure contract is pinned rather than
  // assumed. A source whose reader THROWS — a stream already broken underneath,
  // since the handlers finalize their own errors upstream of here
  // (`finalizeWithError`) — ends the client's stream: it never hangs and never
  // rejects, and relays only the events delivered before the error. The wrapper
  // synthesizes NO terminal frame of its own (there is no `message_stop` in
  // what follows). That is the measured limit, stated — not a claim that this
  // path satisfies "every terminating path emits message_stop".
  it("a source whose reader throws mid-stream: the wrapper ends the stream (never hangs, never rejects), relays what came before, adds no terminal frame", async () => {
    const enc = new TextEncoder();
    const cut = TEXT_STREAM.indexOf("content_block_delta");
    let pulls = 0;
    const dying = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(enc.encode(TEXT_STREAM.slice(0, cut)));
          return;
        }
        controller.error(new Error("upstream died mid-stream"));
      },
    });
    const out = await collect(prependNoticeToAnthropicStream(dying, NOTICE)); // resolves — the never-hang contract
    expect(out).toContain('"type":"message_start"');
    expect(out).toContain(NOTICE); // the first block's start was seen — the notice led it
    expect(out).not.toContain("Hello"); // nothing after the error
    expect(out).not.toContain('"type":"message_stop"');
  });

  it("a source ALREADY errored: the wrapper resolves with an empty stream — no rejection, no frame", async () => {
    const errored = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("gone before the first read"));
      },
    });
    const out = await collect(prependNoticeToAnthropicStream(errored, NOTICE));
    expect(out).toBe("");
  });
});

/**
 * #229 on v14 (#641 R3c): which ingress carries the notice in content.
 *
 * v14 holds the route gate and the header encoding, and the route's two call
 * sites pass `noticePolicyForIngress(c.req.path)`. What v14 could NOT pin
 * here is the armed half — the positive header pin (M5, in
 * proxy-server-machine-arm-route.test.ts) stays `test.skip` because the
 * cascade is not wired on this branch; that coverage is DEFERRED to the
 * cascade-wiring grain. These two pins hold the pure half of the contract.
 */
describe("#229 — notice policy and header encoding", () => {
  it("the route is the gate: only /v1/chat/completions takes the notice out of the content", () => {
    expect(noticePolicyForIngress("/v1/chat/completions")).toEqual({ inContent: false });
    expect(noticePolicyForIngress("/v1/messages")).toEqual({ inContent: true });
    // Not a prefix or a suffix match: the native ingress keeps the in-content
    // notice its agent loop reads.
    expect(noticePolicyForIngress("/v1/messages/count_tokens").inContent).toBe(true);
    expect(noticePolicyForIngress("/v1/chat/completions/extra").inContent).toBe(true);
  });

  it("a header value is single-line ASCII and round-trips the notice's non-ASCII punctuation", () => {
    const notice = "[claudish] Nominal model restored — l’étape « sonnet » a repris.";
    const value = noticeToHeaderValue(notice);
    expect(value).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(noticeFromHeaderValue(value)).toBe(notice);
  });

  // ── #1875: `x-claudish-notice: header` opts into the header channel on any
  // route. Port of main's f82261b5a to the v15 module (#641 lot B). The route
  // was the discriminator on the premise that Claude Code is the only client on
  // /v1/messages; it is now the DEFAULT, and the requester's explicit header
  // selects the header channel on either ingress.
  afterEach(() => resetFailoverForTests());

  it("#1875 — `x-claudish-notice: header` switches either route to the header channel; any other value is inert", () => {
    expect(noticePolicyForIngress("/v1/messages", "header").inContent).toBe(false);
    expect(noticePolicyForIngress("/v1/messages", " header ").inContent).toBe(false);
    expect(noticePolicyForIngress("/v1/chat/completions", "header").inContent).toBe(false);
    for (const inert of [undefined, null, "", "  ", "1", "HEADER", "headers"]) {
      expect(noticePolicyForIngress("/v1/messages", inert).inContent).toBe(true);
      expect(noticePolicyForIngress("/v1/chat/completions", inert).inContent).toBe(false);
    }
  });

  it("#1875 — /v1/messages with the header, streaming: body byte-identical, notice rides the header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      new Response(streamFrom(TEXT_STREAM), { status: 200 }),
      "sonnet",
      "sess-hdr-stream",
      true,
      noticePolicyForIngress("/v1/messages", "header")
    );
    expect(await out.text()).toBe(TEXT_STREAM);
    const header = out.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
  });

  it("#1875 — /v1/messages with the header, non-streaming: message body byte-identical, notice rides the header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const message = JSON.stringify({
      type: "message",
      role: "assistant",
      model: "deepseek-v4-flash",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "end_turn",
    });
    const out = await applyFailoverNotices(
      new Response(message, { status: 200, headers: { "content-type": "application/json" } }),
      "sonnet",
      "sess-hdr-json",
      false,
      noticePolicyForIngress("/v1/messages", "header")
    );
    expect(await out.text()).toBe(message);
    const header = out.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
  });

  it("#1875 — /v1/messages with the header and an inert value: the in-content banner still fires", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      new Response(streamFrom(TEXT_STREAM), { status: 200 }),
      "sonnet",
      "sess-hdr-inert",
      true,
      noticePolicyForIngress("/v1/messages", "1")
    );
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
    const body = await collect(out.body as ReadableStream<Uint8Array>);
    expect(body).toContain("[claudish]");
  });
});

// ─── #1840: the header channel announces EVERY substituted streamed response ───
//
// Port of main's 3d8814908 to the v15 module (#641 lot B). The defect as this
// line carries it, read in the code at 0770a0967: a /v1/chat/completions request
// WITH a session took `consumeStreamNotice`, whose per-session, per-step dedup
// answers null once the step is marked — so the SECOND streamed response a named
// session got from a substitute carried no `x-claudish-failover-notice`. The
// dedup exists for the in-content banner alone: a second banner would repeat in
// the model's own history, while a response header is per-response metadata,
// read by the client on each answer.
//
// Not on this line, so not pinned here: the machine-nominal stand-in (#1490),
// which main's own pins cover— v15's
// ServedStepRecord does not carry it (forward-port tracked by #1912). The walk
// record (#1515) arrived with lot C and is pinned in its own section below.
describe("#1840 — the header channel carries the notice on EVERY substituted streamed response of a named session", () => {
  const oai = noticePolicyForIngress("/v1/chat/completions");
  const native = noticePolicyForIngress("/v1/messages");
  const OPUS_CASCADE = {
    CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
    CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
    CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;
  const ARMED_REC: ServedStepRecord = {
    role: "opus",
    step: { target: "qwen-token-plan@qwen3.8-max", label: "Qwen 3.8 Max", direction: "degraded" },
    stepIndex: 0,
  };
  const realNow = Date.now;
  afterEach(() => {
    Date.now = realNow;
    resetFailoverForTests();
  });
  const sse = (): Response =>
    new Response(streamFrom(TEXT_STREAM), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  const headerText = (r: Response): string | null => {
    const raw = r.headers.get(NOTICE_HEADER);
    return raw === null ? null : noticeFromHeaderValue(raw);
  };

  /** Armed on a wall at a fixed instant, nothing else. */
  function arm(): void {
    Date.now = () => 1_000_000;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    expect(isFailoverActive("opus")).toBe(true);
  }

  /** Armed on a wall at `t0`, nominal answers 11 min later: the role RECOVERS
   * with the full budget of RECOVERY_CONDENSATIONS (3) notices. */
  function armThenRecover(): void {
    let clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);
  }

  /** Spend the recovery budget through the builder itself and count how many
   * notices it still holds — the only reading of `remaining` a test has. */
  function recoveryNoticesLeft(): number {
    let n = 0;
    for (let i = 0; i < 10; i++) {
      if (buildFailoverNotice("opus")?.includes("back on the nominal Opus")) n++;
      else break;
    }
    return n;
  }

  // ── The acceptance's three pins ──

  it("pin 1: header channel, NAMED session, armed cascade — two streamed responses BOTH carry the header naming the step; the body stays the model's", async () => {
    arm();
    const first = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840",
      true,
      oai,
      undefined,
      ARMED_REC
    );
    const second = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840",
      true,
      oai,
      undefined,
      ARMED_REC
    );
    const firstText = headerText(first);
    const secondText = headerText(second);
    expect(firstText).toContain("You are serving this session as Qwen 3.8 Max");
    // positive control on the second response …
    expect(secondText).toContain("You are serving this session as Qwen 3.8 Max");
    // … then: the same facts, the same text
    expect(secondText).toBe(firstText);
    expect(await second.text()).toBe(TEXT_STREAM); // the header announces; the content is untouched
    // The announcement changes nothing in the failover state.
    expect(isFailoverActive("opus")).toBe(true);
    expect(isRecovering("opus")).toBe(false);
  });

  it("pin 2: /v1/messages, the same sequence — the banner rides block 0 ONCE, never the header", async () => {
    arm();
    const first = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840-native",
      true,
      native,
      undefined,
      ARMED_REC
    );
    const firstBody = await first.text();
    expect(firstBody).toContain("You are serving this session as Qwen 3.8 Max");
    expect(firstBody).not.toBe(TEXT_STREAM);
    expect(first.headers.get(NOTICE_HEADER)).toBeNull();
    // The next turn of the same session, same step: the model's own bytes.
    const second = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840-native",
      true,
      native,
      undefined,
      ARMED_REC
    );
    expect(await second.text()).toBe(TEXT_STREAM);
    expect(second.headers.get(NOTICE_HEADER)).toBeNull();
  });

  it("pin 3: header channel, NAMED session, recovering role — the one per-session note, then nothing; no recovery unit spent", async () => {
    armThenRecover();
    const first = await applyFailoverNotices(sse(), "opus", "sess-1840-rec", true, oai);
    expect(headerText(first)).toContain("back on the nominal Opus");
    await first.text();
    // Every later streamed response of that session: the nominal serves, the
    // session has been told — nothing to say.
    for (let i = 0; i < 5; i++) {
      const r = await applyFailoverNotices(sse(), "opus", "sess-1840-rec", true, oai);
      expect(headerText(r)).toBeNull();
      await r.text();
    }
    // The recovery entry survives …
    expect(isRecovering("opus")).toBe(true);
    // … with its budget WHOLE: three notices, the fourth finds the entry gone.
    expect(recoveryNoticesLeft()).toBe(3);
    expect(isRecovering("opus")).toBe(false);
  });

  // ── What else the predicate covers ──

  it("the recovery note's per-session mark is ONE for both channels: told on the header, the banner stays silent — and the reverse", async () => {
    armThenRecover();
    const viaHeader = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-x1", true, oai)
    );
    expect(viaHeader).toContain("back on the nominal Opus");
    const bannerAfter = await applyFailoverNotices(sse(), "opus", "sess-1840-x1", true, native);
    expect(await bannerAfter.text()).toBe(TEXT_STREAM); // told already
    expect(bannerAfter.headers.get(NOTICE_HEADER)).toBeNull();

    const viaBanner = await applyFailoverNotices(sse(), "opus", "sess-1840-x2", true, native);
    expect(await viaBanner.text()).toContain("back on the nominal Opus");
    const headerAfter = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-x2", true, oai)
    );
    expect(headerAfter).toBeNull();
  });

  // #431 CR B1: the loop's record names the step that actually served — the
  // generic resolver cannot see a request-local skip.
  it("the header names the step that ACTUALLY served (#431 CR B1), on every response", async () => {
    arm();
    // What the loop records when step 0 was skipped for this request: the
    // resolver WITH the skip answers GLM-5.2; without it, it still names Qwen.
    const skipped = resolveFailoverTarget("opus", undefined, new Set([0]));
    expect(skipped.stepIndex).toBe(1);
    const SERVED_GLM: ServedStepRecord = {
      role: "opus",
      step: skipped.step!,
      stepIndex: skipped.stepIndex,
    };
    const first = headerText(
      await applyFailoverNotices(
        sse(),
        "opus",
        "sess-1840-served",
        true,
        oai,
        undefined,
        SERVED_GLM
      )
    );
    const second = headerText(
      await applyFailoverNotices(
        sse(),
        "opus",
        "sess-1840-served",
        true,
        oai,
        undefined,
        SERVED_GLM
      )
    );
    expect(first).toContain("You are serving this session as GLM-5.2");
    expect(first).not.toContain("You are serving this session as Qwen 3.8 Max");
    expect(second).toBe(first);
  });

  // The dedup belongs to the in-content banner alone: a header response must not
  // mark the session, or it would silence the banner the agent loop still needs.
  it("a header-channel response spends none of the banner's dedup: the session's first /v1/messages banner still fires — once", async () => {
    arm();
    for (let i = 0; i < 2; i++) {
      const r = await applyFailoverNotices(
        sse(),
        "opus",
        "sess-1840-mixed",
        true,
        oai,
        undefined,
        ARMED_REC
      );
      expect(headerText(r)).toContain("You are serving this session as Qwen 3.8 Max");
      await r.text();
    }
    const banner = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840-mixed",
      true,
      native,
      undefined,
      ARMED_REC
    );
    const body = await banner.text();
    expect(body).not.toBe(TEXT_STREAM);
    expect(body).toContain("You are serving this session as Qwen 3.8 Max");
    // … once: the next /v1/messages turn of that session is the model's own.
    const again = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840-mixed",
      true,
      native,
      undefined,
      ARMED_REC
    );
    expect(await again.text()).toBe(TEXT_STREAM);
  });

  // The gate: no diversion, no recovery — nothing to announce. A record left by
  // an arm that lifted before the notice ran is not a licence.
  it("nothing armed and nothing recovering: the header channel stays silent, served record or not", async () => {
    Date.now = () => 1_000_000;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    expect(isFailoverActive("opus")).toBe(false);
    const idle = await applyFailoverNotices(sse(), "opus", "sess-1840-idle", true, oai);
    expect(headerText(idle)).toBeNull();
    expect(await idle.text()).toBe(TEXT_STREAM);
    const stale = await applyFailoverNotices(
      sse(),
      "opus",
      "sess-1840-idle",
      true,
      oai,
      undefined,
      ARMED_REC
    );
    expect(headerText(stale)).toBeNull();
    expect(await stale.text()).toBe(TEXT_STREAM);
  });

  it("no session on the header channel: still no streamed notice, armed or not", async () => {
    arm();
    const r = await applyFailoverNotices(sse(), "opus", null, true, oai, undefined, ARMED_REC);
    expect(headerText(r)).toBeNull();
    expect(await r.text()).toBe(TEXT_STREAM);
  });
});

// ─── #1515: a walk-served turn is announced on each ingress ───────────────────
//
// Port of main's c2c3a75bc to the v15 module (#641 lot C). The walk writes no
// arm, so nothing here is "armed": the record alone is the licence. The header
// channel needs no session, but its fallback is keyed on the ABSENCE of one and
// nothing else (review of #1522, non-blocking finding 1).
//
// Main's four tests are here under main's EXACT titles (#1911: the port ledger
// reads a pin by its title). Its second one moved with #1840 on both lines: a
// named session is announced on the header on every response — the per-step
// dedup belongs to the in-content banner alone — and it pins that here too.
// The tests after main's four pin what this line's composition adds (#1875's
// opt-in, the recovery banner, the walk's depth namespace).
describe("#1515 — a walk-served record on each ingress", () => {
  const WALK_REC: ServedStepRecord = {
    role: "sonnet",
    step: { target: "ds@deepseek-flash", label: "deepseek-flash", direction: "degraded" },
    stepIndex: 0,
    walk: { triggerStatus: 529 },
  };
  const oai = noticePolicyForIngress("/v1/chat/completions");
  const native = noticePolicyForIngress("/v1/messages");
  /** #1875: the requester's opt-in, on the native route. */
  const optIn = noticePolicyForIngress("/v1/messages", "header");
  const reset = () =>
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0@x>s1@y", CLAUDISH_FAILOVER_AUTO: "1" });
  const realNow = Date.now;
  afterEach(() => {
    Date.now = realNow;
    resetFailoverForTests();
  });
  /** A streamed response whose body is the model's own bytes. */
  const stream = (): Response =>
    new Response(streamFrom(TEXT_STREAM), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  const headerText = (r: Response): string | null => {
    const raw = r.headers.get(NOTICE_HEADER);
    return raw === null ? null : noticeFromHeaderValue(raw);
  };
  /** Armed on a wall at `t0`, nominal answers 11 min later: the role RECOVERS. */
  function armThenRecover(): void {
    let clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
      CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
      CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
      CLAUDISH_FAILOVER_AUTO: "1",
    } as NodeJS.ProcessEnv);
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);
  }

  it("OpenAI ingress, ANONYMOUS and streamed: the walk header rides the response, the body stays the model's own", async () => {
    reset();
    const out = await applyFailoverNotices(
      stream(),
      "sonnet",
      null,
      true,
      oai,
      undefined,
      WALK_REC
    );
    expect(await out.text()).toBe(TEXT_STREAM);
    const text = headerText(out);
    expect(text).toBeTruthy();
    expect(text).toContain("for this request only");
    expect(text).not.toMatch(/exhaust|continue the work/i);
    // No session ⇒ no dedup: the next anonymous response is announced again.
    const again = await applyFailoverNotices(
      stream(),
      "sonnet",
      null,
      true,
      oai,
      undefined,
      WALK_REC
    );
    expect(headerText(again)).toBe(text);
    expect(await again.text()).toBe(TEXT_STREAM);
    // Nothing was armed by the announcement.
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("OpenAI ingress, NAMED session: the walk header rides EVERY response (#1840)", async () => {
    reset();
    const first = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk",
      true,
      oai,
      undefined,
      WALK_REC
    );
    const second = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk",
      true,
      oai,
      undefined,
      WALK_REC
    );
    const firstText = headerText(first);
    expect(firstText).toContain("for this request only");
    // The per-step dedup is the IN-CONTENT banner's on this line: the second
    // streamed response of the same session, same step, is announced too.
    expect(headerText(second)).toBe(firstText);
    expect(await second.text()).toBe(TEXT_STREAM); // the header announces; the content is untouched
  });

  it("native ingress, ANONYMOUS and streamed: no banner — the no-session skip is unchanged in content", async () => {
    reset();
    const out = await applyFailoverNotices(
      stream(),
      "sonnet",
      null,
      true,
      native,
      undefined,
      WALK_REC
    );
    expect(await out.text()).toBe(TEXT_STREAM);
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
  });

  it("non-streamed on the OpenAI ingress: the header carries the walk text, never the armed condensation form", async () => {
    reset();
    const message = { id: "msg_walk", content: [{ type: "text", text: "answer" }] };
    const out = await applyFailoverNotices(
      new Response(JSON.stringify(message), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      "sonnet",
      null,
      false,
      oai,
      undefined,
      WALK_REC
    );
    expect(await out.json()).toEqual(message); // nothing appended
    const text = noticeFromHeaderValue(out.headers.get(NOTICE_HEADER)!);
    expect(text).toContain("for this request only");
    expect(text).not.toMatch(/exhaust|Failover model active|requests that follow it/i);
  });

  // ── what the composition with #1840 and #1875 adds on this line ──

  it("`x-claudish-notice: header` on /v1/messages (#1875), ANONYMOUS and streamed: the walk rides the opt-in header, never the content", async () => {
    reset();
    const out = await applyFailoverNotices(
      stream(),
      "sonnet",
      null,
      true,
      optIn,
      undefined,
      WALK_REC
    );
    expect(await out.text()).toBe(TEXT_STREAM);
    expect(headerText(out)).toContain("for this request only");
  });

  it("native ingress, NAMED session: the walk banner rides block 0 ONCE — the per-depth dedup belongs to the content", async () => {
    reset();
    const first = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk-native",
      true,
      native,
      undefined,
      WALK_REC
    );
    const firstBody = await first.text();
    expect(firstBody).toContain("for this request only");
    expect(firstBody).not.toBe(TEXT_STREAM);
    expect(first.headers.get(NOTICE_HEADER)).toBeNull();
    // The next turn of the same session, same step: the model's own bytes.
    const second = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk-native",
      true,
      native,
      undefined,
      WALK_REC
    );
    expect(await second.text()).toBe(TEXT_STREAM);
    expect(second.headers.get(NOTICE_HEADER)).toBeNull();
  });

  it("a header-channel response spends none of the walk banner's dedup: the session's first /v1/messages banner still fires — once", async () => {
    reset();
    for (let i = 0; i < 2; i++) {
      const r = await applyFailoverNotices(
        stream(),
        "sonnet",
        "sess-walk-mixed",
        true,
        oai,
        undefined,
        WALK_REC
      );
      expect(headerText(r)).toContain("for this request only");
      await r.text();
    }
    const banner = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk-mixed",
      true,
      native,
      undefined,
      WALK_REC
    );
    const body = await banner.text();
    expect(body).not.toBe(TEXT_STREAM);
    expect(body).toContain("for this request only");
    const again = await applyFailoverNotices(
      stream(),
      "sonnet",
      "sess-walk-mixed",
      true,
      native,
      undefined,
      WALK_REC
    );
    expect(await again.text()).toBe(TEXT_STREAM);
  });

  it("anonymous on the header channel: a RECOVERY has nothing to say, and neither has a record without the walk mark — only a walk does", async () => {
    // The fallback is keyed on the ABSENCE of a session, and on a walk record.
    armThenRecover();
    const recovering = await applyFailoverNotices(stream(), "opus", null, true, oai);
    // A recovery note is keyed on a session — never on an anonymous header.
    expect(headerText(recovering)).toBeNull();
    expect(await recovering.text()).toBe(TEXT_STREAM);
    expect(isRecovering("opus")).toBe(true);

    reset();
    const PLAIN_REC: ServedStepRecord = { role: "sonnet", step: WALK_REC.step, stepIndex: 0 };
    const plain = await applyFailoverNotices(
      stream(),
      "sonnet",
      null,
      true,
      oai,
      undefined,
      PLAIN_REC
    );
    expect(headerText(plain)).toBeNull();
    expect(await plain.text()).toBe(TEXT_STREAM);
  });
});

// ─── #2004 — the request-side serving note is OPT-IN; a bare `_NOTE` echo is cut
// from the assistant history ──────────────────────────────────────────────────

describe("#2004 — the request-side serving note", () => {
  const STEP = {
    target: "ds@deepseek-flash",
    label: "DeepSeek Flash",
    direction: "degraded" as const,
  };
  type TextBlock = { type: string; text: string };
  type EchoBody = { messages: { role: string; content: TextBlock[] }[] };
  type LooseBody = { messages: { role: string; content: string | TextBlock[] }[] };
  type BlocksMsg = { role: string; content: TextBlock[] };
  type StringMsg = { role: string; content: string };

  // Before AND after: the pin measures the function's default, not whatever
  // an earlier file left in the process env — CI runs the whole suite in ONE
  // process, and a bare `process.env.X = "1"` elsewhere travels (26/12).
  const clearNoteSwitch = (): void => {
    Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_REQUEST_NOTE");
    resetFailoverForTests();
  };
  beforeEach(clearNoteSwitch);
  afterEach(clearNoteSwitch);

  test("the default carries no note in `system`: unset is OFF, `1` is the opt-in", () => {
    // The cascade the note would describe — loaded, so the builder can read the
    // steps of the role it is asked about.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
      CLAUDISH_FAILOVER_SONNET_LABEL: "DeepSeek Flash",
    });
    // Unset — the default every seat carries since #2004: no request-side note
    // is built at all (a small model copies it, and each copy is an imitation
    // source — 26/12).
    expect(requestServingNoteEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(buildRequestServingNote("sonnet", STEP, 0)).toBeNull();
    // The walk site (#1515) is under the same gate.
    expect(buildRequestWalkNote("sonnet", STEP, 0, { triggerStatus: 400 })).toBeNull();

    // `1` — the pre-#2004 behaviour, back on demand.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
    expect(requestServingNoteEnabled()).toBe(true);
    const note = buildRequestServingNote("sonnet", STEP, 0);
    expect(note).toContain("You are serving this session as DeepSeek Flash");
    expect(buildRequestWalkNote("sonnet", STEP, 0, { triggerStatus: 400 })).toContain(
      "You are serving this session as DeepSeek Flash"
    );

    // `0` stays the "no note" spelling, and so does any other value.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0";
    expect(requestServingNoteEnabled()).toBe(false);
    expect(buildRequestServingNote("sonnet", STEP, 0)).toBeNull();
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "on";
    expect(requestServingNoteEnabled()).toBe(false);
  });

  test("a bare `_NOTE` echo at the head of an assistant block is stripped; the same note mid-text is not", () => {
    const NOTE = "Extended thinking is disabled on this target.";
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
      CLAUDISH_FAILOVER_SONNET_NOTE: NOTE,
    });
    // The configured notes are known at startup — that is what makes the cut
    // possible without guessing the sentence.
    expect(configuredStepNotes()).toContain(NOTE);

    const body: EchoBody = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: `${NOTE}\n\nHere is the answer.` },
            { type: "text", text: `The answer mentions ${NOTE} in the middle.` },
          ],
        },
      ],
    };
    stripServingNoticesFromRequestBody(body);

    const blocks = body.messages[0].content;
    // The echo at the HEAD is cut, with the whitespace that separated it.
    expect(blocks[0].text).toBe("Here is the answer.");
    // The same sentence in the middle is content, not an echo.
    expect(blocks[1].text).toBe(`The answer mentions ${NOTE} in the middle.`);
  });

  test("a note that is only a PREFIX of a word is not an echo, and the strip never throws", () => {
    // No trailing period on purpose: `…do not` IS a prefix of `…do nothing`,
    // so this note reaches the word-boundary check (a first draft used
    // `Continue.`, which is a prefix of nothing — the pin was green with the
    // check deleted; caught by the #2004 mutation campaign). 32 characters
    // long on purpose as well: it clears the length floor, so the positive
    // control below does reach that check (`Continue`, 8 characters, is under
    // the floor and would cut nothing).
    const NOTE = "Keep the answer short and do not";
    expect(NOTE.length).toBe(32);
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
      CLAUDISH_FAILOVER_SONNET_NOTE: NOTE,
    });
    const body: EchoBody = {
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Keep the answer short and do nothing else." }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: ` ${NOTE}\nthe plan is unchanged.` }],
        },
      ],
    };
    stripServingNoticesFromRequestBody(body);
    // Prefix of a longer word: content, not an echo.
    expect(body.messages[0].content[0].text).toBe("Keep the answer short and do nothing else.");
    // Positive control — the same note followed by a whitespace IS an echo,
    // even behind leading whitespace.
    expect(body.messages[1].content[0].text).toBe("the plan is unchanged.");

    // A body the strip cannot understand forwards as-is — never throws.
    const weird = { messages: [{ role: "assistant", content: 42 }] };
    expect(() => stripServingNoticesFromRequestBody(weird)).not.toThrow();
    expect(weird.messages[0].content).toBe(42);
  });

  test("a note under the length floor cuts nothing — the floor is 24 characters", () => {
    // Literal lengths on purpose: a fixture built from the constant would stay
    // green with the constant changed.
    const TOO_SHORT = "Reasoning is off for it"; // 23
    const AT_FLOOR = "Reasoning is off for you"; // 24
    expect(TOO_SHORT.length).toBe(23);
    expect(AT_FLOOR.length).toBe(24);
    const withNote = (note: string): void => {
      resetFailoverForTests({
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_SONNET_NOTE: note,
      });
    };
    /** A note echo in every shape the strip touches: head of a block, a block
     * that is ONLY the note, and head of a string content. */
    const echoing = (note: string): { messages: [BlocksMsg, StringMsg] } => ({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: `${note}\n\nHere is the answer.` },
            { type: "text", text: note },
          ],
        },
        { role: "assistant", content: ` ${note} — the answer.` },
      ],
    });

    withNote(TOO_SHORT);
    // Still a configured note — the floor bounds the CUT, never the listing.
    expect(configuredStepNotes()).toEqual([TOO_SHORT]);
    const short = echoing(TOO_SHORT);
    stripServingNoticesFromRequestBody(short);
    // An exact head echo of a 23-character note travels, in every shape: a
    // note that short opens real sentences as readily as it opens echoes.
    expect(short.messages[0].content[0].text).toBe(`${TOO_SHORT}\n\nHere is the answer.`);
    expect(short.messages[0].content[1].text).toBe(TOO_SHORT);
    expect(short.messages[1].content).toBe(` ${TOO_SHORT} — the answer.`);

    // Positive control — ONE character more is over the floor and cuts.
    withNote(AT_FLOOR);
    expect(configuredStepNotes()).toEqual([AT_FLOOR]);
    const atFloor = echoing(AT_FLOOR);
    stripServingNoticesFromRequestBody(atFloor);
    expect(atFloor.messages[0].content).toEqual([{ type: "text", text: "Here is the answer." }]);
    expect(atFloor.messages[1].content).toBe("— the answer.");

    // The case the floor exists for: a two-word note at the head of a real
    // sentence is a sentence, not an echo.
    expect(stripLeadingStepNoteEcho("Continue working on it.", ["Continue working"])).toBe(
      "Continue working on it."
    );
  });

  test("a `user` message that quotes a `_NOTE` is never modified", () => {
    const NOTE = "Extended thinking is disabled on this target.";
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
      CLAUDISH_FAILOVER_SONNET_NOTE: NOTE,
    });
    // Every shape the strip knows how to touch, in USER messages: a string
    // that opens with the note, a block that IS the note (a shape the strip
    // drops from an assistant message), a block that opens with it.
    const userMessages: LooseBody["messages"] = [
      { role: "user", content: `${NOTE}\n\nWhat does that mean?` },
      { role: "user", content: [{ type: "text", text: NOTE }] },
      { role: "user", content: [{ type: "text", text: ` ${NOTE}\nExplain this.` }] },
    ];
    const sent = JSON.stringify(userMessages);
    const body = {
      messages: [
        ...userMessages,
        // Positive controls — the same two cuttable shapes in ASSISTANT
        // messages: it is the role that protects the user's text.
        { role: "assistant", content: `${NOTE}\n\nWhat does that mean?` },
        { role: "assistant", content: [{ type: "text", text: ` ${NOTE}\nExplain this.` }] },
      ],
    };
    stripServingNoticesFromRequestBody(body);
    // The user's messages travel byte for byte as the client sent them.
    expect(JSON.stringify(body.messages.slice(0, 3))).toBe(sent);
    expect(body.messages[3].content).toBe("What does that mean?");
    expect(body.messages[4].content).toEqual([{ type: "text", text: "Explain this." }]);
  });

  test("longest first: when one note is the prefix of another, the longer one is what gets cut", () => {
    // 37 and 45 characters — both clear the length floor, so it is the ORDER
    // that decides here, not the floor.
    const SHORT = "Extended thinking is disabled on this";
    const LONG = "Extended thinking is disabled on this target.";
    expect(SHORT.length).toBe(37);
    expect(LONG.length).toBe(45);
    expect(LONG.startsWith(SHORT)).toBe(true);

    // Two steps of one role (positional notes) and two roles, each in both
    // orders: which rule or step is read first must not decide.
    const configs: Record<string, string>[] = [
      {
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash>ds@deepseek-v4",
        CLAUDISH_FAILOVER_SONNET_NOTE: `${SHORT}>${LONG}`,
      },
      {
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash>ds@deepseek-v4",
        CLAUDISH_FAILOVER_SONNET_NOTE: `${LONG}>${SHORT}`,
      },
      {
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_SONNET_NOTE: SHORT,
        CLAUDISH_FAILOVER_HAIKU: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_HAIKU_NOTE: LONG,
      },
      {
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_SONNET_NOTE: LONG,
        CLAUDISH_FAILOVER_HAIKU: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_HAIKU_NOTE: SHORT,
      },
    ];
    for (const config of configs) {
      resetFailoverForTests(config);
      expect(configuredStepNotes()).toEqual([LONG, SHORT]);
      const body = { messages: [{ role: "assistant", content: `  ${LONG}\nHere is the answer.` }] };
      stripServingNoticesFromRequestBody(body);
      // The whole note goes — not `target.\nHere is the answer.`, which is
      // what the shorter note leaves behind when it is read first.
      expect(body.messages[0].content).toBe("Here is the answer.");
    }

    // The cut itself trusts the order it is handed — that is why the listing
    // sorts: the same two notes, shortest first, leave the long one's tail.
    expect(stripLeadingStepNoteEcho(`${LONG}\nHere is the answer.`, [SHORT, LONG])).toBe(
      "target.\nHere is the answer."
    );
    expect(stripLeadingStepNoteEcho(`${LONG}\nHere is the answer.`, [LONG, SHORT])).toBe(
      "Here is the answer."
    );
  });
});
