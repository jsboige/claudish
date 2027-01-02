import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import {
  NOTICE_HEADER,
  noticeToHeaderValue,
} from "../../handlers/shared/failover-stream-notice.js";
import { SERVED_MODEL_HEADER } from "../../handlers/shared/served-model-header.js";
import {
  UPSTREAM_ERROR_HEADER,
  UPSTREAM_ERROR_MARKER,
} from "../../handlers/shared/upstream-error-marker.js";
import { getInstanceId } from "../../instance-id.js";
import { requestNumberFor } from "../middleware/request-logger.js";
import {
  CONSUMER_KEY_HEADER,
  CONSUMER_KEY_MAX_ITEMS,
  FORWARD_HEADERS_TIMEOUT_MS,
  MAX_FORWARD_HEADERS_TIMEOUT_MS,
  MAX_RELAY_HEARTBEAT_INTERVAL_MS,
  MAX_RELAY_HEARTBEAT_TIMEOUT_MS,
  MIN_FORWARD_HEADERS_TIMEOUT_MS,
  MIN_RELAY_HEARTBEAT_INTERVAL_MS,
  MIN_RELAY_HEARTBEAT_TIMEOUT_MS,
  type RelayState,
  appendHop,
  createRelayState,
  deepProbe,
  forwardToUpstream,
  getHeartbeatIntervalMs,
  heartbeat,
  hopsContainSelf,
  parseConsumerKeys,
  proberTick,
  readRequestBody,
  redactUpstreamForLog,
  relayHealthFields,
  requestLoopedBack,
  resetHeartbeatIntervalMsForTests,
  resolveForwardHeadersTimeoutMs,
  resolveHeartbeatIntervalMs,
  resolveHeartbeatTimeoutMs,
  resolveMaxHeartbeatTimeoutMs,
  startUpstreamProber,
} from "./relay.js";

// ── fetch mock ─────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let lastFetch: { url: string; init: any } | null = null;
// Every call of the current test, in order. `lastFetch` answers "what did the
// last request look like"; a retry (#636) needs "how many were sent" and "what
// did the FIRST one carry" — the two questions the fallback pins turn on.
let fetchCalls: { url: string; init: any }[] = [];
let fetchImpl: (url: any, init: any) => Promise<Response> = async () =>
  new Response("{}", { status: 200, headers: { "content-type": "application/json" } });

// #1076 — the stub below answers EVERY fetch in the process, and CI runs the
// whole suite in ONE process without --isolate (deliberate — see test.yml: bun
// has no undo for mock.module(), so only a shared process surfaces cross-file
// leaks). Async work left behind by an earlier file can therefore call
// globalThis.fetch while a pin here runs and bump its closure counter by
// exactly one — two CI flakes on 15/11 (runs 43685593858 / 43695183792, both
// green on rerun; not reproduced locally in 3 one-process full-suite runs).
// The stub thus only RECORDS and only FORWARDS calls to an upstream this
// file's tests create — the URLs the code under test sends. Anything else is
// a stray from another file: it gets the default stub's benign 200 JSON, is
// never counted, never reaches `fetchImpl` (so it cannot flip a `calls === 1`
// branch), and stays out of `fetchCalls` and `lastFetch` (so index- and
// last-based readers keep reading THIS test's requests).
const FILE_UPSTREAMS = [
  "http://hub:3000",
  "http://192.168.0.50:3000",
  "https://models.myia.io",
  "http://h:1",
];
function isStrayCall(url: unknown): boolean {
  const s = String(url);
  return !FILE_UPSTREAMS.some((u) => s === u || s.startsWith(`${u}/`));
}

beforeEach(() => {
  lastFetch = null;
  fetchCalls = [];
  globalThis.fetch = (async (url: any, init: any) => {
    if (isStrayCall(url)) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    lastFetch = { url: String(url), init };
    fetchCalls.push(lastFetch);
    return fetchImpl(url, init);
  }) as typeof fetch;
});

/** Body model of the Nth request sent in the current test. */
function callBodyModel(n: number): string {
  return JSON.parse(fetchCalls[n]!.init.body as string).model;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Minimal Hono Context stub for forwardToUpstream (needs req.raw.headers + body()). */
function mockForwardContext(inboundHeaders: Record<string, string> = {}): any {
  return {
    req: { raw: { headers: new Headers(inboundHeaders) } },
    // c.body(stream, init) → wrap it in a Response, as Hono does. Hono honors
    // init.headers (the passthrough's SSE header set); without this the stub
    // silently dropped every response header the code under test sets (#229).
    body: (stream: any, init?: any) =>
      new Response(stream, {
        status: 200,
        headers: init?.headers ?? { "content-type": "text/event-stream" },
      }),
  };
}

/** Minimal Context stub for readRequestBody (needs req.header/json/arrayBuffer). */
function mockReadContext(opts: {
  headers?: Record<string, string>;
  json?: unknown;
  arrayBuffer?: ArrayBuffer;
}): any {
  const headers = opts.headers ?? {};
  return {
    req: {
      header: (n: string) => headers[n.toLowerCase()],
      json: async () => opts.json,
      arrayBuffer: async () => opts.arrayBuffer,
    },
  };
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

function sseResponse(body: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("createRelayState", () => {
  it("strips trailing slashes from upstream and applies defaults", () => {
    const s = createRelayState({ upstream: "http://192.168.0.46:3000//" });
    expect(s.upstream).toBe("http://192.168.0.46:3000");
    expect(s.compress).toBe(false);
    expect(s.alive).toBe(true);
    expect(s.consecutiveFail).toBe(0);
    expect(s.consecutiveOk).toBe(0);
  });

  it("honors compress + proxyKey", () => {
    const s = createRelayState({
      upstream: "https://models.myia.io",
      compress: true,
      proxyKey: "k",
    });
    expect(s.compress).toBe(true);
    expect(s.proxyKey).toBe("k");
  });
});

describe("readRequestBody", () => {
  it("plain path → delegates to c.req.json() (zero-cost LAN path)", async () => {
    const c = mockReadContext({ json: { model: "glm-5.2", hi: 1 } });
    expect(await readRequestBody(c)).toEqual({ model: "glm-5.2", hi: 1 });
  });

  it("content-encoding: gzip + gzipped body → inflates and parses", async () => {
    const payload = { model: "glm-5.2", messages: [{ role: "user", content: "x" }] };
    const gz = gzipSync(Buffer.from(JSON.stringify(payload), "utf-8"));
    const c = mockReadContext({
      headers: { "content-encoding": "gzip" },
      arrayBuffer: toArrayBuffer(gz),
    });
    expect(await readRequestBody(c)).toEqual(payload);
  });

  it("content-encoding: gzip but body already inflated (runtime pre-inflate) → magic-byte detect, no throw", async () => {
    const payload = { model: "glm-5.2" };
    const plain = Buffer.from(JSON.stringify(payload), "utf-8");
    const c = mockReadContext({
      headers: { "content-encoding": "gzip" },
      arrayBuffer: toArrayBuffer(plain),
    });
    expect(await readRequestBody(c)).toEqual(payload);
  });
});

describe("parseConsumerKeys (#1445)", () => {
  it("empty and absent values carry nothing", () => {
    expect(parseConsumerKeys(undefined)).toEqual([]);
    expect(parseConsumerKeys(null)).toEqual([]);
    expect(parseConsumerKeys("")).toEqual([]);
    expect(parseConsumerKeys("   ")).toEqual([]);
    expect(parseConsumerKeys(" , ")).toEqual([]);
  });

  it("a single value is one credential, trimmed", () => {
    expect(parseConsumerKeys("consumer-key")).toEqual(["consumer-key"]);
    expect(parseConsumerKeys("  consumer-key  ")).toEqual(["consumer-key"]);
  });

  it("a list yields every item AND every contiguous run — a key containing a comma is never cut", () => {
    // Two carried values: each one, and their join (the join IS a credential
    // when the key itself contains a comma).
    expect(parseConsumerKeys("a,b")).toEqual(["a", "a,b", "b"]);
    // Three: 3 singles + 2 pairs + the whole run.
    expect(parseConsumerKeys("a, b ,c")).toEqual(["a", "a,b", "a,b,c", "b", "b,c", "c"]);
    // An empty item is dropped, not turned into an empty credential.
    expect(parseConsumerKeys("a,,b")).toEqual(["a", "a,b", "b"]);
  });

  it("a list at the bound is read whole; one item more is not read at all", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`).join(",");
    // n items → n(n+1)/2 contiguous runs, none dropped.
    const n = CONSUMER_KEY_MAX_ITEMS;
    expect(parseConsumerKeys(list(n))).toHaveLength((n * (n + 1)) / 2);
    // Past it the answer is "refuse", never a truncated list.
    expect(parseConsumerKeys(list(n + 1))).toBeNull();
    // The bound counts credentials: empty items do not reach it.
    expect(parseConsumerKeys(`a${",".repeat(100)}b`)).toEqual(["a", "a,b", "b"]);
  });
});

describe("forwardToUpstream — header building", () => {
  it("preserves X-Claudish-Machine, injects x-proxy-key (not x-api-key), strips hop-by-hop", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    const c = mockForwardContext({
      "x-claudish-machine": "myia-po-2024",
      "content-length": "123",
      connection: "keep-alive",
      "transfer-encoding": "chunked",
      authorization: "Bearer client-oauth",
    });

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    expect(lastFetch?.url).toBe("http://hub:3000/v1/messages");
    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-claudish-machine"]).toBe("myia-po-2024"); // attribution survives the relay
    expect(h["x-proxy-key"]).toBe("cluster-key"); // cluster auth injected on the gate header
    expect(h["x-api-key"]).toBeUndefined(); // x-api-key MUST NOT carry the proxy key (would arm the hub native swap)
    expect(h.authorization).toBe("Bearer client-oauth"); // client OAuth PRESERVED for native passthrough
    expect(h["content-length"]).toBeUndefined(); // hop-by-hop stripped
    expect(h.connection).toBeUndefined();
    expect(h["transfer-encoding"]).toBeUndefined();
  });

  it("path-aware forward: an OpenAI request (/v1/chat/completions) reaches the hub's OpenAI ingress", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({ "x-claudish-machine": "myia-po-2024" });
    // Hono sets c.req.path; the mock only stubs req.raw.headers, so add it here.
    (c.req as any).path = "/v1/chat/completions";

    await forwardToUpstream(c, { model: "glm-5.2", messages: [] }, state);

    expect(lastFetch?.url).toBe("http://hub:3000/v1/chat/completions");
  });

  it("regression: ai-01 Opus passthrough — client x-proxy-key + OAuth both survive, stale x-api-key dropped", async () => {
    // The bug: the old relay did `delete authorization; x-api-key = proxyKey`, so a
    // relayed native (Opus) request triggered the hub's swap to a (non-existent)
    // stored Anthropic key → 401. The fix injects x-proxy-key and KEEPS auth.
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    // ai-01 sends its OAuth bearer + x-proxy-key (post client-side fix), and may
    // still carry a stale x-api-key from an older settings.json — the relay must
    // drop the latter so the hub doesn't swap on it.
    const c = mockForwardContext({
      "x-claudish-machine": "myia-ai-01",
      "x-proxy-key": "cluster-key",
      "x-api-key": "cluster-key",
      authorization: "Bearer sk-ant-oat-ai01-oauth",
    });

    await forwardToUpstream(c, { model: "claude-opus-4-8" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-claudish-machine"]).toBe("myia-ai-01");
    expect(h["x-proxy-key"]).toBe("cluster-key"); // gate passes on this (NativeHandler ignores it → no swap)
    expect(h["x-api-key"]).toBeUndefined(); // stale client x-api-key dropped so hub won't swap
    expect(h.authorization).toBe("Bearer sk-ant-oat-ai01-oauth"); // OAuth traverses → Anthropic passthrough
  });

  it("#1445 — a client's OWN x-api-key is re-homed, never dropped silently", async () => {
    // The delete below exists so a stale copy of the CLUSTER key cannot re-arm
    // the hub's proxyKey→Anthropic swap. A consumer's scoped key is a different
    // value with a different job: it decides the allowlist (#400) and the
    // explicit pin (#1427) at the HUB. Dropping it turned every relayed
    // consumer into a fleet-key request. Re-homed instead of kept in place: the
    // relay cannot know every key the hub accepts (the previous one during a
    // rotation), so it never re-presents an x-api-key it does not own.
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    const c = mockForwardContext({
      "x-claudish-machine": "myia-po-2024",
      "x-proxy-key": "cluster-key",
      "x-api-key": "consumer-scoped-key",
    });

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-api-key"]).toBeUndefined(); // unchanged: never re-presented as x-api-key
    expect(h["x-proxy-key"]).toBe("cluster-key"); // the hop's own authentication
    expect(h[CONSUMER_KEY_HEADER]).toBe("consumer-scoped-key"); // the hub still sees it
  });

  it("#1445 — a client's OWN x-proxy-key is re-homed too: overwriting it alone lost the scope on the same path", async () => {
    // Review of #1464: the keyed branch re-homed only x-api-key, then
    // overwrote x-proxy-key with the cluster key. A scoped key presented in
    // x-proxy-key — the fleet's own carrier, the shape a relay-configured
    // consumer naturally sends — vanished at the hop and the hub served the
    // request as fleet. Before the fix this header was undefined.
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    const c = mockForwardContext({
      "x-claudish-machine": "myia-po-2024",
      "x-proxy-key": "consumer-scoped-key",
    });

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-proxy-key"]).toBe("cluster-key"); // overwritten, as before
    expect(h[CONSUMER_KEY_HEADER]).toBe("consumer-scoped-key"); // and no longer lost
  });

  it("#1445 — two client values ride the hop as one list, in header order, deduped", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    await forwardToUpstream(
      mockForwardContext({ "x-proxy-key": "value-a", "x-api-key": "value-b" }),
      { model: "glm-5.2" },
      state
    );
    let h = lastFetch!.init.headers as Record<string, string>;
    expect(h[CONSUMER_KEY_HEADER]).toBe("value-a,value-b");
    expect(h["x-api-key"]).toBeUndefined();
    expect(h["x-proxy-key"]).toBe("cluster-key");

    // The same value in both headers is one credential — carried once.
    await forwardToUpstream(
      mockForwardContext({ "x-proxy-key": "value-a", "x-api-key": "value-a" }),
      { model: "glm-5.2" },
      state
    );
    h = lastFetch!.init.headers as Record<string, string>;
    expect(h[CONSUMER_KEY_HEADER]).toBe("value-a");

    // A chained relay: what an upstream hop already carried is kept and merged.
    await forwardToUpstream(
      mockForwardContext({
        "x-proxy-key": "cluster-key",
        "x-api-key": "value-a",
        [CONSUMER_KEY_HEADER]: "carried-earlier,value-a",
      }),
      { model: "glm-5.2" },
      state
    );
    h = lastFetch!.init.headers as Record<string, string>;
    expect(h[CONSUMER_KEY_HEADER]).toBe("carried-earlier,value-a");
  });

  it("#1445 — a stale copy of OUR cluster key is not re-homed (nothing new to carry)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    const c = mockForwardContext({ "x-proxy-key": "cluster-key", "x-api-key": "cluster-key" });

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-api-key"]).toBeUndefined();
    expect(h[CONSUMER_KEY_HEADER]).toBeUndefined();
  });

  it("compress=true → gzips the body and sets content-encoding: gzip", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "https://models.myia.io", compress: true });
    const c = mockForwardContext({});

    await forwardToUpstream(c, { model: "glm-5.2", big: "x".repeat(1000) }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["content-encoding"]).toBe("gzip");
    const bodyBytes = lastFetch!.init.body as Uint8Array;
    expect(bodyBytes[0]).toBe(0x1f); // gzip magic
    expect(bodyBytes[1]).toBe(0x8b);
  });

  it("compress=false → plain JSON string body, no content-encoding", async () => {
    fetchImpl = async () =>
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({});

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["content-encoding"]).toBeUndefined();
    expect(typeof lastFetch!.init.body).toBe("string");
  });
});

describe("forwardToUpstream — failover hysteresis (FAIL path)", () => {
  function deadState(): RelayState {
    return createRelayState({ upstream: "http://hub:3000" });
  }

  it("connection refused → returns null (fall through local) and increments fail count", async () => {
    fetchImpl = async () => {
      throw new Error("ECONNREFUSED");
    };
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(1);
    expect(state.alive).toBe(true); // 1 failure < threshold, still nominal
  });

  it("2 consecutive failures → alive flips to false (AUTONOMOUS)", async () => {
    fetchImpl = async () => {
      throw new Error("timeout");
    };
    const state = deadState();
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(state.consecutiveFail).toBe(2);
    expect(state.alive).toBe(false);
  });

  it("HTTP 500 from hub → null + counts as failure", async () => {
    fetchImpl = async () => new Response("upstream boom", { status: 500 });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(1);
  });

  // ── #1673: the 5xx fall-through line carries the forward's wait ────────────
  // This line is the request's FIRST one — the relay branch returns before
  // `logRequest`, and `reqN` is taken after it — so its timestamp says when
  // the 5xx came back and nothing says when the forward began. The seat could
  // not state the start of its own request: 39 such lines in 42 h on
  // myia-po-2027 had their start rebuilt from the clients' own transcripts.
  it("an UNMARKED 5xx fall-through line ends with the forward's wait — the start the line does not carry (#1673)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const HOLD_MS = 60;
    const state = deadState();
    const startedAt = performance.now();
    let callMs = 0;
    try {
      fetchImpl = async () => {
        await new Promise((r) => setTimeout(r, HOLD_MS));
        return new Response("upstream boom", {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      };
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
      callMs = performance.now() - startedAt;
    } finally {
      console.log = realConsoleLog;
    }
    const line = lines.find((l) => l.includes("served LOCALLY"));
    expect(line).toBeDefined();
    // The prefix every reader keys on, byte for byte.
    expect(line).toContain(
      "forward failed (hub HTTP 502) → this request served LOCALLY [1/2 before AUTONOMOUS]"
    );
    // …and then the wait, which cannot be shorter than the hold the stub imposed.
    const wait = / — headers after (\d+)ms$/.exec(line!);
    expect(wait).not.toBeNull();
    expect(Number(wait![1])).toBeGreaterThanOrEqual(HOLD_MS - 10);
    // Nor longer than the whole call: a clock reading in place of a difference
    // is an age, always above the hold.
    expect(Number(wait![1])).toBeLessThanOrEqual(Math.ceil(callMs));
    // The fall-through is unchanged otherwise: the request was not served, and
    // the failure still feeds the hysteresis.
    expect(state.consecutiveFail).toBe(1);
    expect(state.alive).toBe(true);
  });

  it("a fall-through that measures no wait carries no suffix — a zero would be a guess (#1673)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    try {
      fetchImpl = async () => {
        throw new Error("ECONNREFUSED");
      };
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, deadState());
    } finally {
      console.log = realConsoleLog;
    }
    const line = lines.find((l) => l.includes("served LOCALLY"));
    expect(line).toBeDefined();
    expect(line).toContain(
      "forward failed (connect: Error: ECONNREFUSED) → this request served LOCALLY"
    );
    expect(line).toMatch(/before AUTONOMOUS\]$/);
    expect(line).not.toContain("headers after");
  });

  it("the reason the hysteresis records is unchanged — `forward-http-<code>`, which the episode reader parses (#1673)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const state = deadState();
    try {
      fetchImpl = async () =>
        new Response("upstream boom", {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      for (let i = 0; i < 2; i++) {
        await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
      }
    } finally {
      console.log = realConsoleLog;
    }
    // The reason is the hinge of `scripts/relay-episodes.py`
    // (`trigger.startswith("forward-http-")`): the wait belongs on the
    // fall-through line, never inside this reason.
    const down = lines.find((l) => l.includes("DOWN after"));
    expect(down).toBeDefined();
    expect(down).toContain("DOWN after 2 failure(s) (forward-http-502) → AUTONOMOUS");
    expect(state.alive).toBe(false);
  });

  it("the wait is the LAST attempt's — a connect retry's pause is not part of it (#1673)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const HOLD_MS = 60;
    let calls = 0;
    let secondAttemptMs = 0;
    try {
      fetchImpl = async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNREFUSED"); // then a 250 ms pause
        const attemptStartedAt = performance.now();
        await new Promise((r) => setTimeout(r, HOLD_MS));
        secondAttemptMs = performance.now() - attemptStartedAt;
        return new Response("upstream boom", {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      };
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, deadState());
    } finally {
      console.log = realConsoleLog;
    }
    expect(calls).toBe(2);
    const line = lines.find((l) => l.includes("hub HTTP 502") && l.includes("served LOCALLY"));
    expect(line).toBeDefined();
    const wait = / — headers after (\d+)ms$/.exec(line!);
    expect(wait).not.toBeNull();
    // The second attempt's own wait: no shorter than its hold, and no longer
    // than that hold plus scheduling slack. A whole-forward reading would
    // carry the retry's 250 ms pause on top of it.
    expect(Number(wait![1])).toBeGreaterThanOrEqual(HOLD_MS - 10);
    expect(Number(wait![1])).toBeLessThanOrEqual(Math.ceil(secondAttemptMs) + 100);
  });

  // ── #299 A: provider overload relayed by a live hub ────────────────────────
  // MiniMax answering 529 overloaded_error for the haiku nominal: two consecutive
  // 529s used to flip the relay AUTONOMOUS (markFail forward-http-529) and replay
  // each request against the SAME overloaded provider — a cron conversation
  // retried 12 times in 3 minutes, then dropped. The overload is the provider's,
  // not the hub's: the hub answered.
  const OVERLOAD_529_BODY = JSON.stringify({
    type: "error",
    error: {
      type: "overloaded_error",
      code: "2064",
      message: "The server cluster is currently under high load",
    },
  });

  it("HTTP 529 is PASSED THROUGH (non-streaming request) — client gets 529 + body, no markFail, no local replay (#299 A)", async () => {
    fetchImpl = async () =>
      new Response(OVERLOAD_529_BODY, {
        status: 529,
        headers: { "content-type": "application/json" },
      });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).not.toBeNull(); // non-null ⇒ the caller forwards it; null is the local-replay fallthrough
    expect(r!.status).toBe(529);
    expect(await r!.text()).toBe(OVERLOAD_529_BODY);
    expect(state.consecutiveFail).toBe(0);
  });

  it("HTTP 529 is PASSED THROUGH (streaming request) and two consecutive 529s keep the relay NOMINAL (#299 A)", async () => {
    fetchImpl = async () =>
      new Response(OVERLOAD_529_BODY, {
        status: 529,
        headers: { "content-type": "application/json" },
      });
    const state = deadState();
    const r1 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    const r2 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    for (const r of [r1, r2]) {
      expect(r).not.toBeNull();
      expect(r!.status).toBe(529);
      expect(await r!.text()).toBe(OVERLOAD_529_BODY);
    }
    expect(state.consecutiveFail).toBe(0); // a 529 never fed the hysteresis
    expect(state.alive).toBe(true); // still NOMINAL after two consecutive 529s
  });

  it("a 529 RESETS an existing failure streak (the hub answered — that is liveness evidence)", async () => {
    fetchImpl = async () =>
      new Response(OVERLOAD_529_BODY, {
        status: 529,
        headers: { "content-type": "application/json" },
      });
    const state = deadState();
    state.consecutiveFail = 1; // one prior genuine failure
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).not.toBeNull();
    expect(state.consecutiveFail).toBe(0);
  });

  // ── #1239: the liveness probe's fast 529 ────────────────────────────────────
  // A seat's watchdog probes its SIDECAR; the relay copies the inbound headers
  // to the hub (forwardToUpstream builds them from the request), so the probe
  // header crosses with no relay change, and the hub answers a probe at once
  // with a MARKED 529 — the #1213 marker, because the provider DID answer
  // busy. What the relay does with it: passed through, marker intact, ONE
  // countable line. The #299 line stays for the unmarked 529 (a provider that
  // overloaded without the marker); a marked one logging both would double
  // every probe.
  const MARKED_529_HEADERS = {
    "content-type": "application/json",
    "x-claudish-upstream-error": "1",
  };

  it("a MARKED 529 — the liveness probe's answer — passes through with its marker and writes exactly ONE line, the #1213 one (#1239)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    let r: Response | null = null;
    const state = deadState();
    try {
      fetchImpl = async () =>
        new Response(OVERLOAD_529_BODY, { status: 529, headers: MARKED_529_HEADERS });
      r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    } finally {
      console.log = realConsoleLog;
    }

    expect(r).not.toBeNull();
    expect(r!.status).toBe(529);
    expect(await r!.text()).toBe(OVERLOAD_529_BODY);
    expect(r!.headers.get("x-claudish-upstream-error")).toBe("1"); // survives the non-streaming rebuild
    expect(state.consecutiveFail).toBe(0); // the hub answered: liveness evidence, never a failure
    const own = lines.filter((l) => l.includes("#1213") || l.includes("#299)"));
    expect(own.length).toBe(1); // one event, one line
    expect(own[0]).toContain("#1213");
    expect(own[0]).toContain("hub HTTP 529");
    expect(lines.some((l) => l.includes("served LOCALLY"))).toBe(false);
  });

  it("CONTROL — the UNMARKED 529 keeps its #299 line, and writes no #1213 line (unchanged by #1239)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    try {
      fetchImpl = async () =>
        new Response(OVERLOAD_529_BODY, {
          status: 529,
          headers: { "content-type": "application/json" },
        });
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, deadState());
    } finally {
      console.log = realConsoleLog;
    }
    const own = lines.filter((l) => l.includes("#1213") || l.includes("#299)"));
    expect(own.length).toBe(1);
    expect(own[0]).toContain("#299)");
  });

  it("the probe header crosses the relay untouched — it rides the copied inbound headers (#1239)", async () => {
    let seen: Headers | null = null;
    fetchImpl = async (_input: any, init?: any) => {
      seen = new Headers(init?.headers);
      return new Response(OVERLOAD_529_BODY, { status: 529, headers: MARKED_529_HEADERS });
    };
    const r = await forwardToUpstream(
      mockForwardContext({ "x-claudish-probe": "1", "x-claudish-machine": "myia-po-2026" }),
      { model: "m", stream: false },
      deadState()
    );
    expect(r).not.toBeNull();
    expect(seen).not.toBeNull();
    expect(seen!.get("x-claudish-probe")).toBe("1"); // the hub keys on this exact value
    expect(seen!.get("x-claudish-machine")).toBe("myia-po-2026"); // positive control: the copy works
  });

  it("the failover opt-out crosses the relay untouched — a sidecar's judge request reaches the hub opted out (#1839)", async () => {
    let seen: Headers | null = null;
    fetchImpl = async (_input: any, init?: any) => {
      seen = new Headers(init?.headers);
      return new Response(OVERLOAD_529_BODY, { status: 529, headers: UPSTREAM_502_HEADERS });
    };
    const r = await forwardToUpstream(
      mockForwardContext({ "x-claudish-no-failover": "1", "x-claudish-machine": "myia-po-2026" }),
      { model: "m", stream: false },
      deadState()
    );
    expect(r).not.toBeNull();
    expect(seen).not.toBeNull();
    // The hub keys on this exact value: the relay adds nothing, drops nothing,
    // renames nothing (the #1839 stop condition — no relay change was needed).
    expect(seen!.get("x-claudish-no-failover")).toBe("1");
    expect(seen!.get("x-claudish-machine")).toBe("myia-po-2026"); // positive control: the copy works
  });

  // ── #317 pin 6: the session budget ceiling's 429 crosses the relay intact ───
  // The hub's per-session output-token ceiling answers locally with a labeled
  // 429 + retry-after = the real remaining window. A 429 is not a 5xx: it must
  // never feed the AUTONOMOUS hysteresis (the hub is alive and answering), and
  // Claude Code honors the relayed Retry-After instead of hammering. The body
  // is the byte-shape sessionBudgetRefusalAnthropic() produces.
  const SESSION_CEILING_429_BODY = JSON.stringify({
    type: "error",
    error: {
      type: "rate_limit_error",
      message:
        "[SessionBudgetCeiling] session …7855949f consumed 5000000 output tokens in a 24h sliding window (ceiling 5000000) — retry after 78300s",
    },
  });

  it("a session-ceiling 429 is PASSED THROUGH with its retry-after — no markFail, no local replay, relay stays NOMINAL (#317 pin 6)", async () => {
    fetchImpl = async () =>
      new Response(SESSION_CEILING_429_BODY, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "78300" },
      });
    const state = deadState();
    state.consecutiveFail = 1; // a prior genuine failure must NOT be compounded by the 429
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).not.toBeNull(); // forwarded to the client, never locally replayed
    expect(r!.status).toBe(429);
    expect(await r!.text()).toBe(SESSION_CEILING_429_BODY);
    expect(r!.headers.get("retry-after")).toBe("78300"); // the window remainder reaches the client
    expect(state.consecutiveFail).toBe(0); // a 429 is liveness evidence, same as the 529 reset
    expect(state.alive).toBe(true); // still NOMINAL
  });

  // ── #318: the hub's own drain admission freeze, marked ─────────────────────
  // The #306 freeze answers new admissions with 503 + Retry-After while the hub
  // is about to restart. A relay used to read that as a hub failure (markFail +
  // local replay), fighting the drain it exists to survive. The marker header
  // is the discriminator: an UNMARKED 503 keeps the fallthrough (a hub's own
  // death is still a real 503), and only the hub writes the marker — real
  // provider overloads emit an Anthropic-shaped overloaded_error body too, so
  // the body alone could never tell them apart.
  const DRAIN_FREEZE_503_BODY = JSON.stringify({
    type: "error",
    error: {
      type: "overloaded_error",
      message:
        "Proxy is draining for a restart (admission freeze). Retry shortly — in-flight streams are unaffected.",
    },
  });
  const DRAIN_FREEZE_503_HEADERS = {
    "content-type": "application/json",
    "retry-after": "15",
    "x-claudish-drain-freeze": "1",
  };

  it("a MARKED 503 is PASSED THROUGH — client gets 503 + body + Retry-After, no markFail, no local replay (#318)", async () => {
    fetchImpl = async () =>
      new Response(DRAIN_FREEZE_503_BODY, { status: 503, headers: DRAIN_FREEZE_503_HEADERS });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).not.toBeNull(); // non-null ⇒ forwarded to the client; null is the local-replay fallthrough
    expect(r!.status).toBe(503);
    expect(await r!.text()).toBe(DRAIN_FREEZE_503_BODY);
    // The freeze's contract with the client survives the rebuild — it used to
    // be dropped for every relayed non-streaming error.
    expect(r!.headers.get("retry-after")).toBe("15");
    // #318 review — the MARKER survives the hop too: in a chain A→B→hub, this
    // response is what relay A receives, and A is itself a relay. Without the
    // marker here, A reads a plain 503 and replays locally — exactly what
    // #318 removes — so the property has to compose across hops (#279's
    // x-claudish-hops exists because A→B chains are a supported topology).
    expect(r!.headers.get("x-claudish-drain-freeze")).toBe("1");
    expect(state.consecutiveFail).toBe(0);
  });

  // ── #1055 g2 CR B2: the typed lane refusal survives the hop ───────────────
  // A lane refusal (budget/stop) is a JSON 429 carrying
  // x-claudish-lane-refusal — never SSE — so whatever `stream` the client
  // asked for, it lands on the non-streaming rebuild below. The pilot's
  // harness reaches the hub THROUGH its sidecar; an untyped 429 there is
  // indistinguishable from a quota wall, which is exactly what the typed
  // header exists to prevent. Same composition argument as the drain-freeze
  // marker above (#318): the property must hold across A→B→hub chains too.
  it("a typed lane-refusal 429 keeps its marker across the relay rebuild, stream:false and stream:true alike (#1055 CR B2)", async () => {
    const refusalBody = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message:
          "[LaneBudget] lane daily output budget consumed 700 of 700 — defer this notebook; retry after 3600s",
      },
    });
    fetchImpl = async () =>
      new Response(refusalBody, {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "3600",
          "x-claudish-lane-refusal": "budget",
        },
      });
    for (const stream of [false, true]) {
      const state = deadState();
      const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream }, state);
      expect(r).not.toBeNull();
      expect(r!.status).toBe(429);
      expect(await r!.text()).toBe(refusalBody);
      expect(r!.headers.get("x-claudish-lane-refusal")).toBe("budget");
      expect(r!.headers.get("retry-after")).toBe("3600");
      // The hub ANSWERED (a 4xx is not liveness evidence against it): the
      // relay stays NOMINAL, no local replay against the lane's own budget.
      expect(state.consecutiveFail).toBe(0);
    }
  });

  it("a MARKED 503 passes through for a STREAMING request too, and two keep the relay NOMINAL (#318)", async () => {
    fetchImpl = async () =>
      new Response(DRAIN_FREEZE_503_BODY, { status: 503, headers: DRAIN_FREEZE_503_HEADERS });
    const state = deadState();
    const r1 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    const r2 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    for (const r of [r1, r2]) {
      expect(r).not.toBeNull();
      expect(r!.status).toBe(503);
      expect(await r!.text()).toBe(DRAIN_FREEZE_503_BODY);
    }
    expect(state.consecutiveFail).toBe(0); // a drain freeze never fed the hysteresis
    expect(state.alive).toBe(true); // still NOMINAL after two consecutive freezes
  });

  // ── #1055 g2 CR B2: the typed lane refusal survives the hop ───────────────
  // A lane refusal (budget/stop) is a JSON 429 carrying
  // x-claudish-lane-refusal — never SSE — so whatever `stream` the client
  // asked for, it lands on the non-streaming rebuild below. The pilot's
  // harness reaches the hub THROUGH its sidecar; an untyped 429 there is
  // indistinguishable from a quota wall, which is exactly what the typed
  // header exists to prevent. Same composition argument as the drain-freeze
  // marker above (#318): the property must hold across A→B→hub chains too.
  it("a typed lane-refusal 429 keeps its marker across the relay rebuild, stream:false and stream:true alike (#1055 CR B2)", async () => {
    const refusalBody = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message:
          "[LaneBudget] lane daily output budget consumed 700 of 700 — defer this notebook; retry after 3600s",
      },
    });
    fetchImpl = async () =>
      new Response(refusalBody, {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "3600",
          "x-claudish-lane-refusal": "budget",
        },
      });
    for (const stream of [false, true]) {
      const state = deadState();
      const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream }, state);
      expect(r).not.toBeNull();
      expect(r!.status).toBe(429);
      expect(await r!.text()).toBe(refusalBody);
      expect(r!.headers.get("x-claudish-lane-refusal")).toBe("budget");
      expect(r!.headers.get("retry-after")).toBe("3600");
      // The hub ANSWERED (a 4xx is not liveness evidence against it): the
      // relay stays NOMINAL, no local replay against the lane's own budget.
      expect(state.consecutiveFail).toBe(0);
    }
  });

  it("an UNMARKED 503 keeps the fallthrough — a hub's own failure is NOT passed through (#318 control)", async () => {
    fetchImpl = async () =>
      new Response("hub boom", { status: 503, headers: { "content-type": "application/json" } });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).toBeNull(); // still the local-replay fallthrough
    expect(state.consecutiveFail).toBe(1); // still a markFail
  });

  // ── #1213: a provider 5xx RELAYED by a live hub, marked ───────────────────
  // Measured on myia-po-2028, 2026-11-26: one model's provider front answering
  // 502 while the hub served every other role. The hub relays the provider's
  // status as its own, and the relay read each one as a hub death — 32 local
  // replays against the SAME dead provider (one client attempt = about 22 s at
  // the hub + about 21 s on the replay), and two in a row flipped the whole
  // seat AUTONOMOUS for 66.7 s. Same family as the 529 (#299 A) and the marked
  // drain-freeze 503 (#318): the hub spoke, so it is liveness evidence.
  const UPSTREAM_502_BODY = JSON.stringify({
    type: "error",
    error: {
      type: "api_error",
      message:
        "<!DOCTYPE html … 502 - Web server received an invalid response while acting as a gateway or proxy server …",
    },
  });
  const UPSTREAM_502_HEADERS = {
    "content-type": "application/json",
    "x-claudish-upstream-error": "1",
  };

  it("a MARKED 502 is PASSED THROUGH (non-streaming request) — client gets 502 + body + marker, no markFail, no local replay (#1213)", async () => {
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, { status: 502, headers: UPSTREAM_502_HEADERS });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).not.toBeNull(); // non-null ⇒ forwarded to the client; null is the local-replay fallthrough
    expect(r!.status).toBe(502);
    expect(await r!.text()).toBe(UPSTREAM_502_BODY);
    // The marker survives the hop (the #318 review rule): in a chain A→B→hub,
    // this response is what relay A receives, and A is itself a relay.
    expect(r!.headers.get("x-claudish-upstream-error")).toBe("1");
    expect(state.consecutiveFail).toBe(0);
    expect(state.alive).toBe(true);
  });

  it("a MARKED 502 passes through for a STREAMING request too, and two keep the relay NOMINAL (#1213 — the measured incident)", async () => {
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, { status: 502, headers: UPSTREAM_502_HEADERS });
    const state = deadState();
    const r1 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    const r2 = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: true }, state);
    for (const r of [r1, r2]) {
      expect(r).not.toBeNull();
      expect(r!.status).toBe(502);
      expect(await r!.text()).toBe(UPSTREAM_502_BODY);
      expect(r!.headers.get("x-claudish-upstream-error")).toBe("1");
    }
    expect(state.consecutiveFail).toBe(0); // a relayed provider error never fed the hysteresis
    expect(state.alive).toBe(true); // still NOMINAL after two consecutive marked 502s
  });

  it("a MARKED 5xx RESETS an existing failure streak — the hub answered (#1213)", async () => {
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, { status: 502, headers: UPSTREAM_502_HEADERS });
    const state = deadState();
    state.consecutiveFail = 1; // one prior genuine failure
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).not.toBeNull();
    expect(state.consecutiveFail).toBe(0);
    expect(state.alive).toBe(true);
  });

  it("an UNMARKED 502 keeps the fallthrough — the pre-#1213 behaviour, i.e. an old hub without the marker (#1213 control)", async () => {
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).toBeNull(); // still the local-replay fallthrough
    expect(state.consecutiveFail).toBe(1); // still a markFail
  });

  it("marked, then unmarked: the marked 502 never fed the streak, so ONE unmarked failure does not flip (#1213)", async () => {
    const state = deadState();
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, { status: 502, headers: UPSTREAM_502_HEADERS });
    const r1 = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r1).not.toBeNull();
    expect(state.consecutiveFail).toBe(0);
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    const r2 = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r2).toBeNull();
    expect(state.consecutiveFail).toBe(1); // the hub's OWN failure still counts
    expect(state.alive).toBe(true); // …but the marked one did not bring it to the threshold
  });

  it("every marked 5xx status passes through — the marker, not one status, is the discriminator (#1213)", async () => {
    for (const status of [500, 502, 503, 504]) {
      const state = deadState();
      fetchImpl = async () =>
        new Response(UPSTREAM_502_BODY, { status, headers: UPSTREAM_502_HEADERS });
      const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
      expect(r).not.toBeNull();
      expect(r!.status).toBe(status);
      expect(r!.headers.get("x-claudish-upstream-error")).toBe("1");
      expect(state.consecutiveFail).toBe(0);
    }
  });

  it("a WRONG marker value on a 502 is inert — fallthrough, and the foreign value is not relayed as if it were ours (#1213)", async () => {
    fetchImpl = async () =>
      new Response(UPSTREAM_502_BODY, {
        status: 502,
        headers: { "content-type": "application/json", "x-claudish-upstream-error": "true" },
      });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(1);
  });

  it("a value that is not ours is never relayed as if it were: a passed-through 529 carrying a foreign header loses it (#1213)", async () => {
    fetchImpl = async () =>
      new Response(OVERLOAD_529_BODY, {
        status: 529,
        headers: { "content-type": "application/json", "x-claudish-upstream-error": "forged" },
      });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r!.status).toBe(529);
    // The rebuild carries the marker in its honoured form ONLY (5xx + our exact
    // value): a relay must not become the speaker of someone else's string.
    expect(r!.headers.get("x-claudish-upstream-error")).toBeNull();
    expect(state.consecutiveFail).toBe(0);
  });

  it("a MARKED 502 writes exactly ONE countable line — the instrument that counts pass-throughs (#1213)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    try {
      fetchImpl = async () =>
        new Response(UPSTREAM_502_BODY, { status: 502, headers: UPSTREAM_502_HEADERS });
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, deadState());
    } finally {
      console.log = realConsoleLog;
    }
    const own = lines.filter((l) => l.includes("#1213"));
    expect(own.length).toBe(1);
    expect(own[0]).toContain("hub HTTP 502");
    expect(own[0]).toContain("upstream error relayed by a live hub, marked");
    expect(own[0]).toContain("passed through to client, no local replay");
    // …and never the fallthrough line this one replaces.
    expect(lines.some((l) => l.includes("served LOCALLY"))).toBe(false);
  });

  it("POSITIVE CONTROL — an UNMARKED 502 writes the fallthrough line and NO #1213 line (the instrument discriminates)", async () => {
    const realConsoleLog = console.log;
    const lines: string[] = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    try {
      fetchImpl = async () =>
        new Response(UPSTREAM_502_BODY, {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, deadState());
    } finally {
      console.log = realConsoleLog;
    }
    expect(lines.some((l) => l.includes("#1213"))).toBe(false);
    expect(lines.some((l) => l.includes("hub HTTP 502") && l.includes("served LOCALLY"))).toBe(
      true
    );
  });

  it("a 4xx carrying the header stays on its ordinary 4xx path — passed through, unmarked, streak reset (#1213)", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad" } }),
        {
          status: 400,
          headers: { "content-type": "application/json", "x-claudish-upstream-error": "1" },
        }
      );
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    expect(r).not.toBeNull();
    expect(r!.status).toBe(400);
    expect(r!.headers.get("x-claudish-upstream-error")).toBeNull(); // the hub marks 5xx only
    expect(state.consecutiveFail).toBe(0);
  });

  it("success resets the failure streak", async () => {
    const state = deadState();
    state.consecutiveFail = 1; // one prior failure
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).not.toBeNull();
    expect(state.consecutiveFail).toBe(0);
  });

  it("4xx is passed through (not retried) as a real client error", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ error: "bad request" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    const state = deadState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(r).not.toBeNull();
    expect(r!.status).toBe(400);
    expect(state.consecutiveFail).toBe(0); // 4xx is not a hub-health failure
  });
});

describe("forwardToUpstream — connect retry (#80 part 2)", () => {
  // The container → host.docker.internal tunnel resets chronically (~1 per 8 min
  // measured over 12 h, 87 failures, hub answering /health in 4 ms throughout).
  // A connect failure is fast, so one retry absorbs the blip — and an absorbed
  // blip feeds neither the hysteresis nor the local-cascade diversion.
  function freshState(): RelayState {
    return createRelayState({ upstream: "http://hub:3000" });
  }

  it("a connect failure is retried once; success on retry forwards and does NOT markFail", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      if (calls === 1) throw new Error("The socket connection was closed unexpectedly.");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(calls).toBe(2);
    expect(r).not.toBeNull();
    expect(state.consecutiveFail).toBe(0); // absorbed: no hysteresis food
    expect(state.alive).toBe(true);
  });

  it("both attempts fail → falls through to local and marks ONE failure (not two)", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      throw new Error("ECONNREFUSED");
    };
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(calls).toBe(2);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(1); // per-request, not per-attempt
  });

  it("a header deadline is NOT retried — one attempt only (retrying would double the stall)", async () => {
    let calls = 0;
    fetchImpl = async (_url: any, init: any) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
      });
    };
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 50);
    expect(calls).toBe(1);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(0); // a deadline is not liveness evidence (existing rule)
  });

  it("an HTTP 500 is NOT retried — the hub answered, hysteresis owns it", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return new Response("boom", { status: 500 });
    };
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(calls).toBe(1);
    expect(r).toBeNull();
    expect(state.consecutiveFail).toBe(1);
  });
});

describe("forwardToUpstream — a runtime fetch timeout is a header deadline (#1590)", () => {
  // Bun bounds the wait for the response headers itself (~300 s on 1.4.5,
  // enforced by a sweep about every 60 s — measured on the ai-01 sidecar image)
  // and reports `TimeoutError`, not the `AbortError` our own controller raises.
  // On 08/12 the catch read that as a connect failure: each slow request was
  // re-POSTed to a hub whose provider was already slow, then replayed locally at
  // the 360 s deadline — 37 duplicate requests in 11 minutes (16:15-16:26Z).
  function freshState(): RelayState {
    return createRelayState({ upstream: "http://hub:3000" });
  }
  const runtimeTimeout = async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };

  it("is NOT retried — one upstream call only (a re-POST doubles a stalled request)", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(calls).toBe(1);
    expect(r).toBeNull();
  });

  it("is not liveness evidence — no markFail, the relay stays NOMINAL", async () => {
    fetchImpl = runtimeTimeout;
    const state = freshState();
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(state.consecutiveFail).toBe(0);
    expect(state.alive).toBe(true);
  });

  it("is labelled a header timeout, with the wait it actually spent, never `connect:`", async () => {
    fetchImpl = runtimeTimeout;
    const state = freshState();
    const consoleLines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      consoleLines.push(a.join(" "));
    };
    try {
      await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    } finally {
      console.log = origLog;
    }
    const line = consoleLines.find((l) => l.includes("header-timeout after"));
    expect(line).toBeDefined();
    expect(line).toContain("runtime fetch timeout");
    // The configured 360 000 ms is a number this request never reached.
    expect(line).not.toContain("360000ms");
    expect(consoleLines.some((l) => l.includes("connect:"))).toBe(false);
    expect(consoleLines.some((l) => l.includes("forward connect failed"))).toBe(false);
  });

  it("both forward legs disable the runtime bound — `timeout: false` on the wire", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return calls === 1 ? sseDyingResponse() : sseResponse(RECOVERED_SSE);
    };
    const state = freshState();
    await drainResponse(await forwardToUpstream(mockForwardContext({}), { model: "m" }, state));
    expect(calls).toBe(2); // original + the #170 re-forward
    expect(fetchCalls.map((c) => c.init.timeout)).toEqual([false, false]);
  });
});

describe("forwardToUpstream — a header deadline is not liveness evidence", () => {
  // The bound documents itself as "NOT a liveness detector — the heartbeat prober
  // owns that", yet its abort used to call markFail. So a slow PROVIDER drove the
  // HUB's state machine. On ai-01 (2026-08-24) that produced 23 header-deadline
  // fallthroughs in 24h — 21 of them one failure short of the threshold — and one
  // spurious 3m06s machine-wide AUTONOMOUS episode with the hub healthy throughout.
  function freshState(): RelayState {
    return createRelayState({ upstream: "http://hub:3000" });
  }

  /** A fetch that outlives the deadline, so the AbortController is what rejects. */
  const neverAnswers = async (_url: any, init: any) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
    });

  it("still falls through to local, so the request is served", async () => {
    fetchImpl = neverAnswers;
    const state = freshState();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 20);
    expect(r).toBeNull();
  });

  it("does not count against the hub", async () => {
    fetchImpl = neverAnswers;
    const state = freshState();
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 20);
    expect(state.consecutiveFail).toBe(0);
  });

  it("two in a row do not flip the machine to AUTONOMOUS", async () => {
    fetchImpl = neverAnswers;
    const state = freshState();
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 20);
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 20);
    expect(state.alive).toBe(true);
  });

  it("does not erase progress toward recovery", async () => {
    fetchImpl = neverAnswers;
    const state = freshState();
    state.consecutiveOk = 2; // two good heartbeats banked; recovery needs three
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 20);
    expect(state.consecutiveOk).toBe(2);
  });

  it("a genuinely refused connection still marks the hub down", async () => {
    // The other half of the split: this one IS liveness evidence and must keep
    // driving the hysteresis exactly as before.
    fetchImpl = async () => {
      throw new Error("ECONNREFUSED");
    };
    const state = freshState();
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    expect(state.consecutiveFail).toBe(2);
    expect(state.alive).toBe(false);
  });
});

describe("FORWARD_HEADERS_TIMEOUT_MS — must sit above real hub header latency", () => {
  it("covers the hub's full header-phase contract, not just ordinary first-byte latency (#320)", () => {
    // Two measurements set this pin, a decade apart in traffic shape:
    // 1. Ordinary traffic (ai-01 → models.myia.io, 2026-08-10): first byte at
    //    2.5/3.1/3.4/8.3s — why the old 5s bound was a bug (routine latency
    //    silently demoted requests to the local pipeline; liveness is the
    //    prober's job, not this bound's).
    // 2. GLM bursts (2026-10-03/04, #320 AC1): the hub LEGITIMATELY holds
    //    headers 35-92s in salves (queue to 221s), and its documented overload
    //    contract is transport 60s + patient backoff ~305s ≈ 6 min. A relay
    //    budget inside that contract amputates waits the hub is faithfully
    //    holding — the 30s value did exactly that.
    // The pin is the hub's own first-event watchdog (CLAUDISH_FIRST_EVENT_TIMEOUT_MS,
    // 300s default): cutting before it means the relay aborts waits the hub itself
    // has not yet given up on.
    expect(FORWARD_HEADERS_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000);
  });

  it("stays under the client's documented 10-min timeout", () => {
    // Past the client's own timeout the bound protects no one: the client has
    // abandoned the turn while the local replay never happens. MAX pins the ceiling.
    expect(FORWARD_HEADERS_TIMEOUT_MS).toBeLessThanOrEqual(600_000);
  });
});

/** A fetch that accepts the POST and never sends headers — only an abort ends it.
 * Models the #320 AC4 shape: a live connection, a hub that said nothing. */
function muteFetchImpl(): (url: any, init: any) => Promise<Response> {
  return (_url: any, init: any) =>
    new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () => {
        const e = new Error("The operation was aborted");
        (e as any).name = "AbortError";
        rej(e);
      });
    });
}

describe("#320 CLAUDISH_RELAY_HEADER_TIMEOUT_MS — configurable, empty-safe, bounded", () => {
  const KEY = "CLAUDISH_RELAY_HEADER_TIMEOUT_MS";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[KEY];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  it("unset yields the default", () => {
    delete process.env[KEY];
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
  });

  it('"" yields the default — the Number("") === 0 trap (#310 review)', () => {
    // Compose injects every listed name as "" by default. A naive
    // `raw ?? FORWARD_HEADERS_TIMEOUT_MS` passes "" through (not nullish),
    // Number("") === 0, and an unclamped read returns 0 — an instant-timeout
    // relay on every unconfigured container. This test is the AC2 pin: on that
    // mutated shape (guard dropped AND range clamp dropped) it goes red; the
    // range clamp below additionally pins "0" itself as out of range.
    process.env[KEY] = "";
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
  });

  it('"0" yields the default — there is no "off": an unbounded header wait is the never-hang violation the bound exists to prevent', () => {
    process.env[KEY] = "0";
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
  });

  it("garbage yields the default, never NaN", () => {
    process.env[KEY] = "360s"; // plausible hand-edit typo
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
  });

  it("out-of-range values yield the default (below MIN re-creates the 5s bug class; above MAX outlives the client)", () => {
    process.env[KEY] = String(MIN_FORWARD_HEADERS_TIMEOUT_MS - 1);
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
    process.env[KEY] = String(MAX_FORWARD_HEADERS_TIMEOUT_MS + 1);
    expect(resolveForwardHeadersTimeoutMs()).toBe(FORWARD_HEADERS_TIMEOUT_MS);
  });

  it("in-range values are honored, floored, boundaries inclusive", () => {
    process.env[KEY] = "45000";
    expect(resolveForwardHeadersTimeoutMs()).toBe(45_000);
    process.env[KEY] = "6000.9";
    expect(resolveForwardHeadersTimeoutMs()).toBe(6_000);
    process.env[KEY] = String(MIN_FORWARD_HEADERS_TIMEOUT_MS);
    expect(resolveForwardHeadersTimeoutMs()).toBe(MIN_FORWARD_HEADERS_TIMEOUT_MS);
    process.env[KEY] = String(MAX_FORWARD_HEADERS_TIMEOUT_MS);
    expect(resolveForwardHeadersTimeoutMs()).toBe(MAX_FORWARD_HEADERS_TIMEOUT_MS);
  });

  it("forwardToUpstream reads the env budget when no explicit one is passed (production wiring)", async () => {
    // The route calls forwardToUpstream WITHOUT a budget — the env must reach the
    // header phase through the parameter default. The env value here is MIN
    // (5000ms) because the resolver clamps anything shorter to the default — an
    // important property in itself (a sub-5s budget re-creates the 2026-08-10 bug
    // class), but one that makes this wiring proof a 5s wait. If the env were not
    // wired through the parameter default, this would wait the full 360s default
    // and time out red.
    process.env[KEY] = String(MIN_FORWARD_HEADERS_TIMEOUT_MS);
    fetchImpl = muteFetchImpl();
    const state = createRelayState({ upstream: "http://hub:3000" });
    const t0 = Date.now();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state);
    const dt = Date.now() - t0;
    expect(r).toBeNull();
    expect(dt).toBeGreaterThanOrEqual(4_000); // it was the TIMER that fired, not a fast error
    expect(dt).toBeLessThan(10_000); // ...and it was MIN's timer, not the 360s default
    // A header deadline is liveness-neutral (prober owns liveness): no markFail.
    expect(state.consecutiveFail).toBe(0);
  }, 15_000);

  it("a mute upstream behind a live hub still ends the client turn within the budget — never-hang (#320 AC4)", async () => {
    // The bound is a BACKSTOP (the hub's own /health stall detector owns the wedge
    // verdict), but it must still bound: a black-holed connection can hang a request
    // forever without it. Mutation pin: remove the bound (never arm the abort) and
    // the await below never settles — this test times out red.
    fetchImpl = muteFetchImpl();
    const state = createRelayState({ upstream: "http://hub:3000" });
    const t0 = Date.now();
    const r = await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 80);
    expect(r).toBeNull(); // fell through to local — the turn continues, bounded
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("the NOMINAL→AUTONOMOUS flip releases in-flight header waits with their own label (#323 B1)", async () => {
    // /health probes fail fast (the prober's evidence); /v1/messages stays mute,
    // so the forward sits in the header phase when the flip lands. At a 360s
    // budget the flip (~200s in production) is the FIRST thing that knows those
    // waits are dead — without the abort, every forward dispatched inside the
    // detection window sits out the full budget (review B1). Mutation pin: drop
    // the abort loop in markFail and this test times out red (60s budget never
    // fires inside the 20s window).
    fetchImpl = (url: any, init: any) => {
      if (String(url).endsWith("/health")) throw new Error("probe refused");
      return muteFetchImpl()(url, init);
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const consoleLines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      consoleLines.push(a.join(" "));
    };
    try {
      const t0 = Date.now();
      const pending = forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 60_000);
      await new Promise((r) => setTimeout(r, 30)); // reach the header wait
      await proberTick(state); // heartbeat failure #1
      await proberTick(state); // #2 → flip → the waiter is released
      const r = await pending;
      const dt = Date.now() - t0;
      expect(r).toBeNull();
      expect(dt).toBeLessThan(5_000); // released at the flip (~30ms), not the 60s budget
      expect(state.alive).toBe(false);
      // The two prober failures set consecutiveFail=2; the abort itself must not
      // count as a third failure — the flip already spoke, it is not new evidence.
      expect(state.consecutiveFail).toBe(2);
      // Distinct label: not "header-timeout" (that reads as latency) and not
      // "connect:" (that reads as transport and would feed the hysteresis).
      expect(consoleLines.some((l) => l.includes("aborted-on-autonomous"))).toBe(true);
      expect(consoleLines.some((l) => l.includes("header-timeout after"))).toBe(false);
    } finally {
      console.log = origLog;
    }
  }, 20_000);

  // #641 G4: re-armed — anthropic-sse's stream walk now invokes the re-forward
  // the deadline governs.
  it("a re-forward draws on the turn's ONE header deadline, not a fresh budget (#323 B2)", async () => {
    // Original forward: headers arrive instantly, the body dies pre-visible
    // (#170's trigger). The re-forward target is mute — only its abort ends it.
    // With the turn-wide 600ms deadline: ladder delay 400ms + ~200ms remaining
    // budget ≈ 600ms total. A fresh per-leg budget (the mutation) adds the full
    // 600ms at the re-forward → ~1000ms; the pin sits between at 800ms.
    let calls = 0;
    fetchImpl = (_url: any, init: any) => {
      calls++;
      if (calls === 1) return Promise.resolve(sseDyingResponse());
      return muteFetchImpl()(_url, init);
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const t0 = Date.now();
    const out = await drainResponse(
      await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 600)
    );
    const dt = Date.now() - t0;
    expect(calls).toBeGreaterThanOrEqual(2); // the death did trigger a re-forward
    expect(out).toContain("message_stop"); // finalized with the original death, not hung
    expect(dt).toBeLessThan(800); // the ONE deadline bounded the whole turn's header legs
  }, 20_000);
});

describe("CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS — WAN-tunable liveness bound", () => {
  // Why this exists (measured 2026-10-27, po-2027): the 4s default is a LAN
  // calibration. On a WAN edge whose headers measured 3 897 ms / 18 118 ms,
  // consecutive 4s timeouts flipped the node AUTONOMOUS every ~5-8 min for
  // 2h36 and served 102 responses locally, off-hub. The deep probe — a much
  // larger budget — answered every single time, so the edge was never down:
  // the bound was.
  const KEY = "CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[KEY];
    // The ceiling follows the resolved cadence (#1673): this block measures the
    // timeout knob at the DEFAULT cadence, so the startup memo is cleared.
    resetHeartbeatIntervalMsForTests();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    resetHeartbeatIntervalMsForTests();
  });

  it("unset yields the 4s LAN default", () => {
    delete process.env[KEY];
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it('"" yields the default — the Number("") === 0 trap (#310 review)', () => {
    // Compose injects every listed name as ""; Number("") === 0 would make every
    // unconfigured container's heartbeat time out instantly, flipping it
    // AUTONOMOUS on the first tick.
    //
    // NOT a mutation pin, and the reviewer measured it (ai-01, 2026-10-27):
    // dropping `raw.trim() === ""` leaves these tests GREEN, because 0 is
    // already caught downstream by `n < MIN` (2000). The empty guard is a
    // second belt over a case the range clamp covers — useful, not load-bearing.
    // The load-bearing guard is the range clamp pinned below.
    process.env[KEY] = "";
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it("garbage yields the default, never NaN", () => {
    process.env[KEY] = "9s"; // plausible hand-edit typo
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it("the MAX stays below the 10s tick interval — a longer budget would stack ticks, not measure them", () => {
    expect(MAX_RELAY_HEARTBEAT_TIMEOUT_MS).toBe(9_000); // cadence − 1 s, as the docs say
    expect(MAX_RELAY_HEARTBEAT_TIMEOUT_MS).toBeLessThan(10_000);
    process.env[KEY] = "9001";
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it("below MIN yields the default — a tighter bound re-creates the false-positive class", () => {
    process.env[KEY] = "1999";
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it("a WAN-sized value in range is honored, floored, boundaries inclusive", () => {
    // The boundaries are pinned as LITERALS: 2000..9000 is the range the compose
    // comment, `.env.sidecar.example` and the docs state. Comparing the resolver
    // to its own exported constants lets both drift together (a bench mutant
    // moved MIN to 2001 and this file stayed green).
    expect(MIN_RELAY_HEARTBEAT_TIMEOUT_MS).toBe(2_000);
    process.env[KEY] = "9000";
    expect(resolveHeartbeatTimeoutMs()).toBe(9_000);
    process.env[KEY] = "6000.9";
    expect(resolveHeartbeatTimeoutMs()).toBe(6_000);
    process.env[KEY] = "2000";
    expect(resolveHeartbeatTimeoutMs()).toBe(2_000);
  });

  it("the heartbeat arms the RESOLVED budget — the knob reaches the fetch, on every tick (#711)", async () => {
    // The resolver pins above alone let this through: on THIS base the knob
    // was promised by `.env.sidecar.example` while the heartbeat still armed
    // the 4 s constant, so a seat that set it changed nothing. A stub that
    // replaces what the real function replaces is the only honest one here:
    // the budget is readable on the argument `AbortSignal.timeout` receives.
    const armed: number[] = [];
    const signalCtor = AbortSignal as unknown as { timeout: (ms: number) => AbortSignal };
    const realTimeout = signalCtor.timeout;
    signalCtor.timeout = (ms) => {
      armed.push(ms);
      return realTimeout.call(AbortSignal, 1_000_000);
    };
    try {
      fetchImpl = async (url) =>
        String(url).endsWith("/health")
          ? new Response(JSON.stringify({ status: "ok", instanceId: "hub-abc" }), {
              headers: { "content-type": "application/json" },
            })
          : sseResponse("");
      process.env[KEY] = "9000";
      expect(await heartbeat(createRelayState({ upstream: "http://hub:3000" }))).toBe(true);
      // Read again on the next tick: the operator turns it mid-incident.
      process.env[KEY] = "6000";
      expect(await heartbeat(createRelayState({ upstream: "http://hub:3000" }))).toBe(true);
      delete process.env[KEY];
      expect(await heartbeat(createRelayState({ upstream: "http://hub:3000" }))).toBe(true);
    } finally {
      signalCtor.timeout = realTimeout;
    }
    expect(armed).toEqual([9_000, 6_000, 4_000]);
  });
});

describe("CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS — the prober's cadence (#1673)", () => {
  // Why this exists (measured 2026-12-12, po-2027, issue #1673): the hub's
  // published port holds a NEW connection's answer for 2.4-7.4 s — up to 23.8 s
  // through the models.myia.io gate — while an ESTABLISHED connection answers
  // in ~112 ms. The seat's 9 s heartbeat budget sits inside that distribution:
  // six AUTONOMOUS episodes in 4h20, every one of them a heartbeat timeout. The
  // edge was never down — the bound was. The cadence carries the bound: the
  // timeout's ceiling is DERIVED from it (interval − 1 s).
  const KEY = "CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS";
  const TIMEOUT_KEY = "CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS";
  let saved: string | undefined;
  let savedTimeout: string | undefined;

  beforeEach(() => {
    saved = process.env[KEY];
    savedTimeout = process.env[TIMEOUT_KEY];
    resetHeartbeatIntervalMsForTests();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    if (savedTimeout === undefined) delete process.env[TIMEOUT_KEY];
    else process.env[TIMEOUT_KEY] = savedTimeout;
    resetHeartbeatIntervalMsForTests();
  });

  it("absent yields the 10s cadence — the current behaviour, unchanged", () => {
    delete process.env[KEY];
    expect(resolveHeartbeatIntervalMs()).toBe(10_000);
    expect(getHeartbeatIntervalMs()).toBe(10_000);
  });

  it('"" yields the default — the Number("") === 0 trap (#310 review)', () => {
    process.env[KEY] = "";
    expect(resolveHeartbeatIntervalMs()).toBe(10_000);
  });

  it("garbage and out-of-range values yield the default, never NaN", () => {
    process.env[KEY] = "25s"; // plausible hand-edit typo
    expect(resolveHeartbeatIntervalMs()).toBe(10_000);
    process.env[KEY] = "4999";
    expect(resolveHeartbeatIntervalMs()).toBe(10_000);
    process.env[KEY] = "60001";
    expect(resolveHeartbeatIntervalMs()).toBe(10_000);
  });

  it("a value in range is honored, floored, boundaries inclusive", () => {
    // LITERALS, as in the timeout block: 5000..60000 is the range the docs state.
    expect(MIN_RELAY_HEARTBEAT_INTERVAL_MS).toBe(5_000);
    expect(MAX_RELAY_HEARTBEAT_INTERVAL_MS).toBe(60_000);
    process.env[KEY] = "25000";
    expect(resolveHeartbeatIntervalMs()).toBe(25_000);
    process.env[KEY] = "25000.9";
    expect(resolveHeartbeatIntervalMs()).toBe(25_000); // a setInterval takes an integer
    process.env[KEY] = "5000";
    expect(resolveHeartbeatIntervalMs()).toBe(5_000);
    process.env[KEY] = "60000";
    expect(resolveHeartbeatIntervalMs()).toBe(60_000);
  });

  it("the timeout's ceiling follows the cadence — interval − 1 s, so a longer cadence can carry a longer budget", () => {
    delete process.env[KEY];
    resetHeartbeatIntervalMsForTests();
    expect(resolveMaxHeartbeatTimeoutMs()).toBe(9_000);
    process.env[KEY] = "25000";
    resetHeartbeatIntervalMsForTests();
    expect(resolveMaxHeartbeatTimeoutMs()).toBe(24_000);
    process.env[TIMEOUT_KEY] = "24000";
    expect(resolveHeartbeatTimeoutMs()).toBe(24_000);
    process.env[TIMEOUT_KEY] = "24001"; // one ms above the ceiling
    expect(resolveHeartbeatTimeoutMs()).toBe(4_000);
  });

  it("the cadence is read ONCE at startup — a mid-process change does not move it", () => {
    process.env[KEY] = "25000";
    expect(getHeartbeatIntervalMs()).toBe(25_000);
    process.env[KEY] = "30000";
    expect(getHeartbeatIntervalMs()).toBe(25_000); // still the startup value
  });
});

describe("#1681 — the resolved cadence reaches the prober (the wiring, not the resolvers)", () => {
  // Why this exists (myia-ai-01, mutation bench on #1678's head 75545a77): the
  // pins above cover the RESOLVERS. None called `startUpstreamProber`, the one
  // place the resolved cadence is applied, so three mutants of relay.ts survived
  // a green relay.test.ts: the tick AND the boot line back on the 10 s constant
  // (W1a), the boot line announcing the resolved cadence while the tick kept
  // 10 s (W1b), and the boot line without `heartbeat_interval=` (W7). W1b is the
  // one to care about: that boot line is the fleet's only evidence, after a
  // recreate, that the cadence landed (#310: the env is fixed at create time).
  const KEY = "CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[KEY];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    resetHeartbeatIntervalMsForTests();
  });

  /**
   * `startUpstreamProber` with the timer and the console held: the delay it
   * asked the timer for, what it printed, and which requests its boot-time tick
   * sent. The hub is a healthy stub, so the boot tick ends on the nominal path.
   * Everything the call does happens before it returns, so the globals are
   * put back in the same synchronous turn — nothing is held across an await,
   * where a leftover of another test could meet the stand-ins (#1076).
   */
  function boot(env: string | undefined): { delays: number[]; lines: string[]; urls: string[] } {
    if (env === undefined) delete process.env[KEY];
    else process.env[KEY] = env;
    resetHeartbeatIntervalMsForTests();
    fetchImpl = async (url) =>
      String(url).endsWith("/health")
        ? new Response(
            JSON.stringify({ status: "ok", instanceId: "11111111-1111-4111-8111-111111111111" }),
            {
              headers: { "content-type": "application/json" },
            }
          )
        : sseResponse("event: message_stop\ndata: {}\n\n");
    const delays: number[] = [];
    const lines: string[] = [];
    const realConsoleLog = console.log;
    const timers = globalThis as unknown as {
      setInterval: typeof setInterval;
      clearInterval: typeof clearInterval;
    };
    const realSetInterval = timers.setInterval;
    const realClearInterval = timers.clearInterval;
    const held: (fn: () => void, ms: number) => number = (_fn, ms) => {
      delays.push(ms);
      return 0;
    };
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    timers.setInterval = held as unknown as typeof setInterval;
    timers.clearInterval = (() => {}) as unknown as typeof clearInterval;
    try {
      const stop = startUpstreamProber(createRelayState({ upstream: "http://hub:3000" }));
      // Both happen inside the call: the schedule, and the boot tick's one request.
      const urls = fetchCalls.map((c) => c.url);
      stop();
      return { delays, lines, urls };
    } finally {
      timers.setInterval = realSetInterval;
      timers.clearInterval = realClearInterval;
      console.log = realConsoleLog;
    }
  }

  function bootLines(lines: string[]): string[] {
    return lines.filter((l) => l.includes("[Relay] sidecar mode:"));
  }

  it("at 25 s: the tick is scheduled at the resolved cadence, the boot line names it, and the boot tick fires at once", () => {
    const { delays, lines, urls } = boot("25000");
    expect(delays).toEqual([25_000]);
    expect(bootLines(lines)).toHaveLength(1);
    expect(bootLines(lines)[0]).toContain("heartbeat_interval=25000ms");
    expect(urls).toEqual(["http://hub:3000/health"]);
  });

  it("absent: 10 s on the tick and in the boot line — the current behaviour", () => {
    const { delays, lines } = boot(undefined);
    expect(delays).toEqual([10_000]);
    expect(bootLines(lines)).toHaveLength(1);
    expect(bootLines(lines)[0]).toContain("heartbeat_interval=10000ms");
  });
});

describe("the cadence's price — measured through the real prober tick (#1673)", () => {
  // The two latencies the #1673 price sentence states, MEASURED rather than
  // asserted by hand: the real `proberTick` is driven with a virtual clock
  // (`Date.now` is the only time source the hysteresis reads — relay.ts
  // `lastFlipAt` and the cooldown check) and a stubbed hub that either
  // refuses the connection, answers nothing (the heartbeat's budget expires)
  // or answers.
  //
  // Why a test and not a sentence: the price is what an operator decides
  // against, and neither half of it is obvious. The flip is 1-2 failing
  // cadences plus the failing heartbeat's own budget; the return is NOT its
  // mirror — the 60 s cooldown dominates it and only a TICK can notice it
  // has expired. A seat that raises the cadence to carry a bigger budget
  // pays both.
  const INTERVAL_KEY = "CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS";
  const TIMEOUT_KEY = "CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS";
  let savedInterval: string | undefined;
  let savedTimeout: string | undefined;
  let realNow: () => number;
  let fakeNow = 0;

  beforeEach(() => {
    savedInterval = process.env[INTERVAL_KEY];
    savedTimeout = process.env[TIMEOUT_KEY];
    realNow = Date.now;
    fakeNow = 0;
    (Date as unknown as { now: () => number }).now = () => fakeNow;
  });

  afterEach(() => {
    (Date as unknown as { now: () => number }).now = realNow;
    if (savedInterval === undefined) delete process.env[INTERVAL_KEY];
    else process.env[INTERVAL_KEY] = savedInterval;
    if (savedTimeout === undefined) delete process.env[TIMEOUT_KEY];
    else process.env[TIMEOUT_KEY] = savedTimeout;
    resetHeartbeatIntervalMsForTests();
  });

  /**
   * One run: the hub dies 1 ms after a tick, then comes back
   * `returnAfterFlipMs` after the flip. Returns the two latencies, measured
   * from the hub's death and from the hub's return.
   */
  async function price(opts: {
    intervalMs: number;
    timeoutMs: number;
    mute: boolean;
    returnAfterFlipMs: number;
  }): Promise<{ flipMs: number; returnMs: number }> {
    process.env[INTERVAL_KEY] = String(opts.intervalMs);
    process.env[TIMEOUT_KEY] = String(opts.timeoutMs);
    resetHeartbeatIntervalMsForTests();
    const budget = resolveHeartbeatTimeoutMs();
    expect(budget).toBe(opts.timeoutMs); // the ceiling must allow it
    let hubAlive = true;
    fetchImpl = async (url: any) => {
      if (String(url).endsWith("/health")) {
        if (hubAlive) {
          return new Response(
            JSON.stringify({ status: "ok", instanceId: "11111111-1111-4111-8111-111111111111" }),
            { headers: { "content-type": "application/json" } }
          );
        }
        if (opts.mute) {
          // The hub answers nothing: the heartbeat's own budget expires. In
          // virtual time the budget is spent before the throw.
          fakeNow += budget;
          throw new Error("simulated mute (headers never came)");
        }
        throw new Error("simulated connection refused");
      }
      // The deep probe's POST → message_stop = liveness.
      return sseResponse(RECOVERED_SSE);
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    await proberTick(state); // tick 0: the hub is alive, the seat is NOMINAL
    fakeNow += 1; // the hub dies 1 ms after that tick
    hubAlive = false;

    let flippedAt = -1;
    let k = 1;
    for (; k <= 100; k++) {
      fakeNow = k * opts.intervalMs;
      await proberTick(state);
      if (!state.alive) {
        flippedAt = fakeNow;
        break;
      }
    }
    expect(flippedAt).toBeGreaterThan(0);
    const flipMs = flippedAt - 1; // from the hub's death

    const returnedAt = flippedAt + opts.returnAfterFlipMs;
    hubAlive = true;
    let returned = -1;
    for (let j = k + 1; j <= 200; j++) {
      fakeNow = j * opts.intervalMs;
      if (fakeNow < returnedAt) continue; // the hub is not back yet
      await proberTick(state);
      if (state.alive) {
        returned = fakeNow;
        break;
      }
    }
    expect(returned).toBeGreaterThan(0);
    return { flipMs, returnMs: returned - returnedAt };
  }

  it("the flip costs 1-2 failing cadences plus the failing heartbeat's budget", async () => {
    const refused = await price({
      intervalMs: 10_000,
      timeoutMs: 4_000,
      mute: false,
      returnAfterFlipMs: 61_000,
    });
    expect(refused.flipMs).toBeGreaterThanOrEqual(10_000);
    expect(refused.flipMs).toBeLessThanOrEqual(20_000);
    const mute = await price({
      intervalMs: 10_000,
      timeoutMs: 4_000,
      mute: true,
      returnAfterFlipMs: 61_000,
    });
    expect(mute.flipMs).toBeGreaterThanOrEqual(14_000);
    expect(mute.flipMs).toBeLessThanOrEqual(24_000);
  });

  it("at 25 s with a 24 s budget the flip costs 25-50 s, or 49-74 s when the hub answers nothing", async () => {
    const refused = await price({
      intervalMs: 25_000,
      timeoutMs: 24_000,
      mute: false,
      returnAfterFlipMs: 61_000,
    });
    expect(refused.flipMs).toBeGreaterThanOrEqual(25_000);
    expect(refused.flipMs).toBeLessThanOrEqual(50_000);
    const mute = await price({
      intervalMs: 25_000,
      timeoutMs: 24_000,
      mute: true,
      returnAfterFlipMs: 61_000,
    });
    expect(mute.flipMs).toBeGreaterThanOrEqual(49_000);
    expect(mute.flipMs).toBeLessThanOrEqual(74_000);
  });

  it("the return is NOT the mirror of the flip: the 60 s cooldown dominates it", async () => {
    // The hub is back the instant the seat flipped: the recovery waits for the
    // cooldown, and only a TICK can notice it has expired — 60 s at the 10 s
    // cadence, 75-76 s at 25 s.
    const refused10 = await price({
      intervalMs: 10_000,
      timeoutMs: 4_000,
      mute: false,
      returnAfterFlipMs: 1,
    });
    expect(refused10.returnMs).toBeGreaterThanOrEqual(59_000);
    expect(refused10.returnMs).toBeLessThanOrEqual(61_000);
    // A mute heartbeat's budget delayed the FLIP itself, off the tick grid.
    const mute10 = await price({
      intervalMs: 10_000,
      timeoutMs: 4_000,
      mute: true,
      returnAfterFlipMs: 1,
    });
    expect(mute10.returnMs).toBeGreaterThanOrEqual(65_000);
    expect(mute10.returnMs).toBeLessThanOrEqual(67_000);
    const refused25 = await price({
      intervalMs: 25_000,
      timeoutMs: 24_000,
      mute: false,
      returnAfterFlipMs: 1,
    });
    expect(refused25.returnMs).toBeGreaterThanOrEqual(74_000);
    expect(refused25.returnMs).toBeLessThanOrEqual(76_000);
  });

  it("a hub back AFTER the cooldown returns in 3 OK ticks — 20-30 s at 10 s, 50-75 s at 25 s", async () => {
    const at10 = await price({
      intervalMs: 10_000,
      timeoutMs: 4_000,
      mute: false,
      returnAfterFlipMs: 61_000,
    });
    expect(at10.returnMs).toBeGreaterThanOrEqual(20_000);
    expect(at10.returnMs).toBeLessThanOrEqual(31_000);
    const at25 = await price({
      intervalMs: 25_000,
      timeoutMs: 24_000,
      mute: false,
      returnAfterFlipMs: 61_000,
    });
    expect(at25.returnMs).toBeGreaterThanOrEqual(50_000);
    expect(at25.returnMs).toBeLessThanOrEqual(76_000);
  });
});

describe("forwardToUpstream — streaming (never-hang delegation)", () => {
  it("SSE response is routed through the passthrough and terminates", async () => {
    const sse =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","content":[]}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    fetchImpl = async () => sseResponse(sse);
    const state = createRelayState({ upstream: "http://hub:3000" });
    const r = await forwardToUpstream(mockForwardContext({}), { model: "glm-5.2" }, state);
    expect(r).not.toBeNull();
    expect(r!.headers.get("content-type")).toContain("text/event-stream");
    // Drain the piped stream to completion — must include a terminal message_stop
    // (never-hang: the passthrough always emits one) and not hang.
    const out = await r!.text();
    expect(out).toContain("message_stop");
    expect(state.consecutiveFail).toBe(0);
  });
});

describe("forwardToUpstream — header timeout must NOT truncate the body (regression)", () => {
  // Regression guard for the AbortSignal.timeout() trap: the forward fetch must
  // bound ONLY the header-fetch phase, never the body stream. A prior version used
  // signal: AbortSignal.timeout(5000), which keeps firing after headers arrive and
  // aborts the streaming body mid-flight — truncating EVERY real response at ~5s.
  // The fix clears the header timer the instant fetch() resolves. Here the header
  // timeout is a tiny 120ms and the terminal message_stop is emitted only at ~300ms
  // (well after it): with the bug the abort fires, the body errors, and "late" +
  // message_stop are lost; fixed, the full stream arrives.
  it("delivers content emitted after headerTimeoutMs (timer cleared once headers arrive)", async () => {
    const encoder = new TextEncoder();
    fetchImpl = async (_url: any, init: any) => {
      const signal: AbortSignal | undefined = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: message_start\ndata: {"type":"message_start","message":{"id":"m","content":[]}}\n\n' +
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"early"}}\n\n'
            )
          );
          // Real fetch errors the body stream when its signal fires — model that so
          // the buggy AbortSignal.timeout path would actually truncate here.
          if (signal) {
            signal.addEventListener("abort", () => {
              try {
                controller.error(new Error("aborted"));
              } catch {}
            });
          }
          setTimeout(() => {
            try {
              controller.enqueue(
                encoder.encode(
                  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"late"}}\n\n' +
                    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
                    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
                    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
                )
              );
              controller.close();
            } catch {}
          }, 300);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const state = createRelayState({ upstream: "http://hub:3000" });
    // 120ms header timeout << 300ms body tail: proves the body is unbounded by it.
    const r = await forwardToUpstream(mockForwardContext({}), { model: "glm-5.2" }, state, 120);
    expect(r).not.toBeNull();
    const out = await r!.text();
    expect(out).toContain("early");
    expect(out).toContain("late"); // emitted AFTER the header timeout → not truncated
    expect(out).toContain("message_stop");
  });
});

// ── deep probe: a quota wall is liveness, not death ────────────────
//
// The recovery gate asks the hub for one specific model. When that model's plan
// is spent the hub answers 429/402 — which it can only do by being alive. Reading
// that as "hub down" pins the sidecar in AUTONOMOUS, where it serves the SAME
// walled model locally and usually without a failover cascade. These pin both
// halves: the wall must open the gate, and the narrowness that keeps a burst,
// a bad key and a bad model id OUT of that verdict must survive.
describe("deep probe: quota wall vs hub death", () => {
  const state = () => createRelayState({ upstream: "http://hub:3000", proxyKey: "k" });

  it("treats a 429 naming a quota wall as proof the hub is alive", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({
          error: { message: "Your weekly quota for this plan has been exhausted." },
        }),
        { status: 429 }
      );
    expect(await deepProbe(state())).toBe(true);
  });

  it("treats 402 Payment Required as liveness too", async () => {
    fetchImpl = async () => new Response("insufficient balance", { status: 402 });
    expect(await deepProbe(state())).toBe(true);
  });

  it("does NOT treat a plain per-minute 429 burst as liveness", async () => {
    // No quota/plan wording: the hub may be flapping under load, and OK_THRESHOLD
    // exists precisely to keep waiting in that case.
    fetchImpl = async () =>
      new Response(JSON.stringify({ error: { message: "rate limit: 10 requests per minute" } }), {
        status: 429,
      });
    expect(await deepProbe(state())).toBe(false);
  });

  it("never launders a 401 into a health verdict, whatever the body says", async () => {
    // A bad proxy key is a wiring mistake. Returning to NOMINAL on it would relay
    // every request into a 401 wall instead of serving them locally.
    fetchImpl = async () => new Response("quota exhausted, weekly plan limit", { status: 401 });
    expect(await deepProbe(state())).toBe(false);
  });

  it("still requires a terminal message_stop on a 200", async () => {
    fetchImpl = async () =>
      sseResponse(
        'event: message_start\ndata: {"type":"message_start"}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      );
    expect(await deepProbe(state())).toBe(true);

    fetchImpl = async () => sseResponse('event: message_start\ndata: {"type":"message_start"}\n\n');
    expect(await deepProbe(state())).toBe(false); // truncated stream is not recovery
  });

  it("sends the proxy key, not an api key (x-api-key arms the hub native swap)", async () => {
    fetchImpl = async () => new Response("nope", { status: 500 });
    await deepProbe(state());
    expect(lastFetch!.url).toBe("http://hub:3000/v1/messages");
    expect(lastFetch!.init.headers["x-proxy-key"]).toBe("k");
    expect(lastFetch!.init.headers["x-api-key"]).toBeUndefined();
  });

  // #1535 (follow-up of the #1505 review): the deep probe IS a liveness probe,
  // so it must say so. A hub whose last step is saturated past its bound answers
  // a request WITHOUT `x-claudish-probe: 1` with a cap 529 (or holds it inside the
  // cap's wait); both read as "hub not alive", and the sidecar stays AUTONOMOUS
  // while the hub is fine — the exact #1239 failure. With the header the hub
  // serves the probe uncapped (C7 of proxy-server-last-step-cap-route.test.ts
  // pins that hub-side half).
  it("names itself a liveness probe on BOTH attempts, so the hub serves it uncapped (#1535)", async () => {
    fetchImpl = async () => new Response("nope", { status: 500 });
    await deepProbe(state()); // the first attempt fails, so the fallback one runs too
    expect(lastFetch!.init.headers["x-claudish-probe"]).toBe("1");
    const probes = fetchCalls.map(
      (c) => (c.init.headers as Record<string, string>)["x-claudish-probe"]
    );
    expect(probes.length).toBeGreaterThanOrEqual(2);
    for (const v of probes) expect(v).toBe("1");
  });

  // #1535 retouche (coordinator review): naming itself opts the probe into
  // MORE than the uncapped path. On the hub the same header makes a busy
  // nominal answer at once — overload patience skipped (composed-handler.ts,
  // #1239), recovery walk skipped (proxy-server.ts) — with a 529 carrying the
  // #1213 marker: "the pipeline spoke, its provider is busy". The watchdog
  // reads that as alive (claudish-watchdog.ps1); a probe that read it as death
  // would hold the sidecar AUTONOMOUS — the worse place to wait — through every
  // provider-busy minute, the defect the quota pins above fix for walls. Three
  // pins, one per conjunct of "status 529 AND the exact marker".
  const marked529 = (marker?: string) => {
    const headers: Record<string, string> = {};
    if (marker !== undefined) headers[UPSTREAM_ERROR_HEADER] = marker;
    return new Response(
      JSON.stringify({
        error: {
          type: "overloaded_error",
          message: "z.ai temporarily overloaded (concurrency limit) — please retry shortly",
        },
      }),
      { status: 529, headers }
    );
  };

  it("reads a MARKED 529 as liveness — the hub routed the request, its provider answered busy (#1535)", async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(" "));
    };
    try {
      fetchImpl = async () => marked529(UPSTREAM_ERROR_MARKER);
      expect(await deepProbe(state())).toBe(true);
    } finally {
      console.log = origLog;
    }
    // Liveness on the FIRST answer: no fallback request is spent on it.
    expect(fetchCalls.length).toBe(1);
    // Same shape as the quota line: names the marker, the model and the attempt.
    const verdict = lines.filter((l) => l.includes("deep probe: upstream answered 529 marked"));
    expect(verdict.length).toBe(1);
    expect(verdict[0]).toContain(`${UPSTREAM_ERROR_HEADER}: ${UPSTREAM_ERROR_MARKER}`);
    expect(verdict[0]).toContain("attempt 1/2");
    expect(verdict[0]).toMatch(/model=\S+, attempt 1\/2/);
  });

  it("still reads an UNMARKED 529 as a failure — the hub's own conversion is not a provider's answer (#1535)", async () => {
    fetchImpl = async () => marked529();
    expect(await deepProbe(state())).toBe(false);
    // Both attempts were spent looking for a real answer.
    expect(fetchCalls.length).toBe(2);
  });

  it("keeps a MARKED 5xx that is not a 529 a failure — the status conjunct is load-bearing (#1535)", async () => {
    // The shape #1213 was founded on: ONE provider dead on a live hub, its 502
    // relayed with the marker. The hub spoke, but its provider is down rather
    // than busy, and the hub only converts an overload to a 529 — so this is
    // not the answer the probe's own name bought. It stays a failure: the
    // fallback attempt still runs (a marked 502 alone would make this pass).
    fetchImpl = async () =>
      new Response("upstream connect error", {
        status: 502,
        headers: { [UPSTREAM_ERROR_HEADER]: UPSTREAM_ERROR_MARKER },
      });
    expect(await deepProbe(state())).toBe(false);
    expect(fetchCalls.length).toBe(2);
  });

  // #345: the probe is claudish's OWN traffic and must not arrive header-less —
  // it read as a phantom attribution lane until verify-machine-header.py learned
  // to separate it by shape.
  it("identifies itself with X-Claudish-Machine when CLAUDISH_MACHINE is set (#345)", async () => {
    const prev = process.env.CLAUDISH_MACHINE;
    try {
      process.env.CLAUDISH_MACHINE = "myia-po-2023";
      fetchImpl = async () => new Response("nope", { status: 500 });
      await deepProbe(state());
      expect(lastFetch!.init.headers["X-Claudish-Machine"]).toBe("myia-po-2023");
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_MACHINE;
      else process.env.CLAUDISH_MACHINE = prev;
    }
  });

  // #298 b1: the success line is the only evidence that names WHERE recovery
  // was measured (a direct upstream fetch, never the local cascade). Without
  // it, "probe ran, silently" and "recovery without a probe" read identical —
  // the false reading retracted on 06/10. One line per probe, success side
  // only; failures keep their existing per-reason lines.
  it("emits exactly one OK line on a SUCCESSFUL probe (#298 b1)", async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(" "));
    };
    try {
      fetchImpl = async () =>
        sseResponse(
          'event: message_start\ndata: {"type":"message_start"}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        );
      expect(await deepProbe(state())).toBe(true);
    } finally {
      console.log = origLog;
    }
    const ok = lines.filter((l) => l.includes("[Relay] deep probe OK — message_stop after"));
    expect(ok.length).toBe(1);
  });

  it("emits NO OK line on a failed probe — the failure line speaks (#298 b1)", async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(" "));
    };
    try {
      fetchImpl = async () => new Response("nope", { status: 500 });
      expect(await deepProbe(state())).toBe(false);
    } finally {
      console.log = origLog;
    }
    expect(lines.some((l) => l.includes("deep probe OK"))).toBe(false);
    expect(lines.some((l) => l.includes("deep probe failed"))).toBe(true);
  });

  it("sends NO machine header when CLAUDISH_MACHINE is unset or empty (#345)", async () => {
    const prev = process.env.CLAUDISH_MACHINE;
    try {
      // compose injects every listed name as at least "", and "" is NOT nullish
      // (#310) — an unset/empty name must yield NO header, never a `X-Claudish-
      // Machine: ` that the hub would file as a nameless machine.
      delete process.env.CLAUDISH_MACHINE;
      fetchImpl = async () => new Response("nope", { status: 500 });
      await deepProbe(state());
      expect(lastFetch!.init.headers["X-Claudish-Machine"]).toBeUndefined();

      process.env.CLAUDISH_MACHINE = "";
      await deepProbe(state());
      expect(lastFetch!.init.headers["X-Claudish-Machine"]).toBeUndefined();

      process.env.CLAUDISH_MACHINE = "   ";
      await deepProbe(state());
      expect(lastFetch!.init.headers["X-Claudish-Machine"]).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_MACHINE;
      else process.env.CLAUDISH_MACHINE = prev;
    }
  });

  // #613: the probe must measure the HUB's servability, not one provider's. A
  // concrete z.ai model gates recovery on z.ai — a z.ai-only outage with a
  // healthy hub keeps every sidecar AUTONOMOUS while the hub serves fine.
  describe("probe model (#613)", () => {
    // The FIRST request: since #636 a failed first attempt is retried on the
    // fallback model in the same tick, so `lastFetch` would answer for the
    // retry, not for the nominal attempt these pins are about.
    const bodyModel = (): string => callBodyModel(0);

    it("asks for a role-shaped id, not the z.ai sonnet nominal", async () => {
      fetchImpl = async () => new Response("nope", { status: 500 });
      await deepProbe(state());
      // RED on the pre-#613 code: the body carried the literal "glm-5.3", which
      // the hub resolves on the SONNET role — one provider deciding recovery.
      expect(bodyModel()).toBe("claude-haiku-4-5-20251001");
      expect(bodyModel()).not.toBe("glm-5.3");
    });

    it("honors CLAUDISH_RELAY_PROBE_MODEL, read per call", async () => {
      const prev = process.env.CLAUDISH_RELAY_PROBE_MODEL;
      try {
        process.env.CLAUDISH_RELAY_PROBE_MODEL = "glm-5.3"; // exact pre-#613 behavior
        fetchImpl = async () => new Response("nope", { status: 500 });
        await deepProbe(state());
        expect(bodyModel()).toBe("glm-5.3");

        process.env.CLAUDISH_RELAY_PROBE_MODEL = "swift-1.5-27b";
        fetchCalls = []; // the next deepProbe's first request, not this test's first
        await deepProbe(state());
        expect(bodyModel()).toBe("swift-1.5-27b");
      } finally {
        if (prev === undefined) delete process.env.CLAUDISH_RELAY_PROBE_MODEL;
        else process.env.CLAUDISH_RELAY_PROBE_MODEL = prev;
      }
    });

    it("treats empty and whitespace as unset", async () => {
      const prev = process.env.CLAUDISH_RELAY_PROBE_MODEL;
      try {
        // compose injects every listed name as at least "" (#310) — empty is not
        // a model name, it must not reach the hub as one.
        process.env.CLAUDISH_RELAY_PROBE_MODEL = "   ";
        fetchImpl = async () => new Response("nope", { status: 500 });
        await deepProbe(state());
        expect(bodyModel()).toBe("claude-haiku-4-5-20251001");
      } finally {
        if (prev === undefined) delete process.env.CLAUDISH_RELAY_PROBE_MODEL;
        else process.env.CLAUDISH_RELAY_PROBE_MODEL = prev;
      }
    });

    it("stays a DEEP probe: a tool call and a stream are still requested", async () => {
      fetchImpl = async () => new Response("nope", { status: 500 });
      await deepProbe(state());
      const b = JSON.parse(lastFetch!.init.body as string);
      // The anti-flap design is not in question here — only the model is (#613).
      expect(b.stream).toBe(true);
      expect(Array.isArray(b.tools)).toBe(true);
      expect(b.tools.length).toBeGreaterThan(0);
    });
  });

  // #636 review (option B): the probe sends NO `authorization` by design, so on
  // a hub WITHOUT a modelMap the haiku-shaped id stays NATIVE and attempt 1
  // collects a 503 refusal or a 401 — neither of which says the hub is down.
  // Read as death it pins the sidecar AUTONOMOUS for good after its next cut.
  // One retry, same tick, on a model the hub resolves on the SONNET role.
  describe("fallback attempt in the same tick (#636)", () => {
    const okStream = () =>
      sseResponse(
        'event: message_start\ndata: {"type":"message_start"}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      );
    /** Answer attempt 1 with `first`, attempt 2 (if any) with `second`. */
    const sequence = (first: () => Response, second: () => Response) => {
      let n = 0;
      fetchImpl = async () => (n++ === 0 ? first() : second());
    };

    it("retries a 503 on glm-5.3 in the same tick and reports true", async () => {
      sequence(
        () => new Response("native lane refused", { status: 503 }),
        () => okStream()
      );
      expect(await deepProbe(state())).toBe(true);
      expect(fetchCalls.length).toBe(2);
      expect(callBodyModel(0)).toBe("claude-haiku-4-5-20251001");
      expect(callBodyModel(1)).toBe("glm-5.3");
    });

    it("retries a 401 the same way — the native shape that motivated the review", async () => {
      sequence(
        () => new Response("invalid api key", { status: 401 }),
        () => okStream()
      );
      expect(await deepProbe(state())).toBe(true);
      expect(fetchCalls.length).toBe(2);
      expect(callBodyModel(1)).toBe("glm-5.3");
    });

    it("sends exactly TWO requests when both attempts fail — never a third", async () => {
      sequence(
        () => new Response("down", { status: 503 }),
        () => new Response("down", { status: 503 })
      );
      expect(await deepProbe(state())).toBe(false);
      expect(fetchCalls.length).toBe(2);
    });

    it("spends NO fallback when the nominal attempt passes", async () => {
      fetchImpl = async () => okStream();
      expect(await deepProbe(state())).toBe(true);
      expect(fetchCalls.length).toBe(1);
    });

    it("spends NO fallback on a quota wall — that is liveness on the first answer", async () => {
      fetchImpl = async () => new Response("weekly plan quota exhausted", { status: 429 });
      expect(await deepProbe(state())).toBe(true);
      expect(fetchCalls.length).toBe(1);
    });

    it("honors CLAUDISH_RELAY_PROBE_FALLBACK_MODEL, read per call", async () => {
      const prev = process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL;
      try {
        process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL = "mmc@MiniMax-M3";
        sequence(
          () => new Response("down", { status: 503 }),
          () => okStream()
        );
        expect(await deepProbe(state())).toBe(true);
        expect(callBodyModel(1)).toBe("mmc@MiniMax-M3");
      } finally {
        if (prev === undefined) delete process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL;
        else process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL = prev;
      }
    });

    it("treats empty and whitespace as unset — the built-in glm-5.3", async () => {
      const prev = process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL;
      try {
        // compose injects every listed name as at least "" (#310); an empty
        // value is not a model name and must never reach the hub as one.
        process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL = "   ";
        sequence(
          () => new Response("down", { status: 503 }),
          () => okStream()
        );
        expect(await deepProbe(state())).toBe(true);
        expect(callBodyModel(1)).toBe("glm-5.3");
      } finally {
        if (prev === undefined) delete process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL;
        else process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL = prev;
      }
    });

    it("names the model that decided, on the line the operator reads", async () => {
      const lines: string[] = [];
      const origLog = console.log;
      console.log = (...a: unknown[]) => {
        lines.push(a.join(" "));
      };
      try {
        sequence(
          () => new Response("native lane refused", { status: 503 }),
          () => okStream()
        );
        expect(await deepProbe(state())).toBe(true);
      } finally {
        console.log = origLog;
      }
      const ok = lines.filter((l) => l.includes("[Relay] deep probe OK"));
      expect(ok.length).toBe(1); // one probe, one OK line — the attempt's own
      expect(ok[0]).toContain("glm-5.3"); // it was the fallback that passed
      // …and the failed first attempt is named on its own line, with both models.
      expect(
        lines.some(
          (l) =>
            l.includes("first attempt on claude-haiku-4-5-20251001 failed") &&
            l.includes("second attempt on glm-5.3 in the same tick")
        )
      ).toBe(true);
    });
  });
});

// ── relayHealthFields (#157): /health must say the ROLE, origin-only ──
//
// 2026-09-19: a hub recreated as a relay forwarding to itself (ARR loops back)
// answered `200 {"status":"ok"}` for 4h40 while flapping 193 AUTONOMOUS
// transitions — the flap WAS the service, so every prober, hysteresis and
// consumer was structurally blind. The role makes the wrong-role node visible
// in one call. `/health` is unauthenticated, so the upstream publishes its
// ORIGIN only — userinfo there (documented SearXNG form) would be a leak.
describe("relayHealthFields", () => {
  it("reports hub + null upstream with no relay configured", () => {
    expect(relayHealthFields(undefined)).toEqual({ role: "hub", upstream: null });
    expect(
      relayHealthFields({ ...createRelayState({ upstream: "http://h:1" }), upstream: "" })
    ).toEqual({ role: "hub", upstream: null });
  });

  it("reports relay-nominal while the prober holds the upstream alive", () => {
    const s = createRelayState({ upstream: "https://models.myia.io" });
    expect(relayHealthFields(s)).toEqual({
      role: "relay-nominal",
      upstream: "https://models.myia.io",
    });
  });

  it("reports relay-autonomous once hysteresis has flipped", () => {
    const s = createRelayState({ upstream: "http://192.168.0.50:3000" });
    s.alive = false;
    expect(relayHealthFields(s)).toEqual({
      role: "relay-autonomous",
      upstream: "http://192.168.0.50:3000",
    });
  });

  it("publishes only the ORIGIN of an upstream carrying userinfo — /health is unauthenticated", () => {
    const s = createRelayState({ upstream: "https://user:secret@hub.example:3000" });
    const fields = JSON.stringify(relayHealthFields(s));
    expect(fields).not.toContain("user:secret");
    expect(relayHealthFields(s).upstream).toBe("https://hub.example:3000");
  });

  it("never throws on an unparseable upstream, and still strips userinfo", () => {
    const s = createRelayState({ upstream: "https://user:secret@not a url" });
    const fields = relayHealthFields(s);
    expect(fields.role).toBe("relay-nominal");
    expect(JSON.stringify(fields)).not.toContain("user:secret");
  });

  // Review of #159 (ai-01, 2026-09-20): the two conditions had to MEET for the
  // strip to leak — an unparseable upstream AND an unencoded `@` in the
  // password. `new URL` resolves that form on the last `@`, so the parsable
  // branch was always safe and only the fallback republished a tail
  // (`https://ss@not a url`). Positive control: the same password on a
  // PARSABLE upstream must also come back clean, or this test would pass on a
  // regex that never runs.
  it("strips a password containing an unencoded @, on BOTH branches", () => {
    const parsable = createRelayState({ upstream: "https://user:p@ss@hub.example:3000" });
    expect(relayHealthFields(parsable).upstream).toBe("https://hub.example:3000");

    const unparseable = createRelayState({ upstream: "https://user:p@ss@not a url" });
    const out = relayHealthFields(unparseable).upstream!;
    expect(out).toBe("https://not a url");
    expect(out).not.toContain("@");
  });

  it("leaves an upstream with no userinfo untouched", () => {
    const s = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(relayHealthFields(s).upstream).toBe("http://192.168.0.50:3000");
  });
});

// ── heartbeat self-loop detection (#156): identity, not string matching ──
//
// The 2026-09-19 shape — a hub recreated as a relay forwarding to ITSELF
// through a public URL (ARR loops back) — is invisible to every string
// comparison: nothing in "https://models.myia.io" resembles anything the
// process knows about itself. A per-process nonce published on /health makes
// the upstream RECOGNISABLE: same instanceId ⇒ the upstream IS this process.
// Detection must be conservative (the negatives below pin exactly what it must
// NOT see), and a detected loop must settle AUTONOMOUS — never flap, never
// refuse to serve.

describe("heartbeat — self-loop detection (#156)", () => {
  const realConsoleLog = console.log;
  let consoleLines: string[];

  beforeEach(() => {
    consoleLines = [];
    console.log = ((m: unknown) => {
      consoleLines.push(String(m));
    }) as typeof console.log;
  });
  afterEach(() => {
    console.log = realConsoleLog;
  });

  const selfMarkers = () => consoleLines.filter((l) => l.includes("resolves to SELF"));

  it("matching instanceId ⇒ heartbeat failed + exactly one forceConsole marker at the transition", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ status: "ok", instanceId: getInstanceId() }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "https://models.myia.io" });
    expect(await heartbeat(state)).toBe(false);
    expect(state.selfLoop).toBe(true);
    expect(selfMarkers()).toHaveLength(1);
    expect(selfMarkers()[0]).toContain("https://models.myia.io");
    // transition only — the second detection must not repeat the marker
    consoleLines = [];
    expect(await heartbeat(state)).toBe(false);
    expect(selfMarkers()).toHaveLength(0);
    expect(state.selfLoop).toBe(true);
  });

  it("negative: reply WITHOUT instanceId (older image) ⇒ not detected, verdict unchanged (true)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    expect(state.selfLoop).toBe(false);
    expect(selfMarkers()).toHaveLength(0);
  });

  it("negative: non-JSON 200 body ⇒ not detected, behaviour unchanged (true)", async () => {
    fetchImpl = async () =>
      new Response("OK", { status: 200, headers: { "content-type": "text/plain" } });
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    expect(state.selfLoop).toBe(false);
    expect(selfMarkers()).toHaveLength(0);
  });

  it("negative: a DIFFERENT instanceId (a real upstream) ⇒ not detected (true)", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ status: "ok", instanceId: "11111111-2222-3333-4444-555555555555" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    expect(state.selfLoop).toBe(false);
    expect(selfMarkers()).toHaveLength(0);
  });

  it("a plain !res.ok still fails with no marker (pre-#156 path untouched)", async () => {
    fetchImpl = async () => new Response("nope", { status: 503 });
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(false);
    expect(state.selfLoop).toBe(false);
    expect(selfMarkers()).toHaveLength(0);
  });

  it("an unreadable body is a FAILED heartbeat, not an undetected one", async () => {
    fetchImpl = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.error(new Error("aborted mid-body"));
          },
        }),
        { status: 200 }
      );
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(false);
    expect(state.selfLoop).toBe(false);
  });

  it("self-loop settles AUTONOMOUS via the real hysteresis (proberTick) and NEVER flaps", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ status: "ok", instanceId: getInstanceId() }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "https://models.myia.io" });
    await proberTick(state); // failure 1/2 — still nominal, marker fired
    expect(state.alive).toBe(true);
    expect(selfMarkers()).toHaveLength(1);
    await proberTick(state); // failure 2/2 → AUTONOMOUS
    expect(state.alive).toBe(false);
    expect(relayHealthFields(state).role).toBe("relay-autonomous");
    // every further tick keeps failing (the upstream is still ourselves) —
    // stable AUTONOMOUS, no recovery attempt, no flap, no repeated marker
    await proberTick(state);
    await proberTick(state);
    await proberTick(state);
    expect(state.alive).toBe(false);
    expect(selfMarkers()).toHaveLength(1);
  });

  it("a normal relay → real upstream stays nominal with selfLoop false (proberTick)", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ status: "ok", instanceId: "11111111-2222-3333-4444-555555555555" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    await proberTick(state);
    await proberTick(state);
    expect(state.alive).toBe(true);
    expect(state.selfLoop).toBe(false);
    expect(relayHealthFields(state).role).toBe("relay-nominal");
    expect(selfMarkers()).toHaveLength(0);
  });
});

// ── redactUpstreamForLog (#160): the LOG must not carry credentials either ──
//
// #159 fixed `/health`; the three log lines that interpolate `state.upstream`
// kept printing it verbatim — boot and both hysteresis transitions. `docker
// logs` is read by every cycle, quoted into dashboard reports and archived, so
// a credential printed there outlives the session that printed it.
//
// Two properties are being pinned, and they pull in opposite directions:
//   - a credential-free upstream comes back BYTE-IDENTICAL, so arming this on
//     the fleet changes no log line on any machine configured as they are today;
//   - a credentialed one loses userinfo but KEEPS host, port and path, because
//     that is what makes a misconfigured upstream diagnosable. Deliberately
//     wider than the origin-only `/health` field above.

describe("redactUpstreamForLog", () => {
  it("returns a credential-free upstream byte-identical (no fleet-wide log change)", () => {
    for (const u of [
      "http://192.168.0.50:3000",
      "http://host.docker.internal:3000",
      "https://models.example.io",
      "http://127.0.0.1:3002",
    ]) {
      expect(redactUpstreamForLog(u)).toBe(u);
    }
  });

  it("strips userinfo but keeps host, port and path", () => {
    expect(redactUpstreamForLog("https://user:secret@hub.example:3000")).toBe(
      "https://hub.example:3000"
    );
    expect(redactUpstreamForLog("https://user:secret@hub.example:3000/api")).toBe(
      "https://hub.example:3000/api"
    );
    expect(redactUpstreamForLog("https://user@hub.example:3000")).toBe("https://hub.example:3000");
  });

  // Same two-branch trap as `/health`: the leak needed an unparseable upstream
  // AND an unencoded `@` in the password. Positive control: the parsable branch
  // must also come back clean, or this test would pass on a regex never run.
  it("strips a password containing an unencoded @, on BOTH branches", () => {
    expect(redactUpstreamForLog("https://user:p@ss@hub.example:3000")).toBe(
      "https://hub.example:3000"
    );

    const out = redactUpstreamForLog("https://user:p@ss@not a url");
    expect(out).toBe("https://not a url");
    expect(out).not.toContain("@");
  });

  it("never throws, whatever it is handed", () => {
    for (const u of ["", "not a url", "://", "http://", "user:pass@host"]) {
      expect(() => redactUpstreamForLog(u)).not.toThrow();
    }
  });

  // The function being correct proves nothing about the CALL SITES, and the
  // call sites are where the leak lived. This pins them structurally, so a
  // future log line added verbatim fails here rather than on a hub's disk.
  it("no log line in relay.ts interpolates state.upstream verbatim", () => {
    const src = readFileSync(new URL("./relay.ts", import.meta.url), "utf-8");
    const logCalls = src.match(/log\(\s*`\[Relay\][^`]*`/g) ?? [];

    // Positive control: the matcher must find the log calls at all, and must
    // find the redacted form — otherwise "0 verbatim" would mean "0 matched".
    // 5 = boot + 2 hysteresis transitions (#160) + both #156 self-loop
    // transition lines; grows with every new redacted call site.
    expect(logCalls.length).toBeGreaterThan(3);
    expect(logCalls.filter((l) => l.includes("redactUpstreamForLog(state.upstream)")).length).toBe(
      5
    );

    const verbatim = logCalls.filter((l) => /\$\{state\.upstream\}/.test(l));
    expect(verbatim).toEqual([]);
  });
});

// ── #170: pre-visible upstream death → transparent re-forward ──────────────
//
// A hub restart cuts every in-flight SSE on every relaying machine at once.
// The streams that had not yet emitted anything are recoverable: nothing was
// forwarded, so the request can be re-issued without the client ever knowing.
// Before #170 the relay passed no `retryUpstream` at all — the opts comment
// read, literally, "absent = inert (relay, tests)".

/** Headers arrive, then the body dies having delivered nothing. */
function sseDyingResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("ECONNRESET (hub restart)"));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** Headers arrive and then nothing, ever — the mute-but-200 shape of #108. */
function sseMuteResponse(): Response {
  return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const RECOVERED_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_r","model":"m","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"served after the restart"}}\n\n' +
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

async function drainResponse(r: Response | null): Promise<string> {
  if (!r?.body) return "";
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

// #641 G4: re-armed — anthropic-sse's stream walk now invokes the pre-visible
// re-forward these pins exercise. Positive control: the kill-switch test at 0
// stays meaningful only once the mechanism itself exists.
describe("forwardToUpstream — pre-visible re-forward (#170)", () => {
  it("recovers a hub death that landed before any client-visible event", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return calls === 1 ? sseDyingResponse() : sseResponse(RECOVERED_SSE);
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(mockForwardContext({}), { model: "m" }, state)
    );
    expect(calls).toBe(2); // original + exactly one re-forward
    expect(out).toContain("served after the restart");
    expect(out).toContain("message_stop");
    // A recovery attempt is NOT a liveness measurement — same separation #80
    // part 2 established for the absorbed connect retry. Feeding the hysteresis
    // here would flip relays to AUTONOMOUS on the very blips this absorbs.
    expect(state.consecutiveFail).toBe(0);
  });

  it("re-forwards to the SAME path the client hit, not a hardcoded /v1/messages", async () => {
    const urls: string[] = [];
    let calls = 0;
    fetchImpl = async (url: any) => {
      urls.push(String(url));
      calls++;
      return calls === 1 ? sseDyingResponse() : sseResponse(RECOVERED_SSE);
    };
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    const state = createRelayState({ upstream: "http://hub:3000" });
    await drainResponse(await forwardToUpstream(c, { model: "m" }, state));
    expect(urls).toEqual([
      "http://hub:3000/v1/chat/completions",
      "http://hub:3000/v1/chat/completions",
    ]);
  });

  it("the re-forward is header-bounded — a hub that never answers cannot hang the turn", async () => {
    let calls = 0;
    fetchImpl = async (_url: any, init: any) => {
      calls++;
      if (calls === 1) return sseDyingResponse();
      // Second call: never resolves on its own. Only the AbortSignal ends it.
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const started = Date.now();
    const out = await drainResponse(
      await forwardToUpstream(mockForwardContext({}), { model: "m" }, state, 50)
    );
    expect(calls).toBe(2);
    // Finalized, not hung: the turn ends with a terminal event either way.
    expect(out).toContain("message_stop");
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it("the REPLACEMENT stream carries its own first-event watchdog (boundRetryUpstream)", async () => {
    // Without the wrap, a mute-but-200 replacement is unbounded and hangs the
    // client — the exact failure #108 confines, reintroduced by the recovery
    // path itself. Measured in review of #137: wrapper removed, the stream was
    // still open after 6s against a 1s window.
    const prev = process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS;
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "150";
    try {
      let calls = 0;
      fetchImpl = async () => {
        calls++;
        return calls === 1 ? sseDyingResponse() : sseMuteResponse();
      };
      const state = createRelayState({ upstream: "http://hub:3000" });
      const out = await drainResponse(
        await forwardToUpstream(mockForwardContext({}), { model: "m" }, state)
      );
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(out).toContain("message_stop");
    } finally {
      if (prev === undefined) delete process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS;
      else process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = prev;
    }
  }, 20_000);

  it("POSITIVE CONTROL — kill switch at 0 restores the pre-#170 relay behavior", async () => {
    process.env.CLAUDISH_PREVISIBLE_REFORWARD_MAX = "0";
    try {
      let calls = 0;
      fetchImpl = async () => {
        calls++;
        return calls === 1 ? sseDyingResponse() : sseResponse(RECOVERED_SSE);
      };
      const state = createRelayState({ upstream: "http://hub:3000" });
      const out = await drainResponse(
        await forwardToUpstream(mockForwardContext({}), { model: "m" }, state)
      );
      expect(calls).toBe(1); // no re-forward at all
      expect(out).not.toContain("served after the restart");
      expect(out).toContain("message_stop");
    } finally {
      delete process.env.CLAUDISH_PREVISIBLE_REFORWARD_MAX;
    }
  });
});

// ── #286: the passthrough's "nothing client-visible" predicates are
// wire-agnostic ────────────────────────────────────────────────────────────────
// Measured while writing #283's route-level control: a NOMINAL relay forwarding
// /v1/chat/completions pipes the hub's OpenAI-SSE body through
// createAnthropicPassthroughStream, whose #170 gate (`sawMessageStart ||
// highestSeenIndex !== -1 || lastBlockOpen`) is anthropic parser state that
// NEVER arms on the OpenAI wire. A graceful end after the FULL body was
// delivered read as "died before anything visible": 2 re-forwards, 3 hub
// requests, 3 copies of the content, then a synthetic "[Error: The model
// returned an empty response…]" tail in anthropic event format after the real
// [DONE]. The fix tracks forwardedAnyData at emitDataLine — the one choke
// point every data-line emission funnels through — so "nothing client-visible"
// means "no data line was FORWARDED", whatever its schema.

/** Spec-correct OpenAI SSE chunks (what the hub really answers on that route). */
function openaiChunkSse(marker: string): string {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-hub",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  return (
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: marker }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n"
  );
}

// #641 G4: re-armed — the wire-agnostic re-forward predicates run inside the
// parser's stream walk, now wired.
describe("forwardToUpstream — wire-agnostic re-forward predicates (#286)", () => {
  it("OpenAI wire: graceful end after the full body → NO re-forward, single copy, no empty-response tail", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return sseResponse(openaiChunkSse("FROM-THE-HUB"));
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    const out = await drainResponse(await forwardToUpstream(c, { model: "m" }, state));

    // Pre-fix this measured: calls=3, marker ×3, + the empty-response error text.
    expect(calls).toBe(1);
    expect(out.split("FROM-THE-HUB").length - 1).toBe(1);
    expect(out).toContain("[DONE]");
    expect(out).not.toContain("empty response");
    // #1578 B — never-hang intact AND no Anthropic frame on this wire (the
    // defect measured through the ai-01 sidecar): the stream terminates with
    // its own marker, and carries no `event:` line and no message_* type.
    expect(out).not.toContain("message_stop");
    expect(out).not.toContain("message_delta");
    expect(out).not.toMatch(/^event: /m);
    expect(out).not.toContain('"type":"ping"');
  });

  it("OpenAI wire: hub death BEFORE any chunk → the #170 recovery still fires across wires", async () => {
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return calls === 1
        ? sseDyingResponse()
        : sseResponse(openaiChunkSse("served after the restart"));
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    const out = await drainResponse(await forwardToUpstream(c, { model: "m" }, state));

    expect(calls).toBe(2); // original + exactly one re-forward — recovery preserved
    expect(out.split("served after the restart").length - 1).toBe(1);
  });

  it("OpenAI wire: a policy-refusal error chunk arriving AFTER content → surfaced, never retried", async () => {
    // Content first, then the in-stream error shape both wire parsers detect
    // (`data: {"error":…}`). Pre-fix, the #65 nothingVisible predicate was
    // anthropic parser state only → it retried the identical body with the
    // content already client-visible, duplicating what the client holds.
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return sseResponse(
        openaiChunkSse("PARTIAL-CONTENT").slice(
          0,
          openaiChunkSse("PARTIAL-CONTENT").indexOf("data: [DONE]")
        ) +
          `data: ${JSON.stringify({ error: { code: "invalid_prompt", message: "request rejected due to usage policy" } })}\n\n`
      );
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    const out = await drainResponse(await forwardToUpstream(c, { model: "m" }, state));

    expect(calls).toBe(1); // content already visible → the retry gate must stay shut
    expect(out).toContain("PARTIAL-CONTENT");
    expect(out.split("PARTIAL-CONTENT").length - 1).toBe(1);
    // #1578 B — on this wire the refusal rides its own dialect: the hub's error
    // chunk is forwarded verbatim (#65's "never silent"), then [DONE]. An
    // Anthropic notice here is a frame the client cannot parse.
    expect(out).toContain("invalid_prompt");
    expect(out).toContain("[DONE]");
    expect(out).not.toContain("policy refusal");
    expect(out).not.toContain("message_stop");
  });
});

// ── #1578 B: a relayed OpenAI route is framed as OpenAI, never as Anthropic ──
// Measured by Epita through the ai-01 sidecar (NOMINAL): `event: ping` /
// {"type":"ping"} lines and a terminal message_delta/message_stop pair mixed
// into the client's chat.completion.chunk stream, while a direct hub call on
// the same route shows zero `event:` lines. Cause: forwardToUpstream wrapped
// EVERY streamed response in createAnthropicPassthroughStream. Port of #1582
// (main) to this base: same pins, same mutants.
describe("forwardToUpstream — OpenAI wire framing (#1578 B)", () => {
  /** A context on the OpenAI route, the way a NOMINAL sidecar receives it. */
  function openAiContext(): ReturnType<typeof mockForwardContext> {
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    return c;
  }

  /** Capture everything the process writes to stdout for the duration of `fn`. */
  async function captureStdout(fn: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const stdout = process.stdout as unknown as { write: (chunk: unknown) => boolean };
    const realWrite = stdout.write.bind(stdout);
    stdout.write = (chunk) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      await fn();
    } finally {
      stdout.write = realWrite;
    }
    return lines;
  }

  it("the keepalive is an SSE comment (`: ping`), never an Anthropic event frame", async () => {
    fetchImpl = async () => sseResponse(openaiChunkSse("CHUNK"));
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(openAiContext(), { model: "m" }, state)
    );

    // The passthrough pings once at stream start (and every idle second): on
    // this wire it must be the comment form, which an SSE client ignores.
    expect(out.startsWith(": ping")).toBe(true);
    expect(out).not.toContain("event: ping");
    expect(out).not.toContain('"type":"ping"');
    expect(out).toContain("[DONE]");
  });

  it("a dead hub that cannot be re-forwarded still ends with [DONE], not message_stop", async () => {
    // Every attempt dies before any event: the #170 recovery runs out (bounded
    // ladder) and the stream must still terminate — in this wire's own dialect.
    fetchImpl = async () => sseDyingResponse();
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(openAiContext(), { model: "m" }, state)
    );

    expect(out).not.toContain("message_start");
    expect(out).not.toContain("message_stop");
    expect(out.trimEnd().endsWith("data: [DONE]")).toBe(true);
  }, 20_000);

  // ── Review pins (po-2025, 08/12): one per guard a mutant walked through ──
  // Each is red against its own mutant; the bench is in the PR #1582 thread.

  it("an upstream stream that already ends with [DONE] reaches the client with EXACTLY one", async () => {
    // Mutant: the upstream-`[DONE]` tracking dropped → the finalisation appends
    // its own marker and the client reads two end-of-stream lines.
    fetchImpl = async () => sseResponse(openaiChunkSse("ONE-ANSWER"));
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(openAiContext(), { model: "m" }, state)
    );

    expect(out.split("ONE-ANSWER").length - 1).toBe(1);
    expect(out.split("data: [DONE]").length - 1).toBe(1);
  });

  it("an `event:` line never reaches an OpenAI client: every frame is a data line or a comment", async () => {
    // An Anthropic-framed stream on the OpenAI route (older hub, provider
    // quirk). Mutants: the event-line drop removed → the held `event:` line is
    // flushed in front of its data line; the #772 coherence repair NOT skipped
    // under this framing → an `event:` line is synthesised in front of a chunk
    // whose top-level `type` names an Anthropic frame. Both halves, one pin.
    const anthropicFramed =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_old","content":[]}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OLD-HUB-FRAME"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    fetchImpl = async () => sseResponse(anthropicFramed);
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(openAiContext(), { model: "m" }, state)
    );

    expect(out).not.toMatch(/^event: /m);
    // The data lines themselves still go through: the guard removes the header,
    // never the payload.
    expect(out.split("OLD-HUB-FRAME").length - 1).toBe(1);
    const lines = out.split("\n").filter((l) => l.trim() !== "");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.startsWith("data: ") || line.startsWith(":")).toBe(true);
    }
    expect(out.split("data: [DONE]").length - 1).toBe(1);
  });

  it("a generic (non-policy) in-stream error chunk is forwarded verbatim, before the final [DONE]", async () => {
    // Mutant: the generic branch's verbatim forward dropped → the error chunk
    // is swallowed and the stream just ends, an unlabeled truncation.
    const chunks = openaiChunkSse("BEFORE-ERROR");
    const errLine = `data: ${JSON.stringify({ error: { type: "server_error", message: "BOOM-GENERIC" } })}`;
    let calls = 0;
    fetchImpl = async () => {
      calls++;
      return sseResponse(`${chunks.slice(0, chunks.indexOf("data: [DONE]"))}${errLine}\n\n`);
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    const out = await drainResponse(
      await forwardToUpstream(openAiContext(), { model: "m" }, state)
    );

    expect(calls).toBe(1); // a generic error is never retried (only a policy refusal is)
    expect(out.split("BEFORE-ERROR").length - 1).toBe(1);
    expect(out).toContain(errLine);
    expect(out.indexOf(errLine)).toBeLessThan(out.indexOf("data: [DONE]"));
    expect(out.split("data: [DONE]").length - 1).toBe(1);
    expect(out).not.toContain("message_stop");
    expect(out).not.toContain("message_delta");
  });

  it("the [ttft] marker still rides the OpenAI route, under the request's own number", async () => {
    // The instrument is framing-independent: the marker is written on the
    // first upstream `data:` line, whatever the wire, with the reqN the relayed
    // request owns — the number a sidecar's traffic analysis pairs req-* with
    // resp-* by. The framing change must not move or lose it.
    fetchImpl = async () => sseResponse(openaiChunkSse("TTFT-SOURCE"));
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = openAiContext();

    const written = await captureStdout(async () => {
      await drainResponse(await forwardToUpstream(c, { model: "m" }, state));
    });

    const ttfts = written.filter((l) => l.includes("[ttft]"));
    expect(ttfts.length).toBe(1);
    const reqN = Number(/reqN=(\d+)/.exec(ttfts[0]!)![1]);
    expect(Number.isFinite(reqN)).toBe(true);
    expect(reqN).toBe(requestNumberFor(c.req));
  });
});

// ── #229 review: the relay must not be where the hub's notice header dies ────
// Both relay branches rebuild their client-facing response headers (the
// non-stream branch from a 1-key literal, the stream branch through the
// passthrough's own header set). A sidecar-relayed OpenAI client must see the
// same notice signal a direct-to-hub client sees.

describe("#229 — relay carries the failover-notice header across both branches", () => {
  const NOTICE = "[claudish] You are a budget substitute.";

  function openAIContext(): any {
    const c = mockForwardContext({ "x-claudish-machine": "myia-po-2024" });
    (c.req as any).path = "/v1/chat/completions";
    return c;
  }

  it("non-stream branch: the buffered rebuild keeps the hub-set notice header", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            [NOTICE_HEADER]: noticeToHeaderValue(NOTICE),
          },
        }
      );
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      openAIContext(),
      { model: "glm-5.2", stream: false, messages: [] },
      state
    );

    expect(out).not.toBeNull();
    expect(out!.headers.get(NOTICE_HEADER)).toBe(noticeToHeaderValue(NOTICE));
    const body: any = await out!.json();
    expect(body.choices[0].message.content).toBe("hi"); // body intact under the header
  });

  it("stream branch: the passthrough rebuild keeps the hub-set notice header", async () => {
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { content: [] } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const hub = sseResponse(sse);
    const headers = new Headers(hub.headers);
    headers.set(NOTICE_HEADER, noticeToHeaderValue(NOTICE));
    fetchImpl = async () => new Response(hub.body, { status: hub.status, headers });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      openAIContext(),
      { model: "glm-5.2", stream: true, messages: [] },
      state
    );

    expect(out).not.toBeNull();
    expect(out!.headers.get(NOTICE_HEADER)).toBe(noticeToHeaderValue(NOTICE));
    const text = await out!.text();
    expect(text).toContain("message_stop"); // stream passthrough intact under the header
  });
});

// ── #1875: a /v1/messages client's notice-channel opt-in crosses the relay ──
// Port of main's f82261b5a (#641 lot B). The request header rides the copied
// inbound headers and the hub-set notice header comes back on both branches,
// path-independently (`carryNoticeHeader`). A sidecar-relayed programmatic
// client on /v1/messages must reach the hub opted in and see the same notice
// signal as a direct one. No relay code changes for this: the copy of the
// inbound headers is already what carries it.

describe("#1875 — the notice-channel header crosses a NOMINAL relay and the hub's notice header comes back (/v1/messages)", () => {
  const NOTICE = "[claudish] You are a budget substitute.";

  function messagesContext() {
    const c = mockForwardContext({
      "x-claudish-notice": "header",
      "x-claudish-machine": "myia-po-2024",
    });
    (c.req as { path?: string }).path = "/v1/messages";
    return c;
  }

  it("non-stream branch: the opt-in reaches the hub and the hub-set notice header returns", async () => {
    let seen: Headers | null = null;
    fetchImpl = async (_input: unknown, init?: { headers?: HeadersInit }) => {
      seen = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "hi" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 2, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            [NOTICE_HEADER]: noticeToHeaderValue(NOTICE),
          },
        }
      );
    };
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      messagesContext(),
      {
        model: "claude-sonnet-5",
        stream: false,
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      },
      state
    );

    expect(out).not.toBeNull();
    expect(seen).not.toBeNull();
    expect(seen!.get("x-claudish-notice")).toBe("header");
    expect(seen!.get("x-claudish-machine")).toBe("myia-po-2024"); // positive control: the copy works
    expect(out!.headers.get(NOTICE_HEADER)).toBe(noticeToHeaderValue(NOTICE));
    const body = (await out!.json()) as { content: Array<{ type: string; text: string }> };
    expect(body.content).toEqual([{ type: "text", text: "hi" }]); // body intact under the header
  });

  it("stream branch: the opt-in reaches the hub and the hub-set notice header returns", async () => {
    let seen: Headers | null = null;
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { content: [] } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const hub = sseResponse(sse);
    const headers = new Headers(hub.headers);
    headers.set(NOTICE_HEADER, noticeToHeaderValue(NOTICE));
    fetchImpl = async (_input: unknown, init?: { headers?: HeadersInit }) => {
      seen = new Headers(init?.headers);
      return new Response(hub.body, { status: hub.status, headers });
    };
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      messagesContext(),
      {
        model: "claude-sonnet-5",
        stream: true,
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      },
      state
    );

    expect(out).not.toBeNull();
    expect(seen).not.toBeNull();
    expect(seen!.get("x-claudish-notice")).toBe("header");
    expect(out!.headers.get(NOTICE_HEADER)).toBe(noticeToHeaderValue(NOTICE));
    const text = await out!.text();
    expect(text).toContain("message_stop"); // stream passthrough intact under the header
    expect(text).not.toContain("[claudish]");
  });
});

// ── #1128: the relay must not be where the hub's served-model header dies ────
// Same two branches as #229 above: a NOMINAL sidecar relays the hub's concrete
// verbatim (AC3); an AUTONOMOUS one runs the local pipeline and sets its own —
// nothing to test here for that branch. The hub's value is opaque to the relay
// (a routing-table id), carried byte-for-byte.

describe("#1128 — relay carries the served-model header across both branches", () => {
  function openAIContext(): any {
    const c = mockForwardContext({ "x-claudish-machine": "myia-po-2024" });
    (c.req as any).path = "/v1/chat/completions";
    return c;
  }

  it("non-stream branch: the buffered rebuild keeps the hub-set served-model header", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            [SERVED_MODEL_HEADER]: "hub-served-concrete",
          },
        }
      );
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      openAIContext(),
      { model: "glm-5.2", stream: false, messages: [] },
      state
    );

    expect(out).not.toBeNull();
    expect(out!.headers.get(SERVED_MODEL_HEADER)).toBe("hub-served-concrete");
    const body: any = await out!.json();
    expect(body.choices[0].message.content).toBe("hi"); // body intact under the header
  });

  it("stream branch: the passthrough rebuild keeps the hub-set served-model header", async () => {
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { content: [] } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const hub = sseResponse(sse);
    const headers = new Headers(hub.headers);
    headers.set(SERVED_MODEL_HEADER, "hub-served-concrete");
    fetchImpl = async () => new Response(hub.body, { status: hub.status, headers });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      openAIContext(),
      { model: "glm-5.2", stream: true, messages: [] },
      state
    );

    expect(out).not.toBeNull();
    expect(out!.headers.get(SERVED_MODEL_HEADER)).toBe("hub-served-concrete");
    const text = await out!.text();
    expect(text).toContain("message_stop"); // stream passthrough intact under the header
  });

  it("no hub value (the omission case): nothing is invented on either branch", async () => {
    fetchImpl = async () =>
      new Response(
        JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "hi" } }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out = await forwardToUpstream(
      openAIContext(),
      { model: "glm-5.2", stream: false, messages: [] },
      state
    );

    expect(out).not.toBeNull();
    expect(out!.headers.get(SERVED_MODEL_HEADER)).toBeNull(); // omitted, never guessed
  });
});

describe("#279a — deep-probe overlap guard (proberTick)", () => {
  it("two concurrent ticks on an AUTONOMOUS state past cooldown run exactly ONE deep probe", async () => {
    // The guard under test: `probingStates` (WeakSet) must stop a second tick
    // from launching another deep probe while one is in flight. setInterval
    // does not await tick(), and a real probe is a model call (up to ~30 s) —
    // without the guard, every 10 s tick during recovery double-spends.
    let deepProbes = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    fetchImpl = async (url: any) => {
      const u = String(url);
      if (u.endsWith("/health")) {
        // Healthy AND not self (a different node's id) — the heartbeat returns
        // true without tripping #156's self-loop detection.
        return new Response(
          JSON.stringify({ status: "ok", instanceId: "11111111-1111-4111-8111-111111111111" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      deepProbes++; // a deep-probe POST reached the stub
      await held; // hold the probe in flight like a real 30 s model call
      return sseResponse("event: message_stop\ndata: {}\n\n");
    };
    const state = createRelayState({ upstream: "http://hub:3000" });
    state.alive = false; // AUTONOMOUS
    state.lastFlipAt = 0; // epoch → the 60 s recovery cooldown is long past
    state.consecutiveOk = 3; // OK_THRESHOLD already reached → first tick deep-probes
    const t1 = proberTick(state);
    await new Promise((r) => setTimeout(r, 20)); // t1 parks inside the held probe
    const t2 = proberTick(state); // concurrent tick while the probe is in flight
    await new Promise((r) => setTimeout(r, 20));
    expect(deepProbes).toBe(1); // the overlap guard: t2 must NOT launch a second probe
    release();
    await Promise.all([t1, t2]);
    expect(state.alive).toBe(true); // held probe completed with message_stop → recovered
  });
});

describe("#279b — hop-list self-detection", () => {
  it("appendHop: absent header → [id]; existing list → appended, upstream ids preserved in order", () => {
    expect(appendHop(undefined, "a")).toBe("a");
    expect(appendHop(null, "a")).toBe("a");
    expect(appendHop("", "a")).toBe("a");
    expect(appendHop("   ", "a")).toBe("a"); // whitespace-only ≈ absent
    expect(appendHop("node-a", "node-b")).toBe("node-a,node-b");
    expect(appendHop("node-a, node-b", "node-c")).toBe("node-a,node-b,node-c"); // spaces trimmed
  });

  it("hopsContainSelf: own id in list → true; absent/empty/others → false", () => {
    const own = getInstanceId();
    expect(hopsContainSelf(own)).toBe(true);
    expect(hopsContainSelf(`node-b,${own}`)).toBe(true); // mid-list
    expect(hopsContainSelf(`${own},node-b`)).toBe(true); // head of list
    expect(hopsContainSelf("node-b,node-c")).toBe(false);
    expect(hopsContainSelf(undefined)).toBe(false);
    expect(hopsContainSelf("")).toBe(false);
    expect(hopsContainSelf("  ")).toBe(false);
  });

  it("requestLoopedBack: true only when the INCOMING request carries our own id (AC-b 1/3)", () => {
    const own = getInstanceId();
    expect(requestLoopedBack(mockForwardContext({ "x-claudish-hops": `node-b,${own}` }))).toBe(
      true
    );
    expect(requestLoopedBack(mockForwardContext({ "x-claudish-hops": "node-b,node-c" }))).toBe(
      false
    );
    expect(requestLoopedBack(mockForwardContext({}))).toBe(false); // no header → exactly today's behavior
  });

  it("forwardToUpstream appends own id to the hop list, attribution/auth headers untouched (AC-b 2)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000", proxyKey: "cluster-key" });
    const c = mockForwardContext({
      "x-claudish-hops": "node-a", // an upstream relay already marked this request
      "x-claudish-machine": "myia-po-203",
      authorization: "Bearer client-oauth",
    });

    await forwardToUpstream(c, { model: "glm-5.2" }, state);

    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-claudish-hops"]).toBe(`node-a,${getInstanceId()}`); // appended, upstream ids preserved
    expect(h["x-claudish-machine"]).toBe("myia-po-203"); // attribution survives, untouched
    expect(h.authorization).toBe("Bearer client-oauth"); // client OAuth untouched
    expect(h["x-proxy-key"]).toBe("cluster-key"); // cluster gate untouched
  });

  it("forwardToUpstream with NO incoming hop header → list starts with own id (boot window marks hop 1)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });
    await forwardToUpstream(mockForwardContext({}), { model: "glm-5.2" }, state);
    const h = lastFetch!.init.headers as Record<string, string>;
    expect(h["x-claudish-hops"]).toBe(getInstanceId());
  });
});

// ── #763 — a relayed non-OK response leaves ONE bounded local line ───
//
// The blind spot: a relayed 4xx writes no `[ttft]` (no useful event), no
// `[Request]` (logRequest never runs on the relay branch) and no capture (a
// nominal relay captures centrally, by design). The emitting seat therefore
// could not answer "did it pass through me?" from its own logs.
describe("forwardToUpstream — upstream-nonok marker (#763)", () => {
  const ERROR_BODY = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "prompt is too long: 200001 > 200000 tokens" },
  });

  /** Capture everything logStderr writes for the duration of `fn`. */
  async function captureStderr(fn: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      await fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  }

  const markers = (lines: string[]): string[] =>
    lines.flatMap((l) => l.split("\n")).filter((l) => l.includes("upstream-nonok"));

  it("a 400 on /v1/chat/completions writes exactly one line: status, route, request bytes", async () => {
    fetchImpl = async () =>
      new Response(ERROR_BODY, {
        status: 400,
        headers: {
          "content-type": "application/json",
          "content-length": String(ERROR_BODY.length),
        },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({});
    c.req.path = "/v1/chat/completions";
    const body = { model: "m", messages: [{ role: "user", content: "x".repeat(500) }] };

    const out: { res: Response | null } = { res: null };
    const lines = await captureStderr(async () => {
      out.res = await forwardToUpstream(c, body, state);
    });

    expect(out.res!.status).toBe(400); // passed through, unchanged
    const m = markers(lines);
    expect(m.length).toBe(1);
    expect(m[0]).toContain("status=400");
    expect(m[0]).toContain("route=/v1/chat/completions");
    expect(m[0]).toContain(`bytes_in=${Buffer.byteLength(JSON.stringify(body), "utf-8")}`);
    expect(m[0]).toContain(`bytes_out=${ERROR_BODY.length}`);
    expect(state.consecutiveFail).toBe(0); // a 4xx is not a liveness verdict
    expect(state.alive).toBe(true);
  });

  it("the marker carries NO body and no header value — only the three facts", async () => {
    fetchImpl = async () =>
      new Response(ERROR_BODY, { status: 400, headers: { "content-type": "application/json" } });
    const state = createRelayState({ upstream: "http://hub:3000" });
    const c = mockForwardContext({ authorization: "Bearer sk-ant-super-secret" });

    const lines = await captureStderr(async () => {
      await forwardToUpstream(c, { model: "m", api_key: "sk-ant-super-secret" }, state);
    });

    const joined = markers(lines).join(" ");
    expect(joined).not.toContain("super-secret");
    expect(joined).not.toContain("prompt is too long");
    expect(joined).not.toContain("invalid_request_error");
  });

  it("bytes_in is the UNCOMPRESSED request size on a compressing relay", async () => {
    fetchImpl = async () =>
      new Response(ERROR_BODY, { status: 400, headers: { "content-type": "application/json" } });
    const state = createRelayState({ upstream: "http://hub:3000", compress: true });
    const body = { model: "m", messages: [{ role: "user", content: "y".repeat(4000) }] };
    const plain = Buffer.byteLength(JSON.stringify(body), "utf-8");

    const lines = await captureStderr(async () => {
      await forwardToUpstream(mockForwardContext({}), body, state);
    });

    // The wire carried gzip… (the relay really compressed)
    expect((lastFetch!.init.headers as Record<string, string>)["content-encoding"]).toBe("gzip");
    expect(Buffer.isBuffer(lastFetch!.init.body)).toBe(true);
    expect((lastFetch!.init.body as Buffer).length).toBeLessThan(plain);
    // …but the pin is about the NUMBER, which stays comparable across seats.
    expect(markers(lines)[0]).toContain(`bytes_in=${plain}`);
  });

  it("a normal 200 stream writes NO upstream-nonok line", async () => {
    fetchImpl = async () => sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    const state = createRelayState({ upstream: "http://hub:3000" });

    const lines = await captureStderr(async () => {
      const r = await forwardToUpstream(
        mockForwardContext({}),
        { model: "m", stream: true },
        state
      );
      await r!.text(); // drain, as the client would
    });

    expect(markers(lines).length).toBe(0);
  });

  it("a 529 keeps its own single line (no duplicate marker — one event, one line)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), {
        status: 529,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const lines = await captureStderr(async () => {
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    });

    expect(markers(lines).length).toBe(0);
  });

  it("a MARKED 5xx keeps its own single line too (no duplicate marker — one event, one line) (#1213)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "api_error" } }), {
        status: 502,
        headers: { "content-type": "application/json", "x-claudish-upstream-error": "1" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const lines = await captureStderr(async () => {
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    });

    expect(markers(lines).length).toBe(0);
  });

  it("a MARKED 529 — the liveness probe's answer — keeps its own single line too (#1239)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), {
        status: 529,
        headers: { "content-type": "application/json", "x-claudish-upstream-error": "1" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const lines = await captureStderr(async () => {
      await forwardToUpstream(mockForwardContext({}), { model: "m", stream: false }, state);
    });

    expect(markers(lines).length).toBe(0);
  });

  it("an UNMARKED 500 falls through before this point — no upstream-nonok line, the fallthrough line speaks (#763 control, unchanged by #1213)", async () => {
    fetchImpl = async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "api_error" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const state = createRelayState({ upstream: "http://hub:3000" });

    const out: { res: Response | null } = { res: null };
    const lines = await captureStderr(async () => {
      out.res = await forwardToUpstream(
        mockForwardContext({}),
        { model: "m", stream: false },
        state
      );
    });

    expect(out.res).toBeNull();
    expect(markers(lines).length).toBe(0);
    expect(state.consecutiveFail).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// v28 — #587 g1: every relay flip carries the hub's own /health fields.
//
// The 13/11 tenue queued this grain because the issue's minute-join had turned
// ZERO complete pairs: the relay journaled only its verdict, while
// `eventLoopMax60sMs` and `activeStreams` exist live on the hub and nowhere in
// this log. Two lines now carry the last body the hub actually said — the
// DOWN flip (which may be minutes past that body: `age`) and the NOMINAL
// line (whose body is the beat that just decided it). A field the image does
// not publish reads `none`, never 0: coercing an absent counter to zero
// manufactures "no loop stall" evidence forever (the 24/10 trap on this issue).
//
// Replatform note: on main this grain tested the per-episode "heartbeat
// FAILED" line (v27's noteHeartbeatFailure). The replatform relay has no
// per-episode failure log — its failure flip is markFail's single DOWN line —
// so C1/C2 pin THAT line; the contract under test (#1061: every flip carries
// the hub's fields) is the same.
describe("#587 g1 — flip lines carry the hub's /health fields", () => {
  const realConsoleLog = console.log;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
  });
  afterEach(() => {
    console.log = realConsoleLog;
  });

  const down = () => lines.filter((l) => l.includes("→ AUTONOMOUS"));
  const nominal = () => lines.filter((l) => l.includes("healthy again → NOMINAL (relay resumed)"));
  const healthBody = (extra: Record<string, unknown>) =>
    new Response(JSON.stringify({ status: "ok", instanceId: "hub-abc", ...extra }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const stream = () =>
    sseResponse(
      'event: message_start\ndata: {"type":"message_start"}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    );
  const timeout = async (): Promise<Response> => {
    const e = new Error("The operation was aborted due to timeout");
    e.name = "TimeoutError";
    throw e;
  };

  it("C1: a DOWN flip names the last body the hub gave — id, loop max, streams, and its age", async () => {
    fetchImpl = async () => healthBody({ eventLoopMax60sMs: 1234, activeStreams: 7 });
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    fetchImpl = timeout;
    await proberTick(state); // failure #1
    await proberTick(state); // #2 → DOWN flip
    expect(down()).toHaveLength(1);
    const line = down()[0]!;
    expect(line).toContain("instanceId=hub-abc");
    expect(line).toContain("eventLoopMax60sMs=1234");
    expect(line).toContain("activeStreams=7");
    expect(line).toMatch(/age=\d+\.\ds/);
  });

  it("C2: absent fields read none, never 0 — and a cold flip reads hub-last=none", async () => {
    // A pre-#615 hub image publishes no loop counter: the line must say so.
    fetchImpl = async () => healthBody({});
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    fetchImpl = timeout;
    await proberTick(state);
    await proberTick(state);
    expect(down()[0]).toContain("eventLoopMax60sMs=none");
    expect(down()[0]).toContain("activeStreams=none");
    expect(down()[0]).not.toContain("eventLoopMax60sMs=0");

    // No body was ever read (hub silent from the very first beat).
    lines.length = 0;
    const cold = createRelayState({ upstream: "http://192.168.0.50:3000" });
    fetchImpl = timeout;
    await proberTick(cold);
    await proberTick(cold);
    expect(down()).toHaveLength(1);
    expect(down()[0]).toContain("hub-last=none");
  });

  it("C3: the NOMINAL line carries the beat's own hub fields", async () => {
    const s = createRelayState({ upstream: "http://hub:3000" });
    s.alive = false;
    s.lastFlipAt = 0;
    s.consecutiveOk = 3;
    fetchImpl = async (url: any) =>
      String(url).endsWith("/health")
        ? healthBody({ eventLoopMax60sMs: 42, activeStreams: 3 })
        : Promise.resolve(stream());
    await proberTick(s);
    expect(s.alive).toBe(true);
    expect(nominal()).toHaveLength(1);
    const line = nominal()[0]!;
    expect(line).toContain("instanceId=hub-abc");
    expect(line).toContain("eventLoopMax60sMs=42");
    expect(line).toContain("activeStreams=3");
    expect(line).toMatch(/age=0\.\ds/);
  });

  it("C4: age is the distance to the body read, measured at render — a 5 s-stale snapshot says so (#1061 suite)", async () => {
    // The case `age` exists for: a failure that outlived the last answer. The
    // operator must see HOW stale the snapshot is, not a zero stamped at note
    // time. Pins the arithmetic (render-time now minus the body's `at`) —
    // stamping age at note time, or computing it from anything but
    // `lastHealth.at`, turns this red.
    // v14 port: this relay has no per-heartbeat "FAILED" episode line —
    // markFail only speaks at the DOWN flip (2nd consecutive failure, C1
    // idiom), and that flip line carries the same hubHealthSegment. Drive the
    // two failures with proberTick, as the C1 pin above does.
    fetchImpl = async () => healthBody({ eventLoopMax60sMs: 1234, activeStreams: 7 });
    const state = createRelayState({ upstream: "http://192.168.0.50:3000" });
    expect(await heartbeat(state)).toBe(true);
    // The hub went quiet 5 s before the relay gave up on it.
    state.lastHealth!.at = Date.now() - 5_000;
    fetchImpl = timeout;
    await proberTick(state); // failure #1 (silent below the threshold)
    await proberTick(state); // #2 → DOWN flip, age rendered at this moment
    expect(down()[0]).toMatch(/age=5\.\ds/);
  });
});

// ── A relayed request owns its request number ──────────────────────────────
//
// The [ttft] marker resolves its reqN through requestNumberFor(c.req) — the
// number keyed to the raw Request at INGESTION. logRequest was the only writer
// of that key, and a relayed request never reaches it: every relayed [ttft]
// resolved the GLOBAL counter instead, which no forward advances. Measured on
// a NOMINAL sidecar (25/11, 6 h): 2 311 relayed [ttft] lines under ONE reqN.
// traffic-live.ps1's Session Loop Check reads a reqN seen >= 6 times as a
// stuck loop, so a healthy relay read as one.
describe("forwardToUpstream — a relayed request owns its request number", () => {
  /** Capture everything the process writes to stdout for the duration of `fn`. */
  async function captureStdout(fn: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      await fn();
    } finally {
      (process.stdout as any).write = realWrite;
    }
    return lines;
  }

  it("two relayed requests → two [ttft] lines with distinct, consecutive reqN, each keyed to its own request", async () => {
    fetchImpl = async () => sseResponse(RECOVERED_SSE);
    const state = createRelayState({ upstream: "http://hub:3000" });
    const ctx1 = mockForwardContext({});
    const ctx2 = mockForwardContext({});

    const written = await captureStdout(async () => {
      for (const ctx of [ctx1, ctx2]) {
        const forwarded = await forwardToUpstream(ctx, { model: "glm-5.2" }, state);
        await drainResponse(forwarded); // the [ttft] is written on the first forwarded data line
      }
    });

    const ttfts = written.filter((l) => l.includes("[ttft]"));
    expect(ttfts.length).toBe(2);
    const reqNs = ttfts.map((l) => Number(/reqN=(\d+)/.exec(l)![1]));
    // The defect: both lines carried the same frozen global counter.
    expect(new Set(reqNs).size).toBe(2);
    expect(reqNs[1]).toBe(reqNs[0]! + 1);
    // Each request resolves to the number its own line printed — keyed per raw
    // Request, not read back from the global counter (ctx1's is the OLDER one).
    expect(requestNumberFor(ctx1.req.raw)).toBe(reqNs[0]!);
    expect(requestNumberFor(ctx2.req.raw)).toBe(reqNs[1]!);
  });

  it("a fall-through takes no number here — the local serve that follows assigns the only one", async () => {
    // Placement pin: the number is taken once the forward is COMMITTED. Taking
    // it before the fetch would burn one on every hub 5xx / connect failure,
    // and the local path's logRequest then hands the same request a second.
    const before = requestNumberFor({}); // the global counter, through an unkeyed object
    fetchImpl = async () => new Response("boom", { status: 502 });
    const state = createRelayState({ upstream: "http://hub:3000" });
    const ctx = mockForwardContext({});

    expect(await forwardToUpstream(ctx, { model: "glm-5.2" }, state)).toBeNull();

    expect(requestNumberFor({})).toBe(before); // counter untouched
    expect(requestNumberFor(ctx.req.raw)).toBe(before); // request still unkeyed
  });
});
