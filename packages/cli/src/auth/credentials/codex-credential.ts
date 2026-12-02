/**
 * OpenAI Codex credential — OAuth (ChatGPT Plus/Pro) with API-key fallback.
 *
 * `makeCodexCredential()` returns a CompositeCredentialProvider whose primary is
 * the OAuth half ({@link CodexOAuthHalf}) and whose fallback is an API-key
 * provider keyed on OPENAI_CODEX_API_KEY. The fallback has NO aliases — it must
 * NOT accept the generic OPENAI_API_KEY (that key is for the regular OpenAI
 * provider, not the Codex Responses endpoint).
 */

import { randomUUID } from "node:crypto";
import { CodexOAuth } from "../codex-oauth.js";
import { ApiKeyCredentialProvider } from "./api-key-credential.js";
import { CompositeCredentialProvider } from "./composite-credential.js";
import type { CredentialProvider, RequestAuth, RequestAuthContext } from "./types.js";

/** ChatGPT Codex backend endpoint (OAuth tokens only work here, not api.openai.com). */
const CODEX_RESPONSES_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

/**
 * The conversation headers of ONE request on the OAuth arm (#66, #886).
 *
 * `affinityId` is the per-session id the transport derives
 * (`codexSessionId`, providers/transport/codex-session-affinity.ts): `session-id`
 * and `thread-id` are the names Codex itself sends, and the ones the ChatGPT
 * backend derives cache affinity from; the `x-` pair carries the same value.
 *
 * Without one the wire is the pre-affinity one (#66): a FRESH `x-` id per call
 * and no `session-id`. Never a value two requests could share — the constant
 * this replaces put every session on the account in one backend drawer.
 */
export function codexConversationHeaders(affinityId?: string | null): Record<string, string> {
  if (affinityId) {
    return {
      "session-id": affinityId,
      "thread-id": affinityId,
      "x-conversation-id": affinityId,
      "x-session-id": affinityId,
    };
  }
  const convId = `claudish-${randomUUID()}`;
  return { "x-conversation-id": convId, "x-session-id": convId };
}

/**
 * Build the Codex OAuth headers (moved from providers/transport/openai-codex.ts).
 *
 * `affinityId` is optional because the credential mints an artifact before any
 * request is in hand: `OpenAICodexTransport.getHeaders` re-derives the
 * conversation headers per request from the request it is handed.
 */
export function buildOAuthHeaders(
  token: string,
  accountId?: string,
  affinityId?: string | null
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    accept: "text/event-stream",
  };
  if (accountId) {
    headers["chatgpt-account-id"] = accountId;
    Object.assign(headers, codexConversationHeaders(affinityId));
  }
  return headers;
}

/**
 * The OAuth half of the Codex composite credential.
 */
export class CodexOAuthHalf implements CredentialProvider {
  readonly catalogName = "openai-codex";
  private oauth = CodexOAuth.getInstance();

  async isAvailable(): Promise<boolean> {
    return this.oauth.hasCredentials();
  }

  async getRequestAuth(_ctx: RequestAuthContext): Promise<RequestAuth> {
    const token = await this.oauth.getAccessToken();
    const accountId = this.oauth.getAccountId();
    return {
      // The ONLY place an `openai-codex` artifact is stamped "oauth". The
      // transport turns that into the SUB billing label; nothing else may.
      arm: "oauth",
      headers: buildOAuthHeaders(token, accountId),
      endpoint: CODEX_RESPONSES_ENDPOINT,
      transformPayload: (p: any) => ({
        ...p,
        store: false,
        include: ["reasoning.encrypted_content"],
      }),
    };
  }

  async login(): Promise<void> {
    await this.oauth.login();
  }

  async logout(): Promise<void> {
    await this.oauth.logout();
  }
}

/**
 * Build the full Codex credential: OAuth primary + OPENAI_CODEX_API_KEY fallback.
 */
export function makeCodexCredential(): CompositeCredentialProvider {
  return new CompositeCredentialProvider(
    "openai-codex",
    new CodexOAuthHalf(),
    new ApiKeyCredentialProvider({
      catalogName: "openai-codex",
      envVar: "OPENAI_CODEX_API_KEY",
    })
  );
}
