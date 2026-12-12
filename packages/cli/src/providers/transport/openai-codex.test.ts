/**
 * #1667 (grain 1) — wiring: every upstream response of a `cx@` request hands
 * its usage headers to the watcher, under the account the request
 * authenticated as.
 *
 * The module's own contract is pinned in codex-usage-watch.test.ts; THIS file
 * holds the wiring — the wrap lives on the FETCH (a 429 the ladder retries is
 * read like the 200 it finally serves), and the account follows the
 * credential of the request (the `chatgpt-account-id` header it sends), never
 * a second read of the credential file.
 *
 * Hermetic, like codex-session-affinity.test.ts: `getHeaders()` normally
 * reads the REAL ~/.claudish/codex-oauth.json (and may refresh it), so it
 * never touches the disk here — the OAuth reader is stubbed on the instance.
 * No network: the fetch closure is the test's own. The fixtures and their
 * limit (not a wire recording) are in test-support/codex-usage-fixtures.ts.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import {
  CODEX_USAGE_EXHAUSTED as EXHAUSTED,
  CODEX_USAGE_MISSING as MISSING,
} from "../../test-support/codex-usage-fixtures.js";
import {
  codexUsageAccountDigest,
  codexUsageAccountKeysForTests,
  codexUsageHealth,
  resetCodexUsageWatchForTests,
} from "./codex-usage-watch.js";
import { OpenAICodexTransport, buildOAuthHeaders } from "./openai-codex.js";

const provider: RemoteProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
} as RemoteProvider;

const ACCOUNT_ID = "acct_3f9a1c7e-5b2d-4068-9e11-70c2a6d4f810";

beforeEach(() => {
  resetCodexUsageWatchForTests();
});

const transport = (): OpenAICodexTransport =>
  new OpenAICodexTransport(provider, "gpt-6.1-terra", "test-key");

/**
 * The instance with its private OAuth reader replaced — the hermetic seam the
 * affinity suite uses too, typed: a renamed member fails HERE, on every seat,
 * not only on the one that holds a credential.
 */
type Seam = {
  tryOAuthHeaders: (affinityId?: string) => Promise<Record<string, string> | null>;
  getHeaders: (claudeRequest?: unknown) => Promise<Record<string, string>>;
  enqueueRequest: OpenAICodexTransport["enqueueRequest"];
  usageAccount: string;
};
const seam = (t: OpenAICodexTransport): Seam => t as unknown as Seam;

/** The same body the real consumer reads — no lease left dangling (#1487). */
const drained = async (p: Promise<Response>): Promise<Response> => {
  const r = await p;
  await r.text();
  return r;
};

describe("#1667 — every upstream response is read", () => {
  test("enqueueRequest: a 200's headers land on /health, and the body is served as it came", async () => {
    const t = transport();
    const response = await t.enqueueRequest(() =>
      Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED }))
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok"); // the stream the consumer reads is the upstream's own
    expect(codexUsageHealth().accounts[0]).toMatchObject({
      slot: 1,
      weeklyUsedPercent: 100,
      weeklyResetAt: 1797047700,
      creditsBalance: 16806,
      exhausted: true,
    });
  });

  test("gateRequest (a mid-turn re-issue): the same reading", async () => {
    const t = transport();
    await drained(
      t.gateRequest(() => Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED })))
    );
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("a 429 the ladder hands back is read — a wall is when the weekly bucket matters", async () => {
    const t = transport();
    // A liveness probe's 429 returns at once (#1239): no ladder sleep here.
    const response = await drained(
      t.enqueueRequest(
        () => Promise.resolve(new Response("limited", { status: 429, headers: EXHAUSTED })),
        { livenessProbe: true }
      )
    );
    expect(response.status).toBe(429);
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("the wrap is on the FETCH: an attempt the ladder retried is read too (Retry-After: 0)", async () => {
    const t = transport();
    let calls = 0;
    const response = await drained(
      t.enqueueRequest(() => {
        calls++;
        if (calls === 1) {
          return Promise.resolve(
            new Response("rate limited", {
              status: 429,
              headers: { ...EXHAUSTED, "Retry-After": "0" },
            })
          );
        }
        return Promise.resolve(new Response("ok", { status: 200 }));
      })
    );
    expect(calls).toBe(2); // the 429 was retried, the 200 is the served one…
    expect(response.status).toBe(200);
    // …and the reading is the 429's: the first response of this request said
    // 100 % used, the second said nothing — a missing header changes nothing.
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("a response without usage headers records nothing", async () => {
    const t = transport();
    await drained(
      t.enqueueRequest(() => Promise.resolve(new Response("ok", { status: 200, headers: MISSING })))
    );
    expect(codexUsageHealth()).toEqual({ accounts: [] });
  });

  test("the wrap cannot fail the request: a Response whose `headers` cannot be read is served as is", async () => {
    const t = transport();
    const hostile = { status: 200 } as Response;
    Object.defineProperty(hostile, "headers", {
      get() {
        throw new Error("unreadable");
      },
    });
    const response = await t.enqueueRequest(() => Promise.resolve(hostile));
    expect(response.status).toBe(200);
    expect(codexUsageHealth()).toEqual({ accounts: [] });
  });
});

describe("#1667 — the account is the one the request authenticated as", () => {
  test("OAuth: a digest of the `chatgpt-account-id` the request sends, never the id", async () => {
    const t = seam(transport());
    t.tryOAuthHeaders = async () => buildOAuthHeaders("token", ACCOUNT_ID);
    await t.getHeaders();
    await drained(
      t.enqueueRequest(() =>
        Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED }))
      )
    );
    const keys = codexUsageAccountKeysForTests();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toBe(codexUsageAccountDigest(ACCOUNT_ID, "oauth"));
    expect(keys[0]).not.toContain(ACCOUNT_ID);
    expect(JSON.stringify(codexUsageHealth())).not.toContain("acct_");
  });

  test("API key (no OAuth credential): the `api-key` bucket", async () => {
    const t = seam(transport());
    t.tryOAuthHeaders = async () => null;
    await t.getHeaders();
    await drained(
      t.enqueueRequest(() =>
        Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED }))
      )
    );
    expect(codexUsageAccountKeysForTests()).toEqual(["api-key"]);
  });

  test("the shared field is written only when the credential changes, never per request", async () => {
    const t = seam(transport());
    const writes: string[] = [];
    let current = "api-key";
    Object.defineProperty(t, "usageAccount", {
      get: () => current,
      set: (v: string) => {
        writes.push(v);
        current = v;
      },
      configurable: true,
    });
    const OTHER_ID = "acct_99999999-8888-7777-6666-555544443333";
    const accounts = [ACCOUNT_ID, ACCOUNT_ID, OTHER_ID, undefined];
    for (const id of accounts) {
      t.tryOAuthHeaders = async () => (id === undefined ? null : buildOAuthHeaders("token", id));
      await t.getHeaders();
    }
    const expected = [
      codexUsageAccountDigest(ACCOUNT_ID, "oauth"),
      codexUsageAccountDigest(OTHER_ID, "oauth"),
      codexUsageAccountDigest(undefined, "api-key"),
    ];
    expect(writes).toEqual(expected);
  });
});
