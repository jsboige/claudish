"""One lane/plan table for the consumption readers (#1556).

Before this module the two readers each wrote the mapping: a served id could
read `ds@ PAYG` in traffic-consumption.py and `prepaid` in payg-by-role.py
(the Qwen Token Plan alias). One row now carries the lane label (the traffic
reader's vocabulary) and the plan (payg-by-role.py's value), joined on the
served id; the lookup order is the #1543/#1547 one — explicit id first, family
fallback second. `BARE_ROLE_RE` comes from bare_roles.py (#555/#583) so the
native bare-role vocabulary stays single-sourced too.

Both readers keep their public names (`lane_for`, `plan_of`, `PLAN`,
`EXACT_LANES`, `LANES`, `NO_CACHE_LANES`): no caller changes, no output change.

#1801: `TOKEN_PLAN_BUILDS` and `is_token_plan_build()` are the ONE statement
of which DeepSeek-spelled ids the Qwen Token Plan serves. usage_dims.py (the
usage store) and usage_family.py (the reference pass) read them through the
predicate, so no reader carries the literal a second time.
"""
import os
import re
import sys

# `bare_roles` is a sibling file, and the readers load THIS module by path
# (spec_from_file_location), which puts no directory on sys.path for it: the
# line below puts scripts/lib first for whoever loads the module. Harmless
# today because no module there shadows a standard-library name (measured
# 08/12 on #1556: 8 modules, 0 stdlib names). A file named like a stdlib
# module added to scripts/lib would then shadow it in every reader process.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bare_roles import BARE_ROLE_RE

# Qwen Token Plan builds (#1547, #1801): PREPAID ids spelled like a PAYG
# family. The plan changed its build name and the readers, keyed on the one
# `-1017` literal, read the next ones as DeepSeek PAYG. #1801 measured the
# hub's usage ledger 15/12 06:58Z -> 18/12 15:14Z (211 305 lines, 0
# unparsable): the `qwen-token-plan` lane served `deepseek-v4.1-flash-1214`
# (the probes of 18/12) and the unversioned `deepseek-v4.1-flash` (3 seats),
# while `ds@`/`deepseek` PAYG served only `deepseek-flash` and
# `deepseek-v4-flash` -- not one dated `deepseek-v4.1-flash-*`.
#
# The list is EXPLICIT, never a date pattern: a `\d{4}` rule would read a
# PAYG twin of the plan's build as prepaid, and PAYG counted as prepaid is
# the one error a consumption reader must not make. The next build
# (`-1024`...) is added here, with its review. FALSIFICATION: the day `ds@`
# serves one of these ids, the row hides a PAYG leak and must be split -- the
# served name alone cannot tell the two lanes.
#
# ONE list for the three readers (lane_for/plan_of here, usage_dims.py,
# usage_family.py): the predicate below is the only way they read it.
TOKEN_PLAN_BUILDS = (
    "deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1214",
    "deepseek-v4.1-flash",
)


def is_token_plan_build(model):
    """True for a build of TOKEN_PLAN_BUILDS, compared trimmed and lower-cased.

    A usage line and a capture name carry the id lower-cased (measured
    18/12 on the hub: `anthropic-deepseek-v4.1-flash-1214.sse`); the fold is
    here once, so a reader normalises nothing before asking. Anything that
    is not a string is not a build: the predicate never raises.
    """
    return (isinstance(model, str)
            and model.strip().lower() in TOKEN_PLAN_BUILDS)


# served id -> (lane label, plan)
EXACT_ROWS = {
    # Qwen Token Plan builds: PREPAID ids spelled like a PAYG family. Read
    # before every family rule (#1547) — plan_of() has the same order (#1543).
    # One row per build of TOKEN_PLAN_BUILDS (#1801: the `-1017` literal
    # alone read the 1214 build and the unversioned id as PAYG).
    **{build: ("qwen-token-plan", "prepaid") for build in TOKEN_PLAN_BUILDS},
    # --- forfaits ---
    "glm-5.3": ("gc@ GLM Coding", "prepaid"),
    "glm-5.2": ("gc@ GLM Coding", "prepaid"),
    # GLM Coding plan (the direct z.ai lane, same account as 5.3)
    "glm-5.4": ("gc@ GLM Coding", "prepaid"),
    "glm-4.5-air": ("gc@ GLM Coding", "prepaid"),
    "MiniMax-M3.1-Flash": ("mmc@ MiniMax", "prepaid"),
    "MiniMax-M3": ("mmc@ MiniMax", "prepaid"),
    "gpt-6.1-sol": ("cx@ Sol (OpenAI Pro)", "prepaid"),
    # The OpenAI Responses lane (capture tag `responses`), served from the
    # Codex/subscription account whose weekly credits the fleet tracks (the
    # same account as gpt-6.1-sol above). FALSIFICATION: if one of these is
    # ever served by a metered OpenAI API key, this row hides a PAYG leak and
    # must be split — the captured model name alone cannot tell the two.
    "gpt-6-luna": ("cx@ Luna (OpenAI Pro)", "prepaid"),
    "gpt-6.1-terra": ("cx@ Terra (OpenAI Pro)", "prepaid"),
    "gpt-6.2-sol": ("cx@ Sol (OpenAI Pro)", "prepaid"),
    # Kimi forfait is cancelled (27/10) but the rung still exists on some seats:
    # labelled apart so it can never be read as "forfait still paying".
    "k3.1-pro": ("kc@ Kimi Coding", "forfait-cancelled"),
    "kimi-k3": ("kc@ Kimi Coding", "forfait-cancelled"),
    # --- local engines (free) ---
    "swift-1.5-27b": ("vllm@ swift (local)", "local"),
    "swift-1.5-27b-no-thinking": ("vllm@ swift (local)", "local"),
    # A local engine since #746 (payg-by-role.py). The `^qwen` family rule
    # below would name it `qwen-token-plan`; #1571 measured it on the hub:
    # 3 requests in 24 h to 08/12 10:05Z, each served as `swift-1.5-27b` by
    # `vllm-myia@swift-1.5-27b`, no cache field, id absent from the Token
    # Plan's model list. The row now carries the local-engine label — an
    # explicit id is read before every family rule (#1543/#1547).
    "qwen3.6-35b-a3b": ("vllm@ swift (local)", "local"),
    "frognano-4b": ("frognano-4b", "local"),
    # Mellum on myia-po-2026 (`:5027`, custom endpoint `mellum`) — a local
    # engine with no metered plan. #1583 measured it on the hub: 240 requests
    # in the window 11:51:17Z -> 13:51:17Z on 08/12 (the po-2028:vllm pilot
    # for vllm#663) read `unknown` — no row here, no family rule either. The
    # bare id answers 403 at the hub by design; `mellum@po2026-mellum-awq` is
    # the documented form there.
    "po2026-mellum-awq": ("mellum@po2026 (local)", "local"),
    # --- PAYG (metered) ---
    "deepseek-flash": ("ds@ PAYG", "payg"),
    # the RSM condensation client names it directly (#713)
    "deepseek-v4-flash": ("ds@ PAYG", "payg"),
    "deepseek-chat": ("ds@ PAYG", "payg"),
    "deepseek-reasoner": ("ds@ PAYG", "payg"),
    # 18 responses 04:10-04:29Z on 07/12 read `unknown` (#1532)
    "deepseek-v4-pro": ("ds@ PAYG", "payg"),
}

PLAN = {mid: plan for mid, (_lane, plan) in EXACT_ROWS.items()}
EXACT_LANES = {mid: lane for mid, (lane, _plan) in EXACT_ROWS.items()}

# Order matters: first match wins. #564/#1547 rows keep their rationale.
FAMILY_ROWS = [
    (re.compile(r"^glm-"), "gc@ GLM Coding"),
    (re.compile(r"^MiniMax", re.I), "mmc@ MiniMax"),
    (re.compile(r"^qwen", re.I), "qwen-token-plan"),
    (re.compile(r"^deepseek", re.I), "ds@ PAYG"),
    # #564: survives minor/major bumps — `gpt-5.6-sol` pinned the lane,
    # `gpt-6.1-sol` (post-#307 served id) fell through to an unnamed lane.
    (re.compile(r"^gpt-[5-9][.\d]*-sol|^codex", re.I), "cx@ Sol (OpenAI Pro)"),
    # #1547: one lane per Codex variant — Terra and Luna were unnamed lanes
    # (the served id stood as its own lane name). Same plan as Sol.
    (re.compile(r"^gpt-[5-9][.\d]*-terra", re.I), "cx@ Terra (OpenAI Pro)"),
    (re.compile(r"^gpt-[5-9][.\d]*-luna", re.I), "cx@ Luna (OpenAI Pro)"),
    # #1547: the local engine lane (`vllm` is the built-in vLLM provider).
    (re.compile(r"^swift", re.I), "vllm@ swift (local)"),
    # #1547: Kimi Coding (`kc`). FALSIFICATION: a `kimi-*` id served by the
    # metered Moonshot API would read as the Coding plan — the served name
    # alone cannot tell the two; split this row the day that lane exists.
    (re.compile(r"^k3|^kimi", re.I), "kc@ Kimi Coding"),
    (re.compile(r"^claude-"), "native-anthropic"),
    # #555: a bare role name as the SERVED model only happens on the native
    # lane (every other lane serves its resolved target id); the native pin
    # (#218) normally rewrites it to `claude-*`, this catches the unpinned case.
    # Vocabulary shared with harness-injection-measure.py (bare_roles.py) —
    # mutating the constant reddens both suites (#583 note).
    (BARE_ROLE_RE, "native-anthropic"),
]

# The plan of an unlisted id, deliberately narrow family fallbacks (#1542).
# The deepseek-* fallback MUST stay below the EXACT_ROWS lookup: the Qwen
# prepaid alias is spelled like a PAYG id. Without it the next unlisted
# DeepSeek id reads `unknown` and drops out of the PAYG share (#1532).
PLAN_FAMILY = [
    (re.compile(r"^deepseek-"), "payg"),
    (re.compile(r"^(?:glm-|zai-glm-)"), "prepaid"),
    # `z-ai_glm-*` is the OpenRouter CATALOGUE spelling (`z-ai/glm-4.5-air`,
    # `/` flattened to `_` in capture filenames), not the z.ai forfait lane.
    # Measured on the wire 14/11 (review c.6891755835): the client sends bare
    # `glm-4.5-air`, the hub's vendor-prefix resolution maps it to the
    # OpenRouter entry, and the response is served `z-ai_glm-4.5-air` with
    # parser=openai (req-1-18737-2026-11-14T15-20-21-500Z-direct.json, an RSM
    # condensation checkpoint). OpenRouter bills per token: PAYG. The bare
    # `glm-4.5-air` above stays prepaid — that spelling is the z.ai direct lane.
    (re.compile(r"^z-ai_glm-"), "payg"),
    (re.compile(r"^MiniMax-"), "prepaid"),
]

# Wire-openai lanes report no cache field (traffic-consumption.py trap 3):
# hit% = n/a, an absence of data, not a 0% failure. #1556: `qwen-token-plan`
# is served by the qwen-token-plan custom endpoint, an OpenAI-compatible lane
# like GLM and DeepSeek, so its rows read n/a for the same absence.
NO_CACHE_LANES = {"gc@ GLM Coding", "ds@ PAYG", "qwen-token-plan"}


def lane_for(model):
    """The reader's lane label for a SERVED id; the id itself when unnamed."""
    exact = EXACT_LANES.get(model)
    if exact is not None:
        return exact
    for rx, lane in FAMILY_ROWS:
        if rx.match(model):
            return lane
    return model


def plan_of(model: str) -> str:
    """prepaid | payg | local | native | forfait-cancelled | unknown."""
    if not model:
        return "unknown"
    if model in PLAN:
        return PLAN[model]
    if model.startswith("claude-"):
        return "native"
    for rx, plan in PLAN_FAMILY:
        if rx.match(model):
            return plan
    return "unknown"
