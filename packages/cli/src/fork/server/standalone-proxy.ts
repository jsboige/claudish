#!/usr/bin/env bun
/**
 * Claudish Standalone Proxy Server (fork extension)
 *
 * Starts the proxy server without wrapping Claude Code.
 * Used for cluster deployments where other machines route LLM requests
 * through this proxy.
 *
 * Usage: bun packages/cli/src/fork/server/standalone-proxy.ts [--port 3000]
 */

import { config } from "dotenv";
config({ quiet: true });

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Load stored API keys from ~/.claudish/config.json
function loadStoredApiKeys(): void {
  try {
    const configPath = join(homedir(), ".claudish", "config.json");
    if (!existsSync(configPath)) return;
    const raw = readFileSync(configPath, "utf-8");
    const cfg = JSON.parse(raw) as {
      apiKeys?: Record<string, string>;
      endpoints?: Record<string, string>;
    };
    if (cfg.apiKeys) {
      for (const [envVar, value] of Object.entries(cfg.apiKeys)) {
        if (!process.env[envVar] && typeof value === "string") {
          process.env[envVar] = value;
        }
      }
    }
    if (cfg.endpoints) {
      for (const [envVar, value] of Object.entries(cfg.endpoints)) {
        if (!process.env[envVar] && typeof value === "string") {
          process.env[envVar] = value;
        }
      }
    }
  } catch {
    // Silently ignore
  }
}

loadStoredApiKeys();

// Parse --port and --host from args
const args = process.argv.slice(2);
let port = 3000;
let hostname = process.env.CLAUDISH_HOST || "127.0.0.1";
const portIdx = args.indexOf("--port");
if (portIdx !== -1 && args[portIdx + 1]) {
  port = Number.parseInt(args[portIdx + 1], 10);
}
const hostIdx = args.indexOf("--host");
if (hostIdx !== -1 && args[hostIdx + 1]) {
  hostname = args[hostIdx + 1];
}

import { getRunModelMapping, loadConfig } from "../../profile-config.js";
import { startNativePinAutoWatch } from "../../providers/native-pin-auto.js";
import { createProxyServer } from "../../proxy-server.js";
// v14 seam (D2 doctrine — adopt upstream's mechanism): the fork's
// `deferSignalExitToHost()` (stats-buffer) and upstream's `claimSignalExit()`
// (signal-owner.ts) are the same idea — stats-buffer's module-load signal
// handlers must not process.exit before the pane/server owner settles its
// own exit. Upstream already exports the claim; we take it.
import { claimSignalExit } from "../../signal-owner.js";
import { type RelayState, createRelayState, startUpstreamProber } from "./relay.js";
import { emitShutdownDieLine } from "./shutdown-die-log.js";
import { startStoredKeyProbe } from "./stored-key-probe.js";
// #641 G10 / row 3 (#219): the watch attaches HERE. The earlier note deferred it
// with the routing/adapters grain because the fork's catalog-resolver stack
// (DiskCacheV2 + SlimModelEntry.sources) was absent; that blocker is gone on
// this base — `providers/catalog-client.ts` is v3 and exports the three
// accessors `native-pin-auto.ts` needs (`ensureCatalogReady`, `refreshCatalog`,
// `getCatalogEntries`), which is why the module ports with an adapter instead
// of a second resolver stack.

// Role remapping from the active profile (2026-06-25). Without a modelMap, a
// client that sends a literal Anthropic role name — e.g. `claude-sonnet-4-6`
// because its model selector didn't resolve the "Sonnet" alias to glm-5.2 —
// fell through to the native-anthropic passthrough check (proxy-server.ts isNative)
// and leaked budget Anthropic credits on the Sonnet route. Loading the profile's
// opus/sonnet/haiku/fable map activates proxy-server.ts's role remapping:
//   claude-sonnet-* → glm-5.2 (gc@), claude-haiku-* → qwen, claude-fable-* → Astra,
//   claude-opus-* → claude-opus-4-8 (native, ai-01).
// Models already sent by their budgeted name (glm-5.2, qwen3.6-…) are unaffected.
const profileConfig = loadConfig();
// v14 seam: upstream wraps the tier map in RunModelMapping ({ models, projectProfile }).
const modelMap = getRunModelMapping(profileConfig.defaultProfile).models;

// Sidecar relay (fork extension). When CLAUDISH_RELAY_UPSTREAM is set, this
// process is a sidecar: it relays traffic to the central hub in NOMINAL mode and
// falls back to the local pipeline (AUTONOMOUS) when the hub is unreachable.
// Unset → this process IS the hub (po-2025 since the 2026-09 migration): no
// relay, always local, unchanged.
//   CLAUDISH_RELAY_UPSTREAM — hub base URL (LAN http://192.168.0.50:3000 or WAN https://models.myia.io)
//   CLAUDISH_RELAY_COMPRESS — "1"/"true" → gzip the forwarded request body (WAN externals only)
//   CLAUDISH_NO_ANTHROPIC   — set on every non-ai-01 sidecar; read in proxy-server's leak guard
const relayUpstream = process.env.CLAUDISH_RELAY_UPSTREAM?.trim();
const relayCompress = /^(1|true|yes)$/i.test(process.env.CLAUDISH_RELAY_COMPRESS?.trim() ?? "");
let relay: RelayState | undefined;
let stopProber: (() => void) | undefined;
if (relayUpstream) {
  relay = createRelayState({
    upstream: relayUpstream,
    compress: relayCompress,
    proxyKey: process.env.CLAUDISH_PROXY_KEY || profileConfig.proxyKey,
  });
  stopProber = startUpstreamProber(relay);
}

const server = await createProxyServer(
  port,
  process.env.OPENROUTER_API_KEY,
  undefined,
  false,
  process.env.ANTHROPIC_API_KEY,
  modelMap,
  // `apiBillingOptIn` (upstream v15). WITHOUT it, a native Claude name this
  // process's own modelMap chose is signed `login-only`: the client's Claude
  // login alone, never a key, and a key-carrying request is refused 401. That
  // is the interactive launch's subscription rule. A standalone proxy has no
  // launch and no subscription: a role mapped to a native Claude id is served
  // with the credential the client arrived with — swapped for
  // ANTHROPIC_API_KEY when it authenticated with a proxy key (#282) — as
  // before the v15 merge.
  // `callerAuth: "network"` (#2153 arbitration): the hub and its sidecars serve
  // other machines, under a LAN or public name, and authenticate them with the
  // cluster key and the scoped inbound keys. Upstream's caller-token guard
  // answers "is this caller the session that started me?" — a question a hub
  // cannot ask — and would refuse the fleet. The network mode keeps main's
  // contract: no caller-token guard, the fork's CORS and its full /health body.
  { quiet: false, hostname, relay, apiBillingOptIn: true, callerAuth: "network" }
);

console.log(`[claudish-proxy] Standalone proxy running on http://${hostname}:${port}`);
console.log("[claudish-proxy] Config: ~/.claudish/config.json");
console.log("[claudish-proxy] Press Ctrl+C to stop");

// #1963 (C) — a stored key its issuer REFUSES is said at startup, on the
// [KeyProbe] line and /health, instead of sitting armed until an AUTONOMOUS
// episode exercises it. Opt-in (CLAUDISH_STORED_KEY_PROBE=1), bounded per key,
// AFTER the server is listening, fire-and-forget: a start never waits on an
// issuer, and nothing is removed or rerouted — an observation, not an actuator.
// v15 port: `loadStoredApiKeys()` (#1525's module on main) lives inline above
// on this base; it fills the same environment the probe reads.
startStoredKeyProbe();

// stats-buffer.ts registers SIGTERM/SIGINT listeners while the import graph
// above is being evaluated — i.e. before this line runs — and they exit the
// process unless told otherwise (upstream's `signal-owner` claim; the fork's
// equivalent was `deferSignalExitToHost`). Without this call the two handlers
// below are unreachable, and every restart cuts the in-flight SSE responses
// mid-body, which each client reports as `Connection lost mid-response`.
claimSignalExit();

// #219 (row 3): periodic native-pin check against the hosted catalog. Default
// mode (CLAUDISH_NATIVE_PIN_AUTO unset) only logs when a newer Anthropic family
// member appears — the pin itself stays the configured value until an operator
// opts in with =on, which also reads OpenRouter's public list (#1854).
const stopNativePinWatch = startNativePinAutoWatch(modelMap);

let shuttingDown = false;

/**
 * Stop accepting new connections, let in-flight responses finish, then exit.
 *
 * On this branch `server.shutdown()` waits for the stream registry to drain
 * (#631 port, #641 G2) — in-flight responses run to their terminal event —
 * then closes the port. The wait is deliberately NOT bounded here: the
 * container runtime's stop timeout is the bound (`stop_grace_period`, 10s by
 * default), and a shorter timeout in code would only re-create the abrupt
 * kill this exists to avoid. For a human at a terminal, the way out is a
 * second signal.
 */
const gracefulExit = async (signal: string): Promise<void> => {
  if (shuttingDown) {
    console.log(`\n[claudish-proxy] ${signal} again — exiting now, in-flight streams will be cut.`);
    emitShutdownDieLine("forced", server.getActiveStreams());
    process.exit(0);
  }
  shuttingDown = true;
  console.log(
    `\n[claudish-proxy] ${signal} — letting in-flight responses finish (send again to exit now)...`
  );
  stopProber?.();
  stopNativePinWatch();
  await server.shutdown();
  emitShutdownDieLine("graceful", server.getActiveStreams());
  process.exit(0);
};

// Keep process alive
process.on("SIGINT", () => void gracefulExit("SIGINT"));
process.on("SIGTERM", () => void gracefulExit("SIGTERM"));
