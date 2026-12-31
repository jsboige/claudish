/**
 * The cluster must keep turning when the HUB IS GONE.
 *
 * Mandate (user, 2026-10-27): po-2025 died and the cluster did not survive it.
 * "Il faudra des tests unitaires pour s'assurer que la prochaine fois que
 * po-2025 crashe, le cluster continue à tourner sans lui."
 *
 * relay.test.ts already pins the state machine — two consecutive heartbeat
 * failures flip `alive` to false, recovery needs 3 OK + 60 s + a deep probe.
 * What it cannot pin is the property that matters to a CLIENT: with the hub
 * dead, does a real turn still terminate? That is this file's job, on a real
 * listening sidecar (same harness as relay-keyless-forward.test.ts, and for
 * the same reason: `app.request` would bypass the server the relay lives in).
 *
 * Cases:
 *   D1  hub dead from the start, STREAMING request ⇒ the client still gets a
 *       terminated turn. The forward fails, the request falls through to the
 *       local pipeline, and the never-hang contract holds: whatever the local
 *       pipeline can or cannot do, the stream ENDS with message_stop. A hang
 *       here is the whole agent wedged, which is worse than an error.
 *   D2  hub dead from the start, NON-streaming ⇒ a completed JSON response,
 *       never a socket held open.
 *   D3  the fall-through does NOT wait for the flip. A request issued while the
 *       sidecar still believes the hub is alive must still be served — the
 *       AUTONOMOUS flip is an optimisation, never a precondition. Measured
 *       2026-10-27 on ai-01: 432 turns served locally in 25 min, most of them
 *       inside the 2-tick window before `alive` went false.
 *   D4  `/health` tells the truth during the outage: after the hub dies, the
 *       reported role is NOT `relay-nominal`. An operator (and the dashboard)
 *       reading a stale "nominal" during a hub outage is how a fleet thinks it
 *       is healthy while nothing is relaying.
 *   L1  hub dead from the start, seat WITH local fuel ⇒ the turn is SERVED
 *       LOCALLY: the local endpoint's own answer, identified by its content.
 *       D1 and D2 accept a complete JSON error as a legal answer — on the
 *       no-fuel seat, the local pipeline's OWN refusal is one — so they cannot
 *       tell "served locally" from "answered an error". This case can.
 *
 * Mutation contract — measured 2026-12-02 on `replatform/v14`, one mutant at a
 * time, each case green unless it is the one named:
 *   - the fail path of `forwardToUpstream` answers a JSON 502 instead of
 *     returning `null` (the fall-through removed) ⇒ L1 red; D1-D4 stay green.
 *   - `/health` role always `relay-nominal` ⇒ D4 · flip threshold moved past
 *     two ⇒ D4 · threshold one ⇒ D3 · the forward-connect `markFail` removed ⇒
 *     D3 and D4.
 *   - the route never returns the forward (always serves locally) ⇒ the
 *     control below.
 *   - the fail path's `return null` commented out ⇒ nothing goes red: the
 *     function then returns `undefined`, as falsy as `null` at the route. An
 *     equivalent mutant, not a gap in the pins.
 *
 * Catalog hermeticity (#641 queue item 6, measured 2026-12-03 on this base):
 * each spin used to fire the background catalog warm at the REAL models-index
 * host, which the preload guard refuses and counts. `skipBackgroundWarmers` —
 * the option made for a file that stubs `globalThis.fetch` around a spun proxy
 * (it also skips the client-gone probe and the network-less pricing warm, read
 * by no verdict here) — removes those; with it alone, 4 fetches still reached
 * the host across this file and proxy-server-openai-notice.test.ts (1 here,
 * 3 there). The one here was traced to step 2b (proxy-server.ts:1082): an
 * explicit target makes `ensureCatalogReady` start a refresh of its own when no
 * warm is in flight and no disk cache exists. The stub installed in beforeEach
 * answers that host with a failing 503 from the test's own fetch instead. The
 * tests keep the state they already assert without a catalog: bare `claude-*`
 * keeps its chain, the custom endpoint's private id passes through unchanged,
 * D1/D2 stay answered by the seat's own error.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { readAllModelsCache } from "../../providers/all-models-cache.js";
import { isCatalogWarm } from "../../providers/catalog-client.js";
import { createProxyServer } from "../../proxy-server.js";
import { catalogGuardBlockedCount } from "../../test-support/catalog-network-guard.js";
import { forceColdCatalogWindow } from "../../test-support/cold-catalog.js";
import { installStubFetch } from "../../test-support/stub-fetch.js";
import type { ProxyServer } from "../../types.js";
import { createRelayState } from "./relay.js";

// #1370: was 19981/19982 and 19985 — fork/middleware/proxy-auth-before-relay
// (SIDECAR/HUB) and proxy-server-machine-arm-route (UPSTREAM) already claimed
// them (82bfee24 and 9de10aa4, both older). Unclaimed on both branches:
const SIDECAR_PORT = 20321;
const USED_HUB_PORT = 20322; // bound during setup, then closed → connection refused
const DEAD_HUB_PORT = 20323; // never bound at all
const DEAD_HUB_BASE = `http://127.0.0.1:${DEAD_HUB_PORT}`;
// L1's local fuel. Never bound either: the proxy → endpoint leg is intercepted
// (the proxy-server-openai-notice.test.ts harness), so no socket is involved.
const LOCAL_EP_PORT = 20324;
const LOCAL_EP_BASE = `http://127.0.0.1:${LOCAL_EP_PORT}`;
const LOCAL_MODEL = "local-ep@fake-flash";
const LOCAL_MARKER = "Hello from the local substitute.";

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

const SANDBOX_ENV_KEYS = [
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_CAPTURE_HOST_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_NO_ANTHROPIC",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
];
const savedEnv: Record<string, string | undefined> = {};

const PROXY_KEY = "fake-cluster-key-hub-death";
const OPUS = "claude-opus-5-5";

let sidecar: ProxyServer | null = null;

// Only the real models-index host is intercepted; every other URL goes back to
// the fetch BELOW the stub, the preload guard first — a foreign attempt still
// fails in-process instead of leaving the process. 503 is how an unreachable
// catalog answers on an offline seat; `fetchEnvelope` maps it to the
// `http_error` failure the resolution path already tolerates. The caller's own
// signal rides the rebuilt Request: a fresh Request carries a fresh signal and
// the 15 s abort `postMessages` relies on would stop firing. Installed in
// beforeEach, restored in afterEach; a stub a test installs on top of it
// during its own body still wins above it (L1).
// `catalogAnswers` is the oracle of the replacement — see the hermeticity case.
const REAL_CATALOG_HOST = "us-central1-claudish-6da10.cloudfunctions.net";
let catalogAnswers = 0;
let restoreFetch: (() => void) | null = null;

function installCatalogStub(): void {
  const fetchBelowStub = globalThis.fetch;
  restoreFetch = installStubFetch((req) => {
    if (new URL(req.url).host !== REAL_CATALOG_HOST) {
      return fetchBelowStub(req, { signal: req.signal });
    }
    catalogAnswers++;
    return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  });
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  // Deliberately EMPTY: no apiKeys, no customEndpoints. This is the "seat with
  // no autonomous fuel" shape — the worst case, and the one a test must survive.
  // A sidecar that only works when it happens to hold a provider key would make
  // this whole file pass for the wrong reason.
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({}), "utf-8");
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.CLAUDISH_PROXY_KEY = PROXY_KEY;
  installCatalogStub();
});

afterEach(async () => {
  if (restoreFetch) {
    restoreFetch();
    restoreFetch = null;
  }
  if (sidecar) {
    await sidecar.shutdown();
    sidecar = null;
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** A sidecar whose configured upstream is a port nothing listens on. */
async function spinSidecarOnDeadHub(): Promise<ReturnType<typeof createRelayState>> {
  const state = createRelayState({ upstream: DEAD_HUB_BASE, proxyKey: PROXY_KEY });
  sidecar = await createProxyServer(
    SIDECAR_PORT,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    { callerAuth: "network", quiet: true, relay: state, skipBackgroundWarmers: true }
  );
  return state;
}

function postMessages(
  stream: boolean,
  timeoutMs = 15_000,
  model = OPUS,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  return fetch(`http://127.0.0.1:${SIDECAR_PORT}/v1/messages`, {
    method: "POST",
    signal: ac.signal,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream,
      metadata: { user_id: JSON.stringify({ session_id: "sess-hub-death" }) },
      messages: [{ role: "user", content: "say hi" }],
    }),
  }).finally(() => clearTimeout(timer));
}

describe("hub death — the client turn must still terminate", () => {
  test("D1 a dead hub never leaves the client holding an open stream", async () => {
    await spinSidecarOnDeadHub();
    // `postMessages` aborts on its own timer: reaching the assertions at all is
    // already the no-hang proof. What remains is that the body is a COMPLETE
    // answer of one kind or the other, never a truncated fragment.
    const res = await postMessages(true);
    const body = await res.text();
    expect(body.length).toBeGreaterThan(0);
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) {
      // Local pipeline served the stream: it must close it.
      expect(body).toContain("message_stop");
    } else {
      // No local fuel: the honest answer is a labelled error BEFORE any event.
      // That is a legal, complete HTTP answer for a streaming request — far
      // better than an SSE shell left open. What must never happen is a
      // half-written stream the client waits on.
      expect(body).not.toContain("event: message_start");
      const parsed = JSON.parse(body);
      expect(parsed?.error?.type).toBeString();
    }
  }, 30_000);

  test("D2 non-streaming: a dead hub returns a completed response, never a held socket", async () => {
    await spinSidecarOnDeadHub();
    const res = await postMessages(false);
    const body = await res.text();
    // `stream:false` must be a single JSON message, never SSE — the /compact
    // caller wedges on SSE. Even in the degraded path the shape is load-bearing.
    expect(res.headers.get("content-type") ?? "").toContain("application/json");
    expect(body).not.toContain("event: message_start");
    expect(() => JSON.parse(body)).not.toThrow();
  }, 30_000);

  test("D3 the fall-through does not wait for the AUTONOMOUS flip", async () => {
    const state = await spinSidecarOnDeadHub();
    // The sidecar still believes the hub is alive — the exact window right
    // after a real hub death. Measured 2026-10-27: ai-01 served 432 turns
    // locally in 25 min, most of them inside it. If serving required the flip,
    // those turns would have failed instead.
    expect(state.alive).toBe(true);
    const res = await postMessages(true);
    await res.text();
    expect(state.consecutiveFail).toBeGreaterThan(0);
    // ONE failure is not a flip: an ordinary hiccup must not cost the fleet a
    // second of relay mode. The threshold is two.
    expect(state.alive).toBe(true);
  }, 30_000);

  test("D4 two dead-hub turns flip the state, and /health stops claiming `relay-nominal`", async () => {
    const state = await spinSidecarOnDeadHub();
    // Drive it the way production does — through real forwards, never by
    // poking the state. (The 10 s prober tick calls markFail internally and is
    // not exported; faking the internals would pin a private detail instead of
    // the behaviour.)
    await (await postMessages(true)).text();
    await (await postMessages(true)).text();
    expect(state.alive).toBe(false);

    const res = await fetch(`http://127.0.0.1:${SIDECAR_PORT}/health`);
    const health: any = await res.json();
    expect(health.status).toBe("ok"); // liveness of the PROCESS, not of the hub
    expect(health.role).toBe("relay-autonomous");
    expect(health.upstream).toBe(DEAD_HUB_BASE);
  }, 30_000);
});

describe("hub death — served LOCALLY, not merely answered", () => {
  test("L1 a dead hub: the turn is served by the local pipeline — its answer, identified by content", async () => {
    // Measured 2026-12-02 on v14: a fail path that answers a JSON 502 instead
    // of returning null leaves D1-D4 green — a complete JSON error is a legal
    // D1/D2 answer, and markFail has run before the return. This case gives
    // the seat local fuel and asks for ITS content, so "served locally" and
    // "answered an error" are two different outcomes.
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          "local-ep": {
            kind: "simple",
            url: `${LOCAL_EP_BASE}/v1`,
            format: "openai",
            apiKey: "test-key",
          },
        },
      }),
      "utf-8"
    );
    let localHits = 0;
    const realFetch = globalThis.fetch;
    const chunk = (delta: object, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-local",
        object: "chat.completion.chunk",
        created: 1,
        model: "fake-flash",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    const sse =
      chunk({ role: "assistant", content: "" }) +
      chunk({ content: LOCAL_MARKER }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n";
    // Intercept only the proxy → endpoint leg; the client → proxy leg and the
    // relay's forward to the dead hub keep the real fetch.
    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? "");
      if (!url.startsWith(LOCAL_EP_BASE)) return realFetch(input, init);
      localHits++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch;
    try {
      const state = await spinSidecarOnDeadHub();
      // The proxy key this harness arms is demanded of a NON-native request
      // (only a keyless native one is exempt, #412), so the fuel request carries
      // it — on the dedicated header, never `x-api-key`, which arms the swap.
      const res = await postMessages(true, 15_000, LOCAL_MODEL, { "x-proxy-key": PROXY_KEY });
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      expect(body).toContain(LOCAL_MARKER); // the LOCAL endpoint's answer, nobody else's
      expect(body).toContain("message_stop");
      expect(localHits).toBe(1);
      expect(state.consecutiveFail).toBeGreaterThan(0); // the forward was tried first
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 30_000);
});

describe("hub death — catalog hermeticity of this file", () => {
  test("an explicit target's catalog attempt is answered by THIS file's stub; the guard sees none", async () => {
    // The preload guard's counter reads 0 for this file after the stub. On its
    // own that number is ambiguous: a stub installed ABOVE the guard hides the
    // attempts from it. `catalogAnswers` is the other half — the attempts
    // landed HERE. Measured on this base before the stub: 13 refusals across
    // this file and proxy-server-openai-notice.test.ts; the one this file
    // still had with the spin option alone was traced to step 2b
    // (proxy-server.ts:1082) on an explicit `local-ep@fake-flash`.
    //
    // Same request shape as L1 — a declared custom endpoint, the proxy key on
    // its dedicated header, and a local endpoint that answers at once — because
    // that is what reaches the route and ends the turn. Two earlier drafts of
    // this oracle were false reds of the oracle, not findings: without the key
    // the request is refused at the gate, before any handler is built; without
    // the endpoint stub the local pipeline walks its recovery ladder on the
    // never-bound port (5 s, then 10 s) and the client's 15 s abort wins.
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          "local-ep": {
            kind: "simple",
            url: `${LOCAL_EP_BASE}/v1`,
            format: "openai",
            apiKey: "test-key",
          },
        },
      }),
      "utf-8"
    );
    // A shared `rest` process may already hold a warm catalog — the memory
    // catalog any successful refresh populates, or the v3 cache an earlier file
    // left in the sandbox home. `ensureCatalogReady` would then return BEFORE
    // dialling and the counter below could never move: exactly the macOS
    // failure of run 47001356757 (`Received: 0`, green isolated on the same
    // head). The cold state is forced here and PROVEN in the body.
    const restoreCold = forceColdCatalogWindow();
    const fetchBelow = globalThis.fetch; // this file's catalog stub
    const restoreLocal = installStubFetch((req) => {
      if (!req.url.startsWith(LOCAL_EP_BASE)) return fetchBelow(req);
      const chunk = (delta: object, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-local",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-flash",
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`;
      const sse =
        chunk({ role: "assistant", content: "" }) +
        chunk({ content: LOCAL_MARKER }) +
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
    });
    try {
      // Precondition FIRST: with a warm in-memory catalog or a v3 cache on
      // disk, `ensureCatalogReady` short-circuits and the +1 below would read 0
      // for a reason that has nothing to do with this file's stub. Measured
      // state, not a promise about the shard's order.
      expect(isCatalogWarm()).toBe(false);
      expect(readAllModelsCache()).toBeNull();
      await spinSidecarOnDeadHub();
      const answersBefore = catalogAnswers;
      const refusedBefore = catalogGuardBlockedCount();
      const res = await postMessages(true, 15_000, LOCAL_MODEL, { "x-proxy-key": PROXY_KEY });
      expect(await res.text()).toContain(LOCAL_MARKER); // served locally: the turn ended
      // An explicit target makes step 2b attempt exactly one refresh, now
      // guaranteed by the cold window above rather than by the shard's luck.
      expect(catalogAnswers).toBe(answersBefore + 1);
      expect(catalogGuardBlockedCount()).toBe(refusedBefore); // nothing reached the real host
    } finally {
      restoreLocal();
      restoreCold();
    }
  }, 30_000);
});

describe("hub death — control", () => {
  test("a LIVE hub is still relayed, so the cases above are not passing vacuously", async () => {
    // Without this control, a sidecar that ALWAYS served locally would satisfy
    // D1-D3 and look like a pass. Same discipline as F2 in the #416 file.
    let hit = 0;
    const hub = createServer((req, res) => {
      hit++;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ctl","model":"claude-opus-5-5","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        );
      });
    });
    await new Promise<void>((r) => hub.listen(USED_HUB_PORT, "127.0.0.1", r));

    const state = createRelayState({
      upstream: `http://127.0.0.1:${USED_HUB_PORT}`,
      proxyKey: PROXY_KEY,
    });
    sidecar = await createProxyServer(
      SIDECAR_PORT,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { callerAuth: "network", quiet: true, relay: state, skipBackgroundWarmers: true }
    );

    const res = await fetch(`http://127.0.0.1:${SIDECAR_PORT}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: OPUS,
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "say hi" }],
      }),
    });
    const body = await res.text();
    expect(body).toContain("msg_ctl"); // the HUB's answer, not a local one
    expect(hit).toBe(1);
    expect(state.alive).toBe(true);

    await new Promise<void>((r) => hub.close(() => r()));
  }, 30_000);
});
