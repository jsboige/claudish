import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Refuse test writes unless the preload proved this process's home is sandboxed. */
export function sandboxedHomePath(path: string): string {
  const proof = process.env.CLAUDISH_TEST_SANDBOX_PROOF;
  const sandbox = process.env.CLAUDISH_TEST_HOME_SANDBOX;
  const home = homedir();
  const rel = relative(resolve(home), resolve(path));
  if (
    !["env-home", "preset-throwaway", "parent-throwaway"].includes(proof ?? "") ||
    !sandbox ||
    resolve(sandbox) !== resolve(home) ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("[sandboxed-home-path] refusing a path without a matching home sandbox proof");
  }
  return path;
}
