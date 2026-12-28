import { describe, test } from "bun:test";
import { runRoutingContractChild } from "../test-helpers/routing-contract-child.js";

/**
 * An explicit `openrouter@` spec, offline, with the bundled recommended list
 * as the catalog.
 *
 * WHY a child process: the catalog is read at TWO doors — the process
 * snapshot (`getCatalogSnapshot`) and the disk at the default path
 * (`readAllModelsCache(ALL_MODELS_CACHE_PATH)`, which `resolveConnection`
 * reads directly). Pinning the first inside this process leaves the second on
 * the SHARED home of a CI job, where a sibling file's refresh writes a real
 * catalog: the refusal then never happens, the handler reaches OpenRouter
 * instead, and this file's four assertions answer `disk` where `bundled` was
 * expected. Measured on CI run 52239671480 (job `hermetic · rest 6/9`).
 *
 * The checks therefore run in a child process whose HOME is its own
 * (`runRoutingContractChild`): the catalog path is under a directory no
 * sibling can write, the bundled list answers, and the shared home is not
 * touched at all — neither read nor deleted.
 */
const CHILD = new URL("./test-helpers/offline-openrouter-child.ts", import.meta.url).pathname;

describe("an explicit openrouter@ spec offline, with the bundled recommended list as the catalog", () => {
  test(
    "the scope makes the bundled list the catalog",
    () => runRoutingContractChild(CHILD, "scope"),
    20_000
  );

  test(
    "a model outside the bundled list is refused",
    () => runRoutingContractChild(CHILD, "outside"),
    20_000
  );

  test(
    "a bundled model with no bundled OpenRouter connection is refused",
    () => runRoutingContractChild(CHILD, "no-connection"),
    20_000
  );

  test(
    "the refusal answers 400 and names the bundled recommended list",
    () => runRoutingContractChild(CHILD, "answer"),
    20_000
  );

  test(
    "a hop of a routing chain is not refused: only a named spec is",
    () => runRoutingContractChild(CHILD, "hop"),
    20_000
  );
});
