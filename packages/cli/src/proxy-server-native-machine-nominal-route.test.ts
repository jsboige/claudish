/**
 * #1916 route pins — a machine nominal that names an Anthropic model
 * (`CLAUDISH_MACHINE_NOMINAL=sonnet@<machine>=claude-sonnet-5-6`).
 *
 * Measured before the fix (2026-12-23, hub image and main): the native lane was
 * reached with the client's own spelling (`claude-sonnet`, unknown to
 * Anthropic, or the previous version), because the version pin read the fleet's
 * `modelMap.sonnet`; and a client without an Anthropic credential was refused
 * with a 403 although the fleet nominal would have served it.
 *
 * The upstream is a fetch stub (never `Bun.serve`, #604).
 *
 * The same cause showed on two other native attempts: a cascade step or a
 * delegated role (`role:opus`) that names an Anthropic model was called with
 * the client's own id, so a walled Fable week was recorded as an Opus wall.
 *
 * Mutation proofs (each guard broken alone, 2026-12-23, file restored after):
 *   the loop's pin ignores the machine nominal        => M1, M4, M5, M7, M8, M10, M12
 *   the loop's pin ignores the attempt's own target   => M12, M13
 *   the loop's pin ignores the #681 jump              => M8
 *   the jump does not re-read the credential          => M8
 *   count_tokens' pin ignores the machine nominal     => M6
 *   nominalMachineOf always answers the header        => M3 to M8, M10, M11
 *   nominalMachineOf applies to every target          => M9
 *   bringsAnthropicCredential ignores the proxy key   => M4
 *   the handler is built with the header's machine    => M3, M4, M5, M7, M8
 *   the route's wall bucket is the header's machine's => M10, M11
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { armFailover, resetFailoverForTests } from "./fork/failover.js";
import { createProxyServer, resolveNativeModelPin } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

const UPSTREAM_BASE = `http://127.0.0.1:${20_000 + (process.pid % 20_000)}`;
const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = join(CONFIG_DIR, "config.json");
const MACHINE = "myia-test";
const SONNET = "claude-sonnet-5-6";
const NOTICE = "[claudish]";
const FOREIGN = { authorization: "Bearer a-claudish-key" };

const CLEARED_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "OPENROUTER_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_NATIVE_MODEL_PIN",
  "CLAUDISH_NATIVE_FOREIGN_TOKEN_GUARD",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_CAPABILITY_VOCAB",
];
const savedEnv: Record<string, string | undefined> = {};

const realFetch = globalThis.fetch;
let configBackup: string | null = null;
let proxy: ProxyServer | null = null;
let port = 0;
/** One entry per upstream call: the lane it reached, the path, the model it carried. */
let calls: { lane: string; path: string; model: string }[] = [];
let nativeAnswer: () => Response = okNative;
let laneAnswer: Record<string, () => Response> = {};

function okNative(): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "stub",
    content: [{ type: "text", text: "native" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 1 },
    input_tokens: 3,
  });
}

function okOpenAi(): Response {
  const body = [
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"budget"},"finish_reason":null}]}\n\n`,
    `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const nativeWeeklyWall = (): Response =>
  Response.json(
    {
      type: "error",
      error: { type: "rate_limit_error", message: "You have reached your weekly usage limit." },
    },
    { status: 429 }
  );

/** The shape a local engine answers when the request is larger than its window. */
const contextOverflow = (): Response =>
  Response.json(
    {
      object: "error",
      message:
        "This model's maximum context length is 262144 tokens. However, you requested 300000 tokens (268000 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.",
      type: "BadRequestError",
      code: 400,
    },
    { status: 400 }
  );

async function start(env: Record<string, string> = {}): Promise<void> {
  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "k",
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nominal"),
        "step-ep": ep("step"),
        "own-ep": ep("own"),
        "small-ep": ep("small"),
        "last-ep": ep("last"),
      },
    }),
    "utf-8"
  );
  proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    { opus: "claude-opus-5-6", sonnet: "nom-ep@budget-sonnet", haiku: "nom-ep@budget-haiku" },
    { callerAuth: "network", quiet: true }
  );
  port = Number(new URL(proxy.url).port);
  // createProxyServer reads the process env; the cascade is armed afterwards.
  resetFailoverForTests({
    CLAUDISH_FAILOVER_SONNET: "step-ep@fake-step",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
    CLAUDISH_MACHINE_NOMINAL: `sonnet@${MACHINE}=${SONNET}`,
    ...env,
  });
}

function post(
  model: string,
  { path = "/v1/messages", headers = {} }: { path?: string; headers?: Record<string, string> } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: "Bearer sk-ant-oat01-test",
      "x-claudish-machine": MACHINE,
      connection: "close",
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      metadata: { user_id: "native-machine-nominal-session" },
      messages: [{ role: "user", content: "hi" }],
    }),
  });
}

const served = () => calls.map((c) => `${c.lane}:${c.model}`);

beforeEach(() => {
  calls = [];
  nativeAnswer = okNative;
  laneAnswer = {};
  mkdirSync(CONFIG_DIR, { recursive: true });
  configBackup = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  for (const k of CLEARED_ENV) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : String(input?.url ?? input));
    const model = () => {
      try {
        return String(JSON.parse(String(init?.body)).model);
      } catch {
        return "<unreadable>";
      }
    };
    if (url.host === "api.anthropic.com") {
      calls.push({ lane: "native", path: url.pathname, model: model() });
      return nativeAnswer();
    }
    if (url.href.startsWith(UPSTREAM_BASE)) {
      if (!url.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      const lane = url.pathname.split("/")[1];
      calls.push({ lane, path: url.pathname, model: model() });
      return (laneAnswer[lane] ?? okOpenAi)();
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  await proxy?.shutdown();
  proxy = null;
  globalThis.fetch = realFetch;
  for (const k of CLEARED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (configBackup === null) rmSync(REAL_CONFIG_PATH, { force: true });
  else writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  resetFailoverForTests({});
});

describe("a machine nominal that names an Anthropic model (#1916)", () => {
  test("M1: the wire carries the version the machine nominal names, whatever the client spelled, unannounced", async () => {
    await start();
    for (const spelling of ["claude-sonnet", "claude-sonnet-5-5", SONNET]) {
      calls = [];
      const res = await post(spelling);
      expect(res.status).toBe(200);
      expect(served()).toEqual([`native:${SONNET}`]);
      expect(res.headers.get("x-claudish-served-model")).toBe(SONNET);
      expect(await res.text()).not.toContain(NOTICE);
    }
    // The other roles of the machine keep the fleet's own pin.
    calls = [];
    expect((await post("claude-opus")).status).toBe(200);
    expect(served()).toEqual(["native:claude-opus-5-6"]);
  });

  test("M2: every other machine, and a request without the header, keep the fleet nominal", async () => {
    await start();
    expect(
      (await post("claude-sonnet", { headers: { "x-claudish-machine": "myia-other" } })).status
    ).toBe(200);
    expect((await post("claude-sonnet", { headers: { "x-claudish-machine": "" } })).status).toBe(
      200
    );
    expect(served()).toEqual(["nominal:budget-sonnet", "nominal:budget-sonnet"]);
  });

  test("M3: a client without an Anthropic credential keeps the fleet nominal, unannounced", async () => {
    await start();
    const res = await post("claude-sonnet", { headers: FOREIGN });
    expect(res.status).toBe(200);
    expect(served()).toEqual(["nominal:budget-sonnet"]);
    expect(await res.text()).not.toContain(NOTICE);
  });

  test("M4: the credential is judged after the proxy-key swap, as the native lane does", async () => {
    process.env.CLAUDISH_PROXY_KEY = "the-cluster-key";
    await start();
    // x-api-key carries the cluster key: the native lane would drop BOTH headers.
    expect(
      (await post("claude-sonnet", { headers: { "x-api-key": "the-cluster-key" } })).status
    ).toBe(200);
    expect(served()).toEqual(["nominal:budget-sonnet"]);
    // The fleet's shape: x-proxy-key opens the door, the login stays.
    calls = [];
    expect(
      (await post("claude-sonnet", { headers: { "x-proxy-key": "the-cluster-key" } })).status
    ).toBe(200);
    expect(served()).toEqual([`native:${SONNET}`]);
  });

  test("M5: the OpenAI-compatible ingress follows the same rule", async () => {
    await start();
    const path = "/v1/chat/completions";
    expect((await post("claude-sonnet", { path, headers: FOREIGN })).status).toBe(200);
    expect(served()).toEqual(["nominal:budget-sonnet"]);
    calls = [];
    expect((await post("claude-sonnet", { path })).status).toBe(200);
    expect(served()).toEqual([`native:${SONNET}`]);
  });

  test("M6: count_tokens counts against the model that will answer; M6b: and never refuses a client without a login", async () => {
    await start();
    const path = "/v1/messages/count_tokens";
    expect((await post("claude-sonnet", { path })).status).toBe(200);
    expect(calls).toEqual([{ lane: "native", path, model: SONNET }]);
    calls = [];
    const estimated = await post("claude-sonnet", { path, headers: FOREIGN });
    expect(estimated.status).toBe(200);
    expect(((await estimated.json()) as any).input_tokens).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });

  test("M7: a role without a cascade is pinned too", async () => {
    await start({ CLAUDISH_MACHINE_NOMINAL: `haiku@${MACHINE}=claude-haiku-5-5` });
    expect((await post("claude-haiku")).status).toBe(200);
    expect(served()).toEqual(["native:claude-haiku-5-5"]);
    calls = [];
    expect((await post("claude-haiku", { headers: FOREIGN })).status).toBe(200);
    expect(served()).toEqual(["nominal:budget-haiku"]);
  });

  test("M8: a haiku request that jumps to sonnet (#681) lands on the same pinned nominal", async () => {
    await start({
      CLAUDISH_FAILOVER_HAIKU: "small-ep@small>last-ep@last",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    });
    laneAnswer.small = contextOverflow;
    expect((await post("claude-haiku")).status).toBe(200);
    expect(served()).toEqual(["small:small", `native:${SONNET}`]);
    // Without a login the jump lands on the fleet's sonnet nominal.
    calls = [];
    expect((await post("claude-haiku", { headers: FOREIGN })).status).toBe(200);
    expect(served()).toEqual(["small:small", "nominal:budget-sonnet"]);
  });

  test("M9: a machine nominal that is not Anthropic asks for no login", async () => {
    await start({ CLAUDISH_MACHINE_NOMINAL: `sonnet@${MACHINE}=own-ep@fake-own` });
    expect((await post("claude-sonnet", { headers: FOREIGN })).status).toBe(200);
    expect(served()).toEqual(["own:fake-own"]);
  });

  test("M10: a walled Anthropic week falls to the fleet nominal, announced; a client without a login never notices", async () => {
    await start();
    nativeAnswer = nativeWeeklyWall;
    const first = await post("claude-sonnet");
    expect(first.status).toBe(200);
    expect(served()).toEqual([`native:${SONNET}`, "nominal:budget-sonnet"]);
    expect(await first.text()).toContain(NOTICE);
    calls = [];
    expect((await post("claude-sonnet")).status).toBe(200);
    expect(served()).toEqual(["nominal:budget-sonnet"]);
    calls = [];
    const plain = await post("claude-sonnet", { headers: FOREIGN });
    expect(served()).toEqual(["nominal:budget-sonnet"]);
    expect(await plain.text()).not.toContain(NOTICE);
  });

  test("M11: without a login, a walled fleet nominal walks the cascade, never the Anthropic lane", async () => {
    await start();
    expect(armFailover("sonnet", "HTTP 402", "nom-ep")).toBe(true);
    expect((await post("claude-sonnet", { headers: FOREIGN })).status).toBe(200);
    expect(served()).toEqual(["step:fake-step"]);
  });

  test("M12: when the machine's nominal and the fleet's are both Anthropic models, each call carries its own", async () => {
    await start({
      CLAUDISH_MACHINE_NOMINAL: `opus@${MACHINE}=claude-opus-5-5`,
      CLAUDISH_FAILOVER_OPUS: "step-ep@fake-step",
    });
    nativeAnswer = nativeWeeklyWall;
    expect((await post("claude-opus")).status).toBe(200);
    expect(served()).toEqual([
      "native:claude-opus-5-5",
      "native:claude-opus-5-6",
      "step:fake-step",
    ]);
  });

  test("M13: a cascade step or a delegated role that is an Anthropic model is called by its own name", async () => {
    await start({
      CLAUDISH_FAILOVER_SONNET: "claude-haiku-5-5",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    expect((await post("claude-sonnet")).status).toBe(200);
    expect(served()).toEqual(["native:claude-haiku-5-5"]);
    calls = [];
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "role:opus",
      CLAUDISH_FAILOVER_OPUS: "step-ep@fake-step",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    expect((await post("claude-sonnet")).status).toBe(200);
    expect(served()).toEqual(["native:claude-opus-5-6"]);
  });

  test("M14: the pin takes the attempt's target over the fleet's, and keeps its guards", () => {
    const map = { opus: "claude-opus-5-6", sonnet: "glm-5.3" };
    expect(resolveNativeModelPin("claude-sonnet", map, {}, SONNET)).toBe(SONNET);
    expect(resolveNativeModelPin(SONNET, map, {}, SONNET)).toBeUndefined();
    expect(resolveNativeModelPin("claude-sonnet", map, {}, "cx@gpt-6.1-terra")).toBeUndefined();
    expect(
      resolveNativeModelPin("claude-sonnet", map, { CLAUDISH_NATIVE_MODEL_PIN: "0" }, SONNET)
    ).toBeUndefined();
    expect(resolveNativeModelPin("claude-opus", map, {})).toBe("claude-opus-5-6");
  });
});
