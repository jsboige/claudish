/**
 * #1302 — CLAUDISH_CODEX_EFFORT sets the `reasoning.effort` of the Codex
 * (Responses API) payload, which was hard-coded to "medium". Default unchanged.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CodexAPIFormat,
  DEFAULT_CODEX_EFFORT,
  resolveCodexEffort,
} from "./codex-api-format.js";

const ENV = "CLAUDISH_CODEX_EFFORT";
const saved = process.env[ENV];

afterEach(() => {
  if (saved === undefined) delete process.env[ENV];
  else process.env[ENV] = saved;
});

function effortSent(model: string): string {
  const payload = new CodexAPIFormat(model).buildPayload(
    { messages: [{ role: "user", content: "hi" }] },
    [{ role: "user", content: "hi" }],
    []
  );
  return payload.reasoning.effort;
}

describe("resolveCodexEffort", () => {
  test("unset, empty or blank keeps the historical medium", () => {
    expect(DEFAULT_CODEX_EFFORT).toBe("medium");
    expect(resolveCodexEffort("gpt-6.1-terra", undefined)).toBe("medium");
    expect(resolveCodexEffort("gpt-6.1-terra", "")).toBe("medium");
    expect(resolveCodexEffort("gpt-6.1-terra", "   ")).toBe("medium");
  });

  test("a bare level applies to every model, case-insensitive", () => {
    expect(resolveCodexEffort("gpt-6.1-terra", "low")).toBe("low");
    expect(resolveCodexEffort("gpt-6-luna", " LOW ")).toBe("low");
    expect(resolveCodexEffort("gpt-6-luna", "xhigh")).toBe("xhigh");
    // `max` is a level Terra lists as supported (probe 30/11, #1302).
    expect(resolveCodexEffort("gpt-6.1-terra", "max")).toBe("max");
    expect(resolveCodexEffort("gpt-6.1-terra", "gpt-6.1-terra=max")).toBe("max");
  });

  test("an unknown bare level falls back to medium, never passes through", () => {
    expect(resolveCodexEffort("gpt-6.1-terra", "turbo")).toBe("medium");
    expect(resolveCodexEffort("gpt-6.1-terra", "off")).toBe("medium");
  });

  test("a per-model list matches the exact model, case-insensitive", () => {
    const raw = "gpt-6.1-terra=low,gpt-6-luna=high";
    expect(resolveCodexEffort("gpt-6.1-terra", raw)).toBe("low");
    expect(resolveCodexEffort("GPT-6-Luna", raw)).toBe("high");
    // No prefix matching: a sibling name is a different model.
    expect(resolveCodexEffort("gpt-6.1-terra-mini", raw)).toBe("medium");
  });

  test("`*` is the fallback entry, an exact entry wins wherever it sits", () => {
    expect(resolveCodexEffort("gpt-6-luna", "*=minimal,gpt-6.1-terra=low")).toBe("minimal");
    expect(resolveCodexEffort("gpt-6.1-terra", "*=minimal,gpt-6.1-terra=low")).toBe("low");
  });

  test("broken entries are skipped, the rest of the list still applies", () => {
    const raw = "gpt-6.1-terra=bogus, junk ,gpt-6-luna=low,*=high";
    expect(resolveCodexEffort("gpt-6.1-terra", raw)).toBe("high");
    expect(resolveCodexEffort("gpt-6-luna", raw)).toBe("low");
    expect(resolveCodexEffort("gpt-6.1-terra", "gpt-6.1-terra=bogus")).toBe("medium");
  });
});

describe("CodexAPIFormat payload", () => {
  test("without the variable the payload carries medium, as before #1302", () => {
    delete process.env[ENV];
    expect(effortSent("gpt-6.1-terra")).toBe("medium");
  });

  test("the variable is read per request, on the name without its provider prefix", () => {
    process.env[ENV] = "gpt-6.1-terra=low";
    expect(effortSent("cx@gpt-6.1-terra")).toBe("low");
    expect(effortSent("gpt-6-luna")).toBe("medium");
    process.env[ENV] = "high";
    expect(effortSent("cx@gpt-6.1-terra")).toBe("high");
  });

  test("the rest of the reasoning block is untouched", () => {
    process.env[ENV] = "low";
    const payload = new CodexAPIFormat("gpt-6.1-terra").buildPayload(
      { messages: [] },
      [{ role: "user", content: "hi" }],
      []
    );
    expect(payload.reasoning).toEqual({ effort: "low", summary: "auto" });
    expect(payload.include).toEqual(["reasoning.encrypted_content"]);
  });
});
