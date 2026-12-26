import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import {
  prependNoticeToAnthropicStream,
  applyFailoverNotices,
  noticePolicyForIngress,
  noticeToHeaderValue,
  noticeFromHeaderValue,
  NOTICE_HEADER,
} from "./failover-stream-notice.js";
import {
  type ServedStepRecord,
  resetFailoverForTests,
  consumeStreamNotice,
  initFailover,
  armFailover,
  buildFailoverNotice,
  isFailoverActive,
  onNominalSuccess,
  isRecovering,
  requestServingNoteEnabled,
  buildRequestServingNote,
  buildRequestWalkNote,
  configuredStepNotes,
  stripLeadingStepNoteEcho,
  stripServingNoticesFromRequestBody,
} from "../../fork/failover.js";

const NOTICE = "[claudish] You are a budget substitute.";

function streamFrom(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function drain(s: ReadableStream<Uint8Array>): Promise<string> {
  const reader = s.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

// A minimal text-only Anthropic SSE stream (one text block at index 0).
const TEXT_STREAM = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", content: [] } })}\n\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
].join("");

// A text + tool_use stream (two blocks, indices 0 and 1).
const TOOL_STREAM = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m2", content: [] } })}\n\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me check." } })}\n\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "get_weather", input: {} } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' } })}\n\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } })}\n\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
].join("");

describe("prependNoticeToAnthropicStream", () => {
  test("prepends notice at index 0 and shifts the text block to index 1", async () => {
    const out = await drain(prependNoticeToAnthropicStream(streamFrom(TEXT_STREAM), NOTICE));

    // Notice text is present, exactly once.
    expect(out.match(new RegExp(NOTICE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length).toBe(1);

    // The original "Hello" delta now carries index 1, not 0.
    const helloLine = out
      .split("\n")
      .find((l) => l.includes("text_delta") && l.includes("Hello"));
    expect(helloLine).toBeTruthy();
    expect(helloLine!).toContain('"index":1');

    // The notice's own delta carries index 0.
    const noticeDelta = out
      .split("\n")
      .find((l) => l.includes("text_delta") && l.includes(NOTICE));
    expect(noticeDelta).toBeTruthy();
    expect(noticeDelta!).toContain('"index":0');

    // Ordering: notice block appears before the (shifted) original text block.
    expect(out.indexOf(NOTICE)).toBeLessThan(out.indexOf("Hello"));

    // message_stop still terminates the stream.
    expect(out).toContain('"type":"message_stop"');
  });

  test("shifts tool_use stream: text→1, tool_use→2, input_json_delta→2", async () => {
    const out = await drain(prependNoticeToAnthropicStream(streamFrom(TOOL_STREAM), NOTICE));

    // Original text block (now index 1).
    const textDelta = out.split("\n").find((l) => l.includes('"Let me check."'));
    expect(textDelta!).toContain('"index":1');

    // tool_use start shifted to index 2.
    const toolStart = out.split("\n").find((l) => l.includes("tool_use") && l.includes("get_weather"));
    expect(toolStart!).toContain('"index":2');

    // input_json_delta shifted to index 2.
    const jsonDelta = out.split("\n").find((l) => l.includes("input_json_delta"));
    expect(jsonDelta!).toContain('"index":2');

    // stop_reason preserved.
    expect(out).toContain('"stop_reason":"tool_use"');
  });

  test("no content blocks → no notice injected (passthrough)", async () => {
    const onlyMeta = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { content: [] } })}\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
    const out = await drain(prependNoticeToAnthropicStream(streamFrom(onlyMeta), NOTICE));
    expect(out).not.toContain(NOTICE);
    expect(out).toContain('"type":"message_stop"');
  });

  test("notice emitted exactly once even with many blocks", async () => {
    const out = await drain(prependNoticeToAnthropicStream(streamFrom(TOOL_STREAM), NOTICE));
    const occurrences = out.split(NOTICE).length - 1;
    expect(occurrences).toBe(1);
  });

  test("handles a stream delivered byte-by-byte (split mid-frame)", async () => {
    // Feed the TEXT_STREAM one byte at a time to exercise the line buffer.
    const enc = new TextEncoder();
    const bytes = enc.encode(TEXT_STREAM);
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const b of bytes) controller.enqueue(new Uint8Array([b]));
        controller.close();
      },
    });
    const out = await drain(prependNoticeToAnthropicStream(chunked, NOTICE));
    expect(out).toContain(NOTICE);
    expect(out).toContain('"index":1'); // shifted text block
    expect(out).toContain('"index":0'); // notice block
  });

  test("never throws on malformed JSON data line — passthrough", async () => {
    const malformed =
      `event: content_block_start\ndata: {not valid json\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
    // Should not reject; the malformed event is passed through, notice not injected
    // (we couldn't identify it as a content_block via JSON).
    const out = await drain(prependNoticeToAnthropicStream(streamFrom(malformed), NOTICE));
    expect(out).toContain("{not valid json");
    expect(out).toContain('"type":"message_stop"');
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
  test("a source whose reader throws mid-stream: the wrapper ends the stream (never hangs, never rejects), relays what came before, adds no terminal frame", async () => {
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
    const out = await drain(prependNoticeToAnthropicStream(dying, NOTICE)); // resolves — the never-hang contract
    expect(out).toContain('"type":"message_start"');
    expect(out).toContain(NOTICE); // the first block's start was seen — the notice led it
    expect(out).not.toContain("Hello"); // nothing after the error
    expect(out).not.toContain('"type":"message_stop"');
  });

  test("a source ALREADY errored: the wrapper resolves with an empty stream — no rejection, no frame", async () => {
    const errored = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("gone before the first read"));
      },
    });
    const out = await drain(prependNoticeToAnthropicStream(errored, NOTICE));
    expect(out).toBe("");
  });
});

describe("consumeStreamNotice", () => {
  test("armed opus: first call returns the notice, second is a no-op (dedup per session)", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max",
      CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max",
      CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    const sid = "992df400-056a-4a71-b813-3b3f0728425e";
    const first = consumeStreamNotice("opus", sid);
    const second = consumeStreamNotice("opus", sid);
    expect(first).toBeTruthy();
    expect(first).toContain("Qwen 3.8 Max");
    // #126: a degraded notice states CAPABILITY, never risk posture. The
    // original assertion here required the word "conservative" — the very
    // wording #126 retired after a fleet agent reported the notice as a prompt
    // injection (it arrived unexplained in content block 0 telling the agent to
    // adjust its "risk appetite" and undo decisions already made). Asserting
    // the retired vocabulary made this test pull production back toward it.
    expect(first).toContain("Capability note:");
    expect(first).toContain("weaker than the nominal Opus model");
    expect(first).not.toContain("conservative");
    expect(first).not.toContain("risk appetite");
    expect(second).toBeNull();
  });

  test("different sessions each get the notice once", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "qwen@qwen3.8-max",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    expect(consumeStreamNotice("opus", "sess-A")).toBeTruthy();
    expect(consumeStreamNotice("opus", "sess-B")).toBeTruthy();
    expect(consumeStreamNotice("opus", "sess-A")).toBeNull();
  });

  test("null sessionKey → null (can't dedup, so skip rather than spam)", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "qwen@qwen3.8-max",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    expect(consumeStreamNotice("opus", null)).toBeNull();
  });

  test("role not under failover → null", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_OPUS: "qwen@qwen3.8-max",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    expect(consumeStreamNotice("sonnet", "sess-X")).toBeNull();
  });

  test("improved direction does not use the risk-reduction wording", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: "deepseek@deepseek-v4-flash",
      CLAUDISH_FAILOVER_HAIKU_LABEL: "DeepSeek v4 Flash",
      CLAUDISH_FAILOVER_HAIKU_DIRECTION: "improved",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    });
    const n = consumeStreamNotice("haiku", "sess-H");
    expect(n).toBeTruthy();
    // Role-qualified since #126 ("the nominal Haiku model"), which is what broke
    // the old unqualified substring. This positive control is load-bearing: the
    // `not.toContain` below would pass happily on an empty or reshaped notice.
    expect(n).toContain("Capability note:");
    expect(n).toContain("stronger than the nominal Haiku model");
    expect(n).not.toContain("conservative");
    expect(n).not.toContain("risk appetite");
  });

  test("TTL disarm clears the notified set so a re-arm re-notifies", () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_AUTO: "1",
    });
    // Arm reactively (AUTO path), then confirm dedup, then simulate disarm by
    // clearing state and re-arming — the session should be notifiable again.
    // We exercise this through the public surface: auto-arm, consume, disarm via
    // TTL by advancing the clock is covered in failover.test.ts; here we verify
    // that after a reset+re-arm the same session gets a notice again.
    // (resetFailoverForTests clears notifiedSessions — see failover.ts.)
    const sid = "sess-TTL";
    // First arm + consume.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_SONNET_DIRECTION: "lateral",
      CLAUDISH_FAILOVER_AUTO: "1",
    });
    // No public arm by config here; emulate an auto-arm via armFailover by
    // importing it lazily to keep the surface tight.
    const { armFailover } = require("../../fork/failover.js");
    expect(armFailover("sonnet", "test wall")).toBe(true);
    expect(consumeStreamNotice("sonnet", sid)).toBeTruthy();
    expect(consumeStreamNotice("sonnet", sid)).toBeNull();
    // After a full reset (simulating a new episode), the session is notifiable again.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_AUTO: "1",
    });
    expect(armFailover("sonnet", "test wall 2")).toBe(true);
    expect(consumeStreamNotice("sonnet", sid)).toBeTruthy();
  });
});

// ─── #229: which ingress carries the notice in content ────────────────────

function armedResponse(wantsStreaming: boolean, body: string): Response {
  return new Response(streamFrom(body), {
    status: 200,
    headers: { "content-type": wantsStreaming ? "text/event-stream" : "application/json" },
  });
}

describe("#229 — notice ingress policy", () => {
  test("the native ingress carries the notice in content; the OpenAI ingress does not", () => {
    expect(noticePolicyForIngress("/v1/messages").inContent).toBe(true);
    expect(noticePolicyForIngress("/v1/chat/completions").inContent).toBe(false);
  });

  // #1875 — `x-claudish-notice: header` opts into the header channel on any route.
  test("#1875 — `x-claudish-notice: header` switches either route to the header channel; any other value is inert", () => {
    expect(noticePolicyForIngress("/v1/messages", "header").inContent).toBe(false);
    expect(noticePolicyForIngress("/v1/messages", " header ").inContent).toBe(false);
    expect(noticePolicyForIngress("/v1/chat/completions", "header").inContent).toBe(false);
    for (const inert of [undefined, null, "", "  ", "1", "HEADER", "headers"]) {
      expect(noticePolicyForIngress("/v1/messages", inert).inContent).toBe(true);
      expect(noticePolicyForIngress("/v1/chat/completions", inert).inContent).toBe(false);
    }
  });

  test("#1875 — /v1/messages with the header, streaming: body byte-identical, notice rides the header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      armedResponse(true, TEXT_STREAM),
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

  test("#1875 — /v1/messages with the header, non-streaming: message body byte-identical, notice rides the header", async () => {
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

  test("#1875 — /v1/messages with the header and an inert value: the in-content banner still fires", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      armedResponse(true, TEXT_STREAM),
      "sonnet",
      "sess-hdr-inert",
      true,
      noticePolicyForIngress("/v1/messages", "1")
    );
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
    const body = await drain(out.body as ReadableStream<Uint8Array>);
    expect(body).toContain("[claudish]");
  });

  test("header encoding round-trips multi-line UTF-8 (headers are single-line ASCII)", () => {
    const text =
      "---\n\n**[claudish] Nominal model restored.** — l’apostrophe et l’em-dash\n\n- `sonnet` is back";
    expect(noticeFromHeaderValue(noticeToHeaderValue(text))).toBe(text);
    expect(noticeToHeaderValue(text)).not.toMatch(/[\s—’]/); // header-safe
  });

  test("streaming on the OpenAI ingress: body byte-identical, notice rides the header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      armedResponse(true, TEXT_STREAM),
      "sonnet",
      "sess-oai-stream",
      true,
      noticePolicyForIngress("/v1/chat/completions")
    );
    // The content is EXACTLY the model's own — no block-0 prepend, so an empty
    // model output stays visibly empty for the programmatic consumer.
    expect(await out.text()).toBe(TEXT_STREAM);
    const header = out.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
    // #1840: the header is per-response metadata — the SECOND response of the
    // same session, same step, is announced too, with the same facts. (Until
    // #1840 this asserted the opposite: the in-content banner's per-session
    // dedup reached this channel, and the substitute then served silently.)
    const again = await applyFailoverNotices(
      armedResponse(true, TEXT_STREAM),
      "sonnet",
      "sess-oai-stream",
      true,
      noticePolicyForIngress("/v1/chat/completions")
    );
    expect(await again.text()).toBe(TEXT_STREAM);
    expect(noticeFromHeaderValue(again.headers.get(NOTICE_HEADER)!)).toBe(noticeFromHeaderValue(header!));
  });

  // ─── #1515 — a walk-served record on each ingress ──────────────────────────
  // The walk writes no arm, so nothing here is "armed": the record alone is the
  // licence. The header channel needs no session. Its fallback was keyed on the
  // ABSENCE of one (review of #1522, non-blocking finding 1: a named session
  // kept the one-notice-per-step dedup an armed cascade has) until #1840 — a
  // named session is announced on every response as well; the dedup stays with
  // the in-content banner.
  describe("#1515 — a walk-served record on each ingress", () => {
    const WALK_REC = {
      role: "sonnet" as const,
      step: { target: "ds@deepseek-flash", label: "deepseek-flash", direction: "degraded" as const },
      stepIndex: 0,
      walk: { triggerStatus: 529 },
    };
    const oai = noticePolicyForIngress("/v1/chat/completions");
    const native = noticePolicyForIngress("/v1/messages");
    const reset = () => resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0@x>s1@y", CLAUDISH_FAILOVER_AUTO: "1" });

    test("OpenAI ingress, ANONYMOUS and streamed: the walk header rides the response, the body stays the model's own", async () => {
      reset();
      const out = await applyFailoverNotices(armedResponse(true, TEXT_STREAM), "sonnet", null, true, oai, undefined, WALK_REC);
      expect(await out.text()).toBe(TEXT_STREAM);
      const header = out.headers.get(NOTICE_HEADER);
      expect(header).toBeTruthy();
      const text = noticeFromHeaderValue(header!);
      expect(text).toContain("for this request only");
      expect(text).not.toMatch(/exhaust|continue the work/i);
      // No session ⇒ no dedup: the next anonymous response is announced again.
      const again = await applyFailoverNotices(
        armedResponse(true, TEXT_STREAM),
        "sonnet",
        null,
        true,
        oai,
        undefined,
        WALK_REC
      );
      expect(again.headers.get(NOTICE_HEADER)).toBeTruthy();
    });

    test("OpenAI ingress, NAMED session: the walk header rides EVERY response (#1840)", async () => {
      reset();
      const first = await applyFailoverNotices(
        armedResponse(true, TEXT_STREAM),
        "sonnet",
        "sess-walk",
        true,
        oai,
        undefined,
        WALK_REC
      );
      expect(first.headers.get(NOTICE_HEADER)).toBeTruthy();
      const second = await applyFailoverNotices(
        armedResponse(true, TEXT_STREAM),
        "sonnet",
        "sess-walk",
        true,
        oai,
        undefined,
        WALK_REC
      );
      // #1840: `consumeStreamNotice` answers null here — depth already
      // announced — and that mark is the BANNER's bound: the header channel
      // builds the walk's text for this response too. (Until #1840 this
      // asserted `toBeNull()`.)
      expect(await second.text()).toBe(TEXT_STREAM);
      expect(noticeFromHeaderValue(second.headers.get(NOTICE_HEADER)!)).toContain("for this request only");
    });

    test("native ingress, ANONYMOUS and streamed: no banner — the no-session skip is unchanged in content", async () => {
      reset();
      const out = await applyFailoverNotices(
        armedResponse(true, TEXT_STREAM),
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

    test("non-streamed on the OpenAI ingress: the header carries the walk text, never the armed condensation form", async () => {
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
  });

  test("streaming on the native ingress still prepends block 0 and sets no header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const out = await applyFailoverNotices(
      armedResponse(true, TOOL_STREAM),
      "sonnet",
      "sess-cc-stream",
      true,
      noticePolicyForIngress("/v1/messages")
    );
    const body = await out.text();
    expect(body).not.toBe(TOOL_STREAM); // content changed — the notice is in it
    expect(body).toContain("[claudish]");
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
  });

  test("non-streaming on the OpenAI ingress: JSON body untouched, header present", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const message = { id: "msg_1", content: [{ type: "text", text: "answer" }] };
    const out = await applyFailoverNotices(
      new Response(JSON.stringify(message), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      "sonnet",
      null,
      false,
      noticePolicyForIngress("/v1/chat/completions")
    );
    expect(await out.json()).toEqual(message); // nothing appended
    const header = out.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
  });

  test("non-streaming on the native ingress keeps appending to the message, no header", async () => {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    const message = { id: "msg_2", content: [{ type: "text", text: "answer" }] };
    const out = await applyFailoverNotices(
      new Response(JSON.stringify(message), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      "sonnet",
      null,
      false // default policy = inContent (the pre-#229 contract)
    );
    const msg: any = await out.json();
    expect(msg.content.at(-1).text).toContain("answer");
    expect(msg.content.at(-1).text).toContain("[claudish]");
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
  });

  test("no failover role: both ingresses pass through untouched", async () => {
    const out = await applyFailoverNotices(
      armedResponse(true, TEXT_STREAM),
      null,
      "sess-x",
      true,
      noticePolicyForIngress("/v1/messages")
    );
    expect(await out.text()).toBe(TEXT_STREAM);
    expect(out.headers.get(NOTICE_HEADER)).toBeNull();
  });

  test("carryNoticeHeader: copies the header onto a rebuilt response, keeps body+status; no-op without one", async () => {
    const { carryNoticeHeader } = await import("./failover-stream-notice.js");
    // The shape the route produces: `from` is the post-notice response (header
    // set, body already handed to the translator), `to` is the translation's
    // fresh response whose header literal never included the notice.
    const from = new Response("irrelevant", {
      headers: { [NOTICE_HEADER]: noticeToHeaderValue("notice text") },
    });
    await from.text(); // body consumed — only headers may be read now
    const to = new Response("translated body", {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
    const carried = carryNoticeHeader(from, to);
    expect(carried.headers.get(NOTICE_HEADER)).toBe(noticeToHeaderValue("notice text"));
    expect(await carried.text()).toBe("translated body");
    expect(carried.status).toBe(200);

    // No notice on `from` → `to` returned as is (identity when possible).
    const bare = new Response("plain");
    expect(carryNoticeHeader(new Response("src"), bare)).toBe(bare);
  });
});

resetFailoverForTests();

// ─── #1578 A review: the anonymous streamed fallback must not spend a shared budget ───
//
// Regression test from the coordinator's probe (08/12, measured on the PR head
// against main): `buildFailoverNotice` decrements the RECOVERY budget for a
// recovering role, and that budget is shared per role|bucket by every session
// (RECOVERY_CONDENSATIONS = 3). An anonymous stream has no session, so nothing
// dedups it: three of them deleted the recovery entry, and a named session that
// had not been told yet received null instead of its "back on the nominal" note.
// The fallback is therefore gated on an ACTIVE diversion, like the named path.
describe("#1578 A — anonymous OpenAI-ingress streams leave a recovery intact", () => {
  const OPUS_CASCADE = {
    CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
    CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
    CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;
  const realNow = Date.now;
  afterEach(() => {
    Date.now = realNow;
    resetFailoverForTests();
  });
  const sse = (): Response =>
    new Response('data: {"x":1}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });

  test("three anonymous streams during a recovery neither spend the budget nor starve a named session", async () => {
    let clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);

    for (let i = 0; i < 3; i++) {
      const r = await applyFailoverNotices(sse(), "opus", null, true, { inContent: false });
      await r.text();
    }

    // The recovery entry survives …
    expect(isRecovering("opus")).toBe(true);
    // … so a Claude Code session that has not been told yet still gets its note.
    expect(consumeStreamNotice("opus", "sess-A")).toContain("back on the nominal Opus");
  });

  test("the gate stays open where it must: an ACTIVE diversion is still announced on an anonymous stream", async () => {
    const clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    expect(isFailoverActive("opus")).toBe(true);

    const r = await applyFailoverNotices(sse(), "opus", null, true, { inContent: false });
    const header = r.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    expect(noticeFromHeaderValue(header!)).toContain("[claudish]");
    await r.text();
  });

  // #1490: the FLEET nominal standing in for a machine's own nominal
  // (`CLAUDISH_MACHINE_NOMINAL`) that cannot serve. The loop hands the notice a
  // -1 record carrying `machineNominal`. Live on the hub: Terra is po-2025's
  // machine nominal for sonnet.
  const STAND_IN: ServedStepRecord = {
    role: "opus",
    step: { target: "gpt-6-astra", label: "Astra", direction: "lateral" },
    stepIndex: -1,
    machineNominal: { target: "gc@glm-5.2", label: "GLM-5.2" },
  };

  // Coordinator re-review (mutant M3): dropping the stand-in arm of the gate
  // brought main's silence back for this case, with the whole suite green.
  test("a machine-nominal stand-in is announced on an anonymous stream — no diversion, no recovery", async () => {
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    expect(isFailoverActive("opus")).toBe(false);
    expect(isRecovering("opus")).toBe(false);

    const r = await applyFailoverNotices(sse(), "opus", null, true, { inContent: false }, undefined, STAND_IN);

    const header = r.headers.get(NOTICE_HEADER);
    expect(header).toBeTruthy();
    const text = noticeFromHeaderValue(header!);
    expect(text).toContain("**Astra** (`gpt-6-astra`)");
    expect(text).toContain("the fleet `opus` nominal");
    expect(text).toContain("this machine's own nominal GLM-5.2 is temporarily exhausted");
    const body = await r.text();
    expect(body).not.toContain("[claudish]");
    expect(body).toContain("[DONE]");
    // The header announces; it changes nothing.
    expect(isFailoverActive("opus")).toBe(false);
    expect(isRecovering("opus")).toBe(false);
  });

  // A stand-in writes no wall, so it can meet a RECOVERING role — where
  // `buildFailoverNotice` spends the shared recovery budget on every call, and
  // an anonymous stream has no dedup. Same three-stream probe as the recovery
  // test above, with a stand-in record on each stream.
  test("a stand-in announcement during a recovery spends none of the shared budget", async () => {
    let clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);

    for (let i = 0; i < 3; i++) {
      const r = await applyFailoverNotices(sse(), "opus", null, true, { inContent: false }, undefined, STAND_IN);
      const text = noticeFromHeaderValue(r.headers.get(NOTICE_HEADER)!);
      // The substitution is announced, the recovery is not: this is a stream's
      // header, not the per-session "back on the nominal" note.
      expect(text).toContain("**Astra**");
      expect(text).not.toContain("back on the nominal");
      await r.text();
    }

    expect(isRecovering("opus")).toBe(true);
    expect(consumeStreamNotice("opus", "sess-A")).toContain("back on the nominal Opus");
  });
});

// ─── #1588: the anonymous NON-streamed header spends no shared budget either ───
//
// #1579 gated the anonymous STREAMED header (the block above). The non-streamed
// branch of the same ingress — `if (!policy.inContent)` after the streaming one —
// kept calling `buildFailoverNotice` with no gate at all, so an anonymous
// `stream: false` response spent one unit of the shared recovery budget each:
// same leak, other branch. Read in the code by the #1579 review, not measured on
// the wire; reproduced here on the unmodified branch before the fix.
describe("#1588 — anonymous OpenAI-ingress NON-streamed responses leave a recovery intact", () => {
  const OPUS_CASCADE = {
    CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
    CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
    CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;
  const STAND_IN: ServedStepRecord = {
    role: "opus",
    step: { target: "gpt-6-astra", label: "Astra", direction: "lateral" },
    stepIndex: -1,
    machineNominal: { target: "gc@glm-5.2", label: "GLM-5.2" },
  };
  const MESSAGE = { id: "msg_ns", content: [{ type: "text", text: "answer" }] };
  const realNow = Date.now;
  afterEach(() => {
    Date.now = realNow;
    resetFailoverForTests();
  });
  const json = (): Response =>
    new Response(JSON.stringify(MESSAGE), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const oai = { inContent: false };

  /** Armed on a wall at `t0`, nominal answers 11 min later: the role RECOVERS
   * (wall TTL elapsed + a nominal success) with the full budget of
   * RECOVERY_CONDENSATIONS (3) notices. */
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

  test("N anonymous non-streamed responses during a recovery neither spend the budget nor starve a named session", async () => {
    armThenRecover();

    for (let i = 0; i < 5; i++) {
      const r = await applyFailoverNotices(json(), "opus", null, false, oai);
      // Nothing is substituted for this response — the nominal is back and it
      // serves — so the header channel has nothing to announce.
      expect(r.headers.get(NOTICE_HEADER)).toBeNull();
      expect(await r.json()).toEqual(MESSAGE);
    }

    // The recovery entry survives …
    expect(isRecovering("opus")).toBe(true);
    // … with its budget WHOLE: three notices, the fourth finds the entry gone.
    expect(recoveryNoticesLeft()).toBe(3);
    expect(isRecovering("opus")).toBe(false);
  });

  test("a named session that has not been told yet still gets its recovery note after N anonymous non-streamed responses", async () => {
    armThenRecover();
    for (let i = 0; i < 5; i++) {
      await (await applyFailoverNotices(json(), "opus", null, false, oai)).text();
    }
    expect(consumeStreamNotice("opus", "sess-A")).toContain("back on the nominal Opus");
  });

  test("a stand-in-served non-streamed response leaves the recovery entries untouched while its header still names the substitution", async () => {
    armThenRecover();

    for (let i = 0; i < 5; i++) {
      const r = await applyFailoverNotices(json(), "opus", null, false, oai, undefined, STAND_IN);
      const text = noticeFromHeaderValue(r.headers.get(NOTICE_HEADER)!);
      expect(text).toContain("**Astra** (`gpt-6-astra`)");
      expect(text).toContain("the fleet `opus` nominal");
      expect(text).not.toContain("back on the nominal");
      expect(await r.json()).toEqual(MESSAGE);
    }

    expect(isRecovering("opus")).toBe(true);
    expect(recoveryNoticesLeft()).toBe(3);
  });

  // ── The gate must not close what it does not own ──

  test("a NAMED session on the non-streamed header keeps today's recovery note", async () => {
    armThenRecover();
    const r = await applyFailoverNotices(json(), "opus", "sess-N", false, oai);
    const text = noticeFromHeaderValue(r.headers.get(NOTICE_HEADER)!);
    expect(text).toContain("back on the nominal Opus");
    expect(await r.json()).toEqual(MESSAGE);
    // One unit for the named response, as before.
    expect(recoveryNoticesLeft()).toBe(2);
  });

  test("an ACTIVE diversion is still announced to an anonymous non-streamed consumer", async () => {
    const clock = 1_000_000;
    Date.now = () => clock;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    expect(isFailoverActive("opus")).toBe(true);

    const r = await applyFailoverNotices(json(), "opus", null, false, oai);
    const text = noticeFromHeaderValue(r.headers.get(NOTICE_HEADER)!);
    expect(text).toContain("Failover model active");
    expect(await r.json()).toEqual(MESSAGE);
    // An arm spends nothing: there is no recovery entry to debit.
    expect(isRecovering("opus")).toBe(false);
  });
});

// ─── #1840: the header channel announces EVERY substituted streamed response ───
//
// Field report (EPITA judge, 21/12 00:01:21Z): a walked STREAMED answer on
// /v1/chat/completions arrived with no notice header — the served model was named
// in the body only. Read in the code at `c7c373ad6`: a request WITH a session took
// `consumeStreamNotice`, whose per-session, per-step dedup (`announceDepthOnce`)
// answers null once `walk:<step>` is marked for that session, and the anonymous
// fallback (#1515) runs only WITHOUT a session. So the second walked response of
// a named session carried no header. Whether the reported call was a dedup hit is
// supposed, not reproduced; the code path is certain, and is reproduced here on
// the unmodified branch before the fix.
//
// The dedup exists to bound the in-content banner storm (#1515). A response
// header is per-response metadata — a strict client reads it per answer — so it
// rides EVERY substituted streamed response, named session or not.
describe("#1840 — the header channel carries the notice on every substituted streamed response, named session or not", () => {
  const oai = noticePolicyForIngress("/v1/chat/completions");
  const native = noticePolicyForIngress("/v1/messages");
  const WALK_REC: ServedStepRecord = {
    role: "sonnet",
    step: { target: "ds@deepseek-flash", label: "deepseek-flash", direction: "degraded" },
    stepIndex: 0,
    walk: { triggerStatus: 529 },
  };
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
  const resetWalk = () =>
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0@x>s1@y", CLAUDISH_FAILOVER_AUTO: "1" });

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

  test("pin 1: header channel, NAMED session, two streamed walked responses → BOTH carry the header; the body stays the model's", async () => {
    resetWalk();
    const first = await applyFailoverNotices(sse(), "sonnet", "sess-1840", true, oai, undefined, WALK_REC);
    const second = await applyFailoverNotices(sse(), "sonnet", "sess-1840", true, oai, undefined, WALK_REC);
    const firstText = headerText(first);
    const secondText = headerText(second);
    expect(firstText).toContain("deepseek-flash");
    expect(firstText).toContain("for this request only");
    expect(secondText).toContain("for this request only"); // positive control …
    expect(secondText).toBe(firstText); // … then: the same facts, the same text
    expect(await second.text()).toBe(TEXT_STREAM); // the header announces; the content is untouched
    // The announcement changes nothing in the failover state (#299 B).
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  test("pin 2: /v1/messages, the same sequence → the banner rides block 0 ONCE, and never the header", async () => {
    resetWalk();
    const first = await applyFailoverNotices(
      sse(),
      "sonnet",
      "sess-1840-native",
      true,
      native,
      undefined,
      WALK_REC
    );
    const firstBody = await first.text();
    expect(firstBody).toContain("for this request only");
    expect(first.headers.get(NOTICE_HEADER)).toBeNull();
    // The next walked turn of the same session, same step: the model's own bytes.
    const second = await applyFailoverNotices(
      sse(),
      "sonnet",
      "sess-1840-native",
      true,
      native,
      undefined,
      WALK_REC
    );
    expect(await second.text()).toBe(TEXT_STREAM);
    expect(second.headers.get(NOTICE_HEADER)).toBeNull();
  });

  test("pin 3: header channel, NAMED session, recovering role → the one per-session note, and NO recovery unit spent", async () => {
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

  test("an ARMED cascade, NAMED session: two streamed responses → BOTH carry the header naming the step", async () => {
    Date.now = () => 1_000_000;
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    armFailover("opus", "weekly wall");
    expect(isFailoverActive("opus")).toBe(true);
    const first = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-armed", true, oai, undefined, ARMED_REC)
    );
    const second = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-armed", true, oai, undefined, ARMED_REC)
    );
    expect(first).toContain("Qwen 3.8 Max");
    expect(second).toBe(first);
  });

  // The gate's other arm: a #1490 machine-nominal stand-in with nothing armed.
  test("a machine-nominal stand-in, NAMED session: two streamed responses → BOTH carry the header naming the stand-in", async () => {
    resetFailoverForTests();
    initFailover(OPUS_CASCADE);
    const STAND_IN: ServedStepRecord = {
      role: "opus",
      step: { target: "gpt-6-astra", label: "Astra", direction: "lateral" },
      stepIndex: -1,
      machineNominal: { target: "gc@glm-5.2", label: "GLM-5.2" },
    };
    expect(isFailoverActive("opus")).toBe(false);
    const first = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-standin", true, oai, undefined, STAND_IN)
    );
    const second = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-standin", true, oai, undefined, STAND_IN)
    );
    expect(first).toContain("Astra");
    expect(first).toContain("this machine's own nominal GLM-5.2");
    expect(second).toBe(first);
    // Still no diversion and no recovery: the announcement changes nothing.
    expect(isFailoverActive("opus")).toBe(false);
    expect(isRecovering("opus")).toBe(false);
  });

  // Recovering role + a substitution serving THIS turn: the recovery note keeps
  // its first-response place and its once-per-session mark; the later responses
  // — the stand-in still serving — are substituted responses and are announced
  // on each, with no unit of the recovery budget spent.
  test("recovering role with a stand-in serving, NAMED session: recovery note once, then the stand-in on EVERY response, budget whole", async () => {
    armThenRecover();
    const RECOVERED_REC: ServedStepRecord = {
      role: "opus",
      step: { target: "gpt-6-astra", label: "Astra", direction: "lateral" },
      stepIndex: -1,
      machineNominal: { target: "gc@glm-5.2", label: "GLM-5.2" },
    };
    const first = headerText(
      await applyFailoverNotices(sse(), "opus", "sess-1840-rec2", true, oai, undefined, RECOVERED_REC)
    );
    expect(first).toContain("back on the nominal Opus");
    for (let i = 0; i < 3; i++) {
      const r = await applyFailoverNotices(sse(), "opus", "sess-1840-rec2", true, oai, undefined, RECOVERED_REC);
      expect(headerText(r)).toContain("Astra");
      await r.text();
    }
    expect(isRecovering("opus")).toBe(true);
    expect(recoveryNoticesLeft()).toBe(3);
  });

  // The dedup belongs to the in-content banner alone: a header response must not
  // mark the session, or it would silence the banner the agent loop still needs.
  test("a header-channel response spends none of the banner's dedup: the session's first /v1/messages banner still fires", async () => {
    resetWalk();
    for (let i = 0; i < 2; i++) {
      const r = await applyFailoverNotices(sse(), "sonnet", "sess-1840-mixed", true, oai, undefined, WALK_REC);
      expect(headerText(r)).toContain("for this request only");
      await r.text();
    }
    const banner = await applyFailoverNotices(
      sse(),
      "sonnet",
      "sess-1840-mixed",
      true,
      native,
      undefined,
      WALK_REC
    );
    const body = await banner.text();
    expect(body).not.toBe(TEXT_STREAM);
    expect(body).toContain("for this request only");
    // … once: the next /v1/messages turn of that session is the model's own.
    const again = await applyFailoverNotices(
      sse(),
      "sonnet",
      "sess-1840-mixed",
      true,
      native,
      undefined,
      WALK_REC
    );
    expect(await again.text()).toBe(TEXT_STREAM);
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
