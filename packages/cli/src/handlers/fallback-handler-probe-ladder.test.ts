/**
 * #1984, second review — the probe's resume meets the tier-1 ladder.
 *
 * The first pins of the resume (`fallback-handler-primary-retry.test.ts`,
 * C1–C8) use candidates that answer claudish's "cannot be reached" verdict AT
 * ONCE. A real one does not: on this base a connection failure enters the
 * tier-1 ladder first (`composed-handler.ts`, `recoverConnection`), which
 * holds the attempt until the host answers or the deadline does — 225 s at
 * the default — and only then answers. The resume was right and late: the
 * probe's client waited 225 s for an answer the preferred candidate gives in
 * milliseconds.
 *
 * The probe's attempt on the first candidate now carries a request-scoped
 * mark (`elected-alternative.ts`): the request has somewhere else to go.
 * `ComposedHandler.shouldSkipTier1` reads it as a gate, answers the verdict at
 * once, and the existing resume takes over.
 *
 * Every pin L1–L6 drives a REAL `ComposedHandler` through its real fetch catch
 * against a REAL refused port — a candidate that HOLDS, as the review asked —
 * inside a REAL `FallbackHandler` behind a REAL Hono route, so the Context the
 * route marks is the object the ladder reads. The ladder's waits run either on
 * the real clock (L1, L2: the time measured is real time) or on the injected
 * one (L3, L4: a 225 s hold costs no wall time).
 *
 *   L1  the probe's request resumes in under a second; no episode ever opens;
 *   L2  the resumed candidate keeps its OWN ladder;
 *   L3  control — a request that is not the probe keeps the ladder;
 *   L4  control — a non-probe request that wraps around to the first candidate
 *       takes the ladder there and is not resumed past its verdict (the
 *       `probing` → `prefAtStart !== 0` mutant that survived C6);
 *   L5  the mark leaves with the request — a probe that is WON sets it free;
 *   L6  a probe that resumes and then fails names the unreachable candidate.
 *
 * G1–G5 read the gate at the `ComposedHandler` level. The same probe, end to
 * end through the REAL `createProxyServer`, is pinned by
 * `proxy-server-probe-ladder-route.test.ts` (E1/E2) — the reviewer's own layer
 * and scenario, where the 225 s was measured.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ProviderTransport } from "../providers/transport/types.js";
import { resetRecoveryClock, setRecoveryClock } from "../recovery/clock.js";
import { closeAllEpisodes, episodeCount } from "../recovery/coordinator.js";
import { resetRecoveryFlagOverrides, setRecoveryFlagOverrides } from "../recovery/settings.js";
import {
  capturedLines,
  startLogCapture,
  stopLogCapture,
} from "../recovery/test-helpers/capture-log.js";
import { FakeClock, advanceUntilSettled } from "../recovery/test-helpers/fake-clock.js";
import { ComposedHandler } from "./composed-handler.js";
import { FallbackHandler, ROUTE_PRIMARY_RETRY_DEFAULT_MS } from "./fallback-handler.js";
import { CLIENT_GONE_HEADER } from "./shared/client-gone.js";
import {
  clearElectedAlternative,
  hasElectedAlternative,
  markElectedAlternative,
} from "./shared/elected-alternative.js";
import { CONNECTION_FAULT_HEADER, RECOVERY_MARKER_VALUE } from "./shared/recovery-marker.js";
import { inboundStartedAtPerf, tier1DeadlineAt } from "./shared/transient-retry.js";
import type { ModelHandler } from "./types.js";

const PAYLOAD = { model: "local-model" };
const T0 = 1_000_000;
/** The default ladder: seven attempts, the last one at 5+10+30+60+60 s. */
const LADDER_MS = 225_000;

/** A port nothing is listening on, taken and released so it is VERIFIED free. */
function freePort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

/** A transport whose host is that port: every fetch is refused by the runtime. */
function refusedTransport(name: string, displayName: string, port: number): ProviderTransport {
  return {
    name,
    displayName,
    streamFormat: "openai-sse",
    getEndpoint: () => `http://127.0.0.1:${port}/v1/chat/completions`,
    getHeaders: async () => ({}),
  } as unknown as ProviderTransport;
}

function okResponse(text: string): Response {
  return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A retryable failure on this route (v15 hop-decision: 429 → advance). */
function retryableFailure(): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
    { status: 429, headers: { "Content-Type": "application/json" } }
  );
}

type Answer = "up" | "retryable" | "down";

/**
 * A candidate of the plain route. `up` and `retryable` are answered by the
 * lane itself — a candidate that is reachable. `down` is a candidate that
 * CANNOT BE: the request goes to a REAL `ComposedHandler` whose host is a
 * refused port — the shape that HOLDS in the tier-1 ladder. A lane built
 * with `port` null has no host and can only be `up` or `retryable`.
 */
interface Lane {
  name: string;
  state: { answer: Answer; calls: number };
  handler: ModelHandler;
  composed: ComposedHandler | null;
  port: number;
}

function lane(name: string, displayName: string, port: number | null): Lane {
  const state: Lane["state"] = { answer: "retryable", calls: 0 };
  const composed =
    port === null
      ? null
      : new ComposedHandler(
          refusedTransport(name, displayName, port),
          `${name}-model`,
          `${name}-model`,
          8080,
          {}
        );
  const handler: ModelHandler = {
    handle: async (c, payload) => {
      state.calls += 1;
      if (state.answer === "up") return okResponse(`from-${name}`);
      if (state.answer === "retryable") return retryableFailure();
      if (!composed) throw new Error(`lane ${name} has no host to be down`);
      return composed.handle(c, payload);
    },
    shutdown: async () => {},
  };
  return { name, state, handler, composed, port: port ?? 0 };
}

/**
 * The plain route behind a REAL Hono route: the Context `FallbackHandler`
 * marks is the object `ComposedHandler` reads. Every Context is kept.
 */
function route(
  lanes: Lane[],
  now: () => number
): { post: (signal?: AbortSignal) => Promise<Response>; contexts: Context[] } {
  const fh = new FallbackHandler(
    lanes.map((lane) => ({ name: lane.name, handler: lane.handler })),
    { now }
  );
  const app = new Hono();
  const contexts: Context[] = [];
  app.post("/x", (c) => {
    contexts.push(c);
    return fh.handle(c, PAYLOAD);
  });
  return {
    post: (signal) =>
      Promise.resolve(app.request("/x", { method: "POST", ...(signal ? { signal } : {}) })),
    contexts,
  };
}

/** T0: the first candidate refuses once; the second serves and is preferred for one period. */
async function takeDetour(lanes: Lane[], post: (signal?: AbortSignal) => Promise<Response>) {
  lanes[0].state.answer = "retryable";
  lanes[1].state.answer = "up";
  const r = await post();
  expect(r.status).toBe(200);
  expect(await r.text()).toContain(`from-${lanes[1].name}`);
  expect(lanes.map((lane) => lane.state.calls)).toEqual([1, 1]);
}

/** Poll until `condition` holds, or fail — never a fixed sleep before an assertion. */
async function waitFor(condition: () => boolean, what: string, boundMs: number): Promise<void> {
  const started = performance.now();
  while (!condition()) {
    if (performance.now() - started > boundMs)
      throw new Error(`not reached within ${boundMs}ms: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The reason a test gives its own client for going away. */
function gone(why: string): DOMException {
  return new DOMException(why, "AbortError");
}

/**
 * Release a request this test owns, and wait until it has left the pipeline.
 *
 * Not only politeness: a request left holding in the ladder would be run to
 * exhaustion by the NEXT test's injected clock, and its lines would land in
 * that test's capture (measured under a mutant: a control read 14 attempts
 * where it had made 7).
 */
async function release(pending: Promise<Response>, ac: AbortController): Promise<void> {
  ac.abort(gone("test over"));
  await pending.catch(() => {});
}

/**
 * The request's answer — or the fact that it is still holding after `boundMs`,
 * in which case it is released before returning. The defect's signature is a
 * HOLD, which a bare `await` would report as a timed-out test rather than as
 * an assertion.
 */
async function answerWithin(
  pending: Promise<Response>,
  ac: AbortController,
  boundMs: number
): Promise<{ outcome: "answered" | "still-holding"; response: Response | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then(
      () => "answered" as const,
      () => "answered" as const
    ),
    new Promise<"still-holding">((r) => {
      timer = setTimeout(() => r("still-holding"), boundMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome === "still-holding") {
    await release(pending, ac);
    return { outcome, response: null };
  }
  return { outcome, response: await pending };
}

/**
 * Every stderr line carrying `[Fallback]` while it is installed, and the raw
 * chunks they came in: a combined answer is ONE multi-line write, whose second
 * and third lines carry no tag.
 */
function fallbackLines(): { lines: string[]; chunks: string[]; restore: () => void } {
  const lines: string[] = [];
  const chunks: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    if (text.includes("[Fallback]")) chunks.push(text);
    for (const line of text.split("\n")) if (line.includes("[Fallback]")) lines.push(line);
    return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  process.stderr.write = spy;
  return {
    lines,
    chunks,
    restore: () => {
      process.stderr.write = realWrite;
    },
  };
}

/**
 * Names these pins own for the duration of a test. `API_TIMEOUT_MS` too: the
 * ladder's deadline is derived from it, and L3/L4 pin the DEFAULT ladder.
 */
const MANAGED_ENV = [
  "CLAUDISH_ROUTE_PRIMARY_RETRY_MS",
  "CLAUDISH_FAILOVER_STEP_SKIP",
  "API_TIMEOUT_MS",
];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const name of MANAGED_ENV) {
    savedEnv[name] = process.env[name];
    Reflect.deleteProperty(process.env, name);
  }
  // The ladder is ON whatever the seat's shell carries: these pins are about
  // what enters it, not about the master switch (G2 reads that one itself).
  setRecoveryFlagOverrides({ recovery: true });
  startLogCapture();
});

afterEach(() => {
  stopLogCapture();
  closeAllEpisodes();
  resetRecoveryClock();
  resetRecoveryFlagOverrides();
  for (const name of MANAGED_ENV) {
    if (savedEnv[name] === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = savedEnv[name];
  }
});

// ───────────────────────────────────────────────────────────────────────────
// L1–L6 — the ladder as the probe's first candidate meets it
// ───────────────────────────────────────────────────────────────────────────

describe("#1984 — the probe's resume and the tier-1 ladder (a candidate that HOLDS)", () => {
  test("L1: the probe's request resumes in under a second — the ladder is never entered", async () => {
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", null);
    const { post, contexts } = route([local, glm], () => now);
    const spy = fallbackLines();
    try {
      await takeDetour([local, glm], post);

      // T0+P: the probe. The first candidate cannot be reached at all — a
      // local engine that is stopped.
      now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
      local.state.answer = "down";

      // Raced rather than awaited (`answerWithin`): the defect's signature is
      // a HOLD (225 s on the real clock).
      const ac = new AbortController();
      const started = performance.now();
      const { outcome, response } = await answerWithin(post(ac.signal), ac, 3_000);
      const elapsedMs = performance.now() - started;

      // THE PIN: THE TIME IS REAL, and the answer is the preferred candidate's.
      expect(outcome).toBe("answered");
      if (!response) throw new Error("unreachable: answered means a response");
      // The figure the review asked to see again, printed so that one command
      // replays it: this file is its instrument.
      console.log(
        `[measure] #1984 probe resumed in ${elapsedMs.toFixed(0)} ms on the real clock ` +
          "(first candidate = a refused loopback port, ladder on, default delays)"
      );
      expect(elapsedMs).toBeLessThan(1_000);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("from-glm");
      expect(response.headers.get(CONNECTION_FAULT_HEADER)).toBeNull();
      expect(local.state.calls).toBe(2); // asked once by this request
      expect(glm.state.calls).toBe(2);

      // Nothing was held: no episode was ever opened...
      expect(episodeCount()).toBe(0);
      const lines = await capturedLines();
      expect(lines.some((l) => l.includes("opened for"))).toBe(false);
      // ...because the attempt was let through by the fifth gate, once, named
      // for itself and for the first candidate's endpoint.
      const skips = lines.filter((l) => l.includes("skipped ("));
      expect(skips.length).toBe(1);
      expect(skips[0]).toContain("skipped (elected-alternative)");
      expect(skips[0]).toContain(`127.0.0.1:${local.port}/`);

      // And the resume is the existing one: one countable line, naming both.
      const resumed = spy.lines.filter((l) => l.includes("cannot be reached"));
      expect(resumed.length).toBe(1);
      expect(resumed[0]).toContain("local cannot be reached — resuming at glm");
      expect(resumed[0]).toContain("(#1984)");

      // The mark left with the request.
      expect(hasElectedAlternative(contexts[1] as unknown as object)).toBe(false);
    } finally {
      spy.restore();
    }
  }, 10_000);

  test("L2: the resumed candidate keeps its OWN ladder", async () => {
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", freePort());
    const { post } = route([local, glm], () => now);
    const spy = fallbackLines();
    try {
      await takeDetour([local, glm], post);

      // The probe: BOTH candidates cannot be reached. The first is let
      // through at once; the second — the preferred one, at which the request
      // resumes — must not be.
      now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
      local.state.answer = "down";
      glm.state.answer = "down";
      const ac = new AbortController();
      const pending = post(ac.signal);
      await waitFor(
        () => spy.lines.some((l) => l.includes("resuming at glm")) && episodeCount() === 1,
        "the resume, then the preferred candidate's episode",
        3_000
      ).catch(async (err: unknown) => {
        // Not resumed: release the held attempt before this test fails.
        await release(pending, ac);
        throw err;
      });

      // THE PIN: the preferred candidate's attempt ENTERED the ladder — one
      // episode, its own — and the gate let exactly one attempt through.
      expect(episodeCount()).toBe(1);
      const lines = await capturedLines();
      const skips = lines.filter((l) => l.includes("skipped ("));
      expect(skips.length).toBe(1);
      expect(skips[0]).toContain("skipped (elected-alternative)");
      expect(skips[0]).toContain(`127.0.0.1:${local.port}/`);
      expect(skips[0]).not.toContain(`127.0.0.1:${glm.port}/`);
      const opened = lines.filter((l) => l.includes("opened for"));
      expect(opened.length).toBe(1);
      expect(opened[0]).toContain(`127.0.0.1:${glm.port}/`);
      expect(local.state.calls).toBe(2);
      expect(glm.state.calls).toBe(2);

      // The client goes away: its episode is released at once.
      ac.abort(new DOMException("done", "AbortError"));
      const response = await pending;
      expect(response.headers.get(CLIENT_GONE_HEADER)).toBe("1");
      expect(episodeCount()).toBe(0);
    } finally {
      spy.restore();
    }
  }, 10_000);

  test("L3 (control): a request that is NOT the probe keeps the ladder — its attempt is never marked", async () => {
    // On the injected clock the request's own arrival is 0, so the ladder's
    // deadline is the DEFAULT 270 s and the hold is the default 225 s.
    const clock = new FakeClock(0);
    setRecoveryClock(clock);
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", freePort());
    const { post } = route([local, glm], () => now);
    await takeDetour([local, glm], post);

    // The period is NOT over: this request starts at the preferred candidate,
    // which cannot be reached. It is no probe.
    now = T0 + 1_000;
    glm.state.answer = "down";
    const ac = new AbortController();
    const pending = post(ac.signal);
    const startedAt = clock.now();
    const response = await advanceUntilSettled(clock, pending, 400_000).catch(
      async (err: unknown) => {
        await release(pending, ac);
        throw err;
      }
    );

    // THE PIN: the whole default ladder ran — seven attempts, 225 s of the
    // clock this test owns — before the verdict. No gate let it through.
    expect(clock.now() - startedAt).toBeGreaterThanOrEqual(LADDER_MS);
    expect(clock.now() - startedAt).toBeLessThan(LADDER_MS + 5_000);
    const lines = await capturedLines();
    expect(lines.some((l) => l.includes("skipped ("))).toBe(false);
    expect(lines.filter((l) => /attempt \d+ failed/.test(l)).length).toBe(7);
    expect(response.status).toBe(400);
    expect(response.headers.get(CONNECTION_FAULT_HEADER)).toBe(RECOVERY_MARKER_VALUE);
    expect(((await response.json()) as { error: { type: string } }).error.type).toBe(
      "connection_error"
    );
    expect(local.state.calls).toBe(1); // the first candidate was not asked
    expect(glm.state.calls).toBe(2);
  }, 10_000);

  test("L4 (control): a non-probe request that wraps around to the first candidate takes the ladder there, and is not resumed past its verdict", async () => {
    const clock = new FakeClock(0);
    setRecoveryClock(clock);
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", freePort());
    const { post } = route([local, glm], () => now);
    const spy = fallbackLines();
    try {
      await takeDetour([local, glm], post);

      // The period is NOT over. The preferred candidate refuses this request
      // and the walk wraps around to the first candidate, which cannot be
      // reached. This request FOUND the preference on the second candidate —
      // but it is no probe: it never started at the first.
      now = T0 + 1_000;
      local.state.answer = "down";
      glm.state.answer = "retryable";
      const ac = new AbortController();
      const pending = post(ac.signal);
      const response = await advanceUntilSettled(clock, pending, 400_000).catch(
        async (err: unknown) => {
          await release(pending, ac);
          throw err;
        }
      );

      // THE PIN (a) — the first candidate's attempt was not marked: it took
      // the ladder like any other request's.
      const lines = await capturedLines();
      expect(lines.some((l) => l.includes("skipped ("))).toBe(false);
      expect(lines.filter((l) => /attempt \d+ failed/.test(l)).length).toBe(7);

      // THE PIN (b) — its verdict ended the walk; the chain does not advance
      // on it. The preferred candidate is not asked a second time, and the
      // answer stays terminal. With `probing` read as `prefAtStart !== 0` in
      // the resume — the mutant that survived C6, whose control holds no
      // detour — the order would be rebuilt around the preferred candidate:
      // asked once more, its refusal counted twice, and a retryable 503 in
      // place of the terminal 400.
      expect(spy.lines.some((l) => l.includes("cannot be reached"))).toBe(false);
      expect(local.state.calls).toBe(2);
      expect(glm.state.calls).toBe(2);
      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error: { message: string; attempts: Array<{ provider: string; status: number }> };
      };
      expect(body.error.attempts.map((a) => a.provider)).toEqual(["glm", "local"]);
    } finally {
      spy.restore();
    }
  }, 10_000);

  test("L5: the mark leaves with the request — a probe that is WON frees its Context", async () => {
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", null);
    const { post, contexts } = route([local, glm], () => now);
    await takeDetour([local, glm], post);

    // The probe is WON: the first candidate answers. The request returns from
    // inside the marked attempt — only the route's exit can take the mark off.
    // Its signal is kept: the same Request is reused below.
    now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
    local.state.answer = "up";
    const ac = new AbortController();
    const rProbe = await post(ac.signal);
    expect(await rProbe.text()).toContain("from-local");
    const ctx = contexts[1];
    expect(hasElectedAlternative(ctx as unknown as object)).toBe(false);

    // And that it matters: the SAME Context, handed to the candidate's own
    // handler once its host is down, enters the ladder as any request does —
    // a mark left behind would have answered the verdict at once.
    const composed = local.composed;
    if (!composed) throw new Error("L5 needs a real lane");
    local.state.answer = "down";
    const held = composed.handle(ctx, PAYLOAD);
    try {
      await waitFor(() => episodeCount() === 1, "the episode of the reused Context", 3_000);
      expect((await capturedLines()).some((l) => l.includes("skipped ("))).toBe(false);
    } finally {
      ac.abort(new DOMException("done", "AbortError"));
      await held;
    }
    expect(episodeCount()).toBe(0);
  }, 10_000);

  test("L6: a probe that resumes and then fails names the candidate it resumed past", async () => {
    let now = T0;
    const local = lane("local", "Local Engine", freePort());
    const glm = lane("glm", "GLM", null);
    const { post } = route([local, glm], () => now);
    const spy = fallbackLines();
    try {
      await takeDetour([local, glm], post);

      // The probe: the first candidate cannot be reached; the request resumes
      // at the second — which refuses it. Nothing is left to ask.
      now = T0 + ROUTE_PRIMARY_RETRY_DEFAULT_MS;
      local.state.answer = "down";
      glm.state.answer = "retryable";
      const response = await post();

      // THE PIN: the combined answer names the first candidate without
      // counting it. The verdict stays out of the chain's failures — one
      // failure, one transient status, as if the request had started there —
      // but "All 1 providers failed" no longer hides that a second candidate
      // was asked and judged unreachable.
      expect(local.state.calls).toBe(2);
      expect(glm.state.calls).toBe(2);
      expect(response.status).toBe(503);
      const body = (await response.json()) as {
        error: { message: string; attempts: Array<{ provider: string }> };
      };
      expect(body.error.message).toBe(
        "All 1 providers failed for model 'local-model' " +
          "(unreachable: local — cannot be reached; the route resumed past it, #1984)"
      );
      expect(body.error.attempts.map((a) => a.provider)).toEqual(["glm"]);
      // The operator's copy is the same answer, on stderr — ONE write, whose
      // last line is the note. It is the line a log is grepped for.
      const combined = spy.chunks.filter((chunk) => chunk.includes("All 1 provider(s) failed"));
      expect(combined.length).toBe(1);
      const operatorLines = combined[0]
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      expect(operatorLines.map((l) => l.replace(/^\[claudish\] /, ""))).toEqual([
        "[Fallback] All 1 provider(s) failed for local-model:",
        "glm: HTTP 429 — rate limited",
        "(unreachable: local — cannot be reached; the route resumed past it, #1984)",
      ]);
    } finally {
      spy.restore();
    }
  }, 10_000);
});

// ───────────────────────────────────────────────────────────────────────────
// G1–G5 — the gate itself, read at the ComposedHandler level
// ───────────────────────────────────────────────────────────────────────────

/** A Hono-shaped Context over a REAL `Request`, so `c.req.raw.signal` is real. */
function contextFor(req: Request): {
  c: Context;
  captured: { status?: number; body?: { error?: { type?: string } } };
} {
  const captured: { status?: number; body?: { error?: { type?: string } } } = {};
  const c = {
    req: {
      raw: req,
      header: (name?: string) => (name === undefined ? {} : (req.headers.get(name) ?? undefined)),
    },
    header: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number) => {
      captured.body = body as { error?: { type?: string } };
      captured.status = status;
      return new Response(JSON.stringify(body), {
        status: status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  } as unknown as Context;
  return { c, captured };
}

function bareHandler(): ComposedHandler {
  return new ComposedHandler(
    refusedTransport("bare", "Bare Endpoint", freePort()),
    "bare-model",
    "bare-model",
    8080,
    {}
  );
}

async function skipReasons(): Promise<string[]> {
  return (await capturedLines())
    .filter((l) => l.includes("skipped ("))
    .map((l) => /skipped \(([^)]+)\)/.exec(l)?.[1] ?? "");
}

describe("shouldSkipTier1 — the fifth gate is a MARK, read after the header gates and the switch", () => {
  test("G1: a marked Context is answered at once — skipped (elected-alternative), no episode", async () => {
    const handler = bareHandler();
    const { c, captured } = contextFor(
      new Request("http://127.0.0.1:8080/v1/messages", { method: "POST" })
    );
    markElectedAlternative(c);

    const started = performance.now();
    await handler.handle(c, PAYLOAD);
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(captured.status).toBe(400);
    expect(captured.body?.error?.type).toBe("connection_error");
    expect(episodeCount()).toBe(0);
    expect(await skipReasons()).toEqual(["elected-alternative"]);
  });

  test("G2: a header gate or the master switch is read FIRST — the mark adds no second reason", async () => {
    // `x-claudish-no-recovery: 1` — the probe of the two tools.
    const probe = bareHandler();
    const marked = contextFor(
      new Request("http://127.0.0.1:8080/v1/messages", {
        method: "POST",
        headers: { "x-claudish-no-recovery": "1" },
      })
    );
    markElectedAlternative(marked.c);
    await probe.handle(marked.c, PAYLOAD);
    expect(await skipReasons()).toEqual(["probe"]);

    // `advisor` — the panel gateway's own value.
    const advisor = bareHandler();
    const advised = contextFor(
      new Request("http://127.0.0.1:8080/v1/messages", {
        method: "POST",
        headers: { "x-claudish-no-recovery": "advisor" },
      })
    );
    markElectedAlternative(advised.c);
    await advisor.handle(advised.c, PAYLOAD);
    expect(await skipReasons()).toEqual(["probe", "advisor"]);

    // The master switch: a disabled ladder needs no second reason.
    setRecoveryFlagOverrides({ recovery: false });
    const off = bareHandler();
    const switched = contextFor(
      new Request("http://127.0.0.1:8080/v1/messages", { method: "POST" })
    );
    markElectedAlternative(switched.c);
    await off.handle(switched.c, PAYLOAD);
    expect(await skipReasons()).toEqual(["probe", "advisor", "recovery-disabled"]);
    expect(episodeCount()).toBe(0);
  });

  test("G3: a cleared mark enters the ladder — the gate reads the mark, not the address", async () => {
    const handler = bareHandler();
    const ac = new AbortController();
    const { c } = contextFor(
      new Request("http://127.0.0.1:8080/v1/messages", { method: "POST", signal: ac.signal })
    );
    markElectedAlternative(c);
    clearElectedAlternative(c);
    const held = handler.handle(c, PAYLOAD);
    try {
      // Same refused loopback port as G1 — and held, as every unmarked
      // request is (DEC-1, `composed-handler-recovery.test.ts`).
      await waitFor(() => episodeCount() === 1, "the episode of the unmarked request", 3_000);
      expect(await skipReasons()).toEqual([]);
    } finally {
      ac.abort(new DOMException("done", "AbortError"));
      await held;
    }
    expect(episodeCount()).toBe(0);
  });

  test("G4: a marked attempt starved of budget is still named for the mark", async () => {
    // A request's budget is anchored on its OWN arrival, which `handle()`
    // stamps from the injected clock on entry — so a clock merely set ahead
    // starves nothing (the anchor moves with it). The arrival is stamped here,
    // on a clock at 0, exactly as `handle()` would stamp it; the clock then
    // moves on before the attempt is issued, as it does for a request that
    // waited in a queue.
    const LATE_MS = 10_000_000;
    const arrived = async (mark: boolean): Promise<{ c: Context; status?: number }> => {
      setRecoveryClock(new FakeClock(0));
      const handler = bareHandler();
      const { c, captured } = contextFor(
        new Request("http://127.0.0.1:8080/v1/messages", { method: "POST" })
      );
      expect(inboundStartedAtPerf(c)).toBe(0);
      expect(tier1DeadlineAt(c)).toBe(LADDER_MS + 45_000); // the default 270 s
      if (mark) markElectedAlternative(c);
      setRecoveryClock(new FakeClock(LATE_MS));
      await handler.handle(c, PAYLOAD);
      return { c, status: captured.status };
    };

    // Unmarked, the request is answered by the budget guard: attempt 1 found
    // a deadline long gone.
    const plain = await arrived(false);
    expect(await skipReasons()).toEqual(["no-budget"]);
    expect(plain.status).toBe(400);

    // Marked: the mark holds whatever the clock says, and an attempt that was
    // never going to enter the ladder is not logged as starved of it. (The
    // gate read AFTER the budget would log `no-budget` here.)
    const marked = await arrived(true);
    expect(await skipReasons()).toEqual(["no-budget", "elected-alternative"]);
    expect(marked.status).toBe(400);
    expect(episodeCount()).toBe(0);
  });

  test("G5: the mark is one Context's, and is gone once cleared", () => {
    const a = {};
    const b = {};
    expect(hasElectedAlternative(a)).toBe(false);
    markElectedAlternative(a);
    expect(hasElectedAlternative(a)).toBe(true);
    expect(hasElectedAlternative(b)).toBe(false);
    clearElectedAlternative(a);
    expect(hasElectedAlternative(a)).toBe(false);
    clearElectedAlternative(a); // clearing what is not set is not an error
  });
});
