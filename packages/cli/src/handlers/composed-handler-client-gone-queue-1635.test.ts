/**
 * #1635 — the wiring that makes the limiter's splice reach the population the
 * issue measured.
 *
 * The limiter side is pinned in `concurrency-limiter.test.ts` and the two
 * transports in theirs. None of that said what ComposedHandler HANDS the
 * transport, and the review of PR #1638 measured the gap: on the hub
 * (po-2025, 10/12 04:10Z-04:50Z, glm-5.4) all 45 dead requests were
 * `stream:true` and 0 were `stream:false`, while the first cut passed
 * `clientGone` — `undefined` for every streaming request (#1209's scope).
 * Correct limiter, correct transports, none of the measured population
 * reached.
 *
 * So these pins drive the REAL `OpenAIProviderTransport` (cap 1: the
 * production `ConcurrencyLimiter` and body hold) through the REAL
 * `ComposedHandler`, over a Hono app whose `Request` carries an
 * `AbortController`'s signal — the same `c.req.raw.signal` the server adapter
 * aborts when the client's socket closes before the response is written. The
 * socket itself is pinned at route level on main
 * (`proxy-server-client-gone.test.ts`); here it is a seam.
 *
 * The holder is the transports' own: cap 1, its response body open and unread
 * to its end (#1487 keeps the slot that long).
 *
 * PORT NOTE (main → v15) — the client's signal reaches the limiter on a
 * SEPARATE option, `opts.admissionSignal`, not `opts.signal`: on this branch
 * `opts.signal` is the ATTEMPT's own signal (the deadline clamp, the internal
 * call's deadline and, for a non-streaming request, the client's departure) and
 * it governs the FETCH and the ladder's backoff sleep. #1209 deliberately
 * keeps the streaming fetch free of a client signal; the admission needs the
 * wider scope, and the measured dead population (45 `stream:true`, 0
 * `stream:false`) is on the streaming side. Hence the pins below read
 * `opts.admissionSignal`.
 *
 * The runtime caveat is #1209's and it is measured, not assumed: whether the
 * server adapter aborts `c.req.raw.signal` at all is published on `/health` as
 * `clientGoneDetect` (`fork/client-gone-detect.ts`). Where the verdict is
 * `undetected`, the admission signal never fires and the FIFO behaves exactly
 * as it did before #1635 — no claim is made that it does better. These pins
 * assert the WIRING (the signal is handed, and it is the client's), not the
 * adapter's behaviour.
 *
 * Mutation proofs (remove the guard, exactly these go red):
 *  - W1: drop `admissionSignal:` from the admission ⇒ the wiring pin and BOTH
 *    splice pins: the waiter is never spliced, and once the holder leaves it
 *    is fetched upstream for a client that is gone.
 *  - W2: drop the marker branch in the catch ⇒ the stream:true splice falls
 *    through to the connection-error ladder (the body re-queued for a departed
 *    client, never the marked answer).
 *  - W3: bind the streaming FETCH to the admission signal ⇒ the wiring pin's
 *    last assertion (#1209's scoping is not this fix's to move).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { OpenAIProviderTransport } from "../providers/transport/openai.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { type Settlement, settleWithin } from "../test-support/settle-within.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import { isClientGoneResponse } from "./shared/client-gone.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";

const UPSTREAM = "http://upstream.test/v1/chat/completions";
const PROVIDER = {
  name: "test-provider",
  baseUrl: "http://upstream.test",
  apiPath: "/v1/chat/completions",
} as RemoteProvider;

let capDir: string;
let prevCapture: string | undefined;
let restoreFetch: (() => void) | null = null;
let restoreConsoleLog: (() => void) | null = null;

beforeEach(() => {
  // The handler captures what it serves when a capture dir is configured: a
  // pin must not write into the seat's real one.
  capDir = join(tmpdir(), `claudish-1635-queue-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  mkdirSync(capDir, { recursive: true });
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
});

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
  restoreConsoleLog?.();
  restoreConsoleLog = null;
  if (prevCapture === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  else process.env.CLAUDISH_CAPTURE_DIR = prevCapture;
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
});

/** What `log(…, true)` prints (console.log) until `restore` runs. */
function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = real;
    },
  };
}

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

/** A response whose body stays open until the test closes it. */
function openBody(onStart: (c: ReadableStreamDefaultController<Uint8Array>) => void): Response {
  return new Response(new ReadableStream<Uint8Array>({ start: onStart }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * The upstream, through `installStubFetch` (never `Bun.serve`, #604). It
 * counts ITS OWN calls: CI runs the whole suite in one process, and a warm-up
 * left behind by an earlier file is not this pin's (#1076).
 */
function stubUpstream(): { fetches: () => number; lastSignal: () => AbortSignal | undefined } {
  let fetches = 0;
  let signal: AbortSignal | undefined;
  restoreFetch = installStubFetch((req) => {
    if (!req.url.startsWith(UPSTREAM)) {
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }
    fetches++;
    signal = req.signal;
    return okSse();
  });
  return { fetches: () => fetches, lastSignal: () => signal };
}

/** Wraps the transport's admission: counts its calls, keeps the LAST signal handed in. */
function countAdmissions(transport: OpenAIProviderTransport): {
  count: () => number;
  lastSignal: () => AbortSignal | undefined;
} {
  let count = 0;
  let signal: AbortSignal | undefined;
  const original = transport.enqueueRequest.bind(transport);
  transport.enqueueRequest = (fn, opts) => {
    count++;
    // #1635 — on this branch the CLIENT's signal rides `admissionSignal`;
    // `opts.signal` is the attempt's own signal.
    signal = opts?.admissionSignal;
    return original(fn, opts);
  };
  return { count: () => count, lastSignal: () => signal };
}

type LimiterView = { activeCount: number; queuedCount: number };
const limiterOf = (t: OpenAIProviderTransport): LimiterView =>
  Reflect.get(t, "limiter") as LimiterView;

/** Wait for a CONDITION, never a fixed sleep, before starting the next phase. */
async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const PAYLOAD = (stream: boolean) => ({
  model: "test-model",
  max_tokens: 64,
  stream,
  messages: [{ role: "user", content: "hello" }],
});

/** What the handler saw of the request, for identity assertions. */
type Seams = { rawSignal?: AbortSignal };

/**
 * One handled request over a Hono app. `signal` is the client's: it becomes
 * `c.req.raw.signal`, which is what `syncAdmissionSignal` reads.
 */
async function drive(
  transport: ProviderTransport,
  stream: boolean,
  signal: AbortSignal,
  seams: Seams = {}
): Promise<Response> {
  const payload = PAYLOAD(stream);
  const handler = new ComposedHandler(transport, "test-model", "test-model", 8464, {});
  const app = new Hono();
  app.post("/v1/messages", (c: Context) => {
    seams.rawSignal = c.req.raw.signal;
    return handler.handle(c, payload);
  });
  return app.request("/v1/messages", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" },
    signal,
  });
}

/**
 * The only slot, taken by a request whose body stays open and unread.
 * `finish` is idempotent: the holder's slot goes back on its last read.
 */
async function holdTheSlot(): Promise<{
  transport: OpenAIProviderTransport;
  finish: () => Promise<void>;
}> {
  const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
  let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const holder = await transport.enqueueRequest(async () =>
    openBody((c) => {
      upstream = c;
    })
  );
  let finishing: Promise<void> | undefined;
  return {
    transport,
    finish: () => {
      if (!finishing) {
        finishing = (async () => {
          upstream?.close();
          await holder.text();
        })();
      }
      return finishing;
    },
  };
}

/**
 * The value of an outcome that was answered — a NAMED failure instead of an
 * unsound read when it settled otherwise (the union carries rejected/pending).
 */
function answered(outcome: Settlement): unknown {
  if (outcome.status !== "fulfilled") {
    throw new Error(`the request settled "${outcome.status}" instead of being answered`);
  }
  return outcome.value;
}

/** The facts every splice shares, asserted the same way for both streams. */
function expectSpliced(outcome: Settlement, printed: string[], stream: boolean): Response {
  const res = answered(outcome) as Response;
  // #1209's marked answer: the cascade, the notice builder and FallbackHandler
  // read this header, so the splice is a NON-state for every one of them.
  expect(isClientGoneResponse(res)).toBe(true);
  const gone = printed.filter((line) => line.includes("[ClientGone]"));
  expect(gone.length).toBe(1);
  expect(gone[0]).toContain("spliced from the concurrency queue");
  // The population is named in the line the post-deploy measurement reads.
  expect(gone[0]).toContain(`(stream:${stream})`);
  return res;
}

/**
 * The marked answer a departed client gets during a 429 BACKOFF, on this
 * branch.
 *
 * Two wordings are possible and the pin names both, because the FACT that
 * matters is the same for the two streams — the departure is answered (a
 * marked non-state for every `ok` consumer) and no second upstream call is
 * paid for a client that is gone:
 *
 *  - `stream:true` — the client's signal is NOT on the attempt's signal
 *    (#1209's scope), so the ladder's backoff sleep runs out and the RETRY
 *    meets the admission, which refuses it: the limiter's exact marker
 *    reaches the handler and the line says the request was spliced. This is
 *    the case the measured dead population belongs to (45 `stream:true`, 0
 *    `stream:false`).
 *  - `stream:false` — v15 catches the departure ONE WORD EARLIER: the
 *    attempt's own signal carries the client's departure for a non-streaming
 *    request, so the backoff sleep is CUT SHORT and the answer is #1209's
 *    client-gone line. The limiter's free-slot refusal is still proven for
 *    this stream — by the transport-level pin
 *    (`openai.test.ts`, "a client that leaves during a 429 backoff gets no
 *    retry on a FREE slot either"), where the attempt carries no client
 *    signal at all. Here it is NOT what fires, and the pin must not pretend
 *    otherwise.
 */
function expectMarkedGone(
  outcome: Settlement,
  printed: string[],
  stream: boolean,
  spliced: boolean
): Response {
  const res = answered(outcome) as Response;
  expect(isClientGoneResponse(res)).toBe(true);
  const gone = printed.filter((line) => line.includes("[ClientGone]"));
  expect(gone.length).toBe(1);
  if (spliced) {
    expect(gone[0]).toContain("spliced from the concurrency queue");
    expect(gone[0]).toContain(`(stream:${stream})`);
  } else {
    expect(gone[0]).toContain("client closed the connection");
  }
  return res;
}

/**
 * The review's pin: a request queued behind a held slot (cap 1, holder with an
 * open unread body) whose client aborts gives zero upstream fetches, no
 * failure mark (the marked answer is the non-state), no re-queue, and the next
 * waiter gets the slot.
 */
async function runSplicedWaiter(stream: boolean): Promise<void> {
  const printed = captureConsoleLog();
  restoreConsoleLog = printed.restore;
  const upstream = stubUpstream();
  const held = await holdTheSlot();
  const admissions = countAdmissions(held.transport);
  const seams: Seams = {};
  try {
    const ac = new AbortController();
    const pending = drive(held.transport, stream, ac.signal, seams);
    await waitFor(
      () => limiterOf(held.transport).queuedCount === 1,
      2000,
      "the request never queued behind the holder"
    );
    expect(upstream.fetches()).toBe(0);
    // The WAIT signal is the request's own — for `stream:true` as well.
    expect(admissions.lastSignal()).toBe(seams.rawSignal);

    ac.abort("client gone");
    const res = expectSpliced(await settleWithin(pending, 3000), printed.lines, stream);
    await res.text();
    // ZERO upstream fetches for the departed client…
    expect(upstream.fetches()).toBe(0);
    // …ONE admission: the catch answered the splice, it did not re-queue the body.
    expect(admissions.count()).toBe(1);
    // …the FIFO no longer holds it, and the holder still holds the slot.
    expect(limiterOf(held.transport).activeCount).toBe(1);
    expect(limiterOf(held.transport).queuedCount).toBe(0);
  } finally {
    await held.finish();
  }
  // No corpse is left in the FIFO and no slot leaked: the next request is served.
  const live = await settleWithin(
    drive(held.transport, stream, new AbortController().signal),
    3000
  );
  expect(live.status).toBe("fulfilled");
  const liveRes = answered(live) as Response;
  expect(isClientGoneResponse(liveRes)).toBe(false);
  expect(await liveRes.text()).toContain("ok");
  expect(upstream.fetches()).toBe(1);
}

/**
 * The review's second pin (PR #1638): the 429 ladder gives the slot back
 * BEFORE it sleeps ("the cap gates the fetch, NOT the backoff sleep"), so a
 * client that leaves during the backoff meets a FREE slot at the retry. The
 * limiter's refusal used to sit in its full-cap branch only: the retry was
 * admitted and the departed client was fetched upstream a second time.
 */
async function runGoneDuringBackoff(stream: boolean): Promise<void> {
  const printed = captureConsoleLog();
  restoreConsoleLog = printed.restore;
  let fetches = 0;
  let firstAnswered!: () => void;
  const first = new Promise<void>((r) => {
    firstAnswered = r;
  });
  restoreFetch = installStubFetch((req) => {
    if (!req.url.startsWith(UPSTREAM)) {
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }
    fetches++;
    if (fetches === 1) {
      firstAnswered();
      // A burst, no quota/plan wording: the ladder sleeps, then retries.
      return new Response('{"error":"rate limit: 10 requests per minute"}', {
        status: 429,
        headers: { "Retry-After": "0.5" },
      });
    }
    return okSse();
  });
  const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
  const admissions = countAdmissions(transport);
  const ac = new AbortController();
  const pending = drive(transport, stream, ac.signal);
  await first;
  // The discarded 429 has given its slot back: the ladder is asleep in its
  // backoff, and the retry is certain to find the limiter free.
  await waitFor(
    () => limiterOf(transport).activeCount === 0,
    2000,
    "the discarded 429 kept its slot"
  );
  expect(fetches).toBe(1);
  ac.abort("client gone");
  const res = expectMarkedGone(
    await settleWithin(pending, 4000),
    printed.lines,
    stream,
    // stream:true — the admission refused the retry (the limiter's marker).
    // stream:false — v15's attempt signal carries the client's departure, so
    // the backoff sleep is cut short and #1209's line answers it.
    stream === true
  );
  await res.text();
  // No second upstream fetch for the departed client: the retry was refused…
  expect(fetches).toBe(1);
  // …ONE admission: the catch answered the refusal, it did not re-queue the body.
  expect(admissions.count()).toBe(1);
  expect(limiterOf(transport).activeCount).toBe(0);
  expect(limiterOf(transport).queuedCount).toBe(0);
  // No slot leaked: the next request, a live one, is served.
  const live = answered(
    await settleWithin(drive(transport, stream, new AbortController().signal), 3000)
  ) as Response;
  expect(isClientGoneResponse(live)).toBe(false);
  expect(await live.text()).toContain("ok");
  expect(fetches).toBe(2);
}

describe("ComposedHandler hands the limiter a WAIT signal for a streaming client (#1635)", () => {
  test("WIRING: the admission gets the client's raw signal for stream:true too — the fetch still does not", async () => {
    const upstream = stubUpstream();
    let admissions = 0;
    let handed: AbortSignal | undefined;
    // A transport with no limiter: this pin is about what is HANDED to the
    // admission, so the admission only records it.
    const transport = {
      name: "test-provider",
      displayName: "Test Provider",
      streamFormat: "openai-sse",
      getEndpoint: () => UPSTREAM,
      getHeaders: () => ({}),
      enqueueRequest: (
        fn: () => Promise<Response>,
        opts?: { signal?: AbortSignal; admissionSignal?: AbortSignal }
      ) => {
        admissions++;
        handed = opts?.admissionSignal;
        return fn();
      },
    } as unknown as ProviderTransport;
    const seams: Seams = {};
    const ac = new AbortController();
    const res = await drive(transport, true, ac.signal, seams);
    const text = await res.text();

    expect(text).toContain("ok"); // an ordinary turn: a client that stays sees nothing
    expect(admissions).toBe(1);
    expect(handed).toBeDefined(); // ← the review's finding: `undefined` for every stream:true
    expect(handed).toBe(seams.rawSignal);
    // It is the CLIENT's: it aborts when the client leaves.
    ac.abort("client gone");
    expect(handed?.aborted).toBe(true);
    // #1209's scope is not this fix's to move: the streaming FETCH stays unbound.
    expect(upstream.lastSignal()).toBeDefined();
    expect(upstream.lastSignal()).not.toBe(seams.rawSignal);
  }, 10000);

  test("stream:true — queued behind a held slot, client aborts: ZERO upstream fetches, ONE admission, the marked answer, the slot transmitted", async () => {
    await runSplicedWaiter(true);
  }, 15000);

  test("stream:false twin — the same splice, the same answer, named for its own stream", async () => {
    await runSplicedWaiter(false);
  }, 15000);

  // The slot is FREE at the retry: the refusal cannot live in the limiter's
  // capacity branch alone (review of PR #1638).
  test("stream:true — client leaves during a 429 backoff, slot free at the retry: no second fetch, the marked refusal", async () => {
    await runGoneDuringBackoff(true);
  }, 15000);

  test("stream:false — client leaves during a 429 backoff, slot free at the retry: the same refusal, named for its own stream", async () => {
    await runGoneDuringBackoff(false);
  }, 15000);
});

/** A zero is only a verdict next to a positive: the splice must not fire early. */
describe("the WAIT signal splices only a client that left (#1635 control)", () => {
  async function runClientStays(stream: boolean): Promise<void> {
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;
    const upstream = stubUpstream();
    const held = await holdTheSlot();
    try {
      const pending = drive(held.transport, stream, new AbortController().signal);
      await waitFor(
        () => limiterOf(held.transport).queuedCount === 1,
        2000,
        "the request never queued behind the holder"
      );
      expect(upstream.fetches()).toBe(0); // queued, not served

      await held.finish(); // the holder leaves; the client is still there
      const outcome = await settleWithin(pending, 3000);
      expect(outcome.status).toBe("fulfilled");
      const res = answered(outcome) as Response;
      expect(isClientGoneResponse(res)).toBe(false);
      expect(await res.text()).toContain("ok");
      expect(upstream.fetches()).toBe(1);
      expect(printed.lines.filter((line) => line.includes("[ClientGone]"))).toEqual([]);
    } finally {
      await held.finish();
    }
  }

  test("stream:true — a queued client that STAYS is served when the slot frees", async () => {
    await runClientStays(true);
  }, 15000);

  test("stream:false — a queued client that STAYS is served when the slot frees", async () => {
    await runClientStays(false);
  }, 15000);
});
