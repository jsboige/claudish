/**
 * #1055 g3 — pin the STABLE-ALIAS lane at the ROUTE level, end to end (AC1).
 *
 * g1 pinned the capture half one layer down (request-logger.test.ts: the
 * `lane` envelope field, always written) and g2 pinned the refusal half
 * (proxy-server-lane-budget-route.test.ts). What no pin proved yet is the
 * COUPLING the issue's AC1 names: a harness calls a STABLE ALIAS
 * (`nb-minimax`, a bare name with no provider prefix), the proxy resolves it
 * through the user routing override (#3401 — without it a bare alias is
 * classified native-anthropic and 401s against api.anthropic.com), the
 * resolved concrete leaves the box, AND the request lands in the lane
 * attribution feed with the CLIENT'S spelling in the body and the SERVED
 * spelling in the resp header — the two halves of "model_used + lane in the
 * table" from the same request.
 *
 * This file drives the REAL /v1/messages route on a loopback port with a
 * prefix-intercepted fake endpoint and a temp CLAUDISH_CAPTURE_DIR, then reads
 * what actually left the box AND what the capture middleware persisted:
 *
 *   POST /v1/messages model="nb-minimax" x-claudish-lane: nb-coder
 *     → upstream body.model === "MiniMax-M3.1-Flash"   (alias resolved)
 *     → req capture envelope .lane === "nb-coder"       (attribution feed)
 *     → req capture body.model === "nb-minimax"         (client spelling)
 *     → resp capture HDR model === "MiniMax-M3.1-Flash" (model_used for the
 *                                                        consumption table)
 *
 * Mutation proof:
 *   - drop `matchUserRoutingOverride(...)` from the 2c guard in
 *     proxy-server.ts → test 1 goes red (the request 401s against the native
 *     lane; the alias never routes).
 *   - drop the `lane` payload field in request-logger.ts → the capture
 *     assertions go red (envelope has no lane key).
 *   - make the resp HDR carry the requested alias instead of the served id →
 *     the model_used assertion goes red.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

// Distinct from every port already claimed by sibling suites (14981 is
// client-attribution's; checked against port-allocation.test.ts's scan).
const PROXY_PORT = 14991;
const NB_BASE = "http://127.0.0.1:14992"; // openai-wire custom endpoint
// #1055 g3 CR (AC1 model_used item): a SECOND custom endpoint on the
// Anthropic wire, because `mmc@` takes the `anthropic-sse` parser in
// production (MiniMax direct) while the fixture above streams OpenAI chunks.
// URL prefixes only — the legs are stubbed through globalThis.fetch, nothing
// binds these ports.
const ANTH_BASE = "http://127.0.0.1:14993";
const ANTH_ALIAS = "nb-anthropic";
// Deliberately NOT the routing target: on the Anthropic wire the upstream's
// own `message_start.model` passes through verbatim (anthropic-sse emits the
// data line unchanged), so a distinct spelling is what makes the
// pass-through visible instead of assumed.
const ANTH_UPSTREAM_SPELLING = "MiniMax-M3.1-Flash-20260101";

/** The stable harness alias — a BARE name, no provider prefix (that is the
 * #3401 trap: the bare-name heuristic would call it native-anthropic). */
const ALIAS = "nb-minimax";
/** The concrete the routing rule resolves the alias to. */
const RESOLVED = "MiniMax-M3.1-Flash";

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-client-attribution.test.ts, but
// CLAUDISH_CAPTURE_DIR is MANAGED here (set to a temp dir per test) — a
// machine-level capture dir must not leak real captures into the assertions.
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
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CLIENT_ATTRIBUTION",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_LANE_BUDGETS",
  "CLAUDISH_LANE_STOP_DIR",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;

let captureDir: string | null = null;

interface Hit {
  url: string;
  bodyModel: string;
  method: string;
}
const nbHits: Hit[] = [];

/**
 * The calls on the proxy→endpoint leg that ask the MODEL something. Upstream
 * v15.4.0 also reads the endpoint's catalog on that leg — `GET {url}/models`,
 * no body — which is not a serving call (#641 R4 b, replayed on v15.4.0).
 * Every other hit is refused by name: a retried or duplicated POST, or a new
 * kind of call, still reddens the pin instead of hiding behind the filter.
 */
function servingCalls(): Hit[] {
  const isCatalogRead = (h: Hit) =>
    h.method === "GET" && h.url.endsWith("/models") && h.bodyModel === "";
  const isServingPost = (h: Hit) => h.method === "POST" && h.url.endsWith("/chat/completions");
  const other = nbHits.filter((h) => !isCatalogRead(h) && !isServingPost(h));
  if (other.length > 0) {
    throw new Error(`unexpected call(s) on the proxy→endpoint leg: ${JSON.stringify(other)}`);
  }
  return nbHits.filter(isServingPost);
}

function fakeNbEndpointResponse(): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ id: "chatcmpl-nb", object: "chat.completion.chunk", created: 1, model: RESOLVED, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`
        )
      );
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ id: "chatcmpl-nb", object: "chat.completion.chunk", created: 1, model: RESOLVED, choices: [{ index: 0, delta: { content: "SERVED-NB" } }] })}\n\n`
        )
      );
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ id: "chatcmpl-nb", object: "chat.completion.chunk", created: 1, model: RESOLVED, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
        )
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * The Anthropic-wire fixture: a real `message_start` whose `model` is the
 * provider's own spelling, then one text block and the terminal pair. Served
 * as SSE when the request streams, as a complete `message` JSON otherwise.
 */
function fakeAnthropicEndpoint(stream: boolean): Response {
  const message = {
    id: "msg-nb-anth",
    type: "message",
    role: "assistant",
    model: ANTH_UPSTREAM_SPELLING,
    content: [{ type: "text", text: "SERVED-ANTH" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 7, output_tokens: 3 },
  };
  if (!stream) {
    return new Response(JSON.stringify(message), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  const enc = new TextEncoder();
  const ev = (type: string, data: any) =>
    enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const streamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        ev("message_start", {
          type: "message_start",
          message: {
            ...message,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 7, output_tokens: 1 },
          },
        })
      );
      controller.enqueue(
        ev("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })
      );
      controller.enqueue(
        ev("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "SERVED-ANTH" },
        })
      );
      controller.enqueue(ev("content_block_stop", { type: "content_block_stop", index: 0 }));
      controller.enqueue(
        ev("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 3 },
        })
      );
      controller.enqueue(ev("message_stop", { type: "message_stop" }));
      controller.close();
    },
  });
  return new Response(streamBody, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nb-ep": {
          kind: "simple",
          url: `${NB_BASE}/v1`,
          format: "openai",
          apiKey: "test-key",
        },
        // The Anthropic wire — the parser `mmc@` actually runs in production.
        "nb-anth-ep": {
          kind: "simple",
          url: `${ANTH_BASE}/v1`,
          format: "anthropic",
          apiKey: "test-key",
        },
      },
      // THE stable alias (#1055): one routing entry, exact key — this is what
      // `matchUserRoutingOverride` consults to beat the native heuristic (2c).
      routing: {
        [ALIAS]: [`nb-ep@${RESOLVED}`],
        [ANTH_ALIAS]: [`nb-anth-ep@${RESOLVED}`],
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  captureDir = mkdtempSync(join(tmpdir(), "nb-alias-captures-"));
  savedEnv.CLAUDISH_CAPTURE_DIR = process.env.CLAUDISH_CAPTURE_DIR;
  process.env.CLAUDISH_CAPTURE_DIR = captureDir;
  nbHits.length = 0;
  // Intercept only the proxy→endpoint leg; the client→proxy leg keeps real fetch.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith(ANTH_BASE)) {
      let stream = true;
      try {
        stream = JSON.parse(String(init?.body ?? "{}")).stream !== false;
      } catch {}
      return fakeAnthropicEndpoint(stream);
    }
    if (url.startsWith(NB_BASE)) {
      let bodyModel = "";
      try {
        bodyModel = JSON.parse(String(init?.body ?? "{}")).model ?? "";
      } catch {}
      nbHits.push({
        url,
        bodyModel,
        method: String(init?.method ?? (input instanceof Request ? input.method : "GET")),
      });
      return fakeNbEndpointResponse();
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

/**
 * #1107: restoring an UNSET CLAUDISH_CAPTURE_DIR must DELETE the key.
 * Assigning `undefined` is not a delete — bun 1.3.13 (and Node) store the
 * STRING "undefined"; request-logger's dir guard then reads a truthy value and
 * every later route test in the same process writes captures into
 * <cwd>/undefined/. `delete process.env.X` is biome-rewritten into exactly
 * that assignment, hence Reflect.deleteProperty (the form #1104 kept on v14).
 */
function restoreCaptureDirEnv(): void {
  if (savedEnv.CLAUDISH_CAPTURE_DIR === undefined) {
    Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  } else {
    process.env.CLAUDISH_CAPTURE_DIR = savedEnv.CLAUDISH_CAPTURE_DIR;
  }
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  restoreCaptureDirEnv();
  // A capture write can still be in flight (fire-and-forget): on Windows an
  // open file keeps the remove from succeeding, on Linux the write lands in a
  // deleted directory — the ENOENT the CI log carried (#1275). A bounded
  // moment for it to land, then the sandbox goes.
  await new Promise((r) => setTimeout(r, 50));
  if (captureDir) {
    try {
      rmSync(captureDir, { recursive: true, force: true });
    } catch {}
    captureDir = null;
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

/** HUB mode — no relay upstream, the local pipeline serves. */
async function spinHub(): Promise<void> {
  activeProxy = await createProxyServer(
    PROXY_PORT,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    { callerAuth: "network", quiet: true }
  );
}

async function postAlias(lane: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    connection: "close",
  };
  if (lane !== null) headers["x-claudish-lane"] = lane;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: ALIAS,
      max_tokens: 32,
      stream: true,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** Any ingress, any wire — the AC1 model_used pins drive all four shapes. */
async function post(
  path: "/v1/messages" | "/v1/chat/completions",
  model: string,
  stream: boolean,
  lane: string | null
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    connection: "close",
  };
  if (lane !== null) headers["x-claudish-lane"] = lane;
  return realFetch(`http://127.0.0.1:${PROXY_PORT}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 32,
      stream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** Every JSON payload of an SSE body, `[DONE]` and unparseable lines dropped. */
function sseData(text: string): any[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((d) => d && d !== "[DONE]")
    .map((d) => {
      try {
        return JSON.parse(d);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** The resp capture's header line — the pin's own predicate (see below). */
const RESP_HEADER = /^#\s*parser=\S+\s+model=/m;

/**
 * Wait for the capture files to be COMPLETE — the #831 class.
 *
 * Both captures are written fire-and-forget (`writeFile(...).catch(...)` in
 * request-logger.ts:276 and response-capture.ts:154 — never-hang: no disk
 * I/O on the event loop), so a directory entry is NOT a completed write:
 * between create and flush the file reads as a prefix. The pins below used to
 * read the dir ONCE, synchronously — they raced that write. Measured in CI on
 * 29/11 (run 46282387946, head c1e21025): test 1 red on
 * `expect(resps.length).toBe(1)` (Received: 0), the pending write landing
 * AFTER afterEach had dropped the temp dir (ENOENT), then GREEN on the rerun
 * of the IDENTICAL commit.
 *
 * So: settle on CONTENT, never on existence — a `req-` capture counts once it
 * parses as JSON, a `resp-` capture once its header line is readable (the
 * header and the body travel in the same write call, and the pins assert on
 * the header). The wait is BOUNDED: a capture that never arrives stays a real
 * red, never a hang.
 */
async function waitForCaptures(
  dir: string,
  want: { reqs: number; resps: number },
  timeoutMs = 5000
): Promise<{ reqs: any[]; resps: string[] }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reqs: any[] = [];
    const resps: string[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      files = [];
    }
    for (const f of files) {
      const path = join(dir, f);
      if (/^req-/.test(f)) {
        // #831: between create and flush the file reads as a JSON prefix.
        try {
          reqs.push(JSON.parse(readFileSync(path, "utf-8")));
        } catch {
          // still being written — keep polling
        }
      } else if (/^resp-/.test(f)) {
        try {
          const text = readFileSync(path, "utf-8");
          if (RESP_HEADER.test(text)) resps.push(text);
        } catch {
          // still being written — keep polling
        }
      }
    }
    if ((reqs.length >= want.reqs && resps.length >= want.resps) || Date.now() >= deadline) {
      return { reqs, resps };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("#1055 g3 — stable alias + lane attribution, one request (AC1)", () => {
  test("alias call: resolved model leaves the box, lane + client spelling land in the capture, served id in the resp header", async () => {
    await spinHub();
    const res = await postAlias("nb-coder");
    const text = await res.text();

    // Served: the alias routed to the custom endpoint (not 401 native).
    expect(res.status).toBe(200);
    expect(text).toContain("SERVED-NB");
    // model_used: the RESOLVED concrete is what left the box — an unresolved
    // alias on the upstream wire would be the #3401 regression.
    expect(servingCalls().length).toBe(1);
    expect(servingCalls()[0].bodyModel).toBe(RESOLVED);

    // Capture: the attribution feed sees the lane (g1 envelope) and keeps the
    // CLIENT's spelling in the body (pre-remap by design — the consumption
    // table's per-model split reads the SERVED id from the resp header).
    const { reqs, resps } = await waitForCaptures(captureDir!, { reqs: 1, resps: 1 });
    expect(reqs.length).toBe(1);
    expect(reqs[0].lane).toBe("nb-coder");
    expect(reqs[0].body?.model).toBe(ALIAS);
    // The resp header line is the consumption table's model source.
    expect(resps.length).toBe(1);
    expect(resps[0]).toMatch(/#\s*parser=\S+\s+model=/);
    expect(resps[0]).toContain(`model=${RESOLVED}`);
  }, 30_000);

  test("same alias without a lane header: serves, capture lane is EMPTY (never absent)", async () => {
    await spinHub();
    const res = await postAlias(null);
    await res.text();

    expect(res.status).toBe(200);
    expect(servingCalls().length).toBe(1);
    const { reqs } = await waitForCaptures(captureDir!, { reqs: 1, resps: 0 });
    expect(reqs.length).toBe(1);
    // "" = no lane on this request; an ABSENT key would mean a pre-#1055
    // capture (g1's three-way rule) — both must stay distinguishable.
    expect(reqs[0].lane).toBe("");
  }, 30_000);
});

/**
 * The wait itself is pinned — deterministically, without racing the real
 * writer (the #831 precedent, request-logger.test.ts): its OWN directory,
 * never `captureDir`, and the delayed writer's timer is cleared in a
 * `finally`, so it can never fire into a later test's sandbox.
 */
describe("waitForCaptures settles on content, never on existence (#831 class)", () => {
  test("refuses half-written captures, then settles once BOTH are complete", async () => {
    const pinDir = mkdtempSync(join(tmpdir(), "nb-alias-pin-"));
    const req = join(pinDir, "req-1-0001-2026-11-29T00-00-00-000Z-test.json");
    const resp = join(pinDir, "resp-1-0001-2026-11-29T00-00-00-000Z-openai-x.sse");
    // Created, not flushed: a JSON prefix and a headerless body.
    writeFileSync(req, '{"ts":"2026-11-29T00:00:00.000Z","src":"test"');
    writeFileSync(resp, "# claudish response capture\n");
    // Two writers, two moments: the req completes first, the resp 500 ms
    // later. A helper that settles the resp on EXISTENCE hands out the
    // headerless prefix together with the completed req — the race the CI
    // log carried. With one writer the wait on the req would mask it: that
    // mutant survived the first draft of this pin.
    let reqWriter: ReturnType<typeof setTimeout> | undefined;
    let respWriter: ReturnType<typeof setTimeout> | undefined;
    let respFinishedAt = 0;
    try {
      const settled = waitForCaptures(pinDir, { reqs: 1, resps: 1 }, 5000);
      reqWriter = setTimeout(() => {
        writeFileSync(req, '{"ts":"2026-11-29T00:00:00.000Z","src":"test","machine":"myia-test"}');
      }, 100);
      respWriter = setTimeout(() => {
        writeFileSync(resp, "# claudish response capture\n# parser=openai model=x reqN=1 pid=1\n");
        respFinishedAt = Date.now();
      }, 600);
      const got = await settled;
      // An existence-only helper settles long before the resp writer has run.
      expect(respFinishedAt).toBeGreaterThan(0);
      expect(got.reqs.length).toBe(1);
      expect(got.reqs[0].machine).toBe("myia-test");
      expect(got.resps.length).toBe(1);
      expect(got.resps[0]).toMatch(RESP_HEADER);
    } finally {
      if (reqWriter !== undefined) clearTimeout(reqWriter);
      if (respWriter !== undefined) clearTimeout(respWriter);
      rmSync(pinDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("gives up at the bound when nothing arrives — a real red, never a hang", async () => {
    const pinDir = mkdtempSync(join(tmpdir(), "nb-alias-pin-"));
    try {
      const startedAt = Date.now();
      const got = await waitForCaptures(pinDir, { reqs: 1, resps: 1 }, 150);
      // The bound is honoured (a timer never fires early) …
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      // … and what comes back is what is there: nothing, not an error.
      expect(got.reqs).toEqual([]);
      expect(got.resps).toEqual([]);
    } finally {
      rmSync(pinDir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * #1055 AC1, the `model_used` item the coordinator added at 14/11 ~23:30Z.
 *
 * The pin above settles what the CAPTURE says. What the HARNESS receives is a
 * different value, and it is the one the harness will report as `model_used`:
 * an alias that leaks through unchanged would make every row of the pilot's
 * measurement table say `nb-minimax` instead of the model that served.
 *
 * Both ingresses are pinned because sk-agent speaks `/v1/chat/completions`
 * (ms#1760) while the rest of the fleet speaks `/v1/messages`.
 */
describe("#1055 AC1 — the client-visible response `model` is the SERVED id", () => {
  test("/v1/messages (streaming): message_start.model is the resolved concrete, never the alias", async () => {
    await spinHub();
    const res = await post("/v1/messages", ALIAS, true, "nb-coder");
    const text = await res.text();

    expect(res.status).toBe(200);
    const start = sseData(text).find((e) => e?.type === "message_start");
    expect(start).toBeDefined();
    // openai-sse synthesizes message_start with `model: target` (#437) — the
    // resolved concrete, the value a harness reads back as model_used.
    expect(start.message.model).toBe(RESOLVED);
    expect(start.message.model).not.toBe(ALIAS);
  }, 30_000);

  test("/v1/chat/completions (streaming, the sk-agent ingress): every chunk.model is the resolved concrete", async () => {
    await spinHub();
    const res = await post("/v1/chat/completions", ALIAS, true, "nb-coder");
    const text = await res.text();

    expect(res.status).toBe(200);
    const chunks = sseData(text).filter((e) => e?.object === "chat.completion.chunk");
    expect(chunks.length).toBeGreaterThan(0);
    // anthropic-to-openai copies message_start.model into each chunk (#212).
    // Mutation (the one this pin exists for): keep `fallbackModel` instead —
    // fallbackModel is the CLIENT's spelling (the alias), so this goes red.
    for (const chunk of chunks) {
      expect(chunk.model).toBe(RESOLVED);
    }
  }, 30_000);

  test("/v1/messages on the ANTHROPIC wire (the mmc@ production parser): the upstream's own spelling passes through, reported", async () => {
    await spinHub();
    const res = await post("/v1/messages", ANTH_ALIAS, true, "nb-coder");
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain("SERVED-ANTH");
    const start = sseData(text).find((e) => e?.type === "message_start");
    expect(start).toBeDefined();
    // MEASURED, not assumed: anthropic-sse emits the upstream data line
    // unchanged, so the harness reads the PROVIDER's spelling — not the
    // routing target, and not the alias. This is the spelling the pilot's
    // measurement table will carry for an `mmc@` request: `MiniMax-M3.1-Flash`
    // in production (the provider echoes the id it served); the fixture uses a
    // distinguishable one so the pass-through is falsifiable.
    expect(start.message.model).toBe(ANTH_UPSTREAM_SPELLING);
    expect(start.message.model).not.toBe(ANTH_ALIAS);
  }, 30_000);

  test("/v1/chat/completions (stream:false) on the ANTHROPIC wire: the JSON model is the served spelling", async () => {
    await spinHub();
    const res = await post("/v1/chat/completions", ANTH_ALIAS, false, "nb-coder");
    const body: any = await res.json();

    expect(res.status).toBe(200);
    // anthropicMessageToChatCompletion: `message.model ?? fallbackModel` — the
    // served spelling wins over the alias whenever the upstream states one.
    expect(body.model).toBe(ANTH_UPSTREAM_SPELLING);
    expect(body.model).not.toBe(ANTH_ALIAS);
    expect(body.choices?.[0]?.message?.content).toBe("SERVED-ANTH");
  }, 30_000);
});

describe("#1107 pin — env restore semantics", () => {
  test("restoring an unset CLAUDISH_CAPTURE_DIR DELETES the key, never stores the string 'undefined'", () => {
    // Mutation shown (review c.6953666472): swap restoreCaptureDirEnv's delete
    // branch for `process.env.CLAUDISH_CAPTURE_DIR = undefined` and BOTH
    // assertions go red — the assignment leaves the key present with the
    // string "undefined", which request-logger's guard reads as a live dir.
    const prev = process.env.CLAUDISH_CAPTURE_DIR;
    const savedBackup = savedEnv.CLAUDISH_CAPTURE_DIR;
    savedEnv.CLAUDISH_CAPTURE_DIR = undefined; // force the "was unset" branch
    process.env.CLAUDISH_CAPTURE_DIR = join(tmpdir(), "pin-must-not-leak");
    try {
      restoreCaptureDirEnv();
      expect("CLAUDISH_CAPTURE_DIR" in process.env).toBe(false);
      expect(process.env.CLAUDISH_CAPTURE_DIR).toBeUndefined();
    } finally {
      savedEnv.CLAUDISH_CAPTURE_DIR = savedBackup;
      if (prev === undefined) Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
      else process.env.CLAUDISH_CAPTURE_DIR = prev;
    }
  });
});
