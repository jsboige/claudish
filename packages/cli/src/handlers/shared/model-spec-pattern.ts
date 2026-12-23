/**
 * The served-model PATTERN grammar of #1751: the two pure pattern halves of
 * main's `handlers/shared/persistence-note.ts`, verbatim and under their main
 * names.
 *
 * Why a leaf of its own on this line: #1751's note is not here yet, and the
 * old-reasoning trim (#1877, ported by #641 lot C) lists its models in that
 * grammar. Only the pattern half is needed, so only the pattern half lands —
 * under a name that cannot be read as "the note's module is present". When
 * #1751 lands, these two functions are already its own: the trim's import
 * goes back to `./persistence-note.js` and this leaf goes.
 *
 *  - A list is comma, semicolon or whitespace separated. Unset, empty or blank
 *    is the empty list — a gate reading it is off.
 *  - A pattern that names a provider (`cx@gpt-6*`) is compared to both halves;
 *    the provider half is spelled the way the router spells it, so a shortcut
 *    and its canonical name are the same pattern (`cx@` ≡ `openai-codex@`).
 *    A pattern without a provider (`gpt-6*`) is compared to the model half
 *    only. A BARE target (no provider of its own — the routing chain picks
 *    one) answers model-only patterns: its provider is never compared.
 *  - `*` is the only wildcard. The provider half is the parser's (lowercased);
 *    the model half is case-sensitive, like the ids themselves — a mistyped
 *    pattern is inert, never a surprise match on a gate.
 */

import { parseModelSpec } from "../../providers/model-parser.js";

/** `*` is the only wildcard; everything else in a pattern is literal. */
const globToRegExp = (glob: string): RegExp => {
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${glob.split("*").map(escapeRe).join(".*")}$`);
};

/**
 * The patterns a list names, trimmed and empty-free. An unset, empty or blank
 * value lists nothing — the gate is off.
 */
export function parsePersistenceNotePatterns(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** The two halves of a model spec, spelled the way the router spells them. */
const halves = (spec: string): { provider: string | null; model: string } => {
  const parsed = parseModelSpec(spec);
  // A bare name has no provider of its own: which one serves it is the routing
  // chain's decision, taken after this site — never compared.
  if (!parsed.isExplicitProvider) return { provider: null, model: spec };
  // The parser strips a `:N` concurrency suffix on explicit specs only; the
  // model half is compared without it (`cx@gpt-6:3` ≡ `cx@gpt-6`).
  return { provider: parsed.provider, model: parsed.model };
};

/** Does one pattern name this concrete? See the module doc for the two pattern forms. */
export function persistenceNoteMatches(target: string, pattern: string): boolean {
  const t = halves(target);
  const p = halves(pattern);
  if (p.provider === null) return globToRegExp(p.model).test(t.model);
  return (
    t.provider !== null &&
    globToRegExp(p.provider).test(t.provider) &&
    globToRegExp(p.model).test(t.model)
  );
}
