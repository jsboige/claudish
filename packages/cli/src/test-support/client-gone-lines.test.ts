import { describe, expect, test } from "bun:test";
import {
  probeVerdictLine,
} from "../fork/client-gone-detect.js";
import { clientGoneRequestLines } from "./client-gone-lines.js";

describe("clientGoneRequestLines (#1654 — another file's boot probe is not this request's line)", () => {
  const SPLICE =
    "[ClientGone] provider=Test-provider model=test-model spliced from the concurrency queue — client closed the connection before this attempt took a slot (stream:true) after 501ms";

  test("the boot probe's line, as the probe itself builds it, is left out for every verdict it prints", () => {
    for (const v of ["undetected", "error:listen", "error:no-arrival"] as const) {
      const foreign = probeVerdictLine(v);
      expect(foreign).toContain("[ClientGone]"); // same tag: the collision is real
      expect(clientGoneRequestLines([foreign, SPLICE, foreign])).toEqual([SPLICE]);
    }
  });

  test("nothing else is left out: any other [ClientGone] line still counts, twice if printed twice", () => {
    const unknown = "[ClientGone] some line nobody wrote a rule for";
    expect(clientGoneRequestLines([SPLICE, unknown, SPLICE, "[Failover] x"])).toEqual([
      SPLICE,
      unknown,
      SPLICE,
    ]);
  });
});
