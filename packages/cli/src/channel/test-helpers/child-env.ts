/**
 * The environment a test hands to a process it spawns (#1684, signature 2).
 *
 * Windows names the path variable `Path` when a native parent launched the
 * process (Explorer, a scheduled task, the VS Code extension host) and `PATH`
 * when a POSIX shell did. Bun 1.3.14 resolves a bare command name whose only
 * match on the path is a `.cmd` through the env's `PATH` key, spelled exactly
 * so. The channel files prepend a shim dir by assigning `process.env.PATH` and
 * hand `process.env` to the server they spawn: on a seat spelled `Path` the
 * lookup then finds nothing and the session dies on
 * `ENOENT: no such file or directory, uv_spawn 'claudish'`, while the same
 * shim is served on a seat spelled `PATH`. A bare `.exe` resolves under both.
 *
 * Measured on po-2026 (win32, bun 1.3.14, variable spelled `Path`), the shim
 * dir first on the path:
 *
 *   env handed to the spawn                    `claudish.cmd`     `git` (.exe)
 *   process.env, after `process.env.PATH = …`  ENOENT             served
 *   same, assigned through the key `Path`      ENOENT             served
 *   this helper (one key, `PATH`)              served             served
 *
 * The value is right in every row — a child of the first two prints the shim
 * dir first on its own path — so the loss is in the lookup, not in what the
 * child receives.
 *
 * POSIX keys are case-sensitive: a `Path` there is another variable, so the
 * rewrite is win32 only.
 *
 * @param env the environment to rewrite. Not touched; a copy is returned.
 *   `undefined` values are copied as they are — `spawn` drops those keys.
 * @param platform injected, so the pin can name both platforms on any seat.
 */
export function childEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  if (platform !== "win32") return { ...env };

  const out: NodeJS.ProcessEnv = {};
  let path: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== "PATH") {
      out[key] = env[key];
      continue;
    }
    // An env may carry the variable under more than one spelling only when a
    // test built it by hand: the first one wins, the others are dropped.
    if (path === undefined) path = env[key];
  }
  if (path !== undefined) out.PATH = path;
  return out;
}
