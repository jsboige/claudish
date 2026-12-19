import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Shared port-claim scan (#791) — the single authority on which loopback ports
 * are already claimed by sibling in-process test suites.
 *
 * `port-allocation.test.ts` enforces the one-allocation-per-file convention with
 * this scan (the hand-kept "reserved elsewhere" lists in individual suites
 * drifted and missed two live collisions — measured 03/11 on 19921). A suite
 * that draws ports RANDOMLY inside a span (#630 shutdown-socket,
 * `19860 + random*120`) overlaps those point claims without ever declaring them,
 * which the duplicate check cannot see: CI run 42224660315 caught exactly that
 * (`nextPort()` landed on 19863, claimed by proxy-server-cascade-revisit).
 *
 * So the same scan now also feeds the draw: `declaredPortClaims(excludeFile)`
 * returns every port declared by a `const <…PORT…> = <4-5 digits>` in OTHER test
 * files, and a random draw must skip them (plus anything currently bound).
 *
 * Kept in `test-support/` (not inside the pin file) precisely so runtime code
 * and the pin share ONE regex — two copies would drift the same way the
 * hand-lists did.
 */

const SRC_ROOT = join(import.meta.dir, "..");
const PORT_DECL = /^\s*(?:const|let)\s+([A-Za-z_]*[Pp][Oo][Rr][Tt][A-Za-z_]*)\s*=\s*(\d{4,5})\b/gm;

export interface PortDeclaration {
  file: string;
  name: string;
  port: number;
}

function collectTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(full, out);
    else if (entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/**
 * Every port-shaped const declaration in `*.test.ts` files (comments are
 * ignored by the regex — several suites document their neighbours in prose).
 * `excludeFile`, when given, is a relative path (forward slashes) whose OWN
 * declarations are skipped — a suite drawing from a span must not exclude its
 * own base port.
 */
export function declaredPortRows(excludeFile?: string): PortDeclaration[] {
  const rows: PortDeclaration[] = [];
  for (const file of collectTestFiles(SRC_ROOT)) {
    const rel = file.slice(SRC_ROOT.length + 1).split(sep).join("/");
    if (excludeFile !== undefined && rel === excludeFile) continue;
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(PORT_DECL)) {
      rows.push({ file: rel, name: match[1]!, port: Number(match[2]!) });
    }
  }
  return rows;
}

/** Port-only view of {@link declaredPortRows} — what a random draw must skip. */
export function declaredPortClaims(excludeFile: string): Set<number> {
  return new Set(declaredPortRows(excludeFile).map((row) => row.port));
}

/**
 * Call-site bind scan (#1719) — the declaration scan above sees only
 * `const|let <…PORT…> = <4-5 digits>`. A fixed bind written straight into the
 * call (`createProxyServer(20152, …)`), under a constant whose name carries no
 * PORT, or on a raw `listen(20152)`, passes it: measured 19/12, the declaration
 * pin stayed green with all three in the tree. This scan reads the bind SITES.
 *
 * It walks the TypeScript AST, so a call quoted in a comment or a string is not
 * a site, and the argument is found wherever the formatting puts it. Three site
 * kinds — the three the #1702 recipe names: `createProxyServer(…)` (an import
 * alias of it included), `<anything>.listen(…)`, `Bun.serve({ … })`.
 *
 * What a site must pass (`bindViolations`): the literal `0`. Only the files of
 * {@link BIND_DRAW_FILES} may pass a drawn value instead, and never a non-zero
 * literal. Same file set as the declaration scan: a port bound INSIDE production
 * code that a test calls is not something a scan of test files can see.
 */

const BIND_TOKENS = ["createProxyServer", "listen", ".serve"];

/**
 * The test files allowed to pass a DRAWN port to a bind site, each with its
 * reason. `proxy-server-shutdown-socket.test.ts` draws at random inside
 * `[19860, 19980)`: that draw is the object under test (#630, #791).
 */
export const BIND_DRAW_FILES: readonly string[] = ["proxy-server-shutdown-socket.test.ts"];

export type BindKind = "createProxyServer" | "listen" | "Bun.serve";
/**
 * How the port reaches the site. `default`: `Bun.serve` with no `port` (Bun
 * binds 3000). `path`: a `listen("…")` on a socket file — no port at all.
 */
export type PortShape = "zero" | "draw" | "literal" | "default" | "path";

export interface BindSite {
  file: string;
  kind: BindKind;
  line: number;
  shape: PortShape;
  /** The port expression as written, cut to 48 characters. */
  text: string;
}

type Ts = typeof import("typescript");
type TsNode = import("typescript").Node;
type TsSourceFile = import("typescript").SourceFile;
type TsCallExpression = import("typescript").CallExpression;
type TsExpression = import("typescript").Expression;
type TsObjectLiteral = import("typescript").ObjectLiteralExpression;

/** `expr` without the wrappers that carry no value of their own. */
function unwrap(ts: Ts, expr: TsExpression): TsExpression {
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    return unwrap(ts, expr.expression);
  }
  return expr;
}

/** `absent` is the shape when nothing names the port at this site. */
function portShape(ts: Ts, expr: TsExpression | undefined, absent: PortShape): PortShape {
  if (expr === undefined) return absent;
  const bare = unwrap(ts, expr);
  if (ts.isNumericLiteral(bare)) return bare.text === "0" ? "zero" : "literal";
  if (ts.isStringLiteral(bare) || ts.isNoSubstitutionTemplateLiteral(bare)) return "path";
  return "draw";
}

function portProperty(ts: Ts, object: TsObjectLiteral): TsExpression | undefined {
  for (const property of object.properties) {
    const name = property.name;
    if (name === undefined || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) continue;
    if (name.text !== "port") continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
  }
  return undefined;
}

function bindKindOf(
  ts: Ts,
  callee: TsExpression,
  aliases: ReadonlySet<string>
): BindKind | undefined {
  if (ts.isIdentifier(callee)) return aliases.has(callee.text) ? "createProxyServer" : undefined;
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const name = callee.name.text;
  if (name === "createProxyServer") return "createProxyServer";
  if (name === "listen") return "listen";
  if (name === "serve" && ts.isIdentifier(callee.expression) && callee.expression.text === "Bun") {
    return "Bun.serve";
  }
  return undefined;
}

function shown(source: TsSourceFile, expr: TsExpression | undefined): string {
  if (expr === undefined) return "(none)";
  return expr.getText(source).replace(/\s+/g, " ").slice(0, 48);
}

function siteOf(
  ts: Ts,
  source: TsSourceFile,
  call: TsCallExpression,
  kind: BindKind,
  file: string
): BindSite {
  const first = call.arguments[0] as TsExpression | undefined;
  const line = source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1;
  // Node picks a port when `listen` names none; Bun binds its default, 3000.
  const absent = kind === "listen" ? "zero" : "default";
  const object = first === undefined ? undefined : unwrap(ts, first);
  if (
    kind !== "createProxyServer" &&
    object !== undefined &&
    ts.isObjectLiteralExpression(object)
  ) {
    const port = portProperty(ts, object);
    return {
      file,
      kind,
      line,
      shape: portShape(ts, port, absent),
      text: `port: ${port === undefined ? "(absent)" : shown(source, port)}`,
    };
  }
  return { file, kind, line, shape: portShape(ts, first, absent), text: shown(source, first) };
}

/**
 * Every bind site written in a `*.test.ts` file under `src/` — the declaration
 * scan's file set. `typescript` is loaded here, lazily: `declaredPortRows` is
 * read synchronously by the suite that draws, and must not pay for a parser.
 */
export async function bindSites(): Promise<BindSite[]> {
  const ts = await import("typescript");
  const sites: BindSite[] = [];
  for (const file of collectTestFiles(SRC_ROOT)) {
    const text = readFileSync(file, "utf8");
    // Exact pre-filter: each of the three callees spells one of these tokens in
    // the source, so a file without any of them has no site to find.
    if (!BIND_TOKENS.some((token) => text.includes(token))) continue;
    const rel = file
      .slice(SRC_ROOT.length + 1)
      .split(sep)
      .join("/");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const aliases = new Set(["createProxyServer"]);
    const collectAliases = (node: TsNode): void => {
      if (ts.isImportSpecifier(node) && node.propertyName?.text === "createProxyServer") {
        aliases.add(node.name.text);
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(source);
    const visit = (node: TsNode): void => {
      if (ts.isCallExpression(node)) {
        const kind = bindKindOf(ts, node.expression, aliases);
        if (kind !== undefined) sites.push(siteOf(ts, source, node, kind, rel));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

/**
 * One line per site that claims something other than an OS-assigned port:
 * a non-zero literal anywhere, a drawn value outside {@link BIND_DRAW_FILES}, a
 * `Bun.serve` with no port. Also names an exempt file that no longer draws —
 * the exemption would then hide more than it shows.
 */
export function bindViolations(sites: readonly BindSite[]): string[] {
  const exempt = new Set(BIND_DRAW_FILES);
  const drawsIn = new Set(sites.filter((site) => site.shape === "draw").map((site) => site.file));
  const lines: { file: string; line: number; text: string }[] = [];
  for (const site of sites) {
    if (site.shape === "zero" || site.shape === "path") continue;
    if (site.shape === "draw" && exempt.has(site.file)) continue;
    const call = `${site.kind}(${site.text})`;
    lines.push({
      file: site.file,
      line: site.line,
      text: `${call} — ${reasonFor(site)}`,
    });
  }
  for (const file of exempt) {
    if (drawsIn.has(file)) continue;
    lines.push({
      file,
      line: 0,
      text: "exempt in BIND_DRAW_FILES but binds no drawn port — remove the exemption",
    });
  }
  return lines
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .map(({ file, line, text }) => `${file}:${line} ${text}`);
}

function reasonFor(site: BindSite): string {
  if (site.shape === "literal") {
    return "a fixed port: pass 0 and read the port back from the server (#1702)";
  }
  if (site.shape === "default") {
    return "no port at this site, so Bun.serve binds its default, 3000: pass port: 0";
  }
  return "the port is not the literal 0: bind 0 and read it back; a deliberate draw goes to BIND_DRAW_FILES, with its reason";
}
