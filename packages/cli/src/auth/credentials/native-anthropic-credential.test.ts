/**
 * #641 step 4 (replayed on v15.4.0) — the shape the native-anthropic authority
 * puts a credential under.
 *
 * The `native-anthropic` name resolves the read-at-use `anthropic` key (env →
 * config → Keychain → 1Password, never written into `process.env`) through a
 * wrapper that applies main's swap predicate: an OAuth login (`sk-ant-oat*`)
 * signs with `authorization: Bearer`, never `x-api-key` (which answers 401).
 * Readiness stays upstream's: an ANTHROPIC_AUTH_TOKEN is not an API key and
 * never makes the provider ready — the oat login is a sign-time fallback only.
 *
 * Fresh provider instances per test: resolution is memoized per instance, and
 * the route-level behavior is pinned separately in
 * proxy-server-native-oat-route.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigFileOverride, setConfigFileOverride } from "../../config-override.js";
import { ApiKeyCredentialProvider } from "./api-key-credential.js";
import { NativeAnthropicCredentialProvider } from "./native-anthropic-credential.js";
import { __resetSniffForTests } from "./op-source.js";

const HERMETIC_CONFIG = join(
  tmpdir(),
  `claudish-native-anthropic-credential-${process.pid}-does-not-exist.json`
);

const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};
let savedDisableKeychain: string | undefined;
let savedDisableOp: string | undefined;
let savedConfigOverride: string | null;

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  savedDisableKeychain = process.env.CLAUDISH_DISABLE_KEYCHAIN;
  savedDisableOp = process.env.CLAUDISH_DISABLE_OP;
  process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
  process.env.CLAUDISH_DISABLE_OP = "1";
  savedConfigOverride = getConfigFileOverride();
  // A missing override file resolves as an empty config — the real machine's
  // config must never leak a key into these pins.
  setConfigFileOverride(HERMETIC_CONFIG);
  __resetSniffForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  if (savedDisableKeychain === undefined) delete process.env.CLAUDISH_DISABLE_KEYCHAIN;
  else process.env.CLAUDISH_DISABLE_KEYCHAIN = savedDisableKeychain;
  if (savedDisableOp === undefined) delete process.env.CLAUDISH_DISABLE_OP;
  else process.env.CLAUDISH_DISABLE_OP = savedDisableOp;
  setConfigFileOverride(savedConfigOverride);
  __resetSniffForTests();
});

/** The wrapper over the same read-at-use provider buildDefault registers. */
function nativeProvider(): NativeAnthropicCredentialProvider {
  const inner = new ApiKeyCredentialProvider({
    catalogName: "anthropic",
    envVar: "ANTHROPIC_API_KEY",
    authScheme: "x-api-key",
    readAtUse: true,
  });
  return new NativeAnthropicCredentialProvider(inner);
}

const CTX = { model: "claude-opus-4-8" };

describe("#641 step 4 — NativeAnthropicCredentialProvider shapes the credential", () => {
  test("an sk-ant-oat AUTH_TOKEN resolves as authorization: Bearer, never x-api-key", async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat01-test-oauth-token";
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth.arm).toBe("oauth");
    expect(auth.headers).toEqual({ authorization: "Bearer sk-ant-oat01-test-oauth-token" });
  });

  test("an sk-ant-api key keeps x-api-key — the classic form is unchanged", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-test-key";
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth.arm).toBe("api-key");
    expect(auth.headers).toEqual({ "x-api-key": "sk-ant-api03-test-key" });
  });

  test("an oat-shaped API key is shaped as authorization: Bearer, never x-api-key", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-oat01-as-api-key";
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth.arm).toBe("api-key");
    expect(auth.headers).toEqual({ authorization: "Bearer sk-ant-oat01-as-api-key" });
  });

  test("a non-oat AUTH_TOKEN is never signed — not as x-api-key, not as Bearer", async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-api03-not-an-oauth-token";
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth.headers).toEqual({});
  });

  test("no credential resolves to empty headers, not an empty header value", async () => {
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth).toEqual({ arm: "api-key", headers: {} });
  });

  test("ANTHROPIC_API_KEY wins over ANTHROPIC_AUTH_TOKEN, and its shape decides the header", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-test-key";
    process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat01-test-oauth-token";
    const auth = await nativeProvider().getRequestAuth(CTX);
    expect(auth.headers).toEqual({ "x-api-key": "sk-ant-api03-test-key" });
  });

  test("readiness stays upstream's: an oat AUTH_TOKEN alone is not ready", async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat01-test-oauth-token";
    expect(await nativeProvider().isAvailable()).toBe(false);
  });
});
