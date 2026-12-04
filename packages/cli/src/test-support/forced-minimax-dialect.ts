/**
 * `MiniMaxModelDialect` with the emit-side thinking filter OFF — the shape
 * `forced` (and `effort` / `default-effort`) gives it on main (#295).
 *
 * The two filters of the #324 B1 chain open together: `shouldFilterThinking()`
 * decides whether the model's own block reaches the CLIENT, and
 * `preserveThinkingBlock()` decides whether the block the client echoes back
 * survives the history strip. The inbound half is gated on the outbound one
 * (coordinator review, #1362), so the shape-discrimination rows must run
 * against the dialect state where that filter is closed.
 *
 * v14 has no `CLAUDISH_MINIMAX_THINKING`: its `shouldFilterThinking()` returns
 * `true` unconditionally, so the gate never opens in production there and the
 * exemption is byte-equivalent to main's `passthrough` default. Overriding the
 * one method is the smallest way to reproduce the state main's `forced`
 * produces, without porting the policy knob (that is #295/#324 landing debt).
 */
import { MiniMaxModelDialect } from "../adapters/minimax-model-dialect.js";

export class ForcedMiniMaxDialect extends MiniMaxModelDialect {
  override shouldFilterThinking(): boolean {
    return false;
  }
}
