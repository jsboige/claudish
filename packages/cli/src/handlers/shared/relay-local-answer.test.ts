/**
 * #1963 (B) — the closed vocabulary of a relay seat's local answer, by unit:
 * the mode table #1405 and #1963 share, the per-request mark, and the label.
 */
import { describe, expect, test } from "bun:test";
import {
  RELAY_LOCAL_HEADER,
  isRelayLocalAnswer,
  labelRelayLocalError,
  markRelayLocalAnswer,
  relayLocalAnswerMode,
  relayLocalMode,
  relayLocalWhy,
} from "./relay-local-answer.js";

describe("#1963 relay-local-answer — the mode is one table", () => {
  test("the three modes, in the order #1405 named them", () => {
    // loop-back wins over alive: the relay being alive is exactly what the
    // request's own hop list overrode (#279 — no forward is attempted).
    expect(relayLocalMode({ alive: true }, true)).toBe("loop-back");
    expect(relayLocalMode({ alive: false }, true)).toBe("loop-back");
    expect(relayLocalMode({ alive: true }, false)).toBe("forward-fell-through");
    expect(relayLocalMode({ alive: false }, false)).toBe("autonomous");
    // No relay at all is never a local answer; the function answers the
    // AUTONOMOUS shape rather than inventing a fourth name.
    expect(relayLocalMode(undefined, false)).toBe("autonomous");
  });

  test("the #1405 sentences are kept verbatim — the existing refusal pins read them", () => {
    expect(relayLocalWhy("loop-back")).toBe(
      "the request looped back through this seat's own relay"
    );
    expect(relayLocalWhy("forward-fell-through")).toBe("the forward to the hub fell through");
    expect(relayLocalWhy("autonomous")).toBe(
      "the relay is AUTONOMOUS and its upstream looks unreachable"
    );
  });

  test("each mode has its own sentence (no two labels say the same thing)", () => {
    const why = new Set([
      relayLocalWhy("loop-back"),
      relayLocalWhy("forward-fell-through"),
      relayLocalWhy("autonomous"),
    ]);
    expect(why.size).toBe(3);
  });

  test("the header name is the documented one", () => {
    expect(RELAY_LOCAL_HEADER).toBe("x-claudish-relay-local");
  });
});

describe("#1963 relay-local-answer — the per-request mark carries the routing-time mode", () => {
  test("an unmarked context is not a local answer; a marked one names its mode", () => {
    const c = {};
    expect(isRelayLocalAnswer(c)).toBe(false);
    expect(relayLocalAnswerMode(c)).toBeNull();
    markRelayLocalAnswer(c, "autonomous");
    expect(isRelayLocalAnswer(c)).toBe(true);
    expect(relayLocalAnswerMode(c)).toBe("autonomous");
    // Idempotent on the FIRST decision: a re-mark cannot relabel a request that
    // was already routed (a late read of the relay state would be exactly that).
    markRelayLocalAnswer(c, "forward-fell-through");
    expect(relayLocalAnswerMode(c)).toBe("autonomous");
    // Per context: another request's context is untouched.
    expect(isRelayLocalAnswer({})).toBe(false);
    expect(relayLocalAnswerMode({})).toBeNull();
  });

  test("each mode is carried as given — the table is the route's, not the marker's", () => {
    for (const mode of ["autonomous", "forward-fell-through", "loop-back"] as const) {
      const c = {};
      markRelayLocalAnswer(c, mode);
      expect(relayLocalAnswerMode(c)).toBe(mode);
    }
  });

  test("a best-effort mark never throws on a context that cannot be a WeakMap key", () => {
    // The primitive-arm of the catch: the mark degrades to "unlabelled".
    expect(() => markRelayLocalAnswer(null as unknown as object, "autonomous")).not.toThrow();
    expect(relayLocalAnswerMode(null as unknown as object)).toBeNull();
    expect(isRelayLocalAnswer(null as unknown as object)).toBe(false);
  });
});

describe("#1963 relay-local-answer — labelRelayLocalError", () => {
  const json = (status: number, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error: { message: "x" } }), {
      status,
      statusText: `S${status}`,
      headers: { "content-type": "application/json", ...extra },
    });

  test("no mode — a plain seat — returns the response ITSELF: no rebuild", () => {
    const res = json(401);
    expect(labelRelayLocalError(res, null)).toBe(res);
    expect(labelRelayLocalError(res, undefined)).toBe(res);
  });

  test("a status below 400 is never labelled AND never rebuilt — the healthy stream path is not touched", () => {
    for (const status of [200, 201, 204, 302, 399]) {
      const res = new Response(status === 204 ? null : "ok", { status });
      const out = labelRelayLocalError(res, "autonomous");
      expect(out).toBe(res);
      expect(out.headers.get(RELAY_LOCAL_HEADER)).toBeNull();
    }
  });

  test("an error answer is rebuilt with the label, the same status, statusText, body and headers", async () => {
    const res = json(503, { "retry-after": "30", "x-other": "kept" });
    const out = labelRelayLocalError(res, "autonomous");

    expect(out).not.toBe(res);
    expect(out.status).toBe(503);
    expect(out.statusText).toBe("S503");
    expect(out.headers.get(RELAY_LOCAL_HEADER)).toBe("autonomous");
    expect(out.headers.get("retry-after")).toBe("30");
    expect(out.headers.get("x-other")).toBe("kept");
    expect(out.headers.get("content-type")).toBe("application/json");
    // The source's stream is handed over, so the source cannot be read again
    // (a second read would throw ERR_BODY_ALREADY_USED): compare to the known text.
    expect(await out.text()).toBe(JSON.stringify({ error: { message: "x" } }));
  });

  test("every mode is a valid header value, and the label SETS (never appends)", () => {
    for (const mode of ["autonomous", "forward-fell-through", "loop-back"] as const) {
      const out = labelRelayLocalError(json(401), mode);
      expect(out.headers.get(RELAY_LOCAL_HEADER)).toBe(mode);
    }
    // A response that already carries a label is relabelled to the mode given —
    // one value, not two.
    const pre = json(401, { [RELAY_LOCAL_HEADER]: "loop-back" });
    const out = labelRelayLocalError(pre, "autonomous");
    expect(out.headers.get(RELAY_LOCAL_HEADER)).toBe("autonomous");
    // v15 port: Headers.keys() is not in this base's TS lib — count via forEach.
    let labelCount = 0;
    out.headers.forEach((_v, k) => {
      if (k === RELAY_LOCAL_HEADER) labelCount += 1;
    });
    expect(labelCount).toBe(1);
  });

  test("the body stream is handed over, not read (a stream error body stays readable)", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk-1"));
        controller.close();
      },
    });
    const res = new Response(stream, { status: 502 });
    const out = labelRelayLocalError(res, "forward-fell-through");
    expect(out.body).not.toBeNull();
    expect(await out.text()).toBe("chunk-1");
  });
});
