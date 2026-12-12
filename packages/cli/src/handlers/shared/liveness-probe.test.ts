/**
 * #1239 — a liveness probe is answered at once, and ONLY a liveness probe is.
 *
 * Handler-level pins for the two wait sites of composed-handler.ts: the HTTP
 * overload patience (`patientOverloadBackoff`, ~305 s over six rungs) and the
 * in-stream temporizing loop (HTTP 200 + SSE `event: error`, same spread). The
 * measured incident: two consecutive watchdog probes (90 s bound) died inside
 * that patience while the local process was healthy, and the watchdog restarted
 * a healthy sidecar (myia-po-2026, 2026-12-06 00:21Z, eight clients cut).
 *
 * Pins:
 * - a probe under an HTTP overload gets the 529 AT ONCE — with the PRODUCTION
 *   spread left in place, so a broken bypass would take ≥ 5 s on its first rung
 *   and > 300 s in full; one upstream call (nothing is retried); MARKED
 *   `x-claudish-upstream-error: 1`.
 * - the same provider, the same minute, without the header: the full patience
 *   (retries issued, timings shrunk by the test hook) and the 529 stays
 *   UNMARKED — the rule #1213's pins already hold.
 * - a foreign value is not a probe: it waits like any request.
 * - the in-stream wait is skipped the same way, and still ends in the marked 529.
 * - the probe header never reaches the provider (composed lane: outbound headers
 *   come from the provider's own `getHeaders()`). The native lane's strip is
 *   pinned in native-passthrough-strip.test.ts.
 * - a probe on a healthy provider changes nothing: the stream is served,
 *   unmarked.
 *
 * Route-level pins (the walk skipped for a probe, both ingresses, a cascade):
 * liveness-probe-route.test.ts. The relay's side: fork/server/relay.test.ts.
 *
 * Mutation proof — each red below: delete `!isLivenessProbe(c)` from the
 * patience condition; set the marker on every 529; widen the bypass to every
 * request; drop the in-stream condition.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { Context } from "hono";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderTransport } from "../../providers/transport/types.js";
import { ComposedHandler, setPatientBackoffTimingsForTests } from "../composed-handler.js";
import { isLivenessProbe, PROBE_HEADER, PROBE_MARKER } from "./liveness-probe.js";
import { ProbeBusyError } from "./concurrency-limiter.js";
import { UPSTREAM_ERROR_HEADER, UPSTREAM_ERROR_MARKER } from "./upstream-error-marker.js";

// ---- harness -----------------------------------------------------------------

const realFetch = globalThis.fetch;

// Capture isolation (2026-11-08 hermeticity): the overload answers below append
// to upstream-errors.log wherever CLAUDISH_CAPTURE_DIR points — under a seat's
// ambient ops-shell env that is the REAL capture dir. A throwaway tmp dir.
let capDir = "";
let prevCapture: string | undefined;

let consoleLines: string[] = [];
let realLog: typeof console.log | null = null;
let realError: typeof console.error | null = null;

beforeEach(() => {
  capDir = join(tmpdir(), `claudish-liveness-probe-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
  consoleLines = [];
  realLog = console.log;
  realError = console.error;
  console.log = ((...args: unknown[]) => {
    consoleLines.push(args.map(String).join(" "));
  }) as typeof console.log;
  console.error = ((...args: unknown[]) => {
    consoleLines.push(args.map(String).join(" "));
  }) as typeof console.error;
});

afterEach(() => {
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
  globalThis.fetch = realFetch;
  // Never leak a shrunk spread into the next file: the PRODUCTION-timed pins
  // below are only meaningful while nobody else has shrunk it.
  setPatientBackoffTimingsForTests(null);
  if (realLog) console.log = realLog;
  if (realError) console.error = realError;
});

const MODEL = "lp-busy-model";
/** Never dialed: every fetch is intercepted below. */
const ENDPOINT = "http://127.0.0.1:39996/v1/chat/completions";

type UpstreamCall = { url: string; headerNames: string[] };

/** Intercept the handler → provider leg; record the outbound header NAMES. */
function stubUpstream(answer: () => Response): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const headers = init?.headers;
    const names =
      headers && typeof headers.forEach === "function"
        ? Array.from((headers as Headers).keys())
        : Object.keys(headers ?? {});
    calls.push({
      url: typeof input === "string" ? input : String(input?.url ?? ""),
      headerNames: names.map((n) => n.toLowerCase()),
    });
    return answer();
  }) as unknown as typeof fetch;
  return calls;
}

function makeTransport(opts: { streamFormat?: string; apiKey?: string } = {}): ProviderTransport {
  const transport: Record<string, unknown> = {
    name: "lpbusy",
    displayName: "LP Busy",
    streamFormat: "openai-sse",
    getEndpoint: () => ENDPOINT,
    getHeaders: async () => (opts.apiKey ? { "x-api-key": opts.apiKey } : {}),
  };
  if (opts.streamFormat) transport.overrideStreamFormat = () => opts.streamFormat;
  return transport as unknown as ProviderTransport;
}

function makeHandler(opts: { streamFormat?: string; apiKey?: string } = {}): ComposedHandler {
  return new ComposedHandler(makeTransport(opts), MODEL, MODEL, 19996, {});
}

/** The real Hono Context the handler reads its headers from. */
function drive(
  handler: ComposedHandler,
  headers: Record<string, string>,
  payload: Record<string, unknown> = {}
): Promise<Response> {
  const app = new Hono();
  app.post("/v1/messages", (c) => {
    const body = {
      model: MODEL,
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      ...payload,
    };
    return handler.handle(c as unknown as Context, body) as unknown as Promise<Response>;
  });
  return app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({}),
  }) as unknown as Promise<Response>;
}

function sse(chunks: string[], status = 200, contentType = "text/event-stream"): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ch of chunks) controller.enqueue(encoder.encode(ch));
      controller.close();
    },
  });
  return new Response(stream as any, { status, headers: { "content-type": contentType } });
}

/** A provider that answers busy over HTTP — always transient, never a quota wall. */
function overload503(): Response {
  return new Response(JSON.stringify({ error: { message: "The engine is currently overloaded" } }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

/** A provider that answers busy ON A 200 (Z.AI's shape) — the in-stream site. */
const RATE_LIMIT_SSE =
  'event: error\ndata: {"error":{"code":"1302","message":"Your account has reached its rate limit"}}\n\n';

const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-lp",
    object: "chat.completion.chunk",
    created: 1,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;

/** A complete healthy OpenAI SSE turn. */
function healthySse(): Response {
  return sse([
    chunk({ role: "assistant", content: "" }) + chunk({ content: "Hello from the provider." }) + chunk({}, "stop") + "data: [DONE]\n\n",
  ]);
}

const PROBE = { [PROBE_HEADER]: PROBE_MARKER };

/**
 * The patience the probe skipped, had it run: the first rung alone is 5 s and
 * the whole ladder > 300 s at the production spread — which is what these
 * tests leave in place. Ten seconds separates "at once" from "the first rung
 * paid" by a factor two, on a loaded seat as well.
 */
const AT_ONCE_MS = 10_000;

// ---- the header itself --------------------------------------------------------

describe("#1239 — only the exact value names a probe", () => {
  test("truth table, read through the real Hono Context", async () => {
    const app = new Hono();
    app.get("/p", (c) => c.json({ probe: isLivenessProbe(c) }));
    const read = async (headers: Record<string, string>) =>
      ((await app.request("/p", { headers })).json() as Promise<{ probe: boolean }>);

    expect(await read({ "x-claudish-probe": "1" })).toEqual({ probe: true });
    // HTTP header names are case-insensitive: a different spelling is the same name.
    expect(await read({ "X-Claudish-Probe": "1" })).toEqual({ probe: true });
    expect(await read({})).toEqual({ probe: false });
    for (const foreign of ["", "0", "true", "01", "yes", "2"]) {
      expect(await read({ "x-claudish-probe": foreign })).toEqual({ probe: false });
    }
    expect(PROBE_HEADER).toBe("x-claudish-probe");
    expect(PROBE_MARKER).toBe("1");
  });
});

// ---- site 1: the HTTP overload patience ---------------------------------------

describe("#1239 — site 1: the HTTP overload patience", () => {
  test("a probe gets the 529 AT ONCE, marked, on ONE upstream call — production spread in place", async () => {
    const calls = stubUpstream(overload503);
    const startedAt = Date.now();
    const res = await drive(makeHandler(), PROBE);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(calls).toHaveLength(1); // nothing is retried
    expect(Date.now() - startedAt).toBeLessThan(AT_ONCE_MS);
    const body = (await res.json()) as { type?: string; error: { type?: string; message?: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("overloaded_error");
    expect(body.error.message).toContain("temporarily overloaded");
    // The countable line a seat greps for.
    expect(consoleLines.join("\n")).toContain("patience skipped (#1239)");
  }, 30_000);

  test("the same provider in the same minute, WITHOUT the header: the full patience, and the 529 unmarked", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 1 });
    const calls = stubUpstream(overload503);
    const res = await drive(makeHandler(), {});

    expect(res.status).toBe(529);
    expect(res.headers.has(UPSTREAM_ERROR_HEADER)).toBe(false); // the #1213 rule, unchanged
    expect(calls).toHaveLength(4); // 1 + the 3 retries the hook allows
    expect(consoleLines.join("\n")).not.toContain("patience skipped (#1239)");
    await res.text();
  }, 30_000);

  test("a foreign value is not a probe: it waits like any request", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 1 });
    const calls = stubUpstream(overload503);
    const res = await drive(makeHandler(), { [PROBE_HEADER]: "true" });

    expect(res.status).toBe(529);
    expect(res.headers.has(UPSTREAM_ERROR_HEADER)).toBe(false);
    expect(calls).toHaveLength(4);
    await res.text();
  }, 30_000);

  test("the probe header never reaches the provider — outbound headers are the provider's own", async () => {
    const calls = stubUpstream(overload503);
    const res = await drive(makeHandler({ apiKey: "test-key" }), { ...PROBE, "x-claudish-machine": "myia-po-2026" });

    expect(res.status).toBe(529);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      // Positive control: the stub reads the real outbound set.
      expect(call.headerNames).toContain("x-api-key");
      expect(call.headerNames).not.toContain("x-claudish-probe");
    }
    await res.text();
  }, 30_000);

  test("a probe on a HEALTHY provider changes nothing: the stream is served, unmarked", async () => {
    const calls = stubUpstream(healthySse);
    const res = await drive(makeHandler(), PROBE);

    expect(res.status).toBe(200);
    expect(res.headers.has(UPSTREAM_ERROR_HEADER)).toBe(false);
    expect(await res.text()).toContain("message_stop");
    expect(calls).toHaveLength(1);
  }, 30_000);
});

// ---- site 3: the concurrency lane (#1636) -------------------------------------

describe("#1636 — site 3: a full concurrency lane is answered at once", () => {
  /** A transport whose capped admission refuses a probe: the real shape is in
   *  providers/transport/openai.test.ts (real limiter, real transport); this
   *  pin is the HANDLER half of the same fact. */
  function probeBusyTransport(): ProviderTransport {
    return {
      name: "lpbusy",
      displayName: "LP Busy",
      streamFormat: "openai-sse",
      getEndpoint: () => ENDPOINT,
      getHeaders: async () => ({}),
      enqueueRequest: (fn: () => Promise<Response>, opts?: { livenessProbe?: boolean }) => {
        if (opts?.livenessProbe) return Promise.reject(new ProbeBusyError("LP Busy"));
        return fn();
      },
    } as unknown as ProviderTransport;
  }

  test("a probe gets a MARKED 529 at once, and NO upstream call is made", async () => {
    const calls = stubUpstream(healthySse);
    const handler = new ComposedHandler(probeBusyTransport(), MODEL, MODEL, 19996, {});
    const startedAt = Date.now();
    const res = await drive(handler, PROBE);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER); // #1535 reads this
    expect(res.headers.get("Retry-After")).toBe("2");
    expect(calls).toHaveLength(0); // zero upstream fetches
    expect(Date.now() - startedAt).toBeLessThan(AT_ONCE_MS); // nothing was waited
    const body = (await res.json()) as { type?: string; error: { type?: string; message?: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("overloaded_error");
    expect(body.error.message).toContain("concurrency lane full");
    // A probe is not a cascade step: no step-skip ride-along on the answer.
    expect(res.headers.get("x-claudish-step-skip")).toBeNull();
    expect(consoleLines.join("\n")).toContain("no upstream call (#1636)");
  }, 30_000);

  test("the same transport WITHOUT the header: the request is served (the control)", async () => {
    const calls = stubUpstream(healthySse);
    const handler = new ComposedHandler(probeBusyTransport(), MODEL, MODEL, 19996, {});
    const res = await drive(handler, {});

    expect(res.status).toBe(200); // the non-probe path runs fn()
    expect(calls).toHaveLength(1);
    await res.text();
  }, 30_000);
});

// ---- site 2: the in-stream temporizing (HTTP 200 + SSE error) -----------------

describe("#1239 — site 2: the in-stream temporizing", () => {
  test("a probe gets the 529 AT ONCE, marked, on ONE upstream call — production spread in place", async () => {
    const calls = stubUpstream(() => sse([RATE_LIMIT_SSE]));
    const startedAt = Date.now();
    const res = await drive(makeHandler({ streamFormat: "anthropic-sse" }), PROBE);

    expect(res.status).toBe(529);
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(calls).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(AT_ONCE_MS);
    const body = (await res.json()) as { type?: string; error: { type?: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("overloaded_error");
    expect(consoleLines.join("\n")).toContain("temporizing skipped (#1239)");
  }, 30_000);

  test("WITHOUT the header the in-stream loop still temporizes (six retries), and the 529 stays unmarked", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 1 });
    const calls = stubUpstream(() => sse([RATE_LIMIT_SSE]));
    const res = await drive(makeHandler({ streamFormat: "anthropic-sse" }), {});

    expect(res.status).toBe(529);
    expect(res.headers.has(UPSTREAM_ERROR_HEADER)).toBe(false);
    expect(calls).toHaveLength(7); // 1 + the six in-stream retries
    expect(consoleLines.join("\n")).not.toContain("temporizing skipped (#1239)");
    await res.text();
  }, 30_000);
});
