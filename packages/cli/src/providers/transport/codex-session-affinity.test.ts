/**
 * #886 — Codex session affinity: one stable id per Claude Code session, sent
 * as the `session-id` / `thread-id` headers and as `prompt_cache_key`.
 *
 * Main's pins, re-based on v14's credential authority: the OAuth headers are
 * minted by `CodexOAuthHalf.getRequestAuth` BEFORE any request is in hand and
 * reach the transport as the request's `AuthBinding`, so the transport derives
 * the conversation headers per call, from the request it is handed. The two
 * pins main takes from its `tryOAuthHeaders` stub are read here off the wire.
 *
 * Hermetic: nothing here calls `refreshAuth()` — the one route to the REAL
 * ~/.claudish/codex-oauth.json, which it may refresh. The header builder is
 * tested directly, and the transport is handed an artifact built the way the
 * credential builds it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { buildOAuthHeaders } from "../../auth/credentials/codex-credential.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { codexSessionAffinityEnabled, codexSessionId } from "./codex-session-affinity.js";
import { OpenAICodexTransport } from "./openai-codex.js";
import type { AuthBinding } from "./types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function req(sessionId: string) {
  return {
    metadata: {
      user_id: JSON.stringify({ device_id: "dev-1", account_uuid: "", session_id: sessionId }),
    },
  };
}

const provider: RemoteProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
} as RemoteProvider;

/**
 * The OAuth binding of a request: the artifact `CodexOAuthHalf.getRequestAuth`
 * mints, through the real header builder. It is minted WITHOUT a request —
 * that is the production shape — so it carries no affinity of its own.
 */
function oauthBinding(): AuthBinding {
  return {
    auth: {
      arm: "oauth",
      headers: buildOAuthHeaders("tok", "acct"),
      endpoint: "https://chatgpt.com/backend-api/codex/responses",
      transformPayload: (p) => ({
        ...p,
        store: false,
        include: ["reasoning.encrypted_content"],
      }),
    },
  };
}

const ENV = "CLAUDISH_CODEX_SESSION_AFFINITY";
const saved = process.env[ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[ENV];
  else process.env[ENV] = saved;
});

describe("codexSessionId", () => {
  test("is stable for one session, UUID-shaped, and never the raw id", () => {
    const sid = "019c7f9e-1111-7000-8000-111111111111";
    const a = codexSessionId(req(sid));
    expect(codexSessionId(req(sid))).toBe(a);
    expect(a).toMatch(UUID);
    expect(a!).not.toBe(sid);
    expect(a!.includes("1111-7000")).toBe(false);
  });

  test("isolates two sessions", () => {
    expect(codexSessionId(req("s-aaa"))).not.toBe(codexSessionId(req("s-bbb")));
  });

  test("reads the object shape; a RAW-STRING user_id carries no affinity (6662979923)", () => {
    const fromObject = codexSessionId({ metadata: { user_id: { session_id: "s-obj" } } });
    expect(fromObject).toBe(codexSessionId(req("s-obj")));
    // The OpenAI ingress maps its `user` field to a raw-string user_id: an
    // end-user handle, not a conversation — affinity would put every
    // conversation of that user in ONE backend drawer (#66 point 3).
    const raw = { metadata: { user_id: "user_abc_account__session_xyz" } };
    expect(codexSessionId(raw)).toBeNull();
  });

  test("without a real session id there is NO affinity — null, never a process drawer", () => {
    expect(codexSessionId(undefined)).toBeNull();
    expect(codexSessionId({})).toBeNull();
    expect(codexSessionId({ metadata: {} })).toBeNull();
  });
});

describe("codexSessionAffinityEnabled — kill switch", () => {
  test('unset and empty (compose injects "") mean ON', () => {
    expect(codexSessionAffinityEnabled({})).toBe(true);
    expect(codexSessionAffinityEnabled({ [ENV]: "" })).toBe(true);
    expect(codexSessionAffinityEnabled({ [ENV]: "1" })).toBe(true);
  });

  test("0 / false / off (any case, padded) mean OFF", () => {
    for (const v of ["0", "false", "off", " OFF ", "False"]) {
      expect(codexSessionAffinityEnabled({ [ENV]: v })).toBe(false);
    }
  });
});

describe("buildOAuthHeaders", () => {
  test("with an affinity id: session-id, thread-id and the x- pair all carry it", () => {
    const h = buildOAuthHeaders("tok", "acct", "11111111-2222-4333-8444-555555555555");
    expect(h["session-id"]).toBe("11111111-2222-4333-8444-555555555555");
    expect(h["thread-id"]).toBe(h["session-id"]);
    expect(h["x-session-id"]).toBe(h["session-id"]);
    expect(h["x-conversation-id"]).toBe(h["session-id"]);
    expect(h.originator).toBe("codex_cli_rs");
    expect(h["chatgpt-account-id"]).toBe("acct");
  });

  test("without one: the pre-#886 wire — fresh x- id per call, no session-id header", () => {
    const a = buildOAuthHeaders("tok", "acct");
    const b = buildOAuthHeaders("tok", "acct");
    expect(a["session-id"]).toBeUndefined();
    expect(a["thread-id"]).toBeUndefined();
    expect(a["x-session-id"].startsWith("claudish-")).toBe(true);
    expect(a["x-session-id"]).not.toBe(b["x-session-id"]);
  });

  test("#66 on the credential: two mints never share a conversation id, and a null id is none", () => {
    // v14 minted the CONSTANT "claudish-session" here, for every session on the
    // account. The artifact is minted per request, so two mints are two
    // requests: this pin goes red the day a shared value grows back.
    const a = buildOAuthHeaders("tok", "acct");
    const b = buildOAuthHeaders("tok", "acct");
    expect(a["x-conversation-id"]).not.toBe(b["x-conversation-id"]);
    expect(a["x-conversation-id"]).not.toBe("claudish-session");
    expect(buildOAuthHeaders("tok", "acct", null)["session-id"]).toBeUndefined();
    // No account id: no conversation headers at all, as before.
    const bare = buildOAuthHeaders("tok");
    expect(bare["x-session-id"]).toBeUndefined();
    expect(bare["session-id"]).toBeUndefined();
  });
});

describe("OpenAICodexTransport", () => {
  const transport = () => new OpenAICodexTransport(provider, "gpt-6.1-sol", "sk-test");

  test("transformPayload attaches the session's prompt_cache_key, same id as the header", async () => {
    delete process.env[ENV];
    const t = transport();
    const binding = oauthBinding();
    const r = req("s-key");
    const out = t.transformPayload({ model: "gpt-6.1-sol", input: [] }, r, binding);
    expect(out.prompt_cache_key).toBe(codexSessionId(r));
    expect(out.prompt_cache_key).toBe((await t.getHeaders(r, binding))["session-id"]);
    expect(out.store).toBe(false);
    expect(out.include).toEqual(["reasoning.encrypted_content"]);
  });

  test("an explicit key wins; no request or switch off sends none", () => {
    delete process.env[ENV];
    const t = transport();
    const binding = oauthBinding();
    expect(
      t.transformPayload({ input: [], prompt_cache_key: "caller" }, req("s"), binding)
        .prompt_cache_key
    ).toBe("caller");
    expect(t.transformPayload({ input: [] }, undefined, binding).prompt_cache_key).toBeUndefined();
    process.env[ENV] = "0";
    expect(t.transformPayload({ input: [] }, req("s"), binding).prompt_cache_key).toBeUndefined();
  });

  test("getHeaders derives the affinity id from the request it is handed", async () => {
    delete process.env[ENV];
    const t = transport();
    const binding = oauthBinding();
    const r = req("s-hdr");
    const h = await t.getHeaders(r, binding);
    expect(h["session-id"]).toBe(codexSessionId(r)!);
    expect(h["thread-id"]).toBe(h["session-id"]);
    expect(h["x-session-id"]).toBe(h["session-id"]);
    // The artifact carries no affinity of its own: no request, none derived.
    const keyless = await t.getHeaders(undefined, binding);
    expect(keyless["session-id"]).toBeUndefined();
    process.env[ENV] = "off";
    const off = await t.getHeaders(r, binding);
    expect(off["session-id"]).toBeUndefined();
    expect(off["thread-id"]).toBeUndefined();
  });

  test("keyless callers keep the pre-#886 wire: no session-id, no key, fresh x- per call", async () => {
    delete process.env[ENV];
    const t = transport();
    const binding = oauthBinding();
    // No user_id at all, and a raw-string user_id (ingress `user`): both
    // session-less. If a process-wide fallback id ever grows back inside
    // codexSessionId, THESE pins go red — session-id present and stable.
    const ha = await t.getHeaders({ model: "m", messages: [] }, binding);
    const hb = await t.getHeaders(
      { metadata: { user_id: "hermes" }, model: "m", messages: [] },
      binding
    );
    for (const h of [ha, hb]) {
      expect(h["session-id"]).toBeUndefined();
      expect(h["thread-id"]).toBeUndefined();
      expect(h["x-session-id"].startsWith("claudish-")).toBe(true);
    }
    expect(ha["x-session-id"]).not.toBe(hb["x-session-id"]);
    expect(
      t.transformPayload({ input: [] }, { metadata: { user_id: "hermes" } }, binding)
        .prompt_cache_key
    ).toBeUndefined();
  });

  test("one artifact serves two sessions without leaking: the copy is per call, the artifact untouched", async () => {
    delete process.env[ENV];
    // The artifact is minted before any request is in hand and one transport
    // serves overlapping conversations: a conversation header written onto the
    // artifact itself would ride the next request too.
    const t = transport();
    const binding = oauthBinding();
    const minted = { ...binding.auth!.headers };
    const a = await t.getHeaders(req("s-one"), binding);
    const b = await t.getHeaders(req("s-two"), binding);
    expect(a["session-id"]).toBe(codexSessionId(req("s-one"))!);
    expect(b["session-id"]).toBe(codexSessionId(req("s-two"))!);
    expect(a["session-id"]).not.toBe(b["session-id"]);
    expect(binding.auth!.headers).toEqual(minted);
    // The signing headers are the artifact's, as before.
    expect(a.Authorization).toBe(minted.Authorization);
    expect(a["chatgpt-account-id"]).toBe(minted["chatgpt-account-id"]);
  });

  test("an api-key artifact stays the plain OpenAI wire: no conversation headers derived", async () => {
    delete process.env[ENV];
    // Only the OAuth arm carries the conversation headers. The api-key half
    // returns `{headers:{Authorization}}` (or `{headers:{}}` with no key) and
    // must not gain a session id it never had.
    const t = transport();
    const keyed = await t.getHeaders(req("s"), {
      auth: { arm: "api-key", headers: { Authorization: "Bearer sk-other" } },
    });
    expect(keyed).toEqual({ Authorization: "Bearer sk-other" });
    const noKey = await t.getHeaders(req("s"), { auth: { arm: "api-key", headers: {} } });
    expect(noKey).toEqual({});
  });

  test("mutant — a reintroduced shared affinity id is the ONE shape the pins above go red on", () => {
    // Simulates PROCESS_FALLBACK_ID growing back: every keyless caller handed
    // the same id lands in one backend drawer. The keyless pins above fail on
    // exactly this (stable session-id across calls) — the pin is not tautological.
    const SHARED = "11111111-2222-4333-8444-555555555555";
    const a = buildOAuthHeaders("tok", "acct", SHARED);
    const b = buildOAuthHeaders("tok", "acct", SHARED);
    expect(a["session-id"]).toBe(SHARED);
    expect(b["session-id"]).toBe(a["session-id"]);
    expect(b["thread-id"]).toBe(a["thread-id"]);
  });
});
