/**
 * Why a profile cannot be used — read from the file's SHAPE, never from the
 * parser's message (#1525).
 *
 * A JSON error quotes the text around the fault, and how much it quotes is a
 * property of the runtime, not of the file: Node prints about ten characters
 * there, Bun prints an unquoted identifier in full
 * (`Unexpected identifier "…"` — measured on Bun 1.4.5 in the hub container
 * and on Bun 1.3.13). In a hand-edited `config.json` that text can be a key.
 * So nothing here reads an error's message: a reason is one of a closed
 * vocabulary, built from the text's first and last characters, or from an
 * errno code.
 *
 * Two readers of the same file share this module — the stored-key reader and
 * the config loader — because both run when the CLI and the container proxy
 * start, and a leak through either is a leak. Pure functions, no imports: the
 * CLI entry loads this on every invocation.
 */

/** The errno code is a closed vocabulary of its own (EACCES, EISDIR…); anything else stays unnamed. */
export function readFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
    ? `cannot read file (${code})`
    : "cannot read file";
}

/**
 * Why a text is not a JSON object — from its shape, never from its content.
 * Each branch is one fixture (K1525f).
 */
export function jsonShapeFailure(raw: string): string {
  if (raw.startsWith("\uFEFF")) return "invalid JSON (byte-order mark)";
  const text = raw.trim();
  if (text === "") return "empty file";
  if (text[0] !== "{") return "not a JSON object";
  if (!text.endsWith("}")) return "invalid JSON (the text does not end with '}')";
  return "invalid JSON";
}

/**
 * The reason the config loader prints, whatever threw while loading a profile.
 * `content` is undefined when the read itself failed. A text that parses means
 * the throw came from using something that is not a table.
 */
export function profileFailureReason(content: string | undefined, error: unknown): string {
  if (content === undefined) return readFailure(error);
  try {
    JSON.parse(content);
  } catch {
    return jsonShapeFailure(content);
  }
  return "not a JSON object";
}
