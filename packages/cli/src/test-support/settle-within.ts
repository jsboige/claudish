/**
 * #1487 — how a promise settled within `ms`, or that it had not.
 *
 * A pin that awaits a promise a MUTANT may leave unsettled must go red BY NAME.
 * `await expect(p).rejects…` and `await expect(p).resolves…` do not: on a
 * promise that never settles the per-test timeout never fires under them. The
 * process spins on one core, prints nothing beyond the banner, and the run ends
 * only when something kills it. Measured on win32, bun 1.4.3 (2026-12-05
 * 23:50Z) on tests timed at 1 s: both matcher awaits were still running at
 * 10 s (about 7.8 s of CPU in an 8 s window) and were killed, while a PLAIN
 * `await p` on the same promise went red by name at its 1 s timeout. First seen
 * in #1487's own mutation pass: three mutants each held a run 180 s with no
 * `(fail)` line and no summary.
 *
 * So a pin awaits THIS and asserts on what comes back:
 *
 *   expect(await settleWithin(waiter, 2000))
 *     .toEqual({ status: "rejected", reason: expect.any(StepBusyError) });
 *   expect(await settleWithin(b, 12000)).toEqual({ status: "fulfilled", value: 200 });
 *
 * Under its mutant the `toEqual` fails after `ms`, with
 * `{ status: "pending", afterMs: 2000 }` as the received value. `ms` is the
 * assertion's budget: keep it below the test's own timeout, so the red is this
 * line and not the runner's.
 *
 * A rejection that lands after the budget is already handled here — the
 * rejection handler is attached when `settleWithin` is called — so it never
 * surfaces as an unhandled rejection.
 */
export type Settlement =
  | { status: "fulfilled"; value: unknown }
  | { status: "rejected"; reason: unknown }
  | { status: "pending"; afterMs: number };

export async function settleWithin(p: Promise<unknown>, ms: number): Promise<Settlement> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<Settlement>([
      p.then(
        (value): Settlement => ({ status: "fulfilled", value }),
        (reason: unknown): Settlement => ({ status: "rejected", reason })
      ),
      new Promise<Settlement>((resolve) => {
        timer = setTimeout(() => resolve({ status: "pending", afterMs: ms }), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
