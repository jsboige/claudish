import { describe, expect, test } from "bun:test";
import { contextLimitMarginTokens, estimateClampTokens } from "./context-overflow.js";
import { boundIngressDefault } from "./ingress-default-limit.js";

describe("#2069 v15 ingress placeholder bounds", () => {
  const request = () => ({ max_tokens: 16_384, messages: [{ role: "user", content: "hi" }] });

  test("keeps the placeholder with no bound or a larger bound", () => {
    const r = request();
    boundIngressDefault(r, undefined, undefined);
    expect(r.max_tokens).toBe(16_384);
    boundIngressDefault(r, 32_000, undefined);
    expect(r.max_tokens).toBe(16_384);
  });

  test("bounds to a known output ceiling and reduces the thinking budget", () => {
    const r = { ...request(), thinking: { type: "enabled", budget_tokens: 10_000 } };
    boundIngressDefault(r, 8192, undefined);
    expect(r.max_tokens).toBe(8192);
    expect(r.thinking.budget_tokens).toBe(8191);
  });

  test("a very small output ceiling cannot leave an illegal thinking budget", () => {
    const r: any = { ...request(), thinking: { type: "enabled", budget_tokens: 2048 } };
    boundIngressDefault(r, 512, undefined);
    expect(r.max_tokens).toBe(512);
    expect(r.thinking).toBeUndefined();
  });

  test("bounds to declared remaining room, but stands down below the useful floor", () => {
    const r = request();
    const estimate = estimateClampTokens(r);
    const margin = contextLimitMarginTokens(estimate);
    boundIngressDefault(r, undefined, estimate + margin + 7000);
    expect(r.max_tokens).toBe(7000);
    const small = request();
    boundIngressDefault(small, undefined, estimate + margin + 1000);
    expect(small.max_tokens).toBe(16_384);
  });

  test("uses the smaller of the output and remaining-window bounds", () => {
    const r = request();
    const estimate = estimateClampTokens(r);
    boundIngressDefault(r, 8192, estimate + contextLimitMarginTokens(estimate) + 6000);
    expect(r.max_tokens).toBe(6000);
  });
});
