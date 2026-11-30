# #1209 2/2 — the runtime is a CAPABILITY here, not a build preference: bun 1.3
# never surfaces a `stream:false` client's departure, bun >= 1.4 does (measured
# 2026-11-26 on the official images, same hono/@hono-node-server). The rest of
# the fix is inert on 1.3, so this image carries the floor rather than leaving
# the fleet on a runtime its CI does not test (test.yml pins 1.4.0).
FROM oven/bun:1.4-alpine

WORKDIR /app

# Copy workspace structure
COPY package.json ./
COPY scripts/postinstall.cjs ./scripts/postinstall.cjs
COPY packages/cli/package.json ./packages/cli/package.json

# Copy source
COPY packages/cli/src ./packages/cli/src
COPY packages/cli/bin ./packages/cli/bin
COPY packages/cli/tsconfig.json ./packages/cli/tsconfig.json
COPY packages/cli/scripts ./packages/cli/scripts

# Install deps (skip lockfile — partial workspace)
RUN bun install --production --no-save

# #1140 — the git revision this image is built from (compose build.args feeds
# it from `git rev-parse HEAD`; "unknown" outside the docker path). Placed here
# so an arg change busts only this RUN's cache onward, not bun install above.
ARG CLAUDISH_REVISION=unknown

# Generate version file (bakes VERSION + REVISION into src/version.ts)
RUN bun run packages/cli/scripts/generate-version.ts 2>/dev/null || true

# Expose proxy port
EXPOSE 3000

# Config directory
VOLUME /root/.claudish

# #1263 — LIVENESS, not "serving". `/health` answers 503 {"status":"stalled"}
# while a stream is in flight with no progress for CLAUDISH_STALL_THRESHOLD_MS;
# busybox wget exits non-zero on a server error, so that stall turned the
# container `unhealthy` and a host-side autoheal restarted the sidecar WITHOUT
# a drain (6 streams cut, 2026-11-29 03:27Z, ai-01's seat). The probe below
# asks one question — does the proxy still answer? — and runs inside the image
# (packages/cli/src is copied, and bun IS the runtime), so it needs no extra
# tool. The stall verdict stays on /health for the readers that read it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun run packages/cli/src/fork/server/healthcheck-liveness.ts

ENTRYPOINT ["bun", "run", "packages/cli/src/fork/server/standalone-proxy.ts"]
CMD ["--port", "3000"]
