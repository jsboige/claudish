import { contextLimitMarginTokens, estimateClampTokens } from "./context-overflow.js";

/** Bound only the ingress's own placeholder, never a limit supplied by a client. */
export function boundIngressDefault(
  request: any,
  outputLimit: number | undefined,
  contextLimit: number | undefined
): void {
  const asked = request?.max_tokens;
  if (typeof asked !== "number" || !Number.isFinite(asked) || asked <= 0) return;
  let cap = asked;
  if (typeof outputLimit === "number" && Number.isFinite(outputLimit) && outputLimit > 0) {
    cap = Math.min(cap, Math.floor(outputLimit));
  }
  if (typeof contextLimit === "number" && Number.isFinite(contextLimit) && contextLimit > 0) {
    const estimate = estimateClampTokens(request);
    const remaining = Math.floor(contextLimit - estimate - contextLimitMarginTokens(estimate));
    // As on main (#441), do not turn an over-window refusal into a tiny successful answer.
    if (remaining >= Math.min(asked, 4096)) cap = Math.min(cap, remaining);
  }
  if (cap >= asked || cap < 1) return;
  request.max_tokens = cap;
  const budget = request.thinking?.budget_tokens;
  if (typeof budget === "number" && budget >= cap) {
    if (cap <= 1024) delete request.thinking;
    else request.thinking.budget_tokens = cap - 1;
  }
}
