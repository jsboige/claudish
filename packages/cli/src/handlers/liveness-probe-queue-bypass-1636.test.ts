/**
 * #1636 — a liveness probe does not wait in the concurrency FIFO (v15 port).
 *
 * A liveness probe (`x-claudish-probe: 1`) measures whether the pipeline
 * ANSWERS, not whether the provider lane has room. It used to queue like any
 * request in front of a capped endpoint (`maxConcurrency`), so on a long queue
 * the probe died of its own deadline IN the queue while the hub process was
 * healthy — the very signature #1239 removed from the overload patience, left
 * standing in the FIFO. Measured on main (2026-12-10): the relay's deep probe
 * (`glm-5.3`, 30 s) sat in a FIFO whose median wait had reached 5 min (#1635)
 * and died of its own deadline there, for hours on two seats.
 *
 * PORT NOTE (main → v15) — the leaf `handlers/shared/liveness-probe.ts` EXISTS
 * on this base (`isLivenessProbe(c)`, the exact header value), but the code
 * that consults it at the queue site is not ported: on v15 nothing read the
 * predicate at a QUEUE, so a probe queued like any request. (The handler does
 * read it in one place — the 1302 patience's gate, the #1477 port — a different
 * wait.) This port adds exactly that reader, and the refusal it feeds:
 *
 *  - `ConcurrencyLimiter.acquire(waitBudgetMs?, signal?, opts?)` takes the
 *    PROBE flag and refuses a probe behind a full cap AT ONCE
 *    (`ProbeNoSlotError`) — before the capacity branch, so no waiter is ever
 *    enqueued and the queue is left untouched;
 *  - both transports that hold a limiter (openai.ts, anthropic-compat.ts) thread
 *    the flag to EVERY admission;
 *  - the handler answers the refusal with a 529 marked
 *    `x-claudish-upstream-error: 1` — what the relay's deep probe already reads
 *    as liveness (#1535) — and one countable line, `[ProbeNoSlot] … (#1636)`.
 *
 * A NORMAL request is untouched: it keeps its place in the FIFO. A probe on a
 * FREE slot is served as before. No env var.
 *
 * Mutation proofs (exactly these go red):
 *  - M1: in the limiter, drop the probe refusal (the `refuseAProbeBehindAFullCap`
 *    call) ⇒ the probe QUEUES behind the cap: the behavioural pin TIMES OUT
 *    and the queue-count pin reads 1 instead of 0.
 *  - M2: in the handler, drop the `ProbeNoSlotError` branch ⇒ the refusal
 *    escapes the handler: the answer is a 500, not a marked 529.
 *  - M3: in openai.ts, stop threading the flag (`livenessProbe: false`) ⇒ the
 *    probe queues again: the pin TIMES OUT.
 *  - M4: in the handler, drop the `UPSTREAM_ERROR_HEADER` marker ⇒ the 529
 *    answers unmarked: a relay would replay the probe locally instead of
 *    passing it through.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { AnthropicProviderTransport } from "../providers/transport/anthropic-compat.js";
import { OpenAIProviderTransport } from "../providers/transport/openai.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import { ConcurrencyLimiter, ProbeNoSlotError } from "./shared/concurrency-limiter.js";
import { PROBE_HEADER, PROBE_MARKER } from "./shared/liveness-probe.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";
import { UPSTREAM_ERROR_HEADER, UPSTREAM_ERROR_MARKER } from "./shared/upstream-error-marker.js";

const UPSTREAM = "http://upstream.test/v1/chat/completions";
const PROVIDER = {
  name: "test-provider",
  baseUrl: "http://upstream.test",
  apiPath: "/v1/chat/completions",
} as RemoteProvider;

let capDir: string;
let prevCapture: string | undefined;
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  // The handler captures what it serves when a capture dir is configured: a pin
  // must not write into the seat's real one.
  capDir = join(tmpdir(), `claudish-1636-probe-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  mkdirSync(capDir, { recursive: true });
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
});

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
});

/** One OpenAI chat-completion SSE frame. */
function oaiChunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** A complete, ordinary answer — what a live client is owed. */
function okSse(): Response {
  const body = `${oaiChunk({ role: "assistant" })}${oaiChunk({ content: "ok" }, "stop")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

type LimiterView = { activeCount: number; queuedCount: number; acquire: () => Promise<() => void> };
const limiterOf = (t: object): LimiterView => Reflect.get(t, "limiter") as LimiterView;

const PAYLOAD = {
  model: "test-model",
  max_tokens: 64,
  stream: true,
  messages: [{ role: "user", content: "hello" }],
};

/** One handled request over a Hono app — the real route shape. */
async function drive(transport: ProviderTransport, probe: boolean): Promise<Response> {
  const handler = new ComposedHandler(transport, "test-model", "test-model", 8464, {});
  const app = new Hono();
  app.post("/v1/messages", (c: Context) => handler.handle(c, PAYLOAD));
  return app.request("/v1/messages", {
    method: "POST",
    body: JSON.stringify(PAYLOAD),
    headers: {
      "content-type": "application/json",
      ...(probe ? { [PROBE_HEADER]: PROBE_MARKER } : {}),
    },
  });
}

describe("a liveness probe does not wait in the concurrency FIFO (#1636, v15)", () => {
  test("the limiter refuses a probe behind a full cap, AT ONCE, and leaves the queue alone", async () => {
    const limiter = new ConcurrencyLimiter(1, "test-lane");
    const release = await limiter.acquire(); // the cap (1) is now full

    let refused: unknown;
    try {
      await limiter.acquire(undefined, undefined, { livenessProbe: true });
    } catch (err) {
      refused = err;
    }

    // A refusal, not a wait: had it queued, this `await` would still be pending
    // and the pin would time out.
    expect(refused).toBeInstanceOf(ProbeNoSlotError);
    // The queue is UNTOUCHED: the probe took no place in it.
    expect(limiter.queuedCount).toBe(0);

    release();
  }, 5000);

  test("CONTROL: a normal request behind a full cap still QUEUES (the FIFO is intact)", async () => {
    const limiter = new ConcurrencyLimiter(1, "test-lane");
    const release = await limiter.acquire();

    let granted = false;
    const waiter = limiter.acquire().then((r) => {
      granted = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));

    // The normal request keeps its place in the FIFO: it is WAITING, not refused.
    expect(granted).toBe(false);
    expect(limiter.queuedCount).toBe(1);

    release();
    await waiter;
    expect(granted).toBe(true);
    expect(limiter.queuedCount).toBe(0);
  }, 5000);

  test("CONTROL: a probe on a FREE slot is admitted like any request", async () => {
    const limiter = new ConcurrencyLimiter(1, "test-lane");
    const release = await limiter.acquire(undefined, undefined, { livenessProbe: true });
    expect(limiter.activeCount).toBe(1);
    release();
    expect(limiter.activeCount).toBe(0);
  }, 5000);

  test("the openai transport refuses the probe without an upstream call", async () => {
    const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
    const limiter = limiterOf(transport);
    const release = await limiter.acquire(); // cap 1 → full

    let fetches = 0;
    let refused: unknown;
    try {
      await transport.enqueueRequest(
        async () => {
          fetches++;
          return okSse();
        },
        { livenessProbe: true }
      );
    } catch (err) {
      refused = err;
    }

    expect(refused).toBeInstanceOf(ProbeNoSlotError);
    // Nothing was billed: the probe never reached the provider.
    expect(fetches).toBe(0);
    expect(limiter.queuedCount).toBe(0);

    release();
  }, 5000);

  test("the anthropic-compat transport refuses the probe without an upstream call", async () => {
    const transport = new AnthropicProviderTransport(PROVIDER, "test-key", 1);
    const limiter = limiterOf(transport);
    const release = await limiter.acquire(); // cap 1 → full

    let fetches = 0;
    let refused: unknown;
    try {
      await transport.enqueueRequest(
        async () => {
          fetches++;
          return okSse();
        },
        { livenessProbe: true }
      );
    } catch (err) {
      refused = err;
    }

    expect(refused).toBeInstanceOf(ProbeNoSlotError);
    expect(fetches).toBe(0);
    expect(limiter.queuedCount).toBe(0);

    release();
  }, 5000);

  test("the handler answers the refusal with a MARKED 529 (no upstream call)", async () => {
    let fetches = 0;
    restoreFetch = installStubFetch((req) => {
      if (!req.url.startsWith(UPSTREAM)) {
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      }
      fetches++;
      return okSse();
    });
    const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
    const limiter = limiterOf(transport);
    const release = await limiter.acquire(); // cap 1 → full

    const res = await drive(transport, true);

    expect(res.status).toBe(529);
    const body = (await res.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("overloaded_error");
    // The relay's deep probe reads this marker as liveness (#1535); the
    // watchdog reads it as "alive, upstream busy" — no restart.
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBe(UPSTREAM_ERROR_MARKER);
    expect(res.headers.get("Retry-After")).toBe("5");
    // Nothing was billed: the probe never reached the provider.
    expect(fetches).toBe(0);
    expect(limiter.queuedCount).toBe(0);

    release();
  }, 5000);

  test("CONTROL: a probe on a free slot is SERVED (the refusal is not a blanket one)", async () => {
    let fetches = 0;
    restoreFetch = installStubFetch((req) => {
      if (!req.url.startsWith(UPSTREAM)) {
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      }
      fetches++;
      return okSse();
    });
    const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);

    const res = await drive(transport, true);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("ok");
    expect(fetches).toBe(1);
  }, 5000);

  test("WIRING: the probe predicate reaches the limiter on this base", () => {
    // The behavioural pins above drive the flag by hand; this one holds the
    // READERS in the source, so the port cannot be lost by a refactor that
    // drops the predicate at one of its three sites.
    const handler = readFileSync(new URL("./composed-handler.ts", import.meta.url), "utf8");
    expect(handler).toContain("livenessProbe: isLivenessProbe(c)");
    expect(handler).toContain("error instanceof ProbeNoSlotError");
    expect(handler).toContain("[ProbeNoSlot]");

    const limiter = readFileSync(
      new URL("./shared/concurrency-limiter.ts", import.meta.url),
      "utf8"
    );
    expect(limiter).toContain("this.refuseAProbeBehindAFullCap(opts)");
    expect(limiter).toContain("export class ProbeNoSlotError");

    for (const wire of ["openai.ts", "anthropic-compat.ts"]) {
      const source = readFileSync(
        new URL(`../providers/transport/${wire}`, import.meta.url),
        "utf8"
      );
      expect(source).toContain("livenessProbe: opts?.livenessProbe === true");
    }
  });
});
