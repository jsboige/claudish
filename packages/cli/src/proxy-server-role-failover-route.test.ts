/**
 * #641 G8 — ROUTE-level pins for the FIRST budget-failover wiring on
 * `replatform/v14`: both ingress routes now serve through `handleWithCascade`,
 * so a role substitution is real and `applyFailoverNotices` is live.
 *
 * Why this file is not a copy of the fork's `proxy-server-role-failover-route`:
 * the fork's version pins #331 concrete-keyed revisit guards, #554 sync-twin
 * decisions and #431's skip wire — sites that DO NOT EXIST on this base (the
 * gap list lives with the wiring block in proxy-server.ts). #609's in-request
 * delegation walk DOES exist here and is pinned by W5/W7. What exists is pinned;
 * what is deferred is named so nothing looks covered when it is not.
 *
 * Harness: the G6 session-budget pattern — the REAL proxy on an ephemeral port,
 * custom endpoints registered through the proxy's own entry point (no config
 * file written), only the outbound legs answered by a stubbed fetch.
 *
 * Mutation table — every row was RUN against this file (throwaway copy), not
 * reasoned about:
 *  - serve the nominal on every attempt (drop the `serveModel` swap) ⇒ W1, W4,
 *    W5, W6 and W7 red (the substitute never serves: 402/500 surface);
 *  - drop the `isQuotaExhaustion` gate (treat every !ok as a wall) ⇒ W3 and W7
 *    red (a delegated 500 arms instead of walking the target's path);
 *  - drop the #409 last-step relabel ⇒ W4 red (the raw 402 surfaces; W5 no
 *    longer depends on it — its delegated wall walks to s0 before that block);
 *  - drop the #609 walk on the QUOTA path ⇒ **W5 red**, others green;
 *  - drop the #609 walk on the NON-quota path ⇒ **W7 red**, others green;
 *  - drop the whole `/v1/messages` cascade call (serve handler.handle
 *    directly) ⇒ W1/W2 stay green for the wrong reason only if the env is also
 *    dropped — W1 is the discriminator (402 vs 200);
 *  - remove `initFailover()` ⇒ **W6 only** — and that is a measured correction,
 *    not a typo: the first run of this table left ALL GREEN, because
 *    `armCascade()` goes through `resetFailoverForTests(env)`, which calls
 *    `initFailover(env)` itself. The startup init is covered by W6 alone;
 *  - skip the owner-side `onNominalRefusal` in the delegated quota path ⇒ W5
 *    red (the direct sonnet request re-pays the walled nominal: calls.nm=2).
 *
 * MEASURED SHAPE (W4 states what the module DOES, not what main does):
 * W4's second request re-probes the last step on purpose — `resolveSkippingFailed`
 * ends with a documented last-step fallback ("a PAYG target should not wall, and
 * its real error beats a synthetic one"). Read off a failing run before being
 * pinned: an assertion copied from main's test file would have been red forever.
 * W5/W7 used to state the OPPOSITE (a delegated failure surfaced); #609 replaced
 * that shape and the expectations were flipped in the same commit, so the file
 * never carries a claim its wiring does not implement.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  classifyNominalBucket,
  isBucketWalled,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { setPatientBackoffTimingsForTests } from "./handlers/composed-handler.js";
import type { ClaudishProfileConfig } from "./profile-config.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const realFetch = globalThis.fetch.bind(globalThis);
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log;

/** Everything the proxy's outbound calls can reach. No socket is opened by the
 *  test itself: the REAL proxy runs on an ephemeral port, and only its outbound
 *  legs are answered here (test-support pattern of #604). */
let calls: Record<string, number> = {};
/** Every [Failover] line the run produced — stderr (logStderr) and the
 *  forceConsole markers (SKIP / ROLE-JUMP / STEP-ADVANCE) alike (#681). */
let wallLog: string[] = [];
/** Endpoints answering the quota wall (402 + subscription body). */
let wallEndpoints = new Set<string>();
/** Endpoints answering a plain 500 (the non-quota pin W3). */
let errorEndpoints = new Set<string>();
/** Endpoints refusing the prompt as too large (#431's `context` skip). */
let overflowEndpoints = new Set<string>();
/** Endpoints answering the z.ai plan REQUEST-concurrency refusal (#679: 429 + code 1302). */
let busyEndpoints = new Set<string>();
/** Endpoints answering the z.ai USAGE wall control (#679: 429 + code 1308 — real quota, not a busy slot). */
let usageEndpoints = new Set<string>();
/** Legs whose NEXT fetch parks until released (#1487 CR): the fetch is where a
 *  transport's limiter task lives, so a parked leg holds its slot for as long
 *  as the pin needs — the only way to observe real saturation. */
let parkedEndpoints = new Set<string>();
let releaseParked: Record<string, () => void> = {};

const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  // The failover family — the wiring under test reads these.
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_ARM_GRACE_MS",
  "CLAUDISH_FAILOVER_STEP_SKIP",
  "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS",
  "CLAUDISH_LOCAL_QUEUE_ENABLED",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;

function healthySSE(): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the cascade." }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** The wall shape isQuotaExhaustion classifies on STATUS alone (402). */
function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** The size refusal `isContextOverflowError` classifies: structured code first. */
function contextOverflow(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "This model's maximum context length is 8192 tokens.",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** The measured z.ai shape (#679): the CODE is the contract — two wordings,
 *  one status. The transport's 429 ladder must exit on it WITHOUT retrying. */
function concurrencyRefusal(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "1302",
        message: "Request concurrency limit exceeded",
        type: "rate_limit_error",
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

/** The 1308 USAGE wall: same provider, same status, one code apart — a real
 *  quota signal that must keep FAILING the step (mark), never skip it. */
function usageWall(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "1308",
        message: "Usage limit reached, resets at 2026-11-05T00:00:00Z",
        type: "rate_limit_error",
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

const SONNET_NOMINAL = "nom-ep@fake-nom";
const bucketOfNominal = () => {
  const nb = classifyNominalBucket(SONNET_NOMINAL, () => false);
  if (!("bucket" in nb))
    throw new Error("route test: custom-endpoint nominal must classify to a bucket");
  return nb.bucket;
};

/** The armed sonnet cascade: two concrete steps on two fake endpoints. */
const CASCADE_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
  CLAUDISH_FAILOVER_AUTO: "1",
  // The module's DEFAULT arm-after is 2 consecutive refusals (burst
  // discrimination); these pins measure the walk, so the first refusal arms.
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;

/** Re-init the module with the cascade env and re-inject the nominal resolver
 *  (resetFailoverForTests clears it; the proxy injected its own at startup). */
function armCascade(extra: Record<string, string> = {}): void {
  resetFailoverForTests({ ...CASCADE_ENV, ...extra });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

async function postMessage(model: string): Promise<Response> {
  return realFetch(`${activeProxy!.url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** The fake provider shape the tests register (see registerFakeEndpoints).
 *  `extra` carries declared endpoint fields — the pins below use it for
 *  `maxConcurrency`, the only way a cascade step can be genuinely full. */
const fakeEp = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: "simple",
  url: `http://fake.invalid/${name}/v1`,
  format: "openai",
  apiKey: "test-key",
  ...extra,
});

/** Register the fake providers through the SAME entry point the proxy uses,
 *  with an explicit config: no file is written, so a crashed run cannot leave
 *  a machine's real `~/.claudish/config.json` overwritten. */
function registerFakeEndpoints(
  endpoints: Record<string, string> = { "nom-ep": "nm", "s0-ep": "s0", "s1-ep": "s1" },
  extras: Record<string, Record<string, unknown>> = {}
): void {
  const customEndpoints: Record<string, ReturnType<typeof fakeEp>> = {};
  for (const [id, leg] of Object.entries(endpoints)) customEndpoints[id] = fakeEp(leg, extras[id]);
  ensureEndpointsRegistered({
    config: {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      customEndpoints,
    } as unknown as ClaudishProfileConfig,
    force: true,
  });
}

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0, h0: 0, ds: 0, hn: 0 };
  wallLog = [];
  wallEndpoints = new Set(["nm"]);
  errorEndpoints = new Set();
  overflowEndpoints = new Set();
  busyEndpoints = new Set();
  usageEndpoints = new Set();
  parkedEndpoints = new Set();
  releaseParked = {};
  registerFakeEndpoints();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, _init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (!url.startsWith("http://fake.invalid/")) {
      // Background warmers (pricing / catalog / recommended) and anything else.
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    const which = url.slice("http://fake.invalid/".length, "http://fake.invalid/".length + 2);
    calls[which] = (calls[which] ?? 0) + 1;
    if (errorEndpoints.has(which)) return new Response("upstream exploded", { status: 500 });
    if (wallEndpoints.has(which)) return quotaWall();
    if (overflowEndpoints.has(which)) return contextOverflow();
    if (busyEndpoints.has(which)) return concurrencyRefusal();
    if (usageEndpoints.has(which)) return usageWall();
    if (parkedEndpoints.has(which)) {
      // #1487 CR: park this leg's fetch so the limiter's task — and therefore
      // its slot — stays occupied. Parked ONCE (the delete): the queued request
      // that later receives the slot must be answered, not parked again.
      // The fetch sits DOWNSTREAM of admission, so parking here holds a slot
      // that has already been granted — exactly the seam this pin needs.
      parkedEndpoints.delete(which);
      await new Promise<void>((resolve) => {
        releaseParked[which] = resolve;
      });
    }
    return healthySSE();
  }) as typeof fetch;
  // #681: capture every [Failover] line — logStderr goes to stderr, the
  // SKIP/ROLE-JUMP markers are forceConsole (console.log). Silencing neither.
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]")) wallLog.push(line);
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: unknown[]) => {
    for (const a of args) {
      const text = typeof a === "string" ? a : String(a);
      for (const line of text.split("\n")) {
        if (line.includes("[Failover]")) wallLog.push(line);
      }
    }
    return realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

/** Default spin: sonnet → nom-ep (the fake custom endpoint). */
async function spin(modelMap?: Record<string, string>): Promise<void> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    modelMap ?? { sonnet: SONNET_NOMINAL },
    { callerAuth: "network", quiet: true }
  );
}

/** The #681/J-series response body as flat text (banner pins read it). */
async function responseText(r: Response): Promise<string> {
  return JSON.stringify(await r.json());
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Poll a fixture counter. The fetch is where the limiter's slot is taken, so
 *  "reached the fetch" is the only honest signal that the slot is held. */
async function waitFor(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitFor: the fixture state was not reached");
    await sleep(10);
  }
}

/** Release a parked leg: its fetch resolves and the limiter hands the slot on. */
function releaseParkedLeg(which: string): void {
  const release = releaseParked[which];
  if (!release) throw new Error(`releaseParkedLeg: '${which}' was never parked`);
  delete releaseParked[which];
  release();
}

// ---- the pins -------------------------------------------------------------------

describe("G8 — the first cascade wiring, through the real /v1/messages route", () => {
  test("W1: a quota wall on the nominal serves the first cascade step, walls the bucket, and the NEXT request never re-pays the nominal", async () => {
    await spin();
    armCascade();

    // Request 1: nominal (nm) walls 402 → the role arms in-request → the
    // re-resolution serves s0. The response is a collected message served by
    // the SUBSTITUTE, announced in content (#229: /v1/messages is the agent
    // loop's ingress).
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1); // paid exactly once
    expect(calls.s0).toBe(1); // the substitute served
    const body1 = await r1.json();
    const text1 = JSON.stringify(body1);
    expect(text1).toContain("Failover model active");
    expect(text1).toContain("s0-ep@fake-s0");
    // THE PIN: the wall was recorded against the NOMINAL's bucket — the meter
    // the 402 named.
    expect(isBucketWalled(bucketOfNominal())).toBe(true);

    // Request 2: the armed role resolves s0 on attempt 0 — the walled nominal
    // is never re-paid while its wall holds.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("W2: with NO CLAUDISH_FAILOVER_* env the route is byte-identical to the unwired behaviour — the 402 surfaces, no step is called", async () => {
    await spin();
    // No armCascade(): the module stays inert (initFailover read the sandboxed
    // empty env at startup).

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(402); // the client's own wall surfaces, nothing substitutes
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W3: a NON-quota failure on the nominal surfaces and arms nothing (401/404/500 never exile a role)", async () => {
    await spin();
    armCascade();
    wallEndpoints = new Set();
    errorEndpoints = new Set(["nm"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(500); // the user's own model failing reaches the user
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // never substituted
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W4: nominal AND every step walled → each candidate paid exactly once, surfaced as a 429 rate_limit_error with a re-probe horizon (#409)", async () => {
    await spin();
    armCascade();
    wallEndpoints = new Set(["nm", "s0", "s1"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(429); // never the provider's own 402/403
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1); // each candidate exactly once
    const err = await r1.json();
    expect(err?.error?.type).toBe("rate_limit_error");
    expect(err?.error?.message).toContain("[Failover] sonnet: every step walled");
    expect(r1.headers.get("retry-after")).toBeTruthy();

    // The next request finds the nominal and s0 benched — and re-pays NEITHER.
    // The last step IS served again, and that is the module's documented bet,
    // not a wiring defect: `resolveSkippingFailed` ends with "Every step is
    // TTL-failed: serve the LAST step anyway — a PAYG target should not wall,
    // and its real error beats a synthetic one". The refusal re-marks it as
    // `count=1 (same episode)` (#553: a mark on an already-benched step
    // refreshes without climbing a rung), and the #409 relabel keeps the
    // client-visible surface a 429 — measured here, not assumed.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(429);
    expect(calls.nm).toBe(1); // the walled nominal is never re-paid
    expect(calls.s0).toBe(1); // a benched intermediate step is never re-paid
    expect(calls.s1).toBe(2); // the PAYG tail is re-probed once per request
    expect((await r2.json())?.error?.type).toBe("rate_limit_error");
  }, 30_000);

  test("W6: the cascade is armed by the PROXY's own startup init — no test-side re-init", async () => {
    // Kills a mutation that survived the first run of the table: dropping
    // `initFailover()` from the proxy's startup left every other pin green,
    // because `armCascade()` goes through `resetFailoverForTests(env)`, which
    // calls `initFailover(env)` itself. The PRODUCTION path — env present at
    // boot, module initialised once, nobody re-arming it — was pinned by
    // nothing. Here the env is set BEFORE `spin()` and no test-side init runs.
    Object.assign(process.env, CASCADE_ENV);
    await spin();

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1); // startup init loaded the rule and the arm happened
    expect(isBucketWalled(bucketOfNominal())).toBe(true);
  }, 30_000);

  test("W5: a delegated wall (opus → role:sonnet → sonnet's nominal) arms the TARGET's bucket — a later DIRECT sonnet request never re-pays it (#274 owner side)", async () => {
    await spin();
    armCascade({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });

    // Request 1: opus is config-armed, so attempt 0 IS the delegation, and it
    // resolves sonnet's healthy nominal (nm) — which walls. Two things are
    // pinned here: the owner-side bookkeeping (onNominalRefusal on the TARGET's
    // bucket) and #609's in-request walk — the delegated wall is followed by the
    // TARGET's next concrete (s0) inside the same request, because a `role:`
    // step stands for the target's whole chain.
    //
    // This pin USED TO assert the opposite (402, s0 uncalled): before #609 was
    // wired, the delegated step was marked and the wall surfaced. The expectation
    // was flipped with the wiring, in the same commit, because the old shape is
    // exactly the defect #609 exists to remove.
    const r1 = await postMessage("claude-opus-5");
    expect(r1.status).toBe(200); // the target's next concrete served in-request
    expect(calls.nm).toBe(1); // the delegated target paid exactly once
    expect(calls.s0).toBe(1); // #609: the walk followed the target's path

    // THE PIN: the DELEGATED refusal armed the target's bucket. Without the
    // owner-side call, sonnet's nominal bucket is never walled by delegated
    // traffic and the direct request below re-pays nm.
    expect(isBucketWalled(bucketOfNominal())).toBe(true);

    // Request 2 (DIRECT sonnet): diverts under the wall the delegation armed —
    // lands on s0 again, never re-pays nm.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("W7: #609 on the NON-quota path — a delegating LAST step whose concrete fails still walks the target's path before surfacing", async () => {
    await spin();
    armCascade({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    // The delegated concrete answers a plain 500 — NOT a wall, so nothing is
    // marked or armed; the only memory of the failure is this request's
    // exclusion set. opus's step 0 is its own LAST step, so the old behaviour
    // surfaced the 500 (no intermediate step to advance to).
    wallEndpoints = new Set();
    errorEndpoints = new Set(["nm"]);

    const r1 = await postMessage("claude-opus-5");
    expect(r1.status).toBe(200); // the target's remaining path served instead
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    // No fleet state written on this path: a non-quota failure of a last step
    // marks nothing (nothing beneath it to protect).
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);
});

describe("#431 — a step that cannot TAKE this request is skipped, not failed", () => {
  // The measured shape, on both producers: the step is HEALTHY (it would serve
  // the next request), so nothing is marked, walled or armed — only THIS
  // request routes around it. The discriminator against an ordinary
  // non-quota failure is request 2: a marked step is TTL-benched for 10 min
  // and would never be re-paid, so `calls.s0 === 2` is what proves the absence
  // of a mark (the client outcome is 200 in both cases — the loop fail-forwards
  // an intermediate step either way, which is exactly why the mark is the thing
  // worth pinning).

  test("S1: a `context` refusal on an intermediate step (classified from the error body) advances WITHOUT writing failure state", async () => {
    await spin();
    armCascade();
    overflowEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // s1 served
    expect(calls.nm).toBe(1); // the walled nominal, paid once
    expect(calls.s0).toBe(1); // the step that could not take the request
    expect(calls.s1).toBe(1); // the successor served
    expect(JSON.stringify(await r1.json())).toContain("s1-ep@fake-s1");

    // THE PIN: no mark. The step is re-paid — a benched step would not be.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("S2: the kill switch — `CLAUDISH_FAILOVER_STEP_SKIP=0` restores the pre-#431 behaviour and the step IS marked", async () => {
    await spin();
    armCascade();
    // Read per request from `process.env` (the house kill-switch convention),
    // so the switch is flipped the way an operator flips it.
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    overflowEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // an intermediate failure still fail-forwards
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);

    // The mark is the difference from S1: the benched step is never re-paid.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("S3: a LAST step is never skipped — its refusal is what the client must see", async () => {
    await spin();
    // One step: it is the last step of the sonnet cascade.
    armCascade({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    overflowEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(400); // surfaced, not swallowed into a phantom advance
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0);
  }, 30_000);

  // ── #679/#684 (row 7b): the `busy` arm, from the handler-side emitter ──────
  // Same discrimination as S1/S2 but through the second producer: the step's
  // plan slot is busy, the step itself is healthy.

  test("S4: a 1302 concurrency refusal on an intermediate step skips forward — no mark, and the transport ladder does not retry it", async () => {
    await spin();
    armCascade();
    busyEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // s1 served
    // ONE fetch, not three: the 1302 early-exits the transport's 429 ladder —
    // retrying a busy plan slot burns the caller's deadline on a signal only
    // the cascade can act on (#679).
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
    expect(JSON.stringify(await r1.json())).toContain("s1-ep@fake-s1");

    // THE PIN: no mark. The skipped step is re-paid — faucet property.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("S5: the 1308 USAGE wall is not a busy slot — same status, one code apart, the step IS marked", async () => {
    await spin();
    armCascade();
    usageEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // fail-forward, but as a FAILURE
    expect(calls.s0).toBe(1);

    // The mark is the difference from S4: the benched step is never re-paid.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("S6: the kill switch disarms the busy skip too — one switch for the whole #431 wire", async () => {
    await spin();
    armCascade();
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    busyEndpoints = new Set(["s0"]);

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(calls.s0).toBe(1);

    // Same shape as S2: the switch restored mark-and-bench.
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(2);
  }, 30_000);

  test("S7: a LAST step's 1302 surfaces to the client - 429 preserved, carrying the skip wire", async () => {
    // Register RESTRICTED (no s1) BEFORE the spin, or it does not take: the
    // walk's sibling resolution snapshots the registry at proxy startup, so
    // re-registering after spin leaves the wider set resolvable (measured:
    // s1 served anyway). With only the walled nominal and this step in the
    // snapshot, s0 IS the last step - its refusal is what the client sees.
    // (Main's #684 K1302d shape; on this base reaching it needs the walk
    // starved, which is what the restricted registration is for.)
    registerFakeEndpoints({ "nom-ep": "nm", "s0-ep": "s0" });
    await spin();
    armCascade({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    busyEndpoints = new Set(["s0"]);
    // #1477 — the LAST step's 1302 is a no-successor attempt: it pays the
    // 1302 patience (this base keeps it the 1302 class only), so the ladder is
    // shrunk to milliseconds here — the production spread is ~305 s. Each
    // retry is ONE fetch: the transport's 429 ladder still exits immediately
    // on the code (#679).
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      const r1 = await postMessage("claude-sonnet-5");
      expect(r1.status).toBe(429); // the refusal itself, not a synthetic status
      expect(calls.s0).toBe(4); // 1 + the patience's 3 retries on the SAME step
      expect(calls.s1).toBe(0); // nothing else was reachable to walk to
      // The emitter's annotation rides to the client unchanged (#229 doctrine):
      // harmless to a client that ignores it, greppable for one that looks.
      expect(r1.headers.get("x-claudish-step-skip")).toBe("busy; code=1302");
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #681 — a context-skip JUMPS the request into the sonnet cascade (v14 port).
// User arbitration 25/10: an oversized request on a NON-sonnet walk is
// re-routed to the sonnet role; deepseek stays its LAST rung. Main threads the
// post-jump attempts through a roleOverride argument of its multi-arg
// getHandlerForRequest — on this base the swap lives at the loop (serveModel),
// so the pins below also guard the serveModel seam: a post-jump nominal serve
// that mapped the CLIENT's original name would land back on the origin lane
// (J2's calls.nm pin) and the banner would name the refusing rung (J1/J2/J3).
// ---------------------------------------------------------------------------

describe("#681 — a context-skip jumps the request into the sonnet cascade", () => {
  /** The incident shape: haiku walks h0→ds; sonnet walks s0→s1→ds (deepseek
   * LAST, exactly the arbitration's wording). ds is shared so the pins can
   * assert it is NEVER reached. */
  const HAIKU_CASCADE = "h0-ep@fake-h0>ds-ep@fake-ds";
  const SONNET_CASCADE = "s0-ep@fake-s0>s1-ep@fake-s1>ds-ep@fake-ds";
  const HAIKU_NOMINAL = "hn-ep@fake-hn";
  const ROLE_MAP: Record<string, string> = {
    sonnet: SONNET_NOMINAL,
    haiku: HAIKU_NOMINAL,
  };

  async function spinJump(): Promise<void> {
    // Register the FULL endpoint set BEFORE the spin — the walk's sibling
    // resolution snapshots the registry at proxy startup (S7's lesson).
    registerFakeEndpoints({
      "nom-ep": "nm",
      "s0-ep": "s0",
      "s1-ep": "s1",
      "hn-ep": "hn",
      "h0-ep": "h0",
      "ds-ep": "ds",
    });
    await spin(ROLE_MAP);
  }

  function armBothRoles(): void {
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: SONNET_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
    });
    setRoleNominalResolver((r) => ROLE_MAP[r]);
  }

  test("J1 (AC1a): haiku[0] context-refuses → served by sonnet[0]; ds NEVER called", async () => {
    // Both roles armed from the start: attempt 0 IS step 0, the exact
    // incident shape — no nominal detour.
    await spinJump();
    armBothRoles();
    wallEndpoints = new Set(); // nothing walls: the skip, not a wall, drives this
    overflowEndpoints = new Set(["h0"]);

    const r = await postMessage("claude-haiku-5");

    // THE PIN: the request lands on sonnet's FIRST step, not haiku's ds.
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1); // paid exactly once, refused on size
    expect(calls.s0).toBe(1); // the jump target — sonnet's first servable step
    expect(calls.ds).toBe(0); // deepseek stays sonnet's LAST rung, never the haiku escape
    expect(calls.s1).toBe(0);
    expect(calls.hn).toBe(0); // armed: no nominal detour
    // The countable operational marker (#681).
    expect(wallLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(true);
    // CR (#932 review): the banner names the server that actually answered —
    // the refusing h0 is never named as the server (K1's anchor shape).
    const text1 = await responseText(r);
    expect(text1).toContain("served by **s0-ep@fake-s0**");
    expect(text1).not.toContain("served by **h0-ep@fake-h0**");
  }, 30_000);

  test("J2 (AC1b): sonnet UNARMED → the jump serves the sonnet NOMINAL (the subscription)", async () => {
    // ONLY haiku is armed; sonnet stays unarmed — an unarmed jump must serve
    // sonnet's mapped nominal, matching the user's routing intent. On this
    // base the nominal serve goes through the loop's serveModel seam: mapping
    // the client's original name instead of the jump nominal would pay hn.
    await spinJump();
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: HAIKU_CASCADE,
      CLAUDISH_FAILOVER_SONNET: SONNET_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    });
    setRoleNominalResolver((r) => ROLE_MAP[r]);
    wallEndpoints = new Set(); // nothing walls: the armed walk starts at h0
    overflowEndpoints = new Set(["h0"]);

    const r = await postMessage("claude-haiku-5");

    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1); // the size refusal
    expect(calls.nm).toBe(1); // THE PIN: sonnet's NOMINAL served the jump
    expect(calls.s0).toBe(0); // unarmed sonnet: no cascade walk
    expect(calls.hn).toBe(0); // armed: no haiku nominal detour
    expect(calls.ds).toBe(0);
    expect(wallLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(true);
    // CR (#932 review): a haiku request answered by the sonnet subscription is
    // still a substitution — the banner must NAME the sonnet nominal.
    const text2 = await responseText(r);
    expect(text2).toContain("served by **nom-ep@fake-nom**");
    expect(text2).toContain("the `sonnet` nominal (context re-route #681)");
    expect(text2).not.toContain("served by **h0-ep@fake-h0**");
  }, 30_000);

  test("J3 (single jump): a context-refusing sonnet step ADVANCES inside sonnet — no ping-pong", async () => {
    // s0 ALSO context-refuses: the walk is sonnet now (role === "sonnet"), so
    // the second skip is today's #431 local advance to s1 — never a second
    // jump, never a fall-through to haiku's ds.
    await spinJump();
    armBothRoles();
    wallEndpoints = new Set();
    overflowEndpoints = new Set(["h0", "s0"]);

    const r = await postMessage("claude-haiku-5");

    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.s0).toBe(1); // refused on size, advanced locally
    expect(calls.s1).toBe(1); // served
    expect(calls.ds).toBe(0); // still never the PAYG escape
    expect(wallLog.filter((l) => l.includes("ROLE-JUMP sonnet")).length).toBe(1); // single jump
    // CR (#932 review): the banner names s1 (the server); neither refusing
    // rung — the cross-role h0 nor the in-cascade s0 — is named as the server.
    const text3 = await responseText(r);
    expect(text3).toContain("served by **s1-ep@fake-s1**");
    expect(text3).not.toContain("served by **h0-ep@fake-h0**");
    expect(text3).not.toContain("served by **s0-ep@fake-s0**");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #1487 CR (po-2025, comment 7444678441) — the LIMITER's saturation is pinned
// BEHAVIOURALLY, through the real route, both halves on one fixture. The
// wiring-to-code pin (concurrency-wiring-641.test.ts) proves the call sites
// exist; these two prove the CONTRACT they serve, and each dies on one of the
// two mutants the review named:
//
//   (a) a NON-LAST step whose single slot is taken answers the busy skip, the
//       walk advances to its successor, and nothing benches the step
//       → mutant "marking condition always false" makes the second request
//         queue on the slot instead of skipping (S8 red);
//   (b) the SAME saturation on the LAST step WAITS and is served — a last step
//       has no successor to skip to, so a bounded wait would refuse a request
//         the step could have taken moments later
//       → mutant "last step marked with the budget" makes it a 529 (S9 red).
//
// The saturation is real, not simulated: both fixture legs declare
// `maxConcurrency: 1` (the endpoint-declared cap of #641), and the first
// request's fetch parks inside the limiter's task, so its slot is still taken
// when the second request arrives.
// ---------------------------------------------------------------------------
describe("G9 — #1487 CR: a saturated step obeys the step-skip contract", () => {
  /** Both legs capped at ONE in-flight request — the declared cap, not a stub. */
  function registerCappedEndpoints(
    endpoints: Record<string, string> = { "nom-ep": "nm", "s0-ep": "s0", "s1-ep": "s1" }
  ): void {
    registerFakeEndpoints(endpoints, {
      "s0-ep": { maxConcurrency: 1 },
      "s1-ep": { maxConcurrency: 1 },
    });
  }

  test("S8 (#1487 CR a): a NON-LAST step with its slot taken → busy skip, successor serves, step NOT benched", async () => {
    registerCappedEndpoints();
    // 150 ms: long enough for the second request to actually queue, short
    // enough that a saturated step reports "busy" instead of stalling a turn.
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "150";
    await spin();
    armCascade();
    parkedEndpoints.add("s0");

    // A pays the nominal's wall once, then takes s0's ONLY slot and keeps it.
    const a = postMessage("claude-sonnet-5");
    await waitFor(() => calls.s0 === 1);
    expect(calls.nm).toBe(1);

    // B arrives while the slot is held. As a NON-LAST step, s0 must say
    // "cannot take this request" rather than queue it behind a slow one.
    const b = postMessage("claude-sonnet-5");
    const early = await Promise.race([
      b.then((r) => ({ kind: "settled" as const, r })),
      sleep(2_500).then(() => ({ kind: "pending" as const })),
    ]);
    // Always release, so a red assertion cannot leave the fixture wedged on a
    // parked fetch (shutdown would then hang instead of reporting).
    releaseParkedLeg("s0");
    const ra = await a;
    const rb = early.kind === "settled" ? early.r : await b;

    // The skip is the CONTRACT: bounded wait, labeled refusal, the successor
    // serves, and the step is paid exactly once (B never reached its fetch).
    expect(early.kind).toBe("settled");
    expect(rb.status).toBe(200);
    expect(JSON.stringify(await rb.json())).toContain("s1-ep@fake-s1");
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
    expect(calls.nm).toBe(1); // the bucket stayed walled: B did not re-pay it
    expect(
      wallLog.some((l) => l.includes("[Failover] SKIP sonnet[0]") && l.includes("reason=busy"))
    ).toBe(true);
    // "no markStepFailed" is observable as: no STEP-ADVANCE line for this step
    // (that branch is where the mark is written), and — below — the step is
    // still where the next request lands instead of a 10-minute bench.
    expect(wallLog.some((l) => l.includes("STEP-ADVANCE sonnet"))).toBe(false);

    // A was served by the step whose slot it held; nothing was revoked from it.
    expect(ra.status).toBe(200);
    expect(JSON.stringify(await ra.json())).toContain("s0-ep@fake-s0");

    // The step stayed HEALTHY: the next request walks straight back onto it. A
    // mark would have benched it on the first backoff rung and sent C to s1.
    const c = await postMessage("claude-sonnet-5");
    expect(c.status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(1);
    expect(JSON.stringify(await c.json())).toContain("s0-ep@fake-s0");
  }, 30_000);

  test("S9 (#1487 CR b): the SAME saturation on the LAST step waits for the slot and is served — no 529", async () => {
    // Only the walled nominal and ONE step are registered, BEFORE the spin
    // (S7's lesson: the walk's resolution snapshots the registry). s0 IS the
    // last step — there is no successor to skip to, so its refusal is what the
    // client would see; queueing is the only correct answer.
    registerCappedEndpoints({ "nom-ep": "nm", "s0-ep": "s0" });
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "150";
    await spin();
    armCascade({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    parkedEndpoints.add("s0");

    const a = postMessage("claude-sonnet-5");
    await waitFor(() => calls.s0 === 1);

    const b = postMessage("claude-sonnet-5");
    // 600 ms is 4x the budget: a bounded LAST step has long answered its 529.
    const early = await Promise.race([
      b.then((r) => ({ kind: "settled" as const, r })),
      sleep(600).then(() => ({ kind: "pending" as const })),
    ]);
    releaseParkedLeg("s0");
    const ra = await a;
    const rb = early.kind === "settled" ? early.r : await b;

    expect(early.kind).toBe("pending"); // mutant: last step marked with the budget → 529 at ~150 ms
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(rb.headers.get("x-claudish-step-skip")).toBeNull();
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(2); // queued on the slot, then served by the same step
    expect(JSON.stringify(await rb.json())).toContain("s0-ep@fake-s0");
    expect(wallLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);
});
