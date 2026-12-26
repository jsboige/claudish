// ── Elected-alternative marker, request- and attempt-scoped (#1984) ──────────

/**
 * "THIS attempt has an ELECTED ALTERNATIVE" — set by the route that owns the
 * chain (`FallbackHandler.handle()`) on ONE attempt of ONE request, and read by
 * `ComposedHandler.shouldSkipTier1` as a gate.
 *
 * The attempt is the #1982 probe: once per period the plain route asks its
 * FIRST candidate again while another one — the preference — serves every
 * other request. When the first candidate cannot be reached, claudish answers
 * its own verdict (`recovery-marker.ts`) and the probe resumes at the preferred
 * candidate (#1984). That verdict is all the probe was waiting for. The tier-1
 * ladder in front of it holds the attempt until the host answers or the
 * deadline does — 225 s at the default — so the probe's client waited that
 * long for an answer the preferred candidate gives in milliseconds.
 *
 * WHY A MARK, AND NOT THE `x-claudish-no-recovery` HEADER. That one is
 * request-wide. On the probe's request it would strip the ladder from the
 * candidate the probe RESUMES at as well — the preference, carrying the rest
 * of the period's traffic, whose recovery must stay whole. A mark keyed by the
 * Hono Context and cleared before the next attempt says exactly what is true,
 * and only while it is.
 *
 * WHY THIS IS NOT THE LOOPBACK CARVE-OUT `shouldSkipTier1` REFUSES (DEC-1).
 * That one read the ERROR — a refused loopback address — and so decided for
 * every request to that address, the probe's and a client's own alike. This
 * one is a fact the route owner established BEFORE the attempt was issued:
 * that the request has somewhere else to go. Nothing here looks at the
 * address, the error code or the UI; an unmarked request to the same stopped
 * host enters the ladder as before (`composed-handler-recovery.test.ts`).
 *
 * WHAT THE MARK DOES NOT REMOVE. The ladder's waits — not the one connect
 * attempt that classifies the fault. A host that accepts the connection and
 * never answers is not "cannot be reached", and keeps its own cap.
 *
 * `step-skip.ts` carries the same pattern (marks keyed by the Context) but is
 * not this mark's home: that file is port-synced with `main` (#641), and the
 * ladder this mark answers to exists on this base only.
 */
const electedAlternativeContexts = new WeakSet<object>();

export function markElectedAlternative(c: object): void {
  electedAlternativeContexts.add(c);
}

export function clearElectedAlternative(c: object): void {
  electedAlternativeContexts.delete(c);
}

export function hasElectedAlternative(c: object): boolean {
  return electedAlternativeContexts.has(c);
}
