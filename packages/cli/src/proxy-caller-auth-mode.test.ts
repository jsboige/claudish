/**
 * #641 / #2153 arbitration — `createProxyServer` has two auth modes, one
 * explicit option (`callerAuth`), and each keeps ONE contract to the letter.
 *
 * The v15.8.0 refresh brought upstream's caller-token guard
 * (`proxy-caller-guard.ts`): loopback Host only, a `clsh_…` token as the first
 * path segment, no CORS, a thin `/health`. The fleet-facing server (hub and
 * sidecars, `fork/server/standalone-proxy.ts`) cannot ask upstream's question
 * ("is this caller the session that started me?") — it serves other machines
 * under a LAN or public name and authenticates them with the cluster key.
 * Neutralising the guard (or handing the token to the fleet) was rejected;
 * the arbitration is a mode:
 *
 *   - `"caller-token"` (DEFAULT, passed by nobody): upstream's contract — the
 *     guard is the first middleware, `proxy.url` carries the token, no CORS,
 *     `/health` is exactly `{"status":"ok"}`, no fork auth middleware.
 *   - `"network"` (passed by `fork/server/standalone-proxy.ts` ONLY): `main`'s
 *     contract — no caller-token guard, the fork's proxy-key middleware on
 *     `/v1/*`, `cors()`, the rich `/health` (instanceId, …), a plain
 *     `proxy.url`.
 *
 * Pins (one file):
 *   1. default, no option: a tokenless `POST /v1/messages` is refused 403 and
 *      nothing reaches the upstream (stub hub counts 0); `proxy.url` carries a
 *      `clsh_…` segment; `/health` answers upstream's exact body.
 *   2. `network` with a proxy key, non-loopback `Host`, no caller token: served
 *      with the key (the relay forwards, hub sees the key); the same non-native
 *      model without the key is refused 401 by the fork's middleware (hub sees
 *      nothing more).
 *   3. `network`: `proxy.url` has no token segment, `/health` carries
 *      `instanceId`.
 *   4. wiring: `standalone-proxy.ts` passes `callerAuth: "network"` in its
 *      call (comments do not count), and no other production source does.
 *   5. `network` without any proxy key on a non-loopback bind: the behaviour
 *      is kept (the request is served) and one startup WARNING says so.
 *   6. default with a proxy key in the environment: the caller token is enough,
 *      the fork's proxy-key middleware is not registered.
 *   7. the fork's route suites (`proxy-server-*.test.ts`) state the mode in
 *      every `createProxyServer` call: without it a fleet route is tested on
 *      upstream's contract, red or, worse, green for the wrong server.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRelayState } from "./fork/server/relay.js";
import { createProxyServer } from "./proxy-server.js";
import type { ProxyServer } from "./types.js";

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
  "CLAUDISH_HOST_PORT",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
];
const savedEnv: Record<string, string | undefined> = {};

const PROXY_KEY = "fake-cluster-key-caller-auth-mode";
const CLIENT_TOKEN_PATTERN = /clsh_[A-Za-z0-9_-]{43}/;

interface Seen {
  headers: Record<string, string>;
  body: any;
}
let seen: Seen[] = [];
let hub: import("node:http").Server | null = null;
let hubBase = "";
let proxies: ProxyServer[] = [];

const HUB_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_mode","model":"relay","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"relayed"}}\n\n' +
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

beforeEach(async () => {
  seen = [];
  proxies = [];
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  // No routing / customEndpoints / inboundKeys written: `gpt-4o` stays a plain
  // non-native name the fork middleware enforces the proxy key on. Only rewrite
  // a config that is already there: on a fresh test home (CI's throwaway
  // sandbox home, shared by the parallel slices of one job) an absent file
  // already reads as defaults, and writing one more copy would only add a
  // writer to that shared file's race.
  if (configExisted) writeFileSync(REAL_CONFIG_PATH, JSON.stringify({}), "utf-8");
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }

  // Stub hub on an ephemeral port: what actually reached the upstream.
  hub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      let body: any = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      } catch {}
      seen.push({ headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(HUB_SSE);
    });
  });
  await new Promise<void>((resolve) => hub!.listen(0, "127.0.0.1", resolve));
  const addr = hub.address();
  hubBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterEach(async () => {
  for (const p of proxies) {
    try {
      await p.shutdown();
    } catch {}
  }
  proxies = [];
  if (hub) {
    await new Promise<void>((resolve) => hub!.close(() => resolve()));
    hub = null;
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

/** A proxy with a live relay upstream (so a forward is observable on the hub). */
async function spin(extra: Record<string, unknown>): Promise<ProxyServer> {
  const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
    skipBackgroundWarmers: true,
    relay: createRelayState({ upstream: hubBase, proxyKey: PROXY_KEY }),
    ...extra,
  } as any);
  proxies.push(proxy);
  return proxy;
}

/** POST /v1/messages through `node:http`: the `Host` header is ours to set. */
function rawPost(
  port: number,
  host: string,
  headers: Record<string, string>,
  model: string
): Promise<{ status: number; text: string }> {
  const body = JSON.stringify({
    model,
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  });
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/messages",
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "anthropic-version": "2023-06-01",
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf-8") })
        );
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** A source without its comment lines: a comment quoting an option is not a use of it. */
function codeLines(file: string): string {
  return readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

describe("callerAuth mode (#641 / #2153)", () => {
  test("1 — default (no option): tokenless /v1/messages refused 403, hub untouched; url carries a token; /health is upstream's exact body", async () => {
    const proxy = await spin({});
    // Default mode: the caller token is in the url, as upstream's contract says.
    expect(proxy.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${proxy.port}/${CLIENT_TOKEN_PATTERN.source}$`)
    );

    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "gpt-4o",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain("claudish refused this request");
    expect(seen.length).toBe(0); // nothing reached the upstream

    const health = await fetch(`http://127.0.0.1:${proxy.port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
  });

  test("2 — network with a proxy key: non-loopback Host and no caller token is served with the key; without the key the fork middleware refuses 401", async () => {
    process.env.CLAUDISH_PROXY_KEY = PROXY_KEY;
    const proxy = await spin({ callerAuth: "network" });

    // Keyed non-native behind a non-loopback Host: no caller token anywhere,
    // the caller-token guard would have refused this Host outright.
    const keyed = await rawPost(
      proxy.port,
      "hub.example.lan",
      { "x-proxy-key": PROXY_KEY },
      "gpt-4o"
    );
    expect(keyed.status).toBe(200);
    expect(seen.length).toBe(1);
    expect(seen[0].headers["x-proxy-key"]).toBe(PROXY_KEY);

    // Same request without the key: the fork's middleware answers 401 and the
    // hub sees nothing more.
    const keyless = await rawPost(proxy.port, "hub.example.lan", {}, "gpt-4o");
    expect(keyless.status).toBe(401);
    expect(keyless.text).toContain("invalid proxy authentication");
    expect(seen.length).toBe(1);
  });

  test("3 — network: proxy.url has no token segment and /health carries instanceId", async () => {
    const proxy = await spin({ callerAuth: "network" });
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
    expect(proxy.url).not.toContain("clsh_");

    const health = await fetch(`http://127.0.0.1:${proxy.port}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as Record<string, unknown>;
    expect(typeof body.instanceId).toBe("string");
    expect((body.instanceId as string).length).toBeGreaterThan(0);
    expect(typeof body.status).toBe("string");
  });

  test("4 — wiring: standalone-proxy.ts passes callerAuth network to createProxyServer, and it is the only production source that does", () => {
    const srcDir = fileURLToPath(new URL("./", import.meta.url));
    const standalone = codeLines(join(srcDir, "fork/server/standalone-proxy.ts"));
    // Read in the CALL, on code lines only: the launcher's comment quotes the
    // option too, and alone it kept this pin green with the option removed —
    // the whole fleet refused, and nothing red.
    expect(standalone).toMatch(/createProxyServer\([\s\S]*?callerAuth: "network"[\s\S]*?\);/);

    // Every production source, not a list of launchers: a new one is covered
    // the day it is written.
    const passing = readdirSync(srcDir, { recursive: true, encoding: "utf-8" })
      .map((rel) => rel.replace(/\\/g, "/"))
      .filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"))
      .filter((rel) => !/(^|\/)(test-support|test-helpers|recovery-contract)\//.test(rel))
      .filter((rel) => codeLines(join(srcDir, rel)).includes('callerAuth: "network"'));
    expect(passing).toEqual(["fork/server/standalone-proxy.ts"]);
  });

  test("5 — network, no proxy key, non-loopback bind: served as main does, and one startup WARNING says so", async () => {
    const captured: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      captured.push(args.map((a) => String(a)).join(" "));
    });
    try {
      const proxy = await spin({ callerAuth: "network", hostname: "0.0.0.0" });
      expect(
        captured.some(
          (line) =>
            line.includes("WARNING") &&
            line.includes('callerAuth "network"') &&
            line.includes("no proxy key")
        )
      ).toBe(true);
      spy.mockRestore();

      // Behaviour kept: with no proxy key configured, a keyless non-native
      // caller behind a non-loopback Host is served, exactly as on main.
      const res = await rawPost(proxy.port, "hub.example.lan", {}, "gpt-4o");
      expect(res.status).toBe(200);
      expect(seen.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("6 — default with a proxy key in the environment: the local session that holds the caller token is served without that key", async () => {
    // A session started on a fleet machine inherits CLAUDISH_PROXY_KEY. Upstream's
    // contract asks the caller token alone; the fork's proxy-key middleware left
    // on in this mode would answer 401 to the session's own requests.
    process.env.CLAUDISH_PROXY_KEY = PROXY_KEY;
    const proxy = await spin({});
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "gpt-4o",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("relayed");
    expect(seen.length).toBe(1);
  });

  test("7 — every fork route suite states callerAuth in each createProxyServer call", () => {
    // The fleet-facing server runs in "network"; the default drops the fork's key
    // middleware. Two suites (#412, #1427) went red on the 15.8.0 refresh for the
    // missing option, and twelve others stayed green on the wrong contract.
    const srcDir = fileURLToPath(new URL("./", import.meta.url));
    const suites = readdirSync(srcDir).filter((name) => /^proxy-server-.+\.test\.ts$/.test(name));
    let calls = 0;
    const silent: string[] = [];
    for (const name of suites) {
      const perCall = codeLines(join(srcDir, name)).split("createProxyServer(").slice(1);
      calls += perCall.length;
      if (perCall.some((after) => !after.includes("callerAuth:"))) silent.push(name);
    }
    expect(calls).toBeGreaterThan(50);
    expect(silent).toEqual([]);
  });
});
