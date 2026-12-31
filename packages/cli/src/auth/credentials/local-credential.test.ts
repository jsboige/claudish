import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigFileOverride, setConfigFileOverride } from "../../config-override.js";
import { LocalCredentialProvider } from "./local-credential.js";
import { __resetSniffForTests } from "./op-source.js";

// #2135, second site — `LocalCredentialProvider` carries the same memo as
// `ApiKeyCredentialProvider`: an optional bearer token resolved once, an
// absence included (`""`). Answering that memo before the environment and the
// config are read again let a token that arrived later be shadowed for the rest
// of the process. The contract is the one `api-key-credential.test.ts` pins: a
// memoized absence covers the vault only, a found token stays until
// `invalidate()`.

/** A built-in local provider and the variable its bearer token is read from. */
const PROVIDER = "ollama";
const ENV_VAR = "OLLAMA_API_KEY";
const CTX = { model: "probe" } as const;

/** A config file that does not exist resolves as an EMPTY config — the
 *  machine's real config can never hand a token to the pins below. */
const HERMETIC_CONFIG = join(
  tmpdir(),
  `claudish-local-credential-${process.pid}-does-not-exist.json`
);

let savedEnv: string | undefined;
let savedDisableOp: string | undefined;
let savedConfigOverride: string | null;

beforeEach(() => {
  savedEnv = process.env[ENV_VAR];
  savedDisableOp = process.env.CLAUDISH_DISABLE_OP;
  savedConfigOverride = getConfigFileOverride();

  delete process.env[ENV_VAR];
  process.env.CLAUDISH_DISABLE_OP = "1";
  setConfigFileOverride(HERMETIC_CONFIG);
  __resetSniffForTests();
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = savedEnv;
  if (savedDisableOp === undefined) delete process.env.CLAUDISH_DISABLE_OP;
  else process.env.CLAUDISH_DISABLE_OP = savedDisableOp;
  // A pin that wrote the hermetic config (the config-arrival one) leaves an
  // empty one behind for the next: absent again, as the name promises.
  rmSync(HERMETIC_CONFIG, { force: true });
  setConfigFileOverride(savedConfigOverride);
  __resetSniffForTests();
});

/** The `Authorization` header the provider signs with, if it signs with one. */
async function authorization(provider: LocalCredentialProvider): Promise<string | undefined> {
  return (await provider.getRequestAuth(CTX)).headers.Authorization;
}

/** A provider that resolved with nothing to find: its memo holds an absence. */
async function resolvedAbsent(): Promise<LocalCredentialProvider> {
  const provider = new LocalCredentialProvider(PROVIDER);
  expect(await authorization(provider)).toBeUndefined();
  return provider;
}

describe("LocalCredentialProvider — a memoized absence shadows no arrival (#2135)", () => {
  it("signs with a token that has since arrived in the environment, with no invalidate()", async () => {
    const provider = await resolvedAbsent();
    process.env[ENV_VAR] = "local-arrived-in-env";

    expect(await authorization(provider)).toBe("Bearer local-arrived-in-env");
  });

  it("signs with a token that has since arrived in the config, with no invalidate()", async () => {
    const provider = await resolvedAbsent();
    writeFileSync(
      HERMETIC_CONFIG,
      JSON.stringify({ apiKeys: { [ENV_VAR]: "local-arrived-in-config" } }),
      "utf-8"
    );

    expect(await authorization(provider)).toBe("Bearer local-arrived-in-config");
  });

  it("still answers an absence that is still an absence: nothing to sign with", async () => {
    const provider = await resolvedAbsent();

    expect(await authorization(provider)).toBeUndefined();
    expect(await provider.getRequestAuth(CTX)).toEqual({ headers: {} });
  });

  it("a found token is the other way round: it stays in the memo until invalidate()", async () => {
    process.env[ENV_VAR] = "local-found-first";
    const provider = new LocalCredentialProvider(PROVIDER);
    expect(await authorization(provider)).toBe("Bearer local-found-first");

    delete process.env[ENV_VAR];
    expect(await authorization(provider)).toBe("Bearer local-found-first");

    provider.invalidate();
    expect(await authorization(provider)).toBeUndefined();
  });
});
