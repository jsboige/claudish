/**
 * #1667 (grain 1, v15 port) — wiring: every upstream response of a `cx@`
 * request hands its usage headers to the watcher, under the account THE
 * REQUEST authenticated as.
 *
 * The module's own contract is pinned in codex-usage-watch.test.ts; THIS file
 * holds the wiring — the wrap sits on the FETCH (a 429 the ladder retries is
 * read like the 200 it finally serves), and the account follows the request's
 * OWN artifact.
 *
 * v15's shape, and the reason this file differs from main's:
 *   - there is no transport-held credential on this branch. The artifact is
 *     minted per request (`credentials.getRequestAuth`) and the binding is the
 *     request's own local. So the account is derived from the artifact the
 *     request signed with — never from a field of the shared transport, which
 *     an account pool's rotation would make name a sibling's account. That is
 *     the "request-scoped" pin below, and it replaces main's "the shared field
 *     is written only when the credential changes" pin (main's field does not
 *     exist here).
 *   - there is no `gateRequest` on this branch: the queue is
 *     `enqueueRequest`, and it is the only re-issue chokepoint.
 *
 * Hermetic: the fetch closure is the test's own — no network, no credential
 * authority, no Codex OAuth file.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import {
  CODEX_USAGE_EXHAUSTED as EXHAUSTED,
  CODEX_USAGE_MISSING as MISSING,
  CODEX_USAGE_RESTORED as RESTORED,
} from "../../test-support/codex-usage-fixtures.js";
import {
  codexUsageAccountDigest,
  codexUsageAccountKeysForTests,
  codexUsageHealth,
  resetCodexUsageWatchForTests,
} from "./codex-usage-watch.js";
import { OpenAICodexTransport } from "./openai-codex.js";
import { OpenAIProviderTransport } from "./openai.js";

const provider: RemoteProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
} as RemoteProvider;

const ACCOUNT_A_ID = "acct_3f9a1c7e-5b2d-4068-9e11-70c2a6d4f810";
const ACCOUNT_B_ID = "acct_99999999-8888-7777-6666-555544443333";

/** The OAuth artifact a request signs with — the only place the id lives. */
const oauthArtifact = (accountId: string) => ({
  arm: "oauth",
  headers: { Authorization: "Bearer token", "chatgpt-account-id": accountId },
});

beforeEach(() => {
  resetCodexUsageWatchForTests();
});

const transport = (): OpenAICodexTransport =>
  new OpenAICodexTransport(provider, "gpt-6.1-terra", "test-key");

/** The same body the real consumer reads — no lease left dangling (#1487). */
const drained = async (p: Promise<Response>): Promise<Response> => {
  const r = await p;
  await r.text();
  return r;
};

describe("#1667 — the observer lives on the Codex transport only", () => {
  test("the Codex transport has the hook; no other transport claims one", () => {
    expect(typeof transport().observeUpstreamResponses).toBe("function");
    // The base OpenAI transport observes nothing: a hook there would read the
    // headers of every OpenAI-compatible provider under a Codex account. Read
    // through a loose shape — the base class has no such member to name.
    const base = new OpenAIProviderTransport(provider, "gpt-6.1-terra", "test-key") as unknown as {
      observeUpstreamResponses?: unknown;
    };
    expect(base.observeUpstreamResponses).toBeUndefined();
  });
});

describe("#1667 — every upstream response is read", () => {
  test("a 200's headers land on /health, and the body is served as it came", async () => {
    const t = transport();
    const upstream = new Response("ok", { status: 200, headers: EXHAUSTED });
    const observed = t.observeUpstreamResponses(() => Promise.resolve(upstream), undefined);
    const response = await observed();
    // The SAME response object: the observer reads headers, it does not rebuild
    // the answer around the body.
    expect(response).toBe(upstream);
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe("ok");
    expect(codexUsageHealth().accounts[0]).toMatchObject({
      slot: 1,
      weeklyUsedPercent: 100,
      weeklyResetAt: 1797047700,
      creditsBalance: 16806,
      exhausted: true,
    });
  });

  test("through the queue: the served 200 is read", async () => {
    const t = transport();
    const observed = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED })),
      undefined
    );
    const response = await drained(t.enqueueRequest(observed));
    expect(response.status).toBe(200);
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("a 429 the ladder hands back is read — a wall is when the weekly bucket matters", async () => {
    const t = transport();
    // A liveness probe's 429 returns at once (#1239): no ladder sleep here.
    const observed = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("limited", { status: 429, headers: EXHAUSTED })),
      undefined
    );
    const response = await drained(t.enqueueRequest(observed, { livenessProbe: true }));
    expect(response.status).toBe(429);
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("the wrap is on the FETCH: an attempt the ladder retried is read too (Retry-After: 0)", async () => {
    const t = transport();
    let calls = 0;
    const observed = t.observeUpstreamResponses(() => {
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
    }, undefined);
    const response = await drained(t.enqueueRequest(observed));
    expect(calls).toBe(2); // the 429 was retried, the 200 is the served one…
    expect(response.status).toBe(200);
    // …and the reading is the 429's: the first response of this request said
    // 100 % used, the second said nothing — a missing header changes nothing.
    expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
  });

  test("a response without usage headers records nothing", async () => {
    const t = transport();
    const observed = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("ok", { status: 200, headers: MISSING })),
      undefined
    );
    await drained(t.enqueueRequest(observed));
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
    const observed = t.observeUpstreamResponses(() => Promise.resolve(hostile), undefined);
    const response = await observed();
    expect(response.status).toBe(200);
    expect(codexUsageHealth()).toEqual({ accounts: [] });
  });

  test("a fetch that fails changes nothing and fails the same way", async () => {
    const t = transport();
    const failure = new TypeError("Unable to connect. Is the computer able to access the url?");
    const observed = t.observeUpstreamResponses(() => Promise.reject(failure), undefined);
    await expect(observed()).rejects.toBe(failure);
    expect(codexUsageHealth()).toEqual({ accounts: [] });
  });
});

describe("#1667 — the account is the one THIS request authenticated as", () => {
  test("OAuth: a digest of the `chatgpt-account-id` the request sends, never the id", async () => {
    const t = transport();
    const artifact = oauthArtifact(ACCOUNT_A_ID);
    const observed = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED })),
      { auth: artifact }
    );
    await drained(t.enqueueRequest(observed));
    const keys = codexUsageAccountKeysForTests();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toBe(codexUsageAccountDigest(artifact));
    expect(keys[0]).toMatch(/^oauth:[0-9a-f]{64}$/);
    expect(keys[0]).not.toContain(ACCOUNT_A_ID);
    expect(JSON.stringify(codexUsageHealth())).not.toContain("acct_");
  });

  test("an OAuth artifact with no account id gets its own bucket", async () => {
    const t = transport();
    const observed = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED })),
      { auth: { arm: "oauth", headers: {} } }
    );
    await drained(t.enqueueRequest(observed));
    expect(codexUsageAccountKeysForTests()).toEqual(["oauth"]);
  });

  test("the api-key arm, a null binding and no binding share the api-key bucket", async () => {
    const t = transport();
    const seen: string[] = [];
    for (const binding of [{ auth: { arm: "api-key", headers: {} } }, { auth: null }, undefined]) {
      const observed = t.observeUpstreamResponses(
        () => Promise.resolve(new Response("ok", { status: 200, headers: EXHAUSTED })),
        binding
      );
      await drained(t.enqueueRequest(observed));
      seen.push(...codexUsageAccountKeysForTests());
    }
    expect(new Set(seen)).toEqual(new Set(["api-key"]));
    expect(codexUsageHealth().accounts).toHaveLength(1);
  });

  test("REQUEST-SCOPED: two requests on ONE transport, two accounts, answered in reverse order", async () => {
    // The account pool rotates accounts between two requests of one transport.
    // A digest read from the transport's LAST state would file both readings
    // under one account — the account a sibling request chose. Each wrap
    // carries the account of the request that built it.
    const t = transport();
    const artifactA = oauthArtifact(ACCOUNT_A_ID);
    const artifactB = oauthArtifact(ACCOUNT_B_ID);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const wrapA = t.observeUpstreamResponses(
      async () => {
        await gateA;
        return new Response("a", { status: 200, headers: EXHAUSTED });
      },
      { auth: artifactA }
    );
    const wrapB = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("b", { status: 200, headers: RESTORED })),
      { auth: artifactB }
    );
    const pendingA = wrapA();
    await wrapB();
    releaseA();
    await pendingA;

    // B answered first, so B is slot 1 — each reading under ITS OWN account.
    expect(codexUsageAccountKeysForTests()).toEqual([
      codexUsageAccountDigest(artifactB),
      codexUsageAccountDigest(artifactA),
    ]);
    const { accounts } = codexUsageHealth();
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({ slot: 1, weeklyUsedPercent: 12 });
    expect(accounts[1]).toMatchObject({ slot: 2, weeklyUsedPercent: 100 });
  });

  test("a wrap keeps its own account after a LATER request signed another one", async () => {
    const t = transport();
    const artifactA = oauthArtifact(ACCOUNT_A_ID);
    const artifactB = oauthArtifact(ACCOUNT_B_ID);
    const wrapA = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("a", { status: 200, headers: EXHAUSTED })),
      { auth: artifactA }
    );
    const wrapB = t.observeUpstreamResponses(
      () => Promise.resolve(new Response("b", { status: 200, headers: RESTORED })),
      { auth: artifactB }
    );
    await wrapB();
    await wrapA();
    expect(codexUsageAccountKeysForTests()).toEqual([
      codexUsageAccountDigest(artifactB),
      codexUsageAccountDigest(artifactA),
    ]);
  });
});
