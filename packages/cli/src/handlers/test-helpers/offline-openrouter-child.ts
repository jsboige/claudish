/**
 * The openrouter@ refusal checks, in a process whose HOME is its own.
 *
 * WHY a child process: the catalog is read at TWO doors — the process
 * snapshot (`getCatalogSnapshot`) and the disk at the default path
 * (`readAllModelsCache(ALL_MODELS_CACHE_PATH)`, which `resolveConnection`
 * reads directly). Pinning the first inside the test's own process leaves
 * the second on the SHARED home of a CI job, where a sibling file's
 * refresh writes a real catalog: the refusal then never happens, the
 * handler reaches OpenRouter instead, and the file's four assertions answer
 * `disk` where `bundled` was expected (measured on CI run 52239671480, job
 * `hermetic · rest 6/9`).
 *
 * Deleting the shared copy from the test is not a fix: a sibling writes it
 * again within milliseconds (measured locally under a writer that re-asserts
 * it every 20 ms — one of the five reads still saw it), and the deletion
 * itself disturbs the siblings that legitimately read that copy.
 *
 * In a child process with its OWN HOME, the catalog path is under a
 * directory no sibling can write: the bundled list answers, and the shared
 * home is not touched at all.
 *
 * usage: bun offline-openrouter-child.ts   (SCENARIO in the environment)
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { ALL_MODELS_CACHE_PATH } from "../../providers/all-models-cache.js";
import { catalogOrigin } from "../../providers/catalog-client.js";
import { withBundledListScope } from "../../providers/catalog-reachability.js";
import { RefusingHandler } from "../../providers/wire-handler.js";
import { createHandlerSet } from "../handler-set.js";

const scenario = process.env.SCENARIO!;

// the catalog path is THIS process's own: under its isolated HOME, and empty
assert.equal(homedir(), process.env.HOME);
assert.ok(ALL_MODELS_CACHE_PATH.startsWith(homedir()));
assert.equal(existsSync(ALL_MODELS_CACHE_PATH), false);

type BundledEntry = { modelId: string; aggregators?: { route?: { routeId?: string } }[] };
const bundled = JSON.parse(
  readFileSync(new URL("../../providers/bundled-recommended-list.json", import.meta.url), "utf8")
) as { entries: BundledEntry[] };
const withoutOpenRouter = bundled.entries.find(
  (e) => !(e.aggregators ?? []).some((a) => a.route?.routeId === "openrouter")
)?.modelId;

async function run(): Promise<void> {
  switch (scenario) {
    case "scope": {
      withBundledListScope(() => assert.equal(catalogOrigin(), "bundled"));
      return;
    }
    case "outside": {
      const set = createHandlerSet({ port: 0 });
      withBundledListScope(() => {
        const handler = set.openRouter("openrouter@vendor/no-such-model-anywhere", undefined, true);
        assert.ok(handler instanceof RefusingHandler);
      });
      return;
    }
    case "no-connection": {
      assert.ok(withoutOpenRouter);
      const set = createHandlerSet({ port: 0 });
      withBundledListScope(() => {
        const handler = set.openRouter(`openrouter@${withoutOpenRouter}`, undefined, true);
        assert.ok(handler instanceof RefusingHandler);
      });
      return;
    }
    case "answer": {
      const set = createHandlerSet({ port: 0 });
      const handler = withBundledListScope(() =>
        set.openRouter("openrouter@vendor/no-such-model-anywhere", undefined, true)
      );
      const response = await handler.handle({} as never, {});
      assert.equal(response.status, 400);
      assert.ok((await response.text()).includes("not in the bundled recommended list"));
      return;
    }
    case "hop": {
      const set = createHandlerSet({ port: 0 });
      withBundledListScope(() => {
        const handler = set.openRouter("openrouter@vendor/no-such-model-anywhere");
        assert.ok(!(handler instanceof RefusingHandler));
      });
      return;
    }
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}

await run();
process.stdout.write(JSON.stringify({ scenario, result: "passed" }) + "\n");
process.exit(0);
