/**
 * Structural pin — the proxy passes the resolved default provider to every
 * route() call (upstream 9f8364f5).
 *
 * Why structural: route() with a rules override and NO default override reads
 * no default provider at all (routing-rules.ts guard keeps the host machine's
 * config out of unit tests). The proxy holds a rules snapshot, so until the
 * fix its three route() call sites appended NO fallback hop — whatever
 * `defaultProvider` said, disk config included. A behavioral proxy test would
 * need a hermetic child with a fixture catalog; this pin locks the wiring
 * itself, and its mutation proof (dropping the third argument at any call
 * site) is the exact regression it exists to catch.
 *
 * Run: bun test packages/cli/src/proxy-default-provider-wiring.test.ts
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = readFileSync(join(import.meta.dir, "proxy-server.ts"), "utf-8");

describe("proxy wiring — default provider reaches route() (upstream 9f8364f5, re-pinned on abd562a86)", () => {
  test("the proxy asks route() to resolve the default provider", () => {
    // v15.4.0: upstream's abd562a86 replaced the proxy-side
    // `effectiveFallbackProvider` with a resolution mode passed to route().
    // "resolve" is what makes route() read the machine's default provider;
    // with the rules alone it reads none, and the fallback hop is dropped.
    expect(SOURCE).toContain('route(decision.model, effectiveRoutingRules, "resolve")');
    // A call that passes the rules only is the exact regression this pin
    // exists to catch.
    expect(SOURCE).not.toMatch(/route\(\s*decision\.model,\s*effectiveRoutingRules\s*\)/);
    expect(
      SOURCE.match(/route\(decision\.model, effectiveRoutingRules, "resolve"\)/g)?.length
    ).toBe(1);
  });
});
