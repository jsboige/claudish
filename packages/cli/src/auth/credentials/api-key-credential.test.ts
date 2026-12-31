import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigFileOverride, setConfigFileOverride } from "../../config-override.js";
import { ApiKeyCredentialProvider, realValue } from "./api-key-credential.js";
import { __resetSniffForTests } from "./op-source.js";

const ENV_VAR = "CLAUDISH_TEST_PLACEHOLDER_ONLY_API_KEY";
/** A second variable, for the memo pins: none of them may lean on the first. */
const ABSENT_VAR = "CLAUDISH_TEST_MEMOIZED_ABSENCE_KEY";
const ALIAS_VAR = `${ABSENT_VAR}_ALIAS`;
const HERMETIC_CONFIG = join(
  tmpdir(),
  `claudish-api-key-credential-${process.pid}-does-not-exist.json`
);

let savedEnv: string | undefined;
let savedDisableKeychain: string | undefined;
let savedDisableOp: string | undefined;
let savedConfigOverride: string | null;

beforeEach(() => {
  savedEnv = process.env[ENV_VAR];
  savedDisableKeychain = process.env.CLAUDISH_DISABLE_KEYCHAIN;
  savedDisableOp = process.env.CLAUDISH_DISABLE_OP;
  savedConfigOverride = getConfigFileOverride();

  delete process.env[ENV_VAR];
  delete process.env[ABSENT_VAR];
  delete process.env[ALIAS_VAR];
  process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
  process.env.CLAUDISH_DISABLE_OP = "1";
  // Keep getApiKey() away from both the real global config and any project
  // overlay. A missing override file resolves as an empty config.
  setConfigFileOverride(HERMETIC_CONFIG);
  __resetSniffForTests();
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = savedEnv;
  if (savedDisableKeychain === undefined) delete process.env.CLAUDISH_DISABLE_KEYCHAIN;
  else process.env.CLAUDISH_DISABLE_KEYCHAIN = savedDisableKeychain;
  if (savedDisableOp === undefined) delete process.env.CLAUDISH_DISABLE_OP;
  else process.env.CLAUDISH_DISABLE_OP = savedDisableOp;
  delete process.env[ABSENT_VAR];
  delete process.env[ALIAS_VAR];
  // A pin that wrote the hermetic config (the config-arrival one) leaves an
  // empty one behind for the next: absent again, as the name promises.
  rmSync(HERMETIC_CONFIG, { force: true });
  setConfigFileOverride(savedConfigOverride);
  __resetSniffForTests();
});

describe("realValue", () => {
  it("rejects an exact unexpanded environment placeholder", () => {
    expect(realValue("${OPENROUTER_API_KEY}")).toBeUndefined();
  });

  it("preserves real and merely placeholder-like values and handles empty-ish input", () => {
    expect(realValue("sk-real-key")).toBe("sk-real-key");
    expect(realValue(undefined)).toBeUndefined();
    expect(realValue("")).toBeUndefined();
    expect(realValue("prefix-${OPENROUTER_API_KEY}-suffix")).toBe(
      "prefix-${OPENROUTER_API_KEY}-suffix"
    );
  });
});

describe("ApiKeyCredentialProvider placeholder guard", () => {
  it("is unavailable when its only env value is an unexpanded placeholder", async () => {
    process.env[ENV_VAR] = `\${${ENV_VAR}}`;
    const provider = new ApiKeyCredentialProvider({
      catalogName: "placeholder-only-test",
      envVar: ENV_VAR,
    });

    expect(await provider.isAvailable()).toBe(false);
  });
});

// #2135 — `ApiKeyCredentialProvider` memoizes its resolution, an absence
// included (`""`). Answering from that memo before the environment and the
// config are read again let a key that arrived later be shadowed for the rest
// of the process: which test files shared one `bun test` process decided
// whether it reached the wire. These pins hold the fix at the unit, where no
// other file is needed to leave the absence behind.
describe("ApiKeyCredentialProvider — a memoized absence shadows no arrival (#2135)", () => {
  const CTX = { model: "probe" } as const;

  /** The `Authorization` header the provider signs with, if it signs with one. */
  const authorization = async (provider: ApiKeyCredentialProvider): Promise<string | undefined> =>
    (await provider.getRequestAuth(CTX)).headers.Authorization;

  /** A provider that resolved with nothing to find: its memo holds an absence. */
  async function resolvedAbsent(): Promise<ApiKeyCredentialProvider> {
    delete process.env[ABSENT_VAR];
    const provider = new ApiKeyCredentialProvider({
      catalogName: "memoized-absence-test",
      envVar: ABSENT_VAR,
    });
    expect(await authorization(provider)).toBeUndefined();
    expect(await provider.isAvailable()).toBe(false);
    return provider;
  }

  it("signs with a key that has since arrived in the environment, with no invalidate()", async () => {
    const provider = await resolvedAbsent();
    process.env[ABSENT_VAR] = "sk-arrived-in-env";

    expect(await authorization(provider)).toBe("Bearer sk-arrived-in-env");
    expect(provider.describeOrigin()?.source).toBe("environment");
  });

  it("signs with a key that has since arrived in the config, with no invalidate()", async () => {
    const provider = await resolvedAbsent();
    writeFileSync(
      HERMETIC_CONFIG,
      JSON.stringify({ apiKeys: { [ABSENT_VAR]: "sk-arrived-in-config" } }),
      "utf-8"
    );

    expect(await authorization(provider)).toBe("Bearer sk-arrived-in-config");
    expect(provider.describeOrigin()?.source).toBe("config");
  });

  it("signs with a key that has since arrived under an alias, with no invalidate()", async () => {
    delete process.env[ABSENT_VAR];
    delete process.env[ALIAS_VAR];
    const provider = new ApiKeyCredentialProvider({
      catalogName: "memoized-absence-alias-test",
      envVar: ABSENT_VAR,
      aliases: [ALIAS_VAR],
    });
    expect(await authorization(provider)).toBeUndefined();
    process.env[ALIAS_VAR] = "sk-arrived-under-alias";

    expect(await authorization(provider)).toBe("Bearer sk-arrived-under-alias");
  });

  it("still answers an absence that is still an absence: nothing to sign with, not available", async () => {
    const provider = await resolvedAbsent();

    expect(await authorization(provider)).toBeUndefined();
    expect(await provider.isAvailable()).toBe(false);
    expect(await provider.resolveForUse()).toMatchObject({ state: "absent" });
    expect(provider.describeOrigin()).toBeUndefined();
  });

  it("is asked for a use the same way: resolveForUse hands over the key that arrived", async () => {
    const provider = await resolvedAbsent();
    process.env[ABSENT_VAR] = "sk-arrived-for-use";

    expect(await provider.resolveForUse()).toMatchObject({
      state: "present",
      key: "sk-arrived-for-use",
      source: "environment",
    });
  });

  it("readiness saw the arrival all along: absent before, present after", async () => {
    const provider = await resolvedAbsent();
    process.env[ABSENT_VAR] = "sk-arrived-in-env";

    expect(await provider.describeReadiness()).toEqual({ readiness: "present" });
    // …and now the wire agrees with it, which is what the memo used to break.
    expect(await authorization(provider)).toBe("Bearer sk-arrived-in-env");
  });

  it("a found key is the other way round: it stays in the memo until invalidate()", async () => {
    process.env[ABSENT_VAR] = "sk-found-first";
    const provider = new ApiKeyCredentialProvider({
      catalogName: "memoized-found-test",
      envVar: ABSENT_VAR,
    });
    expect(await authorization(provider)).toBe("Bearer sk-found-first");

    delete process.env[ABSENT_VAR];
    expect(await authorization(provider)).toBe("Bearer sk-found-first");

    provider.invalidate();
    expect(await authorization(provider)).toBeUndefined();
  });
});
