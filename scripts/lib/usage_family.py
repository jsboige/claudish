#!/usr/bin/env python3
"""usage_family.py — the reference pass's provider-family rule, for the concordance (#1699).

The definition of done of #116 asks that a backfilled day agree, within
±2 %, with an INDEPENDENT pass on the same captures. That pass (the
coordinator's, 13/12 — #116 comment 7671299152) counts by provider family
under the rule below. A concordance can only be read on one axis, so this
module is that rule, word for word, and the backfill's report counts with
it: an offset on the real corpus then reads as a pairing difference or a
rule difference, never as noise.

It classifies the SERVED model (the `<model>` of the `resp-*.sse` name) and,
for the rest, the capture's label (the wire/parser it names):

  * label `native`                -> Anthropic
  * model `gpt-…`                 -> OpenAI
  * model `zai-glm…`              -> Mistral
  * model `glm-…`                 -> z.ai
  * a MiniMax model               -> MiniMax
  * a `k3…` / `kimi…` model       -> Kimi
  * a model `…-1017`              -> Qwen Token Plan
  * any other `deepseek` model    -> DeepSeek PAYG
  * everything else               -> `other:<label>` (swift and frognano land there)

Two points the pass does not fix in writing, decided here so that a gap on
the real corpus reads as a rule and not as chance: the model is compared
CASE-INSENSITIVELY (`MiniMax-M3.1-Flash` must fall in MiniMax, or the family
of 13/12 would be empty), and `k3` / `kimi` / `minimax` are looked for
ANYWHERE in the name, `gpt-` / `zai-glm` / `glm-` at its start — the order
above decides a name that would satisfy two rules.

THIS IS A REPORT AXIS, NOT THE STORE'S. A `usage-ledger/1` line carries
`provider` (the label) and `model_served` and no family: the family is
recomputed from the line, never written into it. The store (grain B, #1698)
has its own normalisation, `scripts/lib/usage_dims.py` (PR #1703), and the
two rules DIFFER — measured 13/12 on the real 12/12 00:00Z→11:00Z corpus
(17 919 lines): 944 lines (5.27 %) get another family under B's rule, which
lets the WIRE decide where this one says `other:<wire>` — `other:openai`
(swift-1.5-27b 899, frognano-4b 15, mini 9) becomes OpenAI (+65.6 % on that
row) and `other:anthropic` (qwen3.8-flash 21) becomes Anthropic (+1.1 %).
Which rule the store answers with is the coordinator's arbitration; until
it is given, both are named for what they are and the gap is measured.
"""

import re

_OWN_PREFIX = re.compile(r"^(gpt-|zai-glm|glm-)")


def family_of(label, model):
    """`other:<label>` for anything no rule names — never `None`: an unknown
    model is a visible family, not a lost line."""
    label = label if isinstance(label, str) else ""
    model = model if isinstance(model, str) else ""
    low = model.lower()
    if label == "native":
        return "Anthropic"
    m = _OWN_PREFIX.match(low)
    if m:
        return {"gpt-": "OpenAI", "zai-glm": "Mistral", "glm-": "z.ai"}[m.group(1)]
    if "minimax" in low:
        return "MiniMax"
    if "k3" in low or "kimi" in low:
        return "Kimi"
    if low.endswith("-1017"):
        return "Qwen Token Plan"
    if "deepseek" in low:
        return "DeepSeek PAYG"
    return "other:%s" % (label or "-")
