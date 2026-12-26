import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { sandboxedHomePath } from "./sandboxed-home-path.js";

describe("sandboxedHomePath", () => {
  test("accepts the proved home and rejects an escaping path", () => {
    const path = join(homedir(), ".claudish", "config.json");
    expect(sandboxedHomePath(path)).toBe(path);
    expect(() => sandboxedHomePath(join(homedir(), "..", "outside"))).toThrow();
  });
  test("rejects a missing proof and a mismatched sandbox", () => {
    const proof = process.env.CLAUDISH_TEST_SANDBOX_PROOF;
    const sandbox = process.env.CLAUDISH_TEST_HOME_SANDBOX;
    try {
      delete process.env.CLAUDISH_TEST_SANDBOX_PROOF;
      expect(() => sandboxedHomePath(join(homedir(), "config.json"))).toThrow();
      process.env.CLAUDISH_TEST_SANDBOX_PROOF = proof;
      process.env.CLAUDISH_TEST_HOME_SANDBOX = join(homedir(), "other");
      expect(() => sandboxedHomePath(join(homedir(), "config.json"))).toThrow();
    } finally {
      if (proof === undefined) delete process.env.CLAUDISH_TEST_SANDBOX_PROOF;
      else process.env.CLAUDISH_TEST_SANDBOX_PROOF = proof;
      if (sandbox === undefined) delete process.env.CLAUDISH_TEST_HOME_SANDBOX;
      else process.env.CLAUDISH_TEST_HOME_SANDBOX = sandbox;
    }
  });
});
