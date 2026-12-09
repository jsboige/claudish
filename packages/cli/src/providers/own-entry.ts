/**
 * The record's OWN entry for `key` — `undefined` when the key is only
 * inherited (#1544).
 *
 * For every plain-object map that is read with a key its author did not write
 * — first of all the `provider@model` half of a request. A plain object owns
 * neither `constructor` nor `__proto__`, but it INHERITS both: a bracket read
 * answers the `Object` function for the first and `Object.prototype` for the
 * second, where a string was expected. In the proxy that became a retryable
 * 500 on a spec that deserves the terminal "unknown provider" 400, and a
 * prototype name counted as a KNOWN provider by main's §6b guard.
 *
 * The bracket read also claims the type `T` where the truth is `T | undefined`.
 * This returns the truth, so a caller that forgot the missing case fails the
 * typecheck instead of reading a property off a function.
 *
 * Ported from `main` (#1544, PR #1550). On this branch the sites are v14's
 * own — more than main's — and the structural pin lives in `own-entry.test.ts`.
 */
export function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
