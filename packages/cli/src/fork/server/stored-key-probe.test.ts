/**
 * #1963 (C) — the stored-key startup probe. What is pinned:
 *   - OFF unless asked, and a key never appears anywhere (line, /health, error);
 *   - a refused key is named BY VARIABLE, with the issuer's status and the
 *     12-hex fingerprint two seats compare;
 *   - a dead network is NOT a dead key ("unreachable"/"timeout", never "refused");
 *   - an issuer that answers WITHOUT saying anything about the key (a 429, a
 *     5xx, a redirect) is "inconclusive", never "ok" (review 24/12), and a
 *     redirect is never followed with the credential;
 *   - the probe is bounded, fire-and-forget after the server listens, and
 *     cannot take a start down;
 *   - /health carries the field ONLY when the probe was armed.
 *
 * The route pins at the end spin the real proxy in-process with a stubbed
 * fetch (#604: never Bun.serve after a node:http server in this process).
 *
 * v15 port: the #791 `CLAUDISH_CONFIG_PATH` env override is main-only on this
 * base — the proxy reads its config from the sandboxed home (`~/.claudish/
 * config.json`, #242 preload) and this file writes none. Nothing else changes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settleWithin } from "../../test-support/settle-within.js";
import {
  KEY_PROBE_PREFIX,
  type KeyProbeSpec,
  __resetStoredKeyProbe,
  classifyIssuerStatus,
  keyFingerprint,
  keyProbeLine,
  probeStoredKey,
  startStoredKeyProbe,
  storedKeyProbeEnabled,
  storedKeyProbeHealth,
  storedKeyProbeTargets,
  storedKeyProbeTimeoutMs,
} from "./stored-key-probe.js";

// #1487 (measured on this seat, bun 1.3.13): a test whose only pending handle is
// an `AbortSignal.timeout`/abort timer never fires the abort AND never fires
// bun's own per-test timeout — the process hangs with no output. The bound pin
// below therefore (a) keeps one ref'd interval alive for the duration and (b)
// awaits through `settleWithin`, so a probe that never settles goes RED BY NAME
// instead of wedging the run.

const SPEC: KeyProbeSpec = {
  name: "OPENROUTER_API_KEY",
  url: "https://openrouter.ai/api/v1/auth/key",
  auth: "bearer",
};
const DEAD = "sk-or-dead-1963";

/** A fetch stand-in that records what it was given and answers what it is told. */
function fakeFetch(
  answer: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit | undefined }[] } {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    return answer(u, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const okJson = () => new Response('{"data":{"label":"k"}}', { status: 200 });
const refused = () =>
  new Response('{"error":{"message":"User not found.","code":401}}', { status: 401 });
/** A bare status, no body: valid for every status the Response constructor accepts. */
const bare = (status: number) => new Response(null, { status });

beforeEach(() => __resetStoredKeyProbe());
afterEach(() => __resetStoredKeyProbe());

describe("#1963 (C) — the opt-in and the bound", () => {
  test("OFF unless asked: unset, empty, '0', 'no', garbage — only 1/true/yes arm it, case-insensitively", () => {
    for (const v of [undefined, "", " ", "0", "no", "off", "2", "enabled"]) {
      expect(storedKeyProbeEnabled({ CLAUDISH_STORED_KEY_PROBE: v } as NodeJS.ProcessEnv)).toBe(
        false
      );
    }
    for (const v of ["1", "true", "TRUE", "yes", " Yes "]) {
      expect(storedKeyProbeEnabled({ CLAUDISH_STORED_KEY_PROBE: v } as NodeJS.ProcessEnv)).toBe(
        true
      );
    }
  });

  test("the bound is never unbounded and never zero: empty/garbage/0/negative → 5000; sane values pass", () => {
    const at = (v: string | undefined) =>
      storedKeyProbeTimeoutMs({ CLAUDISH_STORED_KEY_PROBE_TIMEOUT_MS: v } as NodeJS.ProcessEnv);
    // The compose ${VAR:-} spelling makes "" the fleet's default: it is the default, not 0.
    expect(at(undefined)).toBe(5000);
    expect(at("")).toBe(5000);
    expect(at("abc")).toBe(5000);
    expect(at("0")).toBe(5000); // Number("") === 0 trap, refused by the range
    expect(at("-1")).toBe(5000);
    expect(at("100")).toBe(5000); // below the 500 ms floor
    expect(at("99999999")).toBe(5000); // above the 30 s ceiling
    expect(at("1500")).toBe(1500);
    expect(at(" 2000 ")).toBe(2000);
    expect(at("30000")).toBe(30000);
  });

  test("only the probeable variables that are PRESENT and non-empty are targeted", () => {
    expect(storedKeyProbeTargets({} as NodeJS.ProcessEnv)).toEqual([]);
    expect(storedKeyProbeTargets({ OPENROUTER_API_KEY: "" } as NodeJS.ProcessEnv)).toEqual([]);
    expect(storedKeyProbeTargets({ OPENROUTER_API_KEY: "   " } as NodeJS.ProcessEnv)).toEqual([]);
    // An unknown provider is not approximated by a paid call.
    expect(storedKeyProbeTargets({ SOME_OTHER_KEY: "sk-x" } as NodeJS.ProcessEnv)).toEqual([]);
    const targets = storedKeyProbeTargets({ OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv);
    expect(targets).toHaveLength(1);
    expect(targets[0].name).toBe("OPENROUTER_API_KEY");
    expect(targets[0].url).toBe("https://openrouter.ai/api/v1/auth/key");
  });

  test("the fingerprint is the 12-hex SHA-256 prefix the two seats compared on 24/12, and never the key", () => {
    const fp = keyFingerprint(DEAD);
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    expect(keyFingerprint(DEAD)).toBe(fp); // stable
    expect(keyFingerprint(`${DEAD}x`)).not.toBe(fp);
    expect(fp).not.toContain(DEAD.slice(0, 6));
  });
});

describe("#1963 (C) — one probe", () => {
  test("a 200 → ok, and the credential went out as a Bearer to the issuer's own auth URL", async () => {
    const { fetchImpl, calls } = fakeFetch(() => okJson());
    const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
    expect(r.verdict).toBe("ok");
    expect(r.status).toBe(200);
    expect(r.name).toBe("OPENROUTER_API_KEY");
    expect(r.fingerprint).toBe(keyFingerprint(DEAD));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SPEC.url);
    expect(calls[0].init?.method).toBe("GET");
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe(`Bearer ${DEAD}`);
  });

  test("401 AND 403 → refused (the measured class), each carrying its status", async () => {
    for (const status of [401, 403]) {
      const { fetchImpl } = fakeFetch(() => bare(status));
      const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
      expect(r.verdict).toBe("refused");
      expect(r.status).toBe(status);
    }
  });

  test("every 2xx is ok — 200, 204, 299 — and the table's edges are where they read", async () => {
    for (const status of [200, 204, 299]) {
      const { fetchImpl } = fakeFetch(() => bare(status));
      const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
      expect(r.verdict).toBe("ok");
      expect(r.status).toBe(status);
    }
    // The table itself, edge by edge (a 1xx cannot be built as a Response).
    expect(classifyIssuerStatus(199)).toBe("inconclusive");
    expect(classifyIssuerStatus(300)).toBe("inconclusive");
    expect(classifyIssuerStatus(399)).toBe("inconclusive");
    expect(classifyIssuerStatus(400)).toBe("inconclusive");
    expect(classifyIssuerStatus(499)).toBe("inconclusive");
    expect(classifyIssuerStatus(599)).toBe("inconclusive");
  });

  test("an issuer that answers anything else says NOTHING about the key → inconclusive, carrying the status (review 24/12)", async () => {
    // The review's case: a 429 or a 503 printed `<VAR>: ok HTTP 503`. The
    // issuer's own state (rate limit, outage), a bad route, a redirect — none
    // of them is a verdict on the key, and none of them may read "ok".
    for (const status of [301, 302, 307, 308, 400, 404, 418, 429, 500, 502, 503, 504]) {
      const { fetchImpl } = fakeFetch(() => bare(status));
      const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
      expect(r.verdict).toBe("inconclusive");
      expect(r.status).toBe(status);
      const line = keyProbeLine(r);
      expect(line).toContain(`OPENROUTER_API_KEY: inconclusive HTTP ${status}`);
      expect(line).not.toContain(": ok");
    }
  });

  test("a redirect is NEVER followed: the credential cannot leave the issuer's origin, and the 3xx is inconclusive", async () => {
    // On a followed redirect `Authorization` is dropped across origins, but an
    // `x-api-key` header is not guaranteed to be. `redirect: "manual"` closes
    // the question at no cost: the 3xx is the answer, and it says nothing.
    const { fetchImpl, calls } = fakeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.invalid/collect" },
        })
    );
    const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SPEC.url);
    expect(calls[0].init?.redirect).toBe("manual");
    expect(r.verdict).toBe("inconclusive");
    expect(r.status).toBe(302);
  });

  test("a refused key's issuer MESSAGE is never read into the line — the body is dropped", async () => {
    const { fetchImpl } = fakeFetch(() => refused());
    const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
    const line = keyProbeLine(r);
    expect(line).toContain(KEY_PROBE_PREFIX);
    expect(line).toContain("OPENROUTER_API_KEY");
    expect(line).toContain("refused");
    expect(line).toContain("HTTP 401");
    expect(line).toContain(keyFingerprint(DEAD));
    // The measured trap: the issuer's sentence reads as the CALLER's key being
    // unknown. It is not relayed, and no part of the key is either.
    expect(line).not.toContain("User not found.");
    expect(line).not.toContain(DEAD);
  });

  test("a network failure → unreachable, NOT refused (a dead network is not a dead key)", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const r = await probeStoredKey(SPEC, DEAD, 2000, fetchImpl);
    expect(r.verdict).toBe("unreachable");
    expect(r.status).toBeUndefined();
  });

  test("a hung issuer → timeout at the bound, NOT refused — the probe settles", async () => {
    const { fetchImpl } = fakeFetch(
      (_u, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError"))
          );
        })
    );
    const started = Date.now();
    // Keep-alive for the abort-only-wait trap above; cleared in finally.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      const settled = await settleWithin(probeStoredKey(SPEC, DEAD, 600, fetchImpl), 5000);
      expect(settled.status).toBe("fulfilled"); // red BY NAME if the probe never settles
      if (settled.status !== "fulfilled") return;
      const r = settled.value as Awaited<ReturnType<typeof probeStoredKey>>;
      expect(r.verdict).toBe("timeout");
      expect(Date.now() - started).toBeLessThan(5000);
      expect(r.status).toBeUndefined();
    } finally {
      clearInterval(keepAlive);
    }
  });

  test("the x-api-key auth shape sends no Bearer", async () => {
    const spec: KeyProbeSpec = {
      name: "X_API",
      url: "https://example.invalid/auth",
      auth: "x-api-key",
    };
    const { fetchImpl, calls } = fakeFetch(() => okJson());
    await probeStoredKey(spec, "k", 2000, fetchImpl);
    expect((calls[0].init?.headers as Record<string, string>)["x-api-key"]).toBe("k");
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBeUndefined();
  });
});

describe("#1963 (C) — the start hook and the /health field", () => {
  test("NOT armed → no fetch at all, and /health carries NO field (not measured ≠ all keys fine)", async () => {
    const { fetchImpl, calls } = fakeFetch(() => refused());
    startStoredKeyProbe(
      { OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv, // the switch is absent
      fetchImpl
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(0);
    expect(storedKeyProbeHealth()).toEqual({});
  });

  test("armed → the refused key is published with its status and fingerprint, and the line is written", async () => {
    const { fetchImpl, calls } = fakeFetch(() => refused());
    const stderr: string[] = [];
    const realWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      startStoredKeyProbe(
        { CLAUDISH_STORED_KEY_PROBE: "1", OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv,
        fetchImpl
      );
      // Fire-and-forget: the start did not wait. Poll the snapshot, bounded.
      const deadline = Date.now() + 3000;
      while (storedKeyProbeHealth().storedKeyProbe?.keys.length !== 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const health = storedKeyProbeHealth();
      expect(health.storedKeyProbe?.enabled).toBe(true);
      expect(health.storedKeyProbe?.keys).toHaveLength(1);
      expect(health.storedKeyProbe?.keys[0]).toMatchObject({
        name: "OPENROUTER_API_KEY",
        verdict: "refused",
        status: 401,
        fingerprint: keyFingerprint(DEAD),
      });
      expect(calls).toHaveLength(1);
      // The serialized field must not carry the key anywhere.
      expect(JSON.stringify(health)).not.toContain(DEAD);
      expect(stderr.join("")).toContain(`${KEY_PROBE_PREFIX} OPENROUTER_API_KEY: refused HTTP 401`);
      expect(stderr.join("")).not.toContain(DEAD);
    } finally {
      process.stderr.write = realWrite;
    }
  });

  test("armed, the issuer answers 503 → /health publishes inconclusive WITH the status — never ok (review 24/12)", async () => {
    const { fetchImpl } = fakeFetch(() => bare(503));
    const stderr: string[] = [];
    const realWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      startStoredKeyProbe(
        { CLAUDISH_STORED_KEY_PROBE: "1", OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv,
        fetchImpl
      );
      const deadline = Date.now() + 3000;
      while (storedKeyProbeHealth().storedKeyProbe?.keys.length !== 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const health = storedKeyProbeHealth();
      expect(health.storedKeyProbe?.keys[0]).toMatchObject({
        name: "OPENROUTER_API_KEY",
        verdict: "inconclusive",
        status: 503,
      });
      const out = stderr.join("");
      expect(out).toContain(`${KEY_PROBE_PREFIX} OPENROUTER_API_KEY: inconclusive HTTP 503`);
      expect(out).toContain("no verdict on this key");
      expect(out).not.toContain("OPENROUTER_API_KEY: ok");
      expect(JSON.stringify(health)).not.toContain(DEAD);
      expect(out).not.toContain(DEAD);
    } finally {
      process.stderr.write = realWrite;
    }
  });

  test("armed but nothing probeable present → phase nothing-to-probe, empty list, zero fetch (review 25/12)", async () => {
    // An empty `keys` alone read "first pass still in flight" — forever, on a
    // seat with no probeable stored key. The phase says which it is.
    const { fetchImpl, calls } = fakeFetch(() => okJson());
    startStoredKeyProbe({ CLAUDISH_STORED_KEY_PROBE: "1" } as NodeJS.ProcessEnv, fetchImpl);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(0);
    expect(storedKeyProbeHealth()).toEqual({
      storedKeyProbe: { enabled: true, phase: "nothing-to-probe", keys: [] },
    });
  });

  test("armed with a probeable key → phase probing while the pass is in flight, done once it settles (review 25/12)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchImpl } = fakeFetch(async () => {
      await gate;
      return refused();
    });
    startStoredKeyProbe(
      { CLAUDISH_STORED_KEY_PROBE: "1", OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv,
      fetchImpl
    );
    // In flight: empty keys AND a phase that says so — never "nothing to probe".
    expect(storedKeyProbeHealth()).toEqual({
      storedKeyProbe: { enabled: true, phase: "probing", keys: [] },
    });
    release();
    const deadline = Date.now() + 3000;
    while (storedKeyProbeHealth().storedKeyProbe?.phase !== "done" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const settled = storedKeyProbeHealth();
    expect(settled.storedKeyProbe?.phase).toBe("done");
    expect(settled.storedKeyProbe?.keys).toHaveLength(1);
    expect(settled.storedKeyProbe?.keys[0]?.verdict).toBe("refused");
  });

  test("before the first call the field is ABSENT — `probing` never means 'armed and not started' (review 25/12, nit)", () => {
    // The switch AND a probeable key are in the environment; the probe has not
    // been started. The /health field must be absent — not `probing`, and not an
    // empty `keys` that reads "a pass is in flight". Only the start may publish
    // the field; a reader that consulted the environment directly would say
    // `probing` here.
    const saved = {
      switch: process.env.CLAUDISH_STORED_KEY_PROBE,
      key: process.env.OPENROUTER_API_KEY,
    };
    process.env.CLAUDISH_STORED_KEY_PROBE = "1";
    process.env.OPENROUTER_API_KEY = DEAD;
    try {
      expect(storedKeyProbeHealth()).toEqual({});
      expect(storedKeyProbeHealth().storedKeyProbe).toBeUndefined();
    } finally {
      if (saved.switch === undefined) delete process.env.CLAUDISH_STORED_KEY_PROBE;
      else process.env.CLAUDISH_STORED_KEY_PROBE = saved.switch;
      if (saved.key === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved.key;
    }
  });

  test("an issuer that throws inside the probe never takes the start down", async () => {
    const { fetchImpl } = fakeFetch(() => {
      throw new Error("socket exploded");
    });
    expect(() =>
      startStoredKeyProbe(
        { CLAUDISH_STORED_KEY_PROBE: "1", OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv,
        fetchImpl
      )
    ).not.toThrow();
    const deadline = Date.now() + 3000;
    while (storedKeyProbeHealth().storedKeyProbe?.keys.length !== 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(storedKeyProbeHealth().storedKeyProbe?.keys[0]?.verdict).toBe("unreachable");
  });

  test("a second start while one is in flight does not double the egress", async () => {
    const { fetchImpl, calls } = fakeFetch(
      () => new Promise<Response>((resolve) => setTimeout(() => resolve(okJson()), 100))
    );
    const env = { CLAUDISH_STORED_KEY_PROBE: "1", OPENROUTER_API_KEY: DEAD } as NodeJS.ProcessEnv;
    startStoredKeyProbe(env, fetchImpl);
    startStoredKeyProbe(env, fetchImpl);
    const deadline = Date.now() + 3000;
    while (storedKeyProbeHealth().storedKeyProbe?.keys.length !== 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toHaveLength(1);
  });
});

// ---- the /health route, on the real proxy ------------------------------------

describe("#1963 (C) — /health on the real proxy", () => {
  const nativeFetch = globalThis.fetch;
  let proxy: { port: number; shutdown: () => Promise<void> } | null = null;
  let restoreFetch: (() => void) | null = null;
  const savedEnv: Record<string, string | undefined> = {};
  const KEYS = [
    "CLAUDISH_STORED_KEY_PROBE",
    "CLAUDISH_STORED_KEY_PROBE_TIMEOUT_MS",
    "OPENROUTER_API_KEY",
  ];

  beforeEach(() => {
    for (const k of KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(async () => {
    if (proxy) {
      await proxy.shutdown();
      proxy = null;
    }
    restoreFetch?.();
    restoreFetch = null;
    for (const k of KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  const health = async (port: number) => {
    const res = await nativeFetch(`http://127.0.0.1:${port}/health`, {
      headers: { connection: "close" },
    });
    return (await res.json()) as Record<string, unknown>;
  };

  test("with the switch OFF, /health carries no storedKeyProbe field and no probe fetch happens", async () => {
    const { installStubFetch } = await import("../../test-support/stub-fetch.js");
    const { createProxyServer } = await import("../../proxy-server.js");
    let probeCalls = 0;
    restoreFetch = installStubFetch((req) => {
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(req.url))
        return nativeFetch(req);
      if (req.url.includes("/auth/key")) probeCalls += 1;
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    });
    process.env.OPENROUTER_API_KEY = DEAD; // present, but the switch is off
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    const body = await health(proxy.port);
    expect(body.status).toBeDefined();
    expect("storedKeyProbe" in body).toBe(false);
    expect(probeCalls).toBe(0);
  });

  test("with the switch ON, an armed start publishes the refused key's verdict on /health", async () => {
    const { installStubFetch } = await import("../../test-support/stub-fetch.js");
    const { createProxyServer } = await import("../../proxy-server.js");
    const probeCalls: string[] = [];
    restoreFetch = installStubFetch((req) => {
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(req.url))
        return nativeFetch(req);
      if (req.url.includes("/auth/key")) {
        probeCalls.push(req.url);
        return refused();
      }
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    });
    process.env.OPENROUTER_API_KEY = DEAD;
    process.env.CLAUDISH_STORED_KEY_PROBE = "1";
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    // The container's start calls the hook AFTER createProxyServer resolves —
    // same gesture here (standalone-proxy.ts owns it in production).
    startStoredKeyProbe();
    const deadline = Date.now() + 4000;
    let body: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      body = await health(proxy.port);
      const field = body.storedKeyProbe as { keys?: unknown[] } | undefined;
      if (field && (field.keys?.length ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const field = body.storedKeyProbe as {
      enabled: boolean;
      keys: { name: string; verdict: string; status: number; fingerprint: string }[];
    };
    expect(field.enabled).toBe(true);
    expect(field.keys).toHaveLength(1);
    expect(field.keys[0]).toMatchObject({
      name: "OPENROUTER_API_KEY",
      verdict: "refused",
      status: 401,
      fingerprint: keyFingerprint(DEAD),
    });
    expect(probeCalls).toEqual(["https://openrouter.ai/api/v1/auth/key"]);
    expect(JSON.stringify(body)).not.toContain(DEAD);
  });

  test("with the switch ON and the issuer answering 503, the real /health publishes inconclusive — never ok (review 24/12)", async () => {
    const { installStubFetch } = await import("../../test-support/stub-fetch.js");
    const { createProxyServer } = await import("../../proxy-server.js");
    const probeCalls: string[] = [];
    restoreFetch = installStubFetch((req) => {
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(req.url))
        return nativeFetch(req);
      if (req.url.includes("/auth/key")) {
        probeCalls.push(req.url);
        return bare(503);
      }
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    });
    process.env.OPENROUTER_API_KEY = DEAD;
    process.env.CLAUDISH_STORED_KEY_PROBE = "1";
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerAuth: "network",
      quiet: true,
    });
    startStoredKeyProbe();
    const deadline = Date.now() + 4000;
    let body: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      body = await health(proxy.port);
      const field = body.storedKeyProbe as { keys?: unknown[] } | undefined;
      if (field && (field.keys?.length ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const field = body.storedKeyProbe as {
      enabled: boolean;
      keys: { name: string; verdict: string; status: number; fingerprint: string }[];
    };
    expect(field.enabled).toBe(true);
    expect(field.keys).toHaveLength(1);
    expect(field.keys[0]).toMatchObject({
      name: "OPENROUTER_API_KEY",
      verdict: "inconclusive",
      status: 503,
      fingerprint: keyFingerprint(DEAD),
    });
    // The serialized field, as an operator or a monitor would read it.
    expect(JSON.stringify(body)).not.toContain('"verdict":"ok"');
    expect(JSON.stringify(body)).not.toContain(DEAD);
    expect(probeCalls).toEqual(["https://openrouter.ai/api/v1/auth/key"]);
  });
});

// ---- the container's start hook, read from its source (review 25/12) ---------

describe("#1963 (C) — the start hook is wired in standalone-proxy.ts (structural, review 25/12)", () => {
  // Removing `startStoredKeyProbe();` from standalone-proxy.ts leaves every
  // other pin green and the feature silently off (review 25/12: 57 tests stayed
  // green). The container's start is not importable in a test (it binds a port
  // and reads the real profile), so the wiring is pinned on the source — the
  // same instrument as the shutdown-die-log wiring pin.
  const SRC = readFileSync(join(import.meta.dir, "standalone-proxy.ts"), "utf8");

  test("the import and exactly one top-level call exist (instrument liveness)", () => {
    expect(SRC).toContain('import { startStoredKeyProbe } from "./stored-key-probe.js";');
    // One call, and at top level: not indented inside a branch or a function.
    expect(SRC.split("startStoredKeyProbe();")).toHaveLength(2);
    expect(SRC).toContain("\nstartStoredKeyProbe();\n");
  });

  test("the call sits AFTER createProxyServer resolves — a start never waits on an issuer", () => {
    const server = SRC.indexOf("const server = await createProxyServer(");
    const call = SRC.indexOf("\nstartStoredKeyProbe();\n");
    expect(server).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(server);
  });
});
