/**
 * NativeAnthropicCredentialProvider — the `native-anthropic` name the native
 * Claude Code pass-through signs its fallback credential with.
 *
 * Upstream v15.4.0 (aab01127e) deleted the standalone provider and registered
 * the read-at-use `anthropic` ApiKeyCredentialProvider under `native-anthropic`
 * as an alias: one resolver (env → config → Keychain → 1Password, read at use,
 * never written into `process.env`), and ANTHROPIC_AUTH_TOKEN is not read at
 * all. This wrapper keeps that intent — readiness, `resolveForUse`,
 * `describeOrigin`, `replaceKey`, `sourcesOutranking`, `invalidate` and
 * `keyEnvVars` are the inner provider's, untouched, so a non-oat
 * ANTHROPIC_AUTH_TOKEN is still never counted as an API key and a vault key
 * still never enters `process.env`.
 *
 * What the fork's #641 step 4 needs on top is the SHAPE of an OAuth login
 * (`sk-ant-oat*`): api.anthropic.com authenticates it as
 * `authorization: Bearer`, never `x-api-key` (which answers 401). Two cases:
 *  - an oat-shaped key the read-at-use provider resolved (an ANTHROPIC_API_KEY
 *    holding an oat token) leaves as `authorization: Bearer`, so the advisor's
 *    x-api-key read sees no API key (#641 step 4 pin,
 *    native-handler-advisor.test.ts);
 *  - an oat-shaped ANTHROPIC_AUTH_TOKEN — Claude Code's login bearer in the
 *    environment, the fallback a keyless native request used in v14 — is
 *    accepted AT SIGN TIME as `authorization: Bearer`, never as `x-api-key`
 *    (the #641 step 4 route pins: serving lane and count_tokens).
 *
 * Readiness is deliberately the inner provider's alone: ANTHROPIC_AUTH_TOKEN is
 * never an API key and never makes `native-anthropic` count as ready
 * (upstream pin, credentials.behaviour.test.ts; routing-rules.ts). The oat
 * login is a sign-time fallback only.
 */

import { realValueFor } from "../../env-placeholder.js";
import { keySourcesSearched } from "./key-sources.js";
import type {
  CredentialArm,
  CredentialProvider,
  KeyOrigin,
  KeySource,
  OutrankingSource,
  ReadinessResult,
  RequestAuth,
  RequestAuthContext,
  UseResolution,
} from "./types.js";

/** Main's swap predicate, verbatim: an OAuth login token class. */
const OAUTH_LOGIN_PREFIX = "sk-ant-oat";

/** The token the inner provider resolved: `x-api-key`, or a Bearer's token. */
function credentialOf(headers: Record<string, string>): string | undefined {
  const apiKey = headers["x-api-key"];
  if (apiKey) return apiKey;
  const bearer = headers.authorization ?? headers.Authorization;
  if (bearer?.startsWith("Bearer ")) return bearer.slice(7);
  return undefined;
}

/** The inner headers without their credential headers (either letter case). */
function withoutCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name === "x-api-key" || name.toLowerCase() === "authorization") continue;
    kept[name] = value;
  }
  return kept;
}

/** The inner answer with its credential written as `authorization: Bearer`. */
function withBearer(auth: RequestAuth, token: string, arm?: CredentialArm): RequestAuth {
  return {
    ...auth,
    ...(arm ? { arm } : {}),
    headers: { ...withoutCredentialHeaders(auth.headers), authorization: `Bearer ${token}` },
  };
}

/**
 * This process's ANTHROPIC_AUTH_TOKEN when it is an OAuth login (`sk-ant-oat*`).
 * `realValueFor` drops unexpanded `${VAR}` placeholders and claudish's own
 * placeholder pair, which a nested session inherits.
 */
function oatLoginToken(env: Record<string, string | undefined>): string | undefined {
  const token = realValueFor("ANTHROPIC_AUTH_TOKEN", env.ANTHROPIC_AUTH_TOKEN);
  return token?.startsWith(OAUTH_LOGIN_PREFIX) ? token : undefined;
}

export class NativeAnthropicCredentialProvider implements CredentialProvider {
  readonly catalogName = "native-anthropic";

  constructor(
    private readonly inner: CredentialProvider,
    private readonly env: Record<string, string | undefined> = process.env
  ) {}

  async isAvailable(opts?: { allowOpPrompt?: boolean }): Promise<boolean> {
    return this.inner.isAvailable(opts);
  }

  async describeReadiness(opts?: { allowOpPrompt?: boolean }): Promise<ReadinessResult> {
    if (this.inner.describeReadiness) return this.inner.describeReadiness(opts);
    return { readiness: (await this.inner.isAvailable(opts)) ? "present" : "absent" };
  }

  async resolveForUse(opts?: { allowOpPrompt?: boolean }): Promise<UseResolution> {
    if (this.inner.resolveForUse) return this.inner.resolveForUse(opts);
    return { state: "absent", searched: keySourcesSearched() };
  }

  describeOrigin(): KeyOrigin | undefined {
    return this.inner.describeOrigin?.();
  }

  async accountIdentity(opts?: { allowOpPrompt?: boolean }): Promise<string | undefined> {
    return this.inner.accountIdentity?.(opts);
  }

  invalidate(): void {
    this.inner.invalidate?.();
  }

  keyEnvVars(): string[] {
    return this.inner.keyEnvVars?.() ?? [];
  }

  replaceKey(key: string, source: KeySource): void {
    this.inner.replaceKey?.(key, source);
  }

  sourcesOutranking(key: string, savedTo: KeySource): OutrankingSource[] {
    return this.inner.sourcesOutranking?.(key, savedTo) ?? [];
  }

  async getRequestAuth(ctx: RequestAuthContext): Promise<RequestAuth> {
    const auth = await this.inner.getRequestAuth(ctx);
    const key = credentialOf(auth.headers);
    if (key) {
      // Shape predicate on the resolved key: an oat token is a login bearer.
      if (key.startsWith(OAUTH_LOGIN_PREFIX)) return withBearer(auth, key);
      return auth;
    }
    const login = oatLoginToken(this.env);
    // The login came from ANTHROPIC_AUTH_TOKEN — the OAuth arm, not an API key.
    if (login) return withBearer(auth, login, "oauth");
    // The inner x-api-key branch emits its header unconditionally, even with an
    // empty key; the native fallback contract is "no credential header at all"
    // when nothing resolved (v14 returned `{ headers: {} }`).
    const hasEmptyCredentialHeader = Object.entries(auth.headers).some(
      ([name, value]) => !value && (name === "x-api-key" || name.toLowerCase() === "authorization")
    );
    if (hasEmptyCredentialHeader)
      return { ...auth, headers: withoutCredentialHeaders(auth.headers) };
    return auth;
  }
}
