/**
 * #1259 C — unit pins for the notice of a `CLAUDISH_NO_ANTHROPIC` reroute.
 *
 * The coordinator decision of 02/12 (issue #1259) sets three acceptance
 * conditions for this volet: block 0 on `/v1/messages`, the failover notice
 * header on `/v1/chat/completions`, and a wording `isQuotaExhaustion` never
 * matches. This file pins the three at unit level; the real routes are driven
 * in `proxy-server-native-reroute-notice-route.test.ts`.
 *
 * What is pinned here, and why each block exists:
 * - THE WORDING, literal (a pin written from the constants under test passes
 *   whatever they say). The classifier pin runs the REAL `isQuotaExhaustion`
 *   over the notice at every status it reads a body for. 402 is not in the
 *   sweep: it arms on status alone, and a reroute that was SERVED is never a
 *   402 answer.
 * - THE HANDLER TAG is transparent: the capture's `handler=` field reads
 *   `constructor.name`, and the billing strip, the native pin and the keyless
 *   guard all test `instanceof NativeHandler` — on the tag they must read the
 *   INNER handler. A class with a private field is the detector: a method run
 *   with the Proxy as its receiver throws.
 * - THE CONTEXT RECORD is "what the LATEST attempt substituted".
 * - THE HISTORY STRIP (#747): the notice enters the assistant turn on
 *   `/v1/messages`, so the next request must not carry it back.
 * - `applyNativeSubstitutionNotice`: the two channels, their merge, and the
 *   answers it leaves untouched.
 *
 * Pins are written from literals wherever a wrong value could otherwise pass.
 */

import { describe, expect, test } from "bun:test";
import {
  isQuotaExhaustion,
  stripServingNoticeSegments,
  stripServingNoticesFromRequestBody,
} from "../../fork/failover.js";
import type { ModelHandler } from "../types.js";
import {
  NOTICE_HEADER,
  applyNativeSubstitutionNotice,
  noticeFromHeaderValue,
  noticePolicyForIngress,
} from "./failover-stream-notice.js";
import {
  NATIVE_SUBSTITUTION_NOTICE_HEAD,
  NATIVE_SUBSTITUTION_NOTICE_TAIL,
  buildNativeSubstitutionNotice,
  markNativeSubstitution,
  nativeSubstitutionForNotices,
  nativeSubstitutionOfHandler,
  setNativeSubstitutionForNotices,
  stripNativeSubstitutionNoticeSegments,
} from "./native-substitute-notice.js";

// ---- the wording ------------------------------------------------------------------

/** The measured shape (po-2028, 28/11): a bare id with no provider and no
 * role, answered by the sonnet mapping. */
const SUB = { requested: "nb-minimax", served: "glm-5.3", role: "sonnet" };

/** The whole notice, typed by hand. */
const NOTICE =
  "[claudish] This request was served by glm-5.3 instead of nb-minimax: " +
  "this seat does not reach Anthropic models, so it answers requests for that id with its sonnet nominal (glm-5.3). " +
  "This is a routing fact of this seat, not a budget failover: it says nothing about the requested model elsewhere.";

describe("#1259 C — the notice text", () => {
  test("states which model answered, in place of which, and why — literal wording", () => {
    expect(buildNativeSubstitutionNotice(SUB)).toBe(NOTICE);
    // The two anchors the history strip keys on are its first and last words.
    expect(NOTICE.startsWith("[claudish] This request was served by ")).toBe(true);
    expect(
      NOTICE.endsWith(
        "This is a routing fact of this seat, not a budget failover: it says nothing about the requested model elsewhere."
      )
    ).toBe(true);
    expect(NATIVE_SUBSTITUTION_NOTICE_HEAD).toBe("[claudish] This request was served by ");
    expect(NATIVE_SUBSTITUTION_NOTICE_TAIL).toBe(
      "This is a routing fact of this seat, not a budget failover: it says nothing about the requested model elsewhere."
    );
  });

  test("names the ids it was given, in their order: served first, requested second", () => {
    const text = buildNativeSubstitutionNotice({
      requested: "claude-haiku-5-5",
      served: "zai@glm-5.3",
      role: "sonnet",
    });
    expect(text).toContain("This request was served by zai@glm-5.3 instead of claude-haiku-5-5: ");
    expect(text).toContain("with its sonnet nominal (zai@glm-5.3).");
    expect(text).not.toContain("nb-minimax");
  });

  test("without a role: a local substitute is named, and no role is invented", () => {
    const text = buildNativeSubstitutionNotice({ requested: "nb-minimax", served: "glm-5.3" });
    expect(text).toContain(
      "so it answers requests for that id with a local substitute (glm-5.3). "
    );
    expect(text).not.toContain("nominal");
  });

  test("one line: the history strip anchors on a line-bounded segment", () => {
    expect(buildNativeSubstitutionNotice(SUB).includes("\n")).toBe(false);
  });
});

describe("#1259 C — the wording is never read as a wall (the REAL classifier)", () => {
  const servedIds = ["glm-5.3", "zai@glm-5.3", "bud-ep@fake-bud"];
  const requestedIds = ["nb-minimax", "claude-haiku-5-5", "claude-opus-5-5"];

  test("isQuotaExhaustion is false at 400, 403, 429 and 500, in every body shape", () => {
    for (const served of servedIds) {
      for (const requested of requestedIds) {
        const text = buildNativeSubstitutionNotice({ requested, served, role: "sonnet" });
        // The shapes a body takes when an answer is embedded in an error envelope.
        const bodies = [
          text,
          JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: text } }),
          JSON.stringify({ error: { message: text } }),
          JSON.stringify({ content: [{ type: "text", text }] }),
        ];
        for (const status of [400, 403, 429, 500]) {
          for (const body of bodies) {
            expect(isQuotaExhaustion(status, body)).toBe(false);
          }
        }
      }
    }
  });

  test("control: the classifier is live — a real wall wording arms at the same statuses", () => {
    expect(isQuotaExhaustion(429, "Your weekly usage limit will reset on 2026-12-12.")).toBe(true);
    expect(
      isQuotaExhaustion(403, "You've reached your 5-hour usage limit. Your quota will reset.")
    ).toBe(true);
    expect(isQuotaExhaustion(500, "insufficient_quota")).toBe(true);
    expect(isQuotaExhaustion(400, "Error code: 400 - {'error': {'message': 'usage limit'}}")).toBe(
      true
    );
  });

  test("diagnostic: none of the classifier's words appears in the text", () => {
    const lower = NOTICE.toLowerCase();
    for (const word of [
      "quota",
      "credit",
      "balance",
      "weekly",
      "usage limit",
      "plan limit",
      "exhaust",
      "exceed your account",
      "insufficient",
      "upgrade your plan",
    ]) {
      expect(lower.includes(word)).toBe(false);
    }
  });
});

// ---- the handler tag --------------------------------------------------------------

/** A handler with a PRIVATE field: a method run with a Proxy as its receiver
 * throws a TypeError, so this class detects a tag that is not transparent. It
 * keeps the arguments it was called with, by reference. */
class FakeInner {
  #state = "inner-state";
  seen: { self: unknown; c: unknown; payload: unknown }[] = [];
  constructor(readonly model: string) {}
  async handle(c: unknown, payload: unknown): Promise<Response> {
    this.seen.push({ self: this, c, payload });
    return new Response(JSON.stringify({ who: this.#state, model: this.model }));
  }
  async shutdown(): Promise<void> {
    this.#state = "shut-down";
  }
  get label(): string {
    return `label-of-${this.model}`;
  }
}

const asHandler = (h: object): ModelHandler => h as unknown as ModelHandler;

describe("#1259 C — the handler tag", () => {
  test("the tagged handler carries the substitution; the inner handler carries none", () => {
    const inner = new FakeInner("glm-5.3");
    const tagged = markNativeSubstitution(asHandler(inner), SUB);

    expect(nativeSubstitutionOfHandler(tagged)).toBe(SUB);
    expect(nativeSubstitutionOfHandler(inner)).toBeUndefined();
  });

  test("every untagged value reads undefined", () => {
    expect(nativeSubstitutionOfHandler({ handle: async () => new Response() })).toBeUndefined();
    expect(nativeSubstitutionOfHandler(null)).toBeUndefined();
    expect(nativeSubstitutionOfHandler(undefined)).toBeUndefined();
    expect(nativeSubstitutionOfHandler("NativeHandler")).toBeUndefined();
    expect(nativeSubstitutionOfHandler(42)).toBeUndefined();
  });

  test("transparent: constructor.name and instanceof read the INNER class", () => {
    const inner = new FakeInner("glm-5.3");
    const tagged = markNativeSubstitution(asHandler(inner), SUB);
    // The capture's `handler=` field. A bound constructor is named
    // "bound FakeInner" — measured before `constructor` was left unbound.
    expect(tagged.constructor.name).toBe("FakeInner");
    expect(tagged.constructor).toBe(FakeInner);
    expect(tagged instanceof FakeInner).toBe(true);
    // A getter reads its state off the inner object.
    expect((tagged as unknown as { label: string }).label).toBe("label-of-glm-5.3");
    expect((tagged as unknown as { model: string }).model).toBe("glm-5.3");
  });

  test("methods run with the INNER object as receiver, on the arguments given", async () => {
    const inner = new FakeInner("glm-5.3");
    const tagged = markNativeSubstitution(asHandler(inner), SUB);
    const ctx = { req: {} };
    const payload = { model: "nb-minimax" };

    const first: any = await (await tagged.handle(ctx as never, payload)).json();
    expect(first.who).toBe("inner-state"); // a Proxy receiver throws here
    expect(first.model).toBe("glm-5.3");
    expect(inner.seen[0].self).toBe(inner);
    expect(inner.seen[0].c).toBe(ctx);
    expect(inner.seen[0].payload).toBe(payload);

    await tagged.shutdown();
    const second: any = await (await tagged.handle(ctx as never, payload)).json();
    expect(second.who).toBe("shut-down"); // the inner object's own field was written
  });

  test("two reroutes of one inner handler are two tags, each with its own record", () => {
    const inner = asHandler(new FakeInner("glm-5.3"));
    const first = markNativeSubstitution(inner, SUB);
    const second = markNativeSubstitution(inner, {
      requested: "claude-haiku-5-5",
      served: "glm-5.3",
      role: "sonnet",
    });
    expect(first).not.toBe(second);
    expect(nativeSubstitutionOfHandler(first)).toBe(SUB);
    expect(nativeSubstitutionOfHandler(second)?.requested).toBe("claude-haiku-5-5");
    expect(nativeSubstitutionOfHandler(inner)).toBeUndefined();
  });
});

// ---- the Context record -----------------------------------------------------------

describe("#1259 C — the Context record", () => {
  test("written, read back as the same object, and cleared by undefined", () => {
    const c = {};
    expect(nativeSubstitutionForNotices(c)).toBeUndefined();

    setNativeSubstitutionForNotices(c, SUB);
    expect(nativeSubstitutionForNotices(c)).toBe(SUB);

    // The LATEST write wins: a later attempt that substituted nothing clears.
    setNativeSubstitutionForNotices(c, undefined);
    expect(nativeSubstitutionForNotices(c)).toBeUndefined();
  });

  test("one request's record is never another's", () => {
    const a = {};
    const b = {};
    setNativeSubstitutionForNotices(a, SUB);
    expect(nativeSubstitutionForNotices(b)).toBeUndefined();
    expect(nativeSubstitutionForNotices(a)).toBe(SUB);
  });

  test("never throws on a key that is not an object", () => {
    // The types say `object`; the runtime is defensive for a caller that does
    // not (a lost entry degrades to the pre-#1259 silence, never a crash).
    const anyKey = (v: unknown) => v as object;
    expect(() => setNativeSubstitutionForNotices(anyKey("not-a-context"), SUB)).not.toThrow();
    expect(nativeSubstitutionForNotices(anyKey(42))).toBeUndefined();
    expect(nativeSubstitutionForNotices(anyKey(null))).toBeUndefined();
  });
});

// ---- the history strip (#747) -----------------------------------------------------

describe("#1259 C — the history strip", () => {
  const own = "Hello from the substitute.";

  test("removes the notice and keeps the model's own text on both sides", () => {
    const text = `${NOTICE}\n${own}\nAfter the answer.`;
    expect(stripNativeSubstitutionNoticeSegments(text)).toBe(`\n${own}\nAfter the answer.`);
  });

  test("ids with regular-expression characters are still stripped", () => {
    const odd = buildNativeSubstitutionNotice({
      requested: "a+b (c)?",
      served: "ep@v1.2.3[stable]",
      role: "sonnet",
    });
    const text = `${own} ${odd} ${own}`;
    expect(stripNativeSubstitutionNoticeSegments(text)).toBe(`${own}  ${own}`);
  });

  test("a full-shape match is required: a truncated copy passes through unchanged", () => {
    expect(stripNativeSubstitutionNoticeSegments(`${NOTICE}${own}`)).toBe(own);
    // The `stripServingNoticeSegments` contract: a wrong cut would mangle real
    // content, so a copy missing its close is left where it is.
    const truncated = NOTICE.slice(0, NOTICE.length - 12);
    expect(truncated).not.toBe(NOTICE);
    expect(stripNativeSubstitutionNoticeSegments(`${truncated}${own}`)).toBe(`${truncated}${own}`);
    // A text with no notice at all is returned as it came.
    expect(
      stripNativeSubstitutionNoticeSegments(
        `${own} says nothing about the requested model elsewhere.`
      )
    ).toBe(`${own} says nothing about the requested model elsewhere.`);
  });

  test("`stripServingNoticeSegments` — the entry point the request body goes through — strips it", () => {
    expect(stripServingNoticeSegments(`${NOTICE}${own}`)).toBe(own);
  });

  test("`stripServingNoticesFromRequestBody`: a banner-only block is dropped, the rest of the turn kept", () => {
    const toolUse = { type: "tool_use", id: "t1", name: "get_weather", input: {} };
    const body = {
      messages: [
        { role: "user", content: "say hi" },
        // The shape a client keeps from a streamed answer: block 0 is the notice.
        {
          role: "assistant",
          content: [{ type: "text", text: NOTICE }, { type: "text", text: own }, toolUse],
        },
      ],
    };
    stripServingNoticesFromRequestBody(body);
    expect(body.messages[1].content).toEqual([{ type: "text", text: own }, toolUse]);
  });

  test("`stripServingNoticesFromRequestBody`: a merged text block and a string content are cleaned", () => {
    const merged = {
      messages: [{ role: "assistant", content: [{ type: "text", text: `${NOTICE}${own}` }] }],
    };
    stripServingNoticesFromRequestBody(merged);
    expect(merged.messages[0].content).toEqual([{ type: "text", text: own }]);

    const asString = { messages: [{ role: "assistant", content: `${NOTICE}\n${own}` }] };
    stripServingNoticesFromRequestBody(asString);
    expect(asString.messages[0].content).toBe(`\n${own}`);
  });

  test("`stripServingNoticesFromRequestBody`: a USER turn quoting the notice is not a banner", () => {
    const body = { messages: [{ role: "user", content: [{ type: "text", text: NOTICE }] }] };
    stripServingNoticesFromRequestBody(body);
    expect(body.messages[0].content).toEqual([{ type: "text", text: NOTICE }]);
  });
});

// ---- applyNativeSubstitutionNotice -------------------------------------------------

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

const frame = (event: string, payload: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

/** A text-only Anthropic SSE stream (one text block at index 0). */
const TEXT_STREAM =
  frame("message_start", { type: "message_start", message: { id: "m1", content: [] } }) +
  frame("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  }) +
  frame("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "Hello" },
  }) +
  frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }) +
  frame("message_stop", { type: "message_stop" });

const dataEvents = (sse: string): any[] => {
  const out: any[] = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      out.push(JSON.parse(line.slice(6)));
    } catch {
      /* not JSON */
    }
  }
  return out;
};

const jsonMessage = (content: unknown): Response =>
  new Response(
    JSON.stringify({
      type: "message",
      role: "assistant",
      model: "fake-bud",
      content,
      stop_reason: "end_turn",
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "x-claudish-served-model": "fake-bud" },
    }
  );

const IN_CONTENT = { inContent: true };
const IN_HEADER = { inContent: false };

describe("#1259 C — applyNativeSubstitutionNotice", () => {
  test("no record: the SAME response goes back, on either channel", async () => {
    const c = {};
    const streaming = new Response(streamFrom(TEXT_STREAM), { status: 200 });
    const json = jsonMessage([{ type: "text", text: "Hello" }]);
    expect(await applyNativeSubstitutionNotice(streaming, c, IN_CONTENT, true)).toBe(streaming);
    expect(await applyNativeSubstitutionNotice(json, c, IN_CONTENT, false)).toBe(json);
    expect(await applyNativeSubstitutionNotice(json, c, IN_HEADER, false)).toBe(json);
  });

  test("content channel, streaming: the notice is block 0 and the model's block shifts to 1", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const res = await applyNativeSubstitutionNotice(
      new Response(streamFrom(TEXT_STREAM), {
        status: 200,
        headers: { "x-claudish-served-model": "fake-bud" },
      }),
      c,
      IN_CONTENT,
      true
    );
    const sse = await drain(res.body as ReadableStream<Uint8Array>);
    const events = dataEvents(sse);

    expect(events[0].type).toBe("message_start");
    expect(events[1]).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    expect(events[2]).toEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: NOTICE },
    });
    expect(events[3]).toEqual({ type: "content_block_stop", index: 0 });
    expect(events[4]).toEqual({
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    });
    expect(events[5]).toEqual({
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Hello" },
    });
    expect(events.at(-1)).toEqual({ type: "message_stop" });
    // Once, and the rebuilt response keeps the headers of the one it replaces.
    expect(sse.split("This request was served by").length - 1).toBe(1);
    expect(res.headers.get("x-claudish-served-model")).toBe("fake-bud");
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
  });

  test("content channel, JSON: content[0] is the notice, the rest of the message is kept", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const res = await applyNativeSubstitutionNotice(
      jsonMessage([
        { type: "text", text: "Hello" },
        { type: "tool_use", id: "t1", name: "get_weather", input: {} },
      ]),
      c,
      IN_CONTENT,
      false
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-claudish-served-model")).toBe("fake-bud");
    expect(await res.json()).toEqual({
      type: "message",
      role: "assistant",
      model: "fake-bud",
      content: [
        { type: "text", text: NOTICE },
        { type: "text", text: "Hello" },
        { type: "tool_use", id: "t1", name: "get_weather", input: {} },
      ],
      stop_reason: "end_turn",
    });
  });

  test("content channel, JSON: a string content becomes an array with the notice first", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const res = await applyNativeSubstitutionNotice(jsonMessage("Hello"), c, IN_CONTENT, false);
    expect(((await res.json()) as any).content).toEqual([
      { type: "text", text: NOTICE },
      { type: "text", text: "Hello" },
    ]);
  });

  test("content channel, JSON: an EMPTY content array takes the notice as its only block", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const res = await applyNativeSubstitutionNotice(jsonMessage([]), c, IN_CONTENT, false);
    expect(((await res.json()) as any).content).toEqual([{ type: "text", text: NOTICE }]);
  });

  test("content channel, JSON: a message with no content of either shape passes unannounced", async () => {
    const c = {};
    for (const message of [
      { type: "message", role: "assistant", stop_reason: "end_turn" },
      { type: "message", role: "assistant", content: null },
      { type: "message", role: "assistant", content: 7 },
    ]) {
      setNativeSubstitutionForNotices(c, SUB);
      const noContent = new Response(JSON.stringify(message), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      expect(await applyNativeSubstitutionNotice(noContent, c, IN_CONTENT, false)).toBe(noContent);
    }
  });

  test("content channel, JSON: a body that is not JSON passes unannounced (never throws)", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const odd = new Response("not json", { status: 200 });
    expect(await applyNativeSubstitutionNotice(odd, c, IN_CONTENT, false)).toBe(odd);
  });

  test("header channel: the notice rides NOTICE_HEADER and the body is byte-identical", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const streaming = new Response(streamFrom(TEXT_STREAM), { status: 200 });
    const res = await applyNativeSubstitutionNotice(streaming, c, IN_HEADER, true);
    expect(res).not.toBe(streaming);
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);
    expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(TEXT_STREAM);
  });

  test("header channel: the SAME answer for a JSON body, whatever `wantsStreaming` says", async () => {
    for (const wantsStreaming of [true, false]) {
      const c = {};
      setNativeSubstitutionForNotices(c, SUB);
      const res = await applyNativeSubstitutionNotice(
        jsonMessage([{ type: "text", text: "Hello" }]),
        c,
        IN_HEADER,
        wantsStreaming
      );
      expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);
      // The content is EXACTLY the model's own (#229).
      expect(((await res.json()) as any).content).toEqual([{ type: "text", text: "Hello" }]);
    }
  });

  test("#1875 — /v1/messages with `x-claudish-notice: header`: the substitution notice rides the header, body byte-identical", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const policy = noticePolicyForIngress("/v1/messages", "header");
    expect(policy.inContent).toBe(false);
    const streaming = new Response(streamFrom(TEXT_STREAM), { status: 200 });
    const res = await applyNativeSubstitutionNotice(streaming, c, policy, true);
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(NOTICE);
    expect(await drain(res.body as ReadableStream<Uint8Array>)).toBe(TEXT_STREAM);
    // Without the opt-in the same route still gets the in-content block 0.
    const c2 = {};
    setNativeSubstitutionForNotices(c2, SUB);
    const plain = await applyNativeSubstitutionNotice(
      new Response(streamFrom(TEXT_STREAM), { status: 200 }),
      c2,
      noticePolicyForIngress("/v1/messages"),
      true
    );
    expect(plain.headers.get(NOTICE_HEADER)).toBeNull();
    expect(await drain(plain.body as ReadableStream<Uint8Array>)).toContain(NOTICE);
  });

  test("header channel: a failover notice already set is kept, this one follows it", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const existing =
      "[claudish] You are serving this session as Step Zero (`s0-ep@fake-s0`) — step 1 of 2, for this request only.";
    const withFailover = new Response(streamFrom(TEXT_STREAM), {
      status: 200,
      headers: { [NOTICE_HEADER]: Buffer.from(existing, "utf-8").toString("base64") },
    });
    const res = await applyNativeSubstitutionNotice(withFailover, c, IN_HEADER, true);
    expect(noticeFromHeaderValue(res.headers.get(NOTICE_HEADER)!)).toBe(`${existing}\n\n${NOTICE}`);
  });

  test("an error answer goes back untouched — a refusal is never masked (#65)", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    for (const policy of [IN_CONTENT, IN_HEADER]) {
      const refused = new Response(
        JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
        {
          status: 529,
          headers: { "content-type": "application/json" },
        }
      );
      expect(await applyNativeSubstitutionNotice(refused, c, policy, true)).toBe(refused);
      expect(refused.headers.get(NOTICE_HEADER)).toBeNull();
    }
  });

  test("a client-gone answer is a NON-state (#1209): untouched", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const gone = new Response(JSON.stringify({ type: "message", role: "assistant", content: [] }), {
      status: 200,
      headers: { "content-type": "application/json", "x-claudish-client-gone": "1" },
    });
    expect(await applyNativeSubstitutionNotice(gone, c, IN_CONTENT, false)).toBe(gone);
    expect(await applyNativeSubstitutionNotice(gone, c, IN_HEADER, false)).toBe(gone);
  });

  test("the default policy is the content channel (the native ingress)", async () => {
    const c = {};
    setNativeSubstitutionForNotices(c, SUB);
    const res = await applyNativeSubstitutionNotice(
      jsonMessage([{ type: "text", text: "Hello" }]),
      c,
      undefined,
      false
    );
    expect(res.headers.get(NOTICE_HEADER)).toBeNull();
    expect(((await res.json()) as any).content[0]).toEqual({ type: "text", text: NOTICE });
  });
});
