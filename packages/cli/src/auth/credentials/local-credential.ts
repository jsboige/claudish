/**
 * LocalCredentialProvider — credential authority for a built-in local provider
 * (ollama, lmstudio, vllm, mlx).
 *
 * Availability means the user enabled the provider in ~/.claudish/config.json
 * (isLocalProviderEnabled). Local providers usually carry NO outgoing auth, but
 * some local gateways require a bearer token (<NAME>_API_KEY) — when present it
 * is resolved through the authority (env → config → op://) and returned as a
 * Bearer header, so even the local-token path goes through the single layer.
 */

import { getApiKey, isLocalProviderEnabled } from "../../profile-config.js";
import { hasOpSources, resolveOpKeyForEnvVars } from "./op-source.js";
import type { CredentialProvider, RequestAuth, RequestAuthContext } from "./types.js";

/** Map a local provider's catalog name to its bearer-token env var. */
const LOCAL_KEY_ENV: Record<string, string> = {
  ollama: "OLLAMA_API_KEY",
  lmstudio: "LMSTUDIO_API_KEY",
  vllm: "VLLM_API_KEY",
  mlx: "MLX_API_KEY",
};

export class LocalCredentialProvider implements CredentialProvider {
  readonly catalogName: string;
  private cachedKey: string | undefined;

  constructor(catalogName: string) {
    this.catalogName = catalogName;
  }

  async isAvailable(): Promise<boolean> {
    return isLocalProviderEnabled(this.catalogName);
  }

  invalidate(): void {
    this.cachedKey = undefined;
  }

  /** Resolve this provider's optional bearer token: env → config → op://.
   *
   *  A memoized absence covers the vault only (#2135): the environment and the
   *  config are read again before it is answered, so a token that arrives there
   *  later signs instead of being shadowed for the rest of the process. A found
   *  token stays in the memo until `invalidate()`. */
  private async resolveKey(): Promise<string> {
    if (this.cachedKey) return this.cachedKey;
    const envVar = LOCAL_KEY_ENV[this.catalogName];
    if (!envVar) return "";
    const local = process.env[envVar] || getApiKey(envVar);
    if (local) {
      this.cachedKey = local;
      return local;
    }
    // The local steps were read just above and held nothing, so a memoized
    // absence is complete as it stands: the vault answered empty once.
    if (this.cachedKey === "") return "";
    if (hasOpSources()) {
      const resolved = await resolveOpKeyForEnvVars(new Set([envVar]), { onAuthFailure: "skip" });
      const v = resolved[envVar];
      if (v) {
        process.env[envVar] = v; // write-through mirror
        this.cachedKey = v;
        return v;
      }
    }
    this.cachedKey = "";
    return "";
  }

  async getRequestAuth(_ctx: RequestAuthContext): Promise<RequestAuth> {
    const key = await this.resolveKey();
    return key ? { headers: { Authorization: `Bearer ${key}` } } : { headers: {} };
  }
}
