/**
 * #1568 — a mid-turn RE-ISSUE takes the provider's concurrency slot (v15 port).
 *
 * Main's fix (#1575, #1577) split the transport's admission in two: the
 * concurrency GATE (`gateRequest`) and the transport's own 429 LADDER
 * (`enqueueRequest`). Main's re-issue sites — the patient overload backoff,
 * the in-stream rate-limit temporize, the policy-refusal retry, the
 * post-death recovery — called the BARE fetch closure, which took no slot at
 * all; after #1487 made a slot live until the end of the body, a capped
 * endpoint could carry more than its cap in concurrent generations through
 * those retries. Main's fix gave those sites the slot WITHOUT the ladder.
 *
 * PORT NOTE (main → v15) — on this branch the situation is the OTHER way
 * round, and the difference is measured, not assumed:
 *
 *  - v15 has NO `patientOverloadBackoff` (main's #1111 patient patience) and
 *    NO in-stream rate-limit temporize (no `peekStreamStart` in the handler).
 *    Two of main's four re-issue sites do not exist here.
 *  - the two that DO exist — the pre-stream policy-refusal retry and the
 *    post-death recovery — re-issue through `attempt()`, and `attempt()` goes
 *    through `this.provider.enqueueRequest(...)`. So on v15 a mid-turn
 *    re-issue ALREADY takes the provider's slot: the invariant main's fix
 *    established holds here, and it holds through the ladder (v15 has no
 *    handler-side patience for the ladder to compound with — routing these
 *    sites through a gate-only admission would REMOVE v15's only 429 patience,
 *    which is a regression, not a port).
 *  - therefore this branch carries the PINS, not the API: main's `gateRequest`
 *    has no caller on v15, and an unused admission API is dead code.
 *
 * What these pins hold, with the REAL transport (cap 1: the production
 * `ConcurrencyLimiter` and the #1487 body hold):
 *
 *  - the policy-refusal re-issue goes through the admission — `admissions` is
 *    2 (the first attempt plus the re-issue), not 1;
 *  - the abandoned 400 body gives its slot back BEFORE the re-issue asks for
 *    one — with a cap of 1, a re-issue that asked while the first body still
 *    held the slot would QUEUE and the request would never finish (the pin
 *    times out); the abandoned body is read to its end by the handler's
 *    refusal probe, which releases the hold;
 *  - the served body gives its slot back too — the limiter holds nothing once
 *    the answer has been read.
 *
 * Mutation proofs (exactly these go red):
 *  - M1: in `attempt()`, replace the `enqueueRequest` call by the bare
 *    `fetchCurrent()` (main's pre-fix shape) ⇒ the re-issue takes no slot:
 *    `admissions` stays at 1 and the pin fails.
 *  - M2: make the refusal probe read a clone WITHOUT draining the source
 *    ⇒ the abandoned 400 keeps its slot, the re-issue queues behind the cap
 *    and the request never finishes (the pin times out).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { OpenAIProviderTransport } from "../providers/transport/openai.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { installStubFetch } from "../test-support/stub-fetch.js";
import { ComposedHandler } from "./composed-handler.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";
import { setPolicyRetryBackoffForTests } from "./shared/stream-parsers/policy-refusal.js";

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
  capDir = join(tmpdir(), `claudish-1568-reissue-${process.pid}-${Date.now()}`);
  prevCapture = process.env.CLAUDISH_CAPTURE_DIR;
  mkdirSync(capDir, { recursive: true });
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
  // The policy retry waits 1 s before its first attempt; a pin does not wait.
  setPolicyRetryBackoffForTests([1]);
});

afterEach(() => {
  setPolicyRetryBackoffForTests(null);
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

/** The pre-stream refusal class (#65): a 4xx body naming the usage policy. */
function policyRefusal(): Response {
  return new Response(
    JSON.stringify({
      error: { code: "invalid_prompt", message: "prompt flagged as violating usage policy" },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/**
 * The upstream, through `installStubFetch` (never `Bun.serve`, #604). It
 * counts ITS OWN calls: CI runs the whole suite in one process, and a warm-up
 * left behind by an earlier file is not this pin's (#1076).
 */
function stubUpstream(refusals: number): { fetches: () => number } {
  let fetches = 0;
  restoreFetch = installStubFetch((req) => {
    if (!req.url.startsWith(UPSTREAM)) {
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }
    fetches++;
    return fetches <= refusals ? policyRefusal() : okSse();
  });
  return { fetches: () => fetches };
}

/** Wraps the transport's admission: counts its calls. */
function countAdmissions(transport: OpenAIProviderTransport): { count: () => number } {
  let count = 0;
  const original = transport.enqueueRequest.bind(transport);
  transport.enqueueRequest = (fn, opts) => {
    count++;
    return original(fn, opts);
  };
  return { count: () => count };
}

type LimiterView = { activeCount: number; queuedCount: number };
const limiterOf = (t: OpenAIProviderTransport): LimiterView =>
  Reflect.get(t, "limiter") as LimiterView;

const PAYLOAD = {
  model: "test-model",
  max_tokens: 64,
  stream: true,
  messages: [{ role: "user", content: "hello" }],
};

/** One handled request over a Hono app — the real route shape. */
async function drive(transport: ProviderTransport): Promise<Response> {
  const handler = new ComposedHandler(transport, "test-model", "test-model", 8464, {});
  const app = new Hono();
  app.post("/v1/messages", (c: Context) => handler.handle(c, PAYLOAD));
  return app.request("/v1/messages", {
    method: "POST",
    body: JSON.stringify(PAYLOAD),
    headers: { "content-type": "application/json" },
  });
}

describe("a mid-turn re-issue takes the provider's concurrency slot (#1568, v15)", () => {
  test("the policy-refusal re-issue is admitted through the transport's gate", async () => {
    const upstream = stubUpstream(1); // the first answer is a refusal, the next is the turn
    const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
    const admissions = countAdmissions(transport);

    const res = await drive(transport);
    const text = await res.text();

    expect(text).toContain("ok"); // the turn was served, after the refusal was retried
    expect(upstream.fetches()).toBe(2);
    // The invariant: the re-issue went through the admission. Pre-fix on main
    // (the bare fetch closure) this stayed at 1 — the retry went around the
    // gate, and a capped endpoint could carry more than its cap.
    expect(admissions.count()).toBe(2);
    // The abandoned refusal body gave its slot back before the re-issue asked
    // for one: with a cap of 1, a re-issue that asked too early would QUEUE
    // and the request would never finish.
    expect(limiterOf(transport).queuedCount).toBe(0);
    // The served body gave its slot back too — the limiter holds nothing now.
    expect(limiterOf(transport).activeCount).toBe(0);
  }, 15000);

  test("a transport with no admission keeps the bare re-issue (the fallback is inert)", async () => {
    const upstream = stubUpstream(1);
    // No `enqueueRequest`: the transport holds no gate, so the re-issue goes
    // through the bare fetch — and nothing else changes.
    const transport = {
      name: "test-provider",
      displayName: "Test Provider",
      streamFormat: "openai-sse",
      getEndpoint: () => UPSTREAM,
      getHeaders: () => ({}),
      overrideStreamFormat: () => "openai-sse",
    } as unknown as ProviderTransport;

    const res = await drive(transport);

    expect(upstream.fetches()).toBe(2);
    expect(await res.text()).toContain("ok");
  }, 15000);

  test("WIRING: every re-issue site of this branch goes through the admission", () => {
    // The behavioural pin above drives the policy-refusal site. The second
    // re-issue site of this branch — the post-death recovery — re-issues
    // through the SAME `attempt()` closure, and that closure is what the
    // admission hangs off. This pin holds that wiring in the SOURCE, so the
    // invariant cannot be lost by a refactor that moves the re-issue to a
    // bare fetch (main's pre-fix shape, #1568).
    const source = readFileSync(new URL("./composed-handler.ts", import.meta.url), "utf8");

    // The closure every re-issue uses.
    expect(source).toContain("const reissue = (sig: AbortSignal) => attempt(sig);");
    // …and it is the same closure the admission hangs off.
    expect(source).toContain("received = await (this.provider.enqueueRequest");
    // The policy-refusal site: the identical body, through the same closure.
    expect(source).toContain("preStreamPolicyRetry(() => attempt(), {");
  });

  test("CONTROL: a turn served on the first attempt takes exactly ONE admission", async () => {
    const upstream = stubUpstream(0); // no refusal: the first answer is the turn
    const transport = new OpenAIProviderTransport(PROVIDER, "glm-5.2", "test-key", 1);
    const admissions = countAdmissions(transport);

    const res = await drive(transport);

    expect(await res.text()).toContain("ok");
    expect(upstream.fetches()).toBe(1);
    // Without this control the "2" above would read as noise: the count must
    // move because the RE-ISSUE was admitted, not because every turn is.
    expect(admissions.count()).toBe(1);
  }, 15000);
});
