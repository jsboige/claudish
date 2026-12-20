import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { buildOAuthHeaders } from "../auth/credentials/codex-credential.js";
import type { CredentialArm, RequestAuth } from "../auth/credentials/types.js";
import { codexSessionId } from "../providers/transport/codex-session-affinity.js";
import { OpenAICodexTransport } from "../providers/transport/openai-codex.js";
import type { AuthBinding, ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";
import { type LegAuthBinding, isSameCredentialSilo } from "./shared/responses-leg-issuer.js";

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
// Derived structural inbound messages from the real outbound request's input_text blocks.
// This is not a new protocol capture; source: test-fixtures/code-mode/claude-code-request-body.json.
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
function binding(
  account: string,
  token: string,
  endpoint: string,
  arm: CredentialArm | undefined = "oauth"
): AuthBinding {
  return {
    auth: {
      arm,
      endpoint,
      headers: { Authorization: `Bearer ${token}`, "chatgpt-account-id": account },
    },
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
function transport(initial: AuthBinding, refreshed: () => Promise<AuthBinding>): ProviderTransport {
  return {
    name: "openai-codex",
    displayName: "OpenAI Codex",
    streamFormat: "openai-responses-sse",
    refreshAuth: async () => initial,
    forceRefreshAuth: refreshed,
    getEndpoint: (_model, bound) => bound?.auth?.endpoint ?? "https://unbound.invalid/responses",
    getHeaders: async (_request, bound) => bound?.auth?.headers ?? {},
  } as ProviderTransport;
}
function handler(t: ProviderTransport) {
  return new ComposedHandler(t, `cx@${capture.model}`, capture.model, 0, {
    codeMode: "off",
    adapter: new CodexAPIFormat(capture.model),
  });
}
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function upstream(statuses: number[]) {
  const sent: Array<{ endpoint: string; authorization: string | null; account: string | null }> =
    [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      endpoint: String(url),
      authorization: headers.get("authorization"),
      account: headers.get("chatgpt-account-id"),
    });
    const status = statuses.shift();
    if (status === undefined) throw new Error("unexpected additional outgoing request");
    // Status-only upstream failures: no hand-crafted Responses/SSE body.
    return new Response(null, { status });
  }) as typeof fetch;
  return sent;
}

describe("T5 primary-request OAuth 401 behavior", () => {
  test("REQ-2 TEST-4 recomputes endpoint and headers from a same-account refresh", async () => {
    const a = binding("account-a", "TOKEN_OLD", "https://old.invalid/codex/responses");
    const fresh = binding("account-a", "TOKEN_NEW", "https://new.invalid/codex/responses");
    const sent = upstream([401, 503]);
    const h = handler(transport(a, async () => fresh));
    try {
      const response = await h.handle(context(), request());

      expect(response.status).toBe(503);
      expect(sent).toEqual([
        { endpoint: a.auth!.endpoint!, authorization: "Bearer TOKEN_OLD", account: "account-a" },
        {
          endpoint: fresh.auth!.endpoint!,
          authorization: "Bearer TOKEN_NEW",
          account: "account-a",
        },
      ]);
    } finally {
      await h.shutdown();
    }
  });

  test("REQ-5 REQ-6 TEST-5 answers transient 503 not resent when refresh changes account", async () => {
    const a = binding("account-a", "TOKEN_A", "https://a.invalid/codex/responses");
    const b = binding("account-b", "TOKEN_B", "https://b.invalid/codex/responses");
    const sent = upstream([401]);
    const h = handler(transport(a, async () => b));
    const logs: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      logs.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const response = await h.handle(context(), request());
      const body = await response.text();

      // implementation-log.md § v14 merge fixes / M6: this is not a rejected credential.
      expect(response.status).toBe(503);
      expect(response.headers.get("x-claudish-auth-verdict")).toBe("transient");
      expect(JSON.parse(body).error).toMatchObject({ type: "overloaded_error" });
      expect(JSON.parse(body).error.upstream_status).toBeUndefined();
      expect(body).not.toMatch(/rejected|login|credential/i);
      expect(body).toContain("Codex sign-in changed during the request; it was not resent");
      expect(sent).toEqual([
        { endpoint: a.auth!.endpoint!, authorization: "Bearer TOKEN_A", account: "account-a" },
      ]);
      // R2-6 specifies this stderr summary; the separate `Not resent:` line
      // is a debug-log seam, not a promise about stderr's formatting.
      expect(logs.join("\n")).toContain(
        "the sign-in changed to another account during the request, so it was not resent."
      );
      expect(logs.join("\n")).not.toContain("HTTP 401 after auth retry");
    } finally {
      stderr.mockRestore();
      await h.shutdown();
    }
  });

  test.each(["api-key", undefined] as const)(
    "REQ-3 TEST-6 a request with arm %s never attempts forced OAuth refresh",
    async (arm) => {
      // Explicitly assign arm so undefined does not take binding()'s OAuth default.
      const initial = binding("account-a", "API_KEY", "https://key.invalid/v1/responses");
      initial.auth!.arm = arm;
      const sent = upstream([401]);
      const h = handler(
        transport(initial, async () =>
          binding("account-b", "OAUTH_TOKEN", "https://b.invalid/codex/responses")
        )
      );
      try {
        const response = await h.handle(context(), request());

        // The ordinary terminal-auth path is remapped to 400 by the supplied
        // project invariant; retain the actual 401 in the error envelope.
        const body = (await response.json()) as {
          error: { upstream_status: number; message: string };
        };
        expect(response.status).toBe(400);
        expect(body.error.upstream_status).toBe(401);
        expect(sent).toHaveLength(1);
        expect(body.error.message).not.toContain("sign-in changed");
      } finally {
        await h.shutdown();
      }
    }
  );

  test("REQ-7 TEST-7 classifies a refresh connection fault instead of inventing a 401", async () => {
    const sent = upstream([401]);
    // Structural error input from Bun's documented connection vocabulary; never a real socket.
    const error = Object.assign(
      new TypeError("Unable to connect. Is the computer able to access the url?"),
      { code: "ConnectionRefused" }
    );
    const h = handler(
      transport(binding("account-a", "TOKEN_A", "https://a.invalid/codex/responses"), async () => {
        throw error;
      })
    );
    try {
      const response = await h.handle(context(), request());
      const body = (await response.json()) as { error: { type: string } };

      expect(response.status).not.toBe(401);
      expect(response.status).toBe(400);
      expect(body.error.type).toBe("connection_error");
      expect(sent).toHaveLength(1);
    } finally {
      await h.shutdown();
    }
  });
});

/**
 * #886 through the REAL Codex transport. The handler hands the transport the
 * request's ORIGINAL inbound body (`fetchHeaders`) and its normalized form
 * (`transformPayload`), and the transport derives the affinity id from exactly
 * those. A unit test on the transport cannot see that hand-off: if either call
 * site stopped passing the request, the transport would answer "session-less" —
 * correctly, by its own contract — and the lane would silently lose its cache
 * affinity.
 *
 * Hermetic: `refreshAuth` is replaced on the instance and `forceRefreshAuth`
 * runs on an injected refresher, so neither the credential authority nor the
 * Codex OAuth singleton (the real ~/.claudish/codex-oauth.json) is reached.
 * The artifacts are minted by the REAL header builder, without a request — the
 * production shape: no affinity of their own.
 */
describe("T-affinity #886 — session affinity through the real Codex transport", () => {
  const ENV = "CLAUDISH_CODEX_SESSION_AFFINITY";
  const saved = process.env[ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  type Sent = {
    authorization: string | null;
    sessionId: string | null;
    threadId: string | null;
    xSessionId: string | null;
    promptCacheKey: string | undefined;
  };

  function upstreamAffinity(statuses: number[]): Sent[] {
    const sent: Sent[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      // The retry leg may re-serialize its body (#924); read it as sent.
      const raw = typeof init?.body === "string" ? init.body : String(init?.body);
      const body = raw ? (JSON.parse(raw) as { prompt_cache_key?: string }) : {};
      sent.push({
        authorization: headers.get("authorization"),
        sessionId: headers.get("session-id"),
        threadId: headers.get("thread-id"),
        xSessionId: headers.get("x-session-id"),
        promptCacheKey: body.prompt_cache_key,
      });
      const status = statuses.shift();
      if (status === undefined) throw new Error("unexpected additional outgoing request");
      // Status-only upstream failures: no hand-crafted Responses/SSE body.
      return new Response(null, { status });
    }) as typeof fetch;
    return sent;
  }

  const codexProvider = {
    name: "openai-codex",
    baseUrl: "https://api.openai.com",
    apiPath: "/v1/responses",
    apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
    prefixes: ["cx@"],
  } as RemoteProvider;

  function codexTransport(
    initial: RequestAuth,
    minted: () => Promise<RequestAuth | null>
  ): ProviderTransport {
    const t = new OpenAICodexTransport(codexProvider, capture.model, "sk-test");
    // Hermetic: the refreshed transport signs through `signRequest` (v15.4.0
    // API), and its `forceRefreshAuth` funnels the 401 re-sign through the same
    // method with `forceRefresh: true`. Overriding it on the instance keeps
    // both the credential authority and the Codex OAuth singleton
    // (~/.claudish/codex-oauth.json) out of the test.
    t.signRequest = async (ctx = {}) => {
      if (ctx.forceRefresh) {
        const fresh = await minted();
        if (!fresh) throw new Error("no OAuth artifact minted");
        return fresh;
      }
      return initial;
    };
    return t;
  }

  /** An artifact as `CodexOAuthHalf.getRequestAuth` mints it: no request in hand. */
  const minted = (token: string): RequestAuth => ({
    arm: "oauth",
    headers: buildOAuthHeaders(token, "account-a"),
    endpoint: "https://a.invalid/codex/responses",
  });

  function sessionRequest(sessionId: string) {
    return {
      ...request(),
      metadata: {
        user_id: JSON.stringify({ device_id: "dev-1", account_uuid: "", session_id: sessionId }),
      },
    };
  }

  test("reaches the wire on the primary attempt AND the 401 retry, re-derived from the request", async () => {
    delete process.env[ENV];
    const initial = minted("TOKEN_A");
    const fresh = minted("TOKEN_NEW");
    const sent = upstreamAffinity([401, 503]);
    const h = handler(codexTransport(initial, async () => fresh));
    try {
      const response = await h.handle(context(), sessionRequest("s-e2e"));
      expect(response.status).toBe(503);

      const id = codexSessionId(sessionRequest("s-e2e"))!;
      expect(sent).toEqual([
        {
          authorization: "Bearer TOKEN_A",
          sessionId: id,
          threadId: id,
          xSessionId: id,
          promptCacheKey: id,
        },
        {
          authorization: "Bearer TOKEN_NEW",
          sessionId: id,
          threadId: id,
          xSessionId: id,
          promptCacheKey: id,
        },
      ]);
      // The id is the REQUEST's, not the artifacts': neither mint carried one.
      expect(initial.headers["session-id"]).toBeUndefined();
      expect(fresh.headers["session-id"]).toBeUndefined();
      expect(initial.headers["x-session-id"]).not.toBe(id);
      expect(fresh.headers["x-session-id"]).not.toBe(id);
    } finally {
      await h.shutdown();
    }
  });

  test("a Responses retry leg retains the request affinity on headers and body", async () => {
    delete process.env[ENV];
    const sent: Sent[] = [];
    // Leg 1 ends in a degenerate `parallel` wrapper, so the turn retries once
    // (`ResponsesTurn.issueRetry` through `createLegIssuer`); leg 2 is a healthy turn.
    const fixtures = ["codex-parallel-degenerate-stall.sse", "codex-zero-delta-multicall.sse"];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { prompt_cache_key?: string };
      sent.push({
        authorization: headers.get("authorization"),
        sessionId: headers.get("session-id"),
        threadId: headers.get("thread-id"),
        xSessionId: headers.get("x-session-id"),
        promptCacheKey: body.prompt_cache_key,
      });
      const fixture = fixtures.shift();
      if (!fixture) throw new Error("unexpected additional outgoing request");
      return new Response(
        readFileSync(new URL(`../test-fixtures/sse-responses/${fixture}`, import.meta.url), "utf8")
      );
    }) as typeof fetch;
    const h = handler(codexTransport(minted("TOKEN_A"), async () => minted("TOKEN_NEW")));
    try {
      const response = await h.handle(context(), sessionRequest("s-responses-leg"));
      const result = await response.text();
      // Two sends: leg 1, then the leg the turn issued after it.
      expect(sent).toHaveLength(2);
      expect(response.status).toBe(200);
      expect(result).toContain("tool_use");
      const id = codexSessionId(sessionRequest("s-responses-leg"))!;
      for (const attempt of sent) {
        expect(attempt).toEqual({
          authorization: "Bearer TOKEN_A",
          sessionId: id,
          threadId: id,
          xSessionId: id,
          promptCacheKey: id,
        });
      }
    } finally {
      await h.shutdown();
    }
  });

  test("reaches the wire again on the parameter-rejection retry: same binding, same id", async () => {
    delete process.env[ENV];
    const sent = upstreamAffinity([400, 503]);
    const h = handler(codexTransport(minted("TOKEN_A"), async () => minted("TOKEN_NEW")));
    // The recovery itself is not under test: any rejection the adapter
    // recognises makes the handler re-send once through the same header path.
    type Recovering = {
      recoverFromRejection(payload: unknown, errorText: string): { payload: unknown; note: string };
    };
    const wired = h as unknown as { getAdapter(): Recovering; modelAdapter?: Recovering };
    const adapter = wired.getAdapter();
    adapter.recoverFromRejection = (payload: unknown) => ({
      payload,
      note: "remove rejected parameter",
    });
    wired.modelAdapter = adapter;
    try {
      await h.handle(context(), sessionRequest("s-param"));

      const id = codexSessionId(sessionRequest("s-param"))!;
      expect(sent).toHaveLength(2);
      for (const attempt of sent) {
        expect(attempt).toEqual({
          authorization: "Bearer TOKEN_A",
          sessionId: id,
          threadId: id,
          xSessionId: id,
          promptCacheKey: id,
        });
      }
    } finally {
      await h.shutdown();
    }
  });

  test.each([
    ["no user_id", () => request()],
    ["a raw-string user_id", () => ({ ...request(), metadata: { user_id: "hermes" } })],
  ])(
    "a session-less request (%s) keeps the pre-affinity wire on both attempts",
    async (_name, build) => {
      delete process.env[ENV];
      const sent = upstreamAffinity([401, 503]);
      const h = handler(codexTransport(minted("TOKEN_A"), async () => minted("TOKEN_NEW")));
      try {
        const response = await h.handle(context(), build());
        expect(response.status).toBe(503);
        expect(sent).toHaveLength(2);
        for (const attempt of sent) {
          expect(attempt.sessionId).toBeNull();
          expect(attempt.threadId).toBeNull();
          expect(attempt.promptCacheKey).toBeUndefined();
          expect(attempt.xSessionId).toMatch(/^claudish-/);
        }
        expect(sent[0].xSessionId).not.toBe(sent[1].xSessionId);
      } finally {
        await h.shutdown();
      }
    }
  );
});

describe("T5 public credential-silo predicate", () => {
  const oauth = (accountKey: string): LegAuthBinding => ({ auth: { arm: "oauth" }, accountKey });
  test.each([
    ["same OAuth account", oauth("account-a"), oauth("account-a"), true],
    ["different OAuth account", oauth("account-a"), oauth("account-b"), false],
    ["OAuth to api-key", oauth("account-a"), { auth: { arm: "api-key" } }, false],
    ["api-key to OAuth", { auth: { arm: "api-key" } }, oauth("account-a"), false],
    ["same api-key arm", { auth: { arm: "api-key" } }, { auth: { arm: "api-key" } }, true],
  ] as const)("REQ-5 TEST-8 %s returns %s", (_name, a, b, same) => {
    expect(isSameCredentialSilo(a, b)).toBe(same);
  });
});
