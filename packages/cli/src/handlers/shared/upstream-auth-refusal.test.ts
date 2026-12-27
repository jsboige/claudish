/**
 * #1963 (A) — the typed fact "an upstream hop refused the credential THIS
 * proxy presented", by unit: marker, predicate, carry, and the 503 wording.
 */
import { describe, expect, test } from "bun:test";
import { isQuotaExhaustion } from "../../fork/failover.js";
import {
  UPSTREAM_AUTH_REFUSAL_HEADER,
  UPSTREAM_AUTH_REFUSAL_MARKER,
  carryUpstreamAuthRefusal,
  isUpstreamAuthRefusal,
  markUpstreamAuthRefusal,
  relayLocalAuthRefusalMessage,
  upstreamAuthRefusalHop,
} from "./upstream-auth-refusal.js";
import {
  UPSTREAM_ERROR_HEADER,
  UPSTREAM_ERROR_MARKER,
  isMarkedUpstreamError,
} from "./upstream-error-marker.js";

const envelope = (status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message: "x" } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

describe("#1963 upstream-auth-refusal — the marker is exact and typed", () => {
  test("the wire contract: header name and marker value", () => {
    expect(UPSTREAM_AUTH_REFUSAL_HEADER).toBe("x-claudish-upstream-auth");
    expect(UPSTREAM_AUTH_REFUSAL_MARKER).toBe("refused");
  });

  test("markUpstreamAuthRefusal writes the exact value on OUR response and remembers the hop per context", () => {
    const c = {};
    const res = envelope(401);
    markUpstreamAuthRefusal(c, res, "openrouter");
    expect(res.headers.get(UPSTREAM_AUTH_REFUSAL_HEADER)).toBe("refused");
    expect(upstreamAuthRefusalHop(c)).toBe("openrouter");

    // Per context: another request's refusal does not leak into this one, and
    // the last refusal of one context replaces the earlier one.
    const other = {};
    expect(upstreamAuthRefusalHop(other)).toBeUndefined();
    markUpstreamAuthRefusal(c, envelope(401), "zai");
    expect(upstreamAuthRefusalHop(c)).toBe("zai");
    expect(upstreamAuthRefusalHop(other)).toBeUndefined();
  });

  test("a hop name that is not a header-safe token never reaches a header value — it stays in-process", () => {
    // A custom endpoint's provider name is a raw config key: it may carry any
    // character. The header value is the fixed marker; the name is the WeakMap.
    const c = {};
    const res = envelope(401);
    const odd = "Mon endpoint é 🚀";
    expect(() => markUpstreamAuthRefusal(c, res, odd)).not.toThrow();
    expect(res.headers.get(UPSTREAM_AUTH_REFUSAL_HEADER)).toBe("refused");
    expect(upstreamAuthRefusalHop(c)).toBe(odd);
  });

  test("isUpstreamAuthRefusal is true for EXACTLY the terminal envelope (400 on this base) carrying the exact marker", () => {
    // v15 port: main keeps the hop's 401 status; this base remaps a terminal
    // 401 to a 400 envelope in ComposedHandler, so the marker rides that 400
    // and the status conjunct names 400 here.
    const c = {};
    const marked = envelope(400);
    markUpstreamAuthRefusal(c, marked, "openrouter");
    expect(isUpstreamAuthRefusal(marked)).toBe(true);

    // The status is load-bearing: no other marked status is an auth refusal.
    for (const status of [401, 403, 404, 429, 500, 502, 529]) {
      expect(
        isUpstreamAuthRefusal(envelope(status, { [UPSTREAM_AUTH_REFUSAL_HEADER]: "refused" }))
      ).toBe(false);
    }
    // A bare envelope with no marker — the seat's own 401 (#412 keyless
    // refusal) or any other 400: never.
    expect(isUpstreamAuthRefusal(envelope(400))).toBe(false);
    expect(isUpstreamAuthRefusal(envelope(401))).toBe(false);
    // The value is exact: a foreign spelling reads as absent (the #1213 rule).
    // Leading/trailing whitespace is NOT a variant: the Fetch spec strips it
    // from every header value, so " refused" reaches the predicate as "refused".
    for (const value of ["true", "Refused", "refused-1", "1", ""]) {
      expect(isUpstreamAuthRefusal(envelope(400, { [UPSTREAM_AUTH_REFUSAL_HEADER]: value }))).toBe(
        false
      );
    }
  });

  test("#1213's contract is untouched: a marked terminal envelope is not an upstream-error marker, and a marked 500 is not an auth refusal", () => {
    const c = {};
    const marked = envelope(400);
    markUpstreamAuthRefusal(c, marked, "openrouter");
    expect(isMarkedUpstreamError(marked)).toBe(false);
    expect(
      isMarkedUpstreamError(envelope(401, { [UPSTREAM_AUTH_REFUSAL_HEADER]: "refused" }))
    ).toBe(false);

    const marked500 = envelope(500, { [UPSTREAM_ERROR_HEADER]: UPSTREAM_ERROR_MARKER });
    expect(isMarkedUpstreamError(marked500)).toBe(true);
    expect(isUpstreamAuthRefusal(marked500)).toBe(false);
  });
});

describe("#1963 upstream-auth-refusal — carryUpstreamAuthRefusal", () => {
  test("copies the marker onto a rebuilt response, keeping its status and body", async () => {
    const c = {};
    const from = envelope(400);
    markUpstreamAuthRefusal(c, from, "openrouter");
    const rebuilt = new Response(JSON.stringify({ error: { message: "translated" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    const out = carryUpstreamAuthRefusal(from, rebuilt);
    expect(out).not.toBe(rebuilt);
    expect(out.status).toBe(400);
    expect(out.headers.get(UPSTREAM_AUTH_REFUSAL_HEADER)).toBe("refused");
    // The target's stream is handed over (a second read of `rebuilt` would
    // throw ERR_BODY_ALREADY_USED): compare to the known text.
    expect(await out.text()).toBe(JSON.stringify({ error: { message: "translated" } }));
  });

  test("an unmarked source leaves the target ITSELF: no rebuild", () => {
    const from = envelope(500);
    const to = envelope(500);
    expect(carryUpstreamAuthRefusal(from, to)).toBe(to);
  });

  test("a target that already carries the marker is not rebuilt again, and a 500 source never marks a 500 target", () => {
    const c = {};
    const from = envelope(400);
    markUpstreamAuthRefusal(c, from, "openrouter");
    const already = envelope(400, { [UPSTREAM_AUTH_REFUSAL_HEADER]: "refused" });
    expect(carryUpstreamAuthRefusal(from, already)).toBe(already);

    // Defensive: the predicate guards the carry, so a header on a non-terminal
    // source never propagates.
    const odd = envelope(500, { [UPSTREAM_AUTH_REFUSAL_HEADER]: "refused" });
    const to = envelope(500);
    expect(carryUpstreamAuthRefusal(odd, to)).toBe(to);
  });
});

describe("#1963 upstream-auth-refusal — the 503 wording", () => {
  // The rule #1405 set: a relayed 5xx that spoke budget vocabulary would read
  // as a wall somewhere up the chain.
  const QUOTA_WORDS = ["quota", "rate limit", "exhausted", "credit", "billing", "plan"];

  test("names the model, why the seat answered locally, and the hop", () => {
    const msg = relayLocalAuthRefusalMessage("gpt-6-luna", "autonomous", "openrouter");
    expect(msg).toBe(
      'Relay seat answered "gpt-6-luna" locally because the relay is AUTONOMOUS and its upstream looks unreachable, ' +
        "and its local hop openrouter refused this seat's own credential (HTTP 401). " +
        "Retry shortly and the hub will serve it."
    );
  });

  test("the other two modes speak their own sentence", () => {
    expect(relayLocalAuthRefusalMessage("m", "forward-fell-through", "zai")).toContain(
      "because the forward to the hub fell through, and its local hop zai"
    );
    expect(relayLocalAuthRefusalMessage("m", "loop-back", "zai")).toContain(
      "because the request looped back through this seat's own relay"
    );
  });

  test("no hop known → names no hop rather than inventing one", () => {
    expect(relayLocalAuthRefusalMessage("m", "autonomous", undefined)).toContain(
      "and its local hop an upstream hop refused this seat's own credential (HTTP 401)."
    );
  });

  test("no quota vocabulary, and isQuotaExhaustion never matches it (every mode, every hop)", () => {
    for (const mode of ["autonomous", "forward-fell-through", "loop-back"] as const) {
      for (const hop of ["openrouter", undefined]) {
        const msg = relayLocalAuthRefusalMessage("gpt-6-luna", mode, hop);
        for (const word of QUOTA_WORDS) {
          expect(msg.toLowerCase()).not.toContain(word);
        }
        expect(isQuotaExhaustion(503, msg)).toBe(false);
      }
    }
  });
});
