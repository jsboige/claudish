/**
 * #1667 (grain 1, v15 port) — the handler's own wiring: the upstream answer of
 * a `cx@` request is read by the usage watcher, the primary attempt and a
 * Responses retry leg alike, under the account the request signed with.
 *
 * The module is pinned in providers/transport/codex-usage-watch.test.ts and
 * the transport in providers/transport/openai-codex-usage-watch.test.ts. THIS
 * file pins the two call sites composed-handler owns:
 *   - the primary attempt hands `enqueueRequest` the transport's WRAP of the
 *     fetch (not the bare fetch), so a 429 the ladder retried is read too;
 *   - the retry-leg deps carry `observeUpstreamResponses`, so a leg's answer is
 *     read like the turn's first one;
 *   - CONCURRENT requests of one handler are filed under their OWN accounts —
 *     the request-scoped rule of the v15 port (one artifact per request, an
 *     account pool rotating between them). Main pins a shared transport field
 *     instead; that field does not exist here.
 *
 * Harness follows composed-handler-codex-auth.test.ts: the REAL
 * OpenAICodexTransport with `signRequest` replaced on the instance (no
 * credential authority, no Codex OAuth file), upstream answers from the
 * recorded Responses SSE fixtures, headers added by the test.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { clearSignedArm } from "../auth/credentials/billing-probe.js";
import { buildOAuthHeaders } from "../auth/credentials/codex-credential.js";
import type { RequestAuth } from "../auth/credentials/types.js";
import {
  codexUsageAccountDigest,
  codexUsageAccountKeysForTests,
  codexUsageHealth,
  resetCodexUsageWatchForTests,
} from "../providers/transport/codex-usage-watch.js";
import { OpenAICodexTransport } from "../providers/transport/openai-codex.js";
import { CODEX_USAGE_EXHAUSTED as EXHAUSTED } from "../test-support/codex-usage-fixtures.js";
import { ComposedHandler } from "./composed-handler.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";

const capture: {
  model: string;
  max_output_tokens: number;
  input: Array<{ type: string; role: string; content: Array<{ type: string; text: string }> }>;
} = JSON.parse(
  readFileSync(
    new URL("../test-fixtures/code-mode/claude-code-request-body.json", import.meta.url),
    "utf8"
  )
);

/** Derived structural inbound messages from the real outbound request's input_text blocks. */
function request() {
  return {
    model: capture.model,
    max_tokens: capture.max_output_tokens,
    stream: false,
    messages: capture.input
      .filter((item) => item.type === "message" && item.role === "user")
      .slice(0, 1)
      .map((item) => ({
        role: item.role,
        content: item.content
          .filter((block) => block.type === "input_text")
          .map((block) => ({ type: "text", text: block.text })),
      })),
  };
}

function context(): Context {
  return {
    req: {
      header: (name?: string) =>
        name === undefined ? {} : name === "x-claudish-no-recovery" ? "1" : undefined,
    },
    header() {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
  } as unknown as Context;
}

const codexProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
} as RemoteProvider;

const ACCOUNT_A = "account-a";
const ACCOUNT_B = "account-b";

/** An artifact as `CodexOAuthHalf.getRequestAuth` mints it: no request in hand. */
const minted = (account: string): RequestAuth => ({
  arm: "oauth",
  headers: buildOAuthHeaders(`TOKEN_${account}`, account),
  endpoint: `https://${account}.invalid/codex/responses`,
});

/** A sign seam that hands the artifacts the test chose, in order. */
function codexTransport(artifacts: RequestAuth[]): OpenAICodexTransport {
  const t = new OpenAICodexTransport(codexProvider, capture.model, "sk-test");
  let next = 0;
  t.signRequest = async () => {
    const artifact = artifacts[next];
    next++;
    if (!artifact) throw new Error(`unexpected extra sign (${artifacts.length} minted)`);
    return artifact;
  };
  return t;
}

function handler(t: OpenAICodexTransport) {
  return new ComposedHandler(t, `cx@${capture.model}`, capture.model, 0, {
    codeMode: "off",
    adapter: new CodexAPIFormat(capture.model),
  });
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  resetCodexUsageWatchForTests();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  clearSignedArm("openai-codex");
});

/** Upstream answers: one SSE fixture per send, each with its own headers. */
function upstream(answers: Array<{ fixture: string; headers?: Record<string, string> }>) {
  const queue = [...answers];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    void init;
    const next = queue.shift();
    if (!next) throw new Error("unexpected additional outgoing request");
    const body = readFileSync(
      new URL(`../test-fixtures/sse-responses/${next.fixture}`, import.meta.url),
      "utf8"
    );
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", ...(next.headers ?? {}) },
    });
  }) as typeof fetch;
}

describe("#1667 — the primary attempt's answer is read", () => {
  test("a served `cx@` request lands its usage headers on the watcher", async () => {
    upstream([{ fixture: "codex-zero-delta-multicall.sse", headers: EXHAUSTED }]);
    const h = handler(codexTransport([minted(ACCOUNT_A)]));
    try {
      const response = await h.handle(context(), request());
      expect(response.status).toBe(200);
      expect((await response.text()).length).toBeGreaterThan(0);
      expect(codexUsageAccountKeysForTests()).toEqual([codexUsageAccountDigest(minted(ACCOUNT_A))]);
      expect(codexUsageHealth().accounts[0]).toMatchObject({
        slot: 1,
        weeklyUsedPercent: 100,
        weeklyResetAt: 1797047700,
        creditsBalance: 16806,
        exhausted: true,
      });
    } finally {
      await h.shutdown();
    }
  });

  test("a bare response without usage headers records nothing", async () => {
    upstream([{ fixture: "codex-zero-delta-multicall.sse" }]);
    const h = handler(codexTransport([minted(ACCOUNT_A)]));
    try {
      const response = await h.handle(context(), request());
      expect(response.status).toBe(200);
      expect(codexUsageHealth()).toEqual({ accounts: [] });
    } finally {
      await h.shutdown();
    }
  });
});

describe("#1667 — a Responses retry leg's answer is read", () => {
  test("leg 2 (the leg the turn issues after a degenerate leg 1) is observed", async () => {
    // Leg 1 is the degenerate `parallel` wrapper: no usage headers. Leg 2 is
    // the healthy turn the driver re-issues — the only one carrying them. If
    // the leg fetch were NOT wrapped, the state would stay empty.
    upstream([
      { fixture: "codex-parallel-degenerate-stall.sse" },
      { fixture: "codex-zero-delta-multicall.sse", headers: EXHAUSTED },
    ]);
    // The leg re-signs first (`refreshAuth`, step 1 of the issuer's contract):
    // the pool hands it the SAME account again — one request, one account.
    const h = handler(codexTransport([minted(ACCOUNT_A), minted(ACCOUNT_A)]));
    try {
      const response = await h.handle(context(), request());
      expect(response.status).toBe(200);
      expect(codexUsageAccountKeysForTests()).toEqual([codexUsageAccountDigest(minted(ACCOUNT_A))]);
      expect(codexUsageHealth().accounts[0]?.weeklyUsedPercent).toBe(100);
    } finally {
      await h.shutdown();
    }
  });
});

describe("#1667 — concurrent requests of one handler, each its own account", () => {
  test("two overlapping requests with two accounts file under their own, whichever answers first", async () => {
    upstream([
      { fixture: "codex-zero-delta-multicall.sse", headers: EXHAUSTED },
      { fixture: "codex-zero-delta-multicall.sse", headers: EXHAUSTED },
    ]);
    // The account pool's shape: each request signs with the artifact the
    // authority hands IT, in signing order — here A then B.
    const h = handler(codexTransport([minted(ACCOUNT_A), minted(ACCOUNT_B)]));
    try {
      const [first, second] = await Promise.all([
        h.handle(context(), request()),
        h.handle(context(), request()),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);

      // Two requests, TWO accounts — never one shared bucket.
      const keys = codexUsageAccountKeysForTests();
      expect(new Set(keys)).toEqual(
        new Set([
          codexUsageAccountDigest(minted(ACCOUNT_A)),
          codexUsageAccountDigest(minted(ACCOUNT_B)),
        ])
      );
      expect(codexUsageHealth().accounts).toHaveLength(2);
      for (const account of codexUsageHealth().accounts) {
        expect(account.weeklyUsedPercent).toBe(100);
      }
    } finally {
      await h.shutdown();
    }
  });
});
