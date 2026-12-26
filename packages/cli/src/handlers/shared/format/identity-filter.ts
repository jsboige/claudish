/**
 * Identity filter for Claude-specific markers in system prompts.
 *
 * Removes or replaces Claude-specific identity markers so that
 * third-party models don't impersonate Claude.
 */

/**
 * Filter Claude-specific identity markers from system prompts.
 *
 * It rewrites what the client sent and ADDS nothing (#2010): the sentence it
 * used to prepend, "You are NOT Claude", put Claude into the context of every
 * request — upstream dropped it for that reason (`ebe2f439f`).
 */
export function filterIdentity(content: string): string {
  return content
    .replace(
      /You are Claude Code, Anthropic's official CLI/gi,
      "This is Claude Code, an AI-powered CLI tool"
    )
    .replace(/You are powered by the model named [^.]+\./gi, "You are powered by an AI model.")
    .replace(/<claude_background_info>[\s\S]*?<\/claude_background_info>/gi, "")
    .replace(/\n{3,}/g, "\n\n");
}
