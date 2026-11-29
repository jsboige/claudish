/**
 * #1263 — the container healthcheck answers LIVENESS, not "serving".
 *
 * WHY (measured 2026-11-29 03:27:54Z, ai-01's seat)
 * ----------------------------------------------------
 * `/health` answers **503 `{"status":"stalled", …}`** while a stream is in
 * flight and none of them has progressed for `CLAUDISH_STALL_THRESHOLD_MS`
 * (default 180 000 ms). The compose healthcheck was
 * `wget -qO- http://0.0.0.0:3000/health`: busybox `wget` exits non-zero on a
 * server error and prints no body, so a STALL — a verdict about the WORK, not
 * about the PROCESS — turned the container `unhealthy`. A host-side autoheal
 * container (`AUTOHEAL_CONTAINER_LABEL=all`) restarted the sidecar on that
 * state, with no drain: 6 streams cut.
 *
 * WHAT THIS FILE IS
 * -----------------
 * The command the compose file and the Dockerfile point their healthcheck at.
 * It asks ONE question: **does the proxy still answer?** Any HTTP answer
 * whose body is the proxy's health document — 200 `ok`, 503 `stalled`,
 * whatever verdict is inside — means the process is ALIVE. No answer
 * (connection refused, timeout, nothing listening on the port) means it is
 * not, and only that makes the container unhealthy.
 *
 * The stall verdict stays where it belongs: on `/health`, for the readers that
 * know how to read it (`claudish-mode-watch.ps1` reads the 503 body,
 * `claudish-drain.ps1` reads the counters, `eventloop-sampler.ps1` handles
 * `status: stalled` explicitly). This file never re-decides whether the proxy
 * is SERVING — a liveness check that answers "the engine works" is exactly
 * the signal `docs/reference/relay-diagnosis-protocol.md` §"A healthcheck
 * answers 'this process is alive', not 'the engine works'" condemns.
 *
 * The change rides each seat's next drained recreate: the image content
 * changes (this file is under `packages/cli/src`, which the Dockerfile
 * copies), so the healthcheck command only exists in the next image — and
 * the compose file changes with it.
 */

/** `alive` = the proxy answered with its health document. `dead` = it did not answer. */
export type LivenessVerdict = "alive" | "dead";

/** The URL the healthcheck asks. Overridable by argv (compose pins the port). */
export const DEFAULT_HEALTH_URL = "http://127.0.0.1:3000/health";

/**
 * Is this body the proxy's health document?
 *
 * A JSON OBJECT is the proxy's health document, whatever verdict it carries
 * (`ok`, `degraded`, `stalled`). A body that is not a JSON object is not an
 * answer from our proxy — an HTML error page from something else listening
 * on the port, or an empty body from a socket that accepted and gave up.
 */
export function classifyHealthBody(body: string): LivenessVerdict {
  if (typeof body !== "string" || body.trim() === "") return "dead";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "dead";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "dead";
  return "alive";
}

export interface LivenessProbeOptions {
  /** Where to ask. Default `DEFAULT_HEALTH_URL`. */
  url?: string;
  /** Deadline for the answer. Default 4000 ms (compose timeout is 5 s). */
  timeoutMs?: number;
  /** Injection seam for tests (never `Bun.serve` — #604). */
  fetchImpl?: typeof fetch;
}

/**
 * Ask the proxy whether it is alive. Never throws: an unreachable proxy is a
 * verdict (`dead`), not an exception — a healthcheck that crashes reads as a
 * broken healthcheck, and Docker counts that as a failure only by accident.
 */
export async function probeLiveness(options: LivenessProbeOptions = {}): Promise<LivenessVerdict> {
  const url = options.url ?? DEFAULT_HEALTH_URL;
  const timeoutMs = options.timeoutMs ?? 4000;
  const doFetch = options.fetchImpl ?? ((u: string, i?: RequestInit) => globalThis.fetch(u, i));

  let response: Response;
  try {
    response = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    // No answer at all: connection refused, DNS, timeout, aborted.
    return "dead";
  }

  let body: string;
  try {
    body = await response.text();
  } catch {
    // An answer that cannot be read is not an answer.
    return "dead";
  }
  return classifyHealthBody(body);
}

/**
 * The URL this process was asked to probe: argv first, then the default.
 *
 * NO ENV OVERRIDE — and the reason is a pin, not taste. The compose env
 * coverage test (#310) refuses any `CLAUDISH_*` name the code reads but
 * `docker-compose.yml` does not inject: a name absent from `environment:`
 * never reaches a container, so an env override here would be a knob nobody
 * can turn. It was caught there (CI, PR #1267 first run). The container
 * always serves 3000 internally (compose pins `--port 3000`); a caller that
 * needs another URL passes it on argv.
 */
export function resolveHealthUrl(argv: string[] = process.argv): string {
  const fromArgv = argv.slice(2).find((a) => a.startsWith("http"));
  if (fromArgv) return fromArgv;
  return DEFAULT_HEALTH_URL;
}

if (import.meta.main) {
  const url = resolveHealthUrl();
  const verdict = await probeLiveness({ url });
  process.stdout.write(`${verdict} ${url}\n`);
  process.exit(verdict === "alive" ? 0 : 1);
}
