#!/usr/bin/env python3
"""Pins for scripts/config-view.py, the allowlist reader of a claudish config.

No real config, no real credential: every secret below is derived at run time
from sha256 of a label, so the file carries nothing a scanner could mistake
for a live key. Each refusal pin has a POSITIVE CONTROL next to it, the
legitimate value it must still print. A reader that redacts everything passes
every "never printed" assertion and is useless.

THE TRAPS EACH PIN HOLDS (the wrong-but-plausible output it would produce):
  T1 the founding incident (29/11): a value under `apiKeys.VLLM_API_KEY`. A
     denylist on `apikey|"key"|token|secret` does not match `API_KEY` with an
     underscore in between, so the value came out.
  T2 an allowlisted key does not make its value safe: a `url` can carry
     userinfo, a query string or a token as a path segment.
  T3 a map keyed BY the secret (inbound keys): the key NAME is the credential.
  T4 an allowlisted subtree (`models`) holding a token-shaped string.
  T5 an error path printing the file content (JSONDecodeError.doc).
  T6 `--path` to a missing segment echoing a secret-shaped segment back.
  T7 a `.env` file opened because it was named on the command line.
"""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
import types

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "config-view.py"

spec = importlib.util.spec_from_file_location("config_view", SCRIPT)
cv = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(cv)

FAILURES: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        print(f"ok - {name}")
    else:
        FAILURES.append(f"{name}: {detail}")
        print(f"not ok - {name}: {detail}")


def hexsecret(label: str, n: int = 32) -> str:
    return hashlib.sha256(label.encode()).hexdigest()[:n]


def lettersecret(label: str, n: int = 40) -> str:
    return "".join(chr(97 + b % 26) for b in hashlib.sha256(label.encode()).digest() * 2)[:n]


S_VLLM = hexsecret("vllm")                 # T1
S_EP = hexsecret("endpoint-apikey", 48)
S_USER = hexsecret("userinfo")             # T2
S_QUERY = hexsecret("query")
S_SEG = hexsecret("path-seg", 40)
S_INBOUND = "lowentropysecretx"            # T3: low-entropy, name-shaped on purpose
S_MODELS = hexsecret("models")             # T4
S_B64 = hexsecret("b64", 20) + "+/Zm9vYmFy=="
S_LETTERS = lettersecret("letters")
S_NOTES = hexsecret("notes")

SECRETS = [S_VLLM, S_EP, S_USER, S_QUERY, S_SEG, S_INBOUND, S_MODELS, S_B64, S_LETTERS, S_NOTES]

CONFIG = {
    "apiKeys": {"VLLM_API_KEY": S_VLLM, "KIMI_CODING_API_KEY": S_LETTERS},
    "endpoints": {"VLLM_BASE_URL": "https://api.medium.example.io/v1"},
    "customEndpoints": {
        "vllm-myia": {
            "url": "https://api.medium.example.io/v1",
            "format": "openai",
            "apiKey": "${VLLM_API_KEY}",
            "models": ["swift-1.5-27b", "qwen3.6-35b-a3b", S_MODELS],
            "contextLimit": 262144,
            "deriveContextLimit": True,
            "maxConcurrency": 10,
            "clientAttribution": True,
        },
        "leaky": {
            "url": f"https://user:{S_USER}@api.example.io/v1/{S_SEG}/chat?key={S_QUERY}",
            "apiKey": S_EP,
            "name": S_B64,
            "notes": f"rotated on 28/11, value {S_NOTES}",
        },
    },
    "inboundKeys": {S_INBOUND: "guest"},
    "modelMap": {"haiku": "vllm-myia@swift-1.5-27b!own", "fable": "claude-fable[1m]",
                 "sonnet": "qwen-token-plan@deepseek-v4.1-flash-1017"},
    "routing": {"*": []},
}


def run(argv: list[str]) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = cv.main(argv)
    return rc, out.getvalue(), err.getvalue()


def leaked(text: str) -> list[str]:
    return [s[:6] + "…" for s in SECRETS if s in text]


with tempfile.TemporaryDirectory() as d:
    cfg = os.path.join(d, "config.json")
    with open(cfg, "w", encoding="utf-8") as f:
        json.dump(CONFIG, f)

    rc, out, err = run([cfg])
    lines = set(out.splitlines())
    check("full view exits 0", rc == 0, f"rc={rc} err={err!r}")
    check("full view leaks no planted secret (T1-T4)", not leaked(out + err), str(leaked(out + err)))

    # T1 + control: the key NAME prints, the value is reduced to len + fp.
    check("T1 value under apiKeys.VLLM_API_KEY is reduced to len+fp",
          f"/apiKeys/VLLM_API_KEY = <str len=32 fp={cv.fp(S_VLLM)}>" in lines, out)
    check("control: env reference prints verbatim",
          "/customEndpoints/vllm-myia/apiKey = ${VLLM_API_KEY}" in lines, out)

    # Positive controls: the facts a lane opens the config for.
    for want in (
        "/customEndpoints/vllm-myia/url = https://api.medium.example.io/v1",
        "/customEndpoints/vllm-myia/format = openai",
        "/customEndpoints/vllm-myia/models[0] = swift-1.5-27b",
        "/customEndpoints/vllm-myia/models[1] = qwen3.6-35b-a3b",
        "/customEndpoints/vllm-myia/maxConcurrency = 10",
        "/customEndpoints/vllm-myia/contextLimit = 262144",
        "/customEndpoints/vllm-myia/deriveContextLimit = true",
        "/endpoints/VLLM_BASE_URL = https://api.medium.example.io/v1",
        "/modelMap/haiku = vllm-myia@swift-1.5-27b!own",
        "/modelMap/fable = claude-fable[1m]",
        "/modelMap/sonnet = qwen-token-plan@deepseek-v4.1-flash-1017",
        "/routing/* = []",
    ):
        check(f"control: prints {want.split(' = ')[0]}", want in lines, out)

    # T2: an allowlisted url keeps host and safe path only.
    leaky_url = [l for l in out.splitlines() if l.startswith("/customEndpoints/leaky/url = ")]
    check("T2 url with userinfo/query/token segment is rebuilt",
          leaky_url == [f"/customEndpoints/leaky/url = https://api.example.io/v1/<seg fp={cv.fp(S_SEG)}>/chat <userinfo+query withheld>"],
          str(leaky_url))
    check("T2 a non-allowlisted free-text leaf is reduced",
          any(l.startswith("/customEndpoints/leaky/notes = <str len=") for l in lines), out)
    check("T2 an allowlisted `name` holding a base64-shaped value is reduced",
          f"/customEndpoints/leaky/name = <str len={len(S_B64)} fp={cv.fp(S_B64)}>" in lines, out)

    # T3: a map keyed by the credential.
    check("T3 key name under an inbound parent is fingerprinted",
          f"/inboundKeys/<key len={len(S_INBOUND)} fp={cv.fp(S_INBOUND)}> = <str len=5 fp={cv.fp('guest')}>" in lines, out)

    # T4: allowlisted subtree, token-shaped element.
    check("T4 token-shaped element of models is reduced",
          f"/customEndpoints/vllm-myia/models[2] = <str len=32 fp={cv.fp(S_MODELS)}>" in lines, out)

    # --path, and T6 on a missing segment.
    rc, out, err = run([cfg, "--path", "/customEndpoints/vllm-myia"])
    check("--path selects one endpoint", rc == 0 and out.splitlines()[0].startswith("/customEndpoints/vllm-myia/"), out)
    check("--path output stays inside the subtree", all(l.startswith("/customEndpoints/vllm-myia/") for l in out.splitlines()), out)
    rc, out, err = run([cfg, "--path", f"/customEndpoints/{S_SEG}"])
    check("T6 missing path exits 3", rc == 3, f"rc={rc}")
    check("T6 missing path does not echo a token-shaped segment", S_SEG not in out + err, err)

    # --names-only prints no value at all.
    rc, out, err = run([cfg, "--names-only"])
    check("--names-only leaks nothing", not leaked(out + err), str(leaked(out + err)))
    check("--names-only prints no ' = ' value line except empty containers",
          all(" = " not in l or l.endswith(("= []", "= {}")) for l in out.splitlines()), out)

    # T5: a broken file holding a secret.
    bad = os.path.join(d, "broken.json")
    with open(bad, "w", encoding="utf-8") as f:
        f.write('{"apiKeys": {"X_API_KEY": "' + S_VLLM + '",, }')
    rc, out, err = run([bad])
    check("T5 broken JSON exits 2", rc == 2, f"rc={rc}")
    check("T5 the parse error does not print the content", S_VLLM not in out + err, err)

    # T7: a .env file is refused before it is opened.
    env = os.path.join(d, ".env")
    with open(env, "w", encoding="utf-8") as f:
        f.write(f"VLLM_API_KEY={S_VLLM}\n")
    rc, out, err = run([env])
    check("T7 a .env file is refused with exit 2", rc == 2 and "refused" in err, f"rc={rc} err={err!r}")
    check("T7 nothing of the .env reaches the output", S_VLLM not in out + err, err)

# Unit-level pins on the shape predicate (controls first).
for ok_name in ("swift-1.5-27b", "MiniMax-M3.1-Flash", "cx@gpt-6.1-terra", "role:sonnet", "glm-*", "*"):
    check(f"name_shaped accepts {ok_name}", cv.name_shaped(ok_name))
for bad_name in (hexsecret("u1"), lettersecret("u2"), "a=b", "", "x" * 97):
    check(f"name_shaped refuses a {len(bad_name)}-char token-shaped string", not cv.name_shaped(bad_name))

# ---------------------------------------------------------------------------
# The review of 29/11 (ai-01 CR, comment 7251871149): nine adversarial probes
# against this reader, seven of which printed the fake value. They are pins
# here, and each of the two fixes has a mutant the pins kill.
#
# LOW is 13 letters: below both thresholds of token_shaped_run, and
# name-shaped, so only the guards under test can stop it. It is derived at
# run time, so this file still holds nothing that looks like a key.
# ---------------------------------------------------------------------------
LOW = lettersecret("low-entropy-userinfo", 13)
MASK = LOW[:6] + "..."

PROBES = {
    "R1": {"x": {"url": f"http://user:{LOW}@10.0.0.5:8000/v1"}},
    "R2": {"x": {"url": f"HTTP://user:{LOW}@10.0.0.5:8000/v1"}},
    "R3": {"x": {"baseUrl": f"Https://user:{LOW}@host.lan/v1"}},
    "R4": {"x": {"url": f"user:{LOW}@10.0.0.5:8000/v1"}},
    "R5": {"VLLM_BASE_URL": f"admin:{LOW}@host.lan"},
    "R6": {"x": {"url": f"HTTP://{LOW}@10.0.0.5:8000/v1"}},
    "R7": {"models": {"swift": {"apiKey": LOW}}},
    "R8": {"routing": {"x": [LOW]}},
    "R9": {"x": {"pin": 12345678901234567890}},
}
PROBE_WHAT = {
    "R1": "lower-case scheme, userinfo with a password (the baseline)",
    "R2": "upper-case scheme, userinfo with a password",
    "R3": "mixed-case scheme under baseUrl, userinfo with a password",
    "R4": "scheme-less userinfo under an allowlisted url",
    "R5": "scheme-less userinfo under a *_URL key",
    "R6": "upper-case scheme, userinfo WITHOUT a password",
    "R7": "credential-named leaf inside an allowlisted subtree",
    "R8": "low-entropy string under routing (a stated limit, not a probe)",
    "R9": "numeric credential (a stated limit, not a probe)",
}
# R8 and R9 are the two residual risks the review asked to be stated in the
# docstring and in the ops-scripts section: they print BY DESIGN, so they are
# not leak probes and they stay out of the mutant comparison.
LEAK_IDS = ["R1", "R2", "R3", "R4", "R5", "R6", "R7"]

_V4 = PROBES["R4"]["x"]["url"]
_V5 = PROBES["R5"]["VLLM_BASE_URL"]
EXPECTED = {
    "R1": "/x/url = http://10.0.0.5:8000/v1 <userinfo withheld>",
    "R2": "/x/url = http://10.0.0.5:8000/v1 <userinfo withheld>",
    "R3": "/x/baseUrl = https://host.lan/v1 <userinfo withheld>",
    "R4": f"/x/url = <str len={len(_V4)} fp={cv.fp(_V4)}>",
    "R5": f"/VLLM_BASE_URL = <str len={len(_V5)} fp={cv.fp(_V5)}>",
    "R6": "/x/url = http://10.0.0.5:8000/v1 <userinfo withheld>",
    "R7": f"/models/swift/apiKey = <str len={len(LOW)} fp={cv.fp(LOW)}>",
    "R8": f"/routing/x[0] = {LOW}",
    "R9": "/x/pin = 12345678901234567890",
}
PREFIX = {
    "R1": "/x/url = ", "R2": "/x/url = ", "R3": "/x/baseUrl = ", "R4": "/x/url = ",
    "R5": "/VLLM_BASE_URL = ", "R6": "/x/url = ", "R7": "/models/swift/apiKey = ",
    "R8": "/routing/x[0] = ", "R9": "/x/pin = ",
}


def view_of(mod, doc):
    return "\n".join(mod.view(doc))


def line_of(text, prefix):
    for l in text.splitlines():
        if l.startswith(prefix):
            return l
    return None


for pid in sorted(PROBES):
    text = view_of(cv, PROBES[pid])
    got = line_of(text, PREFIX[pid])
    check(f"{pid} ({PROBE_WHAT[pid]}) renders as stated",
          got == EXPECTED[pid], f"got {str(got).replace(LOW, MASK)!r}")
    if pid in LEAK_IDS:
        check(f"{pid} prints no fake value", LOW not in text,
              f"the fake value is in {str(got).replace(LOW, MASK)!r}")

# Controls: what a lane opens the config for keeps printing.
CONTROLS = {
    "the routing syntax provider@model:3": (
        {"modelMap": {"a": "provider@model:3"}}, "/modelMap/a = provider@model:3"),
    "the routing syntax or@deepseek/deepseek-r1": (
        {"modelMap": {"b": "or@deepseek/deepseek-r1"}}, "/modelMap/b = or@deepseek/deepseek-r1"),
    "a model id inside an allowlisted subtree": (
        {"models": {"swift": {"model": "swift-1.5-27b"}}}, "/models/swift/model = swift-1.5-27b"),
    "a host and a path under an upper-case scheme": (
        {"x": {"url": "HTTPS://host.lan/v1/chat"}}, "/x/url = https://host.lan/v1/chat"),
    "the subtree of an endpoint whose name merely CONTAINS a credential word": (
        {"customEndpoints": {"qwen-token-plan": {"baseUrl": "https://host.lan/v1"}}},
        "/customEndpoints/qwen-token-plan/baseUrl = https://host.lan/v1"),
}
for what, (doc, want) in CONTROLS.items():
    got = view_of(cv, doc).splitlines()
    check(f"control: {what} prints", want in got, str(got))

# A credential-named key holding an OBJECT redacts its leaves too.
_nested = {"models": {"swift": {"apiKey": {"v": LOW}}}}
check("a credential-named key holding an object redacts its leaves",
      line_of(view_of(cv, _nested), "/models/swift/apiKey/v = ")
      == f"/models/swift/apiKey/v = <str len={len(LOW)} fp={cv.fp(LOW)}>",
      view_of(cv, _nested).replace(LOW, MASK))

# ---------------------------------------------------------------------------
# #1296: the three fail-open paths left after #1261. Each is a shape in which
# a credential WOULD print; each was measured RED on aa7db9145 (the
# coordinator's review of 30/11) and is GREEN here. Each has a mutant that
# restores the OLD behaviour and turns the pin red.
# ---------------------------------------------------------------------------
N1_DOC = {"inboundKeys": {S_INBOUND: "guest"}}
# `plan_token_value` (#1310): caught by the LEAF rule only. Since point 5 the
# MAP rule also refuses `secret_value`, so that name alone no longer tells
# the two rules apart, and the M-E mutant needs a name that does.
N2_DOC = {"models": {"sonnet": {"secret_value": LOW, "plan_token_value": LOW}}}
N3_DOC = {"customEndpoints": {"x": {"url": "user:pa/ss@host"}}}
N_WHAT = {
    "N1": "the --path prefix printed a key name the whole view fingerprints",
    "N2": "a credential-named LEAF inside an allowlisted subtree printed its value",
    "N3": "a userinfo spanning a slash printed verbatim",
}
N_SECRET = {"N1": S_INBOUND, "N2": LOW, "N3": "user:pa/ss@host"}


def n_text(mod, pid):
    if pid == "N1":
        # The whole view already fingerprints that key: only the --path
        # prefix leaked it, so the probe goes through --path.
        return "\n".join(mod.view(N1_DOC, "inboundKeys/" + S_INBOUND))
    doc = N2_DOC if pid == "N2" else N3_DOC
    return "\n".join(mod.view(doc))


for pid in ("N1", "N2", "N3"):
    text = n_text(cv, pid)
    check(f"{pid} ({N_WHAT[pid]}) prints no credential",
          N_SECRET[pid] not in text,
          str(text).replace(LOW, MASK).replace(S_INBOUND, "lowentropy…"))

# Controls for N2: a name that merely CONTAINS a credential word is not a
# credential name, and the whole endpoint must stay readable.
N2_CONTROLS = {
    "a map key that merely contains a credential word keeps its subtree": (
        {"models": {"qwen-token-plan": {"model": "glm-5.2"}}},
        "/models/qwen-token-plan/model = glm-5.2"),
    "a leaf named tokenizer keeps its value": (
        {"models": {"sonnet": {"tokenizer": "bpe"}}}, "/models/sonnet/tokenizer = bpe"),
    "a leaf named author keeps its value": (
        {"models": {"sonnet": {"author": "j"}}}, "/models/sonnet/author = j"),
    "a leaf named secretariat keeps its value": (
        {"models": {"sonnet": {"secretariat": "k"}}}, "/models/sonnet/secretariat = k"),
    "a leaf named authorship keeps its value": (
        {"models": {"sonnet": {"authorship": "l"}}}, "/models/sonnet/authorship = l"),
}
for what, (doc, want) in N2_CONTROLS.items():
    got = view_of(cv, doc).splitlines()
    check(f"control: {what}", want in got, str(got))

# ---------------------------------------------------------------------------
# The mutants. An AC that says "a mutant is killed" is worth nothing unless
# the kill is reproducible: each mutant below removes ONE guard from the
# source, is loaded in memory, and must make exactly the probes of its own
# shape print the fake value again.
# ---------------------------------------------------------------------------
SOURCE = SCRIPT.read_text(encoding="utf-8")


def load_variant(snippets):
    src = SOURCE
    for old, new in snippets:
        hits = src.count(old)
        if hits != 1:
            raise AssertionError(f"snippet occurs {hits} time(s): {old!r}")
        src = src.replace(old, new)
    mod = types.ModuleType("config_view_mutant")
    mod.__file__ = str(SCRIPT)
    exec(compile(src, str(SCRIPT), "exec"), mod.__dict__)
    return mod


def leaking(mod, ids):
    return {i for i in ids if LOW in view_of(mod, PROBES[i])}


def leaking_1296(mod, ids):
    """The #1296 probes, each with its own secret (LOW is not the one in N1)."""
    out = set()
    for i in ids:
        if N_SECRET[i] in n_text(mod, i):
            out.add(i)
    return out


MUTANTS = [
    ("M-A, the scheme test back to lower-case only",
     [(r'SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*://")',
       r'SCHEME = re.compile(r"^[a-z]+://")')],
     {"R6"}),
    ("M-B, the userinfo guard removed from name_shaped",
     [("    if userinfo_shaped(s):", "    if False:")],
     {"R4", "R5"}),
    ("M-C, the credential-name denylist removed",
     [("    if under_cred or credential_leaf(key):", "    if under_cred:"),
      ("            cred = under_cred or credential_key(k)", "            cred = under_cred")],
     {"R7"}),
    # #1296, one mutant per fail-open path.
    ("M-D, the --path prefix rendered without its parent (the #1296 shape)",
     [('    rendered.append(render_key(seg, parent))', '    rendered.append(render_key(seg, None))')],
     {"N1"}),
    ("M-E, the leaf rule back to the last-word-only one (the #1296 shape)",
     [("    if under_cred or credential_leaf(key):", "    if under_cred or credential_key(key):")],
     {"N2"}),
    ("M-F, the userinfo test back to the per-segment one (the #1296 shape)",
     [("    return userinfo_spans_slash(s)", "    return False")],
     {"N3"}),
]

check("the review probes leak nothing on the fixed source",
      leaking(cv, LEAK_IDS) == set(), str(sorted(leaking(cv, LEAK_IDS))))
check("the #1296 probes leak nothing on the fixed source",
      leaking_1296(cv, ("N1", "N2", "N3")) == set(),
      str(sorted(leaking_1296(cv, ("N1", "N2", "N3")))))

for mname, snippets, expect in MUTANTS:
    try:
        variant = load_variant(snippets)
    except AssertionError as e:
        check(f"mutant {mname} applies to the source", False, str(e))
        continue
    if expect & {"N1", "N2", "N3"}:
        got = leaking_1296(variant, expect)
    else:
        got = leaking(variant, LEAK_IDS)
    check(f"mutant {mname} is killed by the pins", got == expect,
          f"leaking {sorted(got)}, expected {sorted(expect)}")

# Unit-level pins on the two new predicates (controls first).
for ok_name in ("provider@model:3", "or@deepseek/deepseek-r1", "role:sonnet", "cx@gpt-6.1-terra"):
    check(f"name_shaped accepts {ok_name}", cv.name_shaped(ok_name))
for bad_name in ("user:pass@host", "admin:secret@host", "http://user:pass@host"):
    check(f"name_shaped refuses the userinfo shape {bad_name!r}", not cv.name_shaped(bad_name))
for cred in ("apiKey", "API_KEY", "accessToken", "token", "secret", "password",
             "auth", "bearer", "x-api-key", "secretKey"):
    check(f"credential_key accepts {cred}", cv.credential_key(cred))
for ok_key in ("url", "baseUrl", "model", "models", "modelMap", "routing",
               "maxConcurrency", "format", "streamFormat"):
    check(f"credential_key refuses {ok_key}", not cv.credential_key(ok_key))
# A name that merely CONTAINS a credential word is not a credential name: it
# is the LAST word that counts (measured on a live seat config, where the
# wider rule hid the whole `qwen-token-plan` endpoint).
for not_cred in ("qwen-token-plan", "tokenizer", "author", "secretariat",
                 "authorship"):
    check(f"credential_key refuses {not_cred}", not cv.credential_key(not_cred))
# The suffix half of the rule cannot split a lower-case compound
# (`secretkey`), so it fails closed on a name that merely ENDS like one.
check("credential_key fails closed on a name that merely ends like a credential word (monkey)",
      cv.credential_key("monkey"))
check("credential_key catches a lower-case compound the word split cannot break (secretkey)",
      cv.credential_key("secretkey"))
check("the scheme test accepts an upper-case scheme",
      cv.SCHEME.match("HTTP://host.lan/v1") is not None)
check("the scheme test accepts a lower-case scheme",
      cv.SCHEME.match("http://host.lan/v1") is not None)

# ---------------------------------------------------------------------------
# #1310 points 3-5 (review of #1304): three false positives of the denylist,
# each a legitimate value that was fingerprinted. Each has a mutant that
# puts the old rule back; the mutant must flip ITS finding and no other, and
# the refusal next to each finding must hold on the fixed source AND on the
# mutant (a fix that opens the leak it sits next to is not a fix).
# ---------------------------------------------------------------------------
# Name-shaped on purpose: a token-shaped value is refused by the allowlist
# whatever its key, so it would not show the map rule at work.
Q1310_SECRET = "sk-live-" + hexsecret("q1310-secret-value-leaf", 10)


def q1310_map_secret_value(mod):
    """Point 5: a MAP named `secret_value` is a credential holder."""
    return Q1310_SECRET not in view_of(mod, {"models": {"secret_value": {"v": Q1310_SECRET}}})


def q1310_at_me_path(mod):
    """Point 3: `/users/@me` is a path segment, not a userinfo."""
    return "/x/url = https://api.example.io/v1/users/@me" in view_of(
        mod, {"x": {"url": "https://api.example.io/v1/users/@me"}}).splitlines()


def q1310_auth_type(mod):
    """Point 4: `authType: "oauth"` is a selector, not a credential."""
    return "/models/sonnet/authType = oauth" in view_of(
        mod, {"models": {"sonnet": {"authType": "oauth"}}}).splitlines()


Q1310 = {
    "Q1": q1310_map_secret_value,
    "Q2": q1310_at_me_path,
    "Q3": q1310_auth_type,
}
for qid, fn in Q1310.items():
    check(f"#{qid} (#1310): {fn.__doc__}", fn(cv))


def q1310_neighbour_refusals(mod):
    """What must STAY refused around the three fixes."""
    out = set()
    # next to Q1: a map key that merely contains `token` keeps its subtree,
    # and a map whose last word is a credential is still refused.
    if "/models/qwen-token-plan/model = glm-5.2" not in view_of(
            mod, {"models": {"qwen-token-plan": {"model": "glm-5.2"}}}).splitlines():
        out.add("qwen-token-plan map darkened")
    if "/password/v = x" in view_of(mod, {"password": {"v": "x"}}):
        out.add("password map readable")
    # next to Q2: a userinfo that crosses a slash is still refused.
    if "user:pa/ss@host" in view_of(mod, {"x": {"url": "http://user:pa/ss@host/v1"}}):
        out.add("userinfo across a slash printed")
    # next to Q5/Q6: the two paths the first cut of point 3 opened (CR c.7287576000)
    for name, url in (("colon-less userinfo across a slash",
                       "https://AbCdEf12Gh/IjKlMn34OpQr@host.example/v1"),
                      ("token then @me path", "https://tok/en@host.example/users/@me")):
        if name != "token then @me path" and url in view_of(mod, {"x": {"url": url}}):
            out.add(f"{name} printed")
    # next to Q3: the leaf rule still refuses `auth`, `authHeader`, and a
    # selector key that carries a strong credential word.
    for leaf in ("auth", "authHeader", "authTokenType"):
        if LOW in view_of(mod, {"models": {"sonnet": {leaf: LOW}}}):
            out.add(f"leaf {leaf} printed")
    return out


Q1310_HEX32 = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"


def q1310_at_token_segment(mod):
    """CR: an `@` prefix does not exempt a token-shaped path word from the token test."""
    for word in (Q1310_HEX32, "sK9fQ2mZ7xL4pR8tW1vY6nB3"):
        if "https://host.example/v1/@" + word in view_of(
                mod, {"x": {"url": "https://host.example/v1/@" + word}}):
            return False
    return True


def q1310_useronly_userinfo(mod):
    """CR: a colon-less userinfo that crosses a slash is still a credential in a URL."""
    out = view_of(mod, {"x": {"url": "https://AbCdEf12Gh/IjKlMn34OpQr@host.example/v1"}})
    # the user part reaches us lower-cased by urlsplit, so each half is its own test
    return not ("abcdef12gh" in out.lower() or "ijklmn34opqr" in out)


def q1310_compound_map(mod):
    """CR: a MAP named `accessTokenStore` is a credential holder (adjacent words)."""
    return Q1310_SECRET not in view_of(
        mod, {"models": {"accessTokenStore": {"v": Q1310_SECRET},
                         "api_key_value": {"v": Q1310_SECRET}}})


def q1310_token_then_at_me(mod):
    """CR: a slash-crossing credential is not hidden by an `@me` path word after it."""
    return "en@host" not in view_of(
        mod, {"x": {"url": "https://tok/en@host.example/users/@me"}})


Q1310["Q5"] = q1310_at_token_segment
Q1310["Q6"] = q1310_useronly_userinfo
Q1310["Q7"] = q1310_compound_map
Q1310["Q8"] = q1310_token_then_at_me
for qid in ("Q5", "Q6", "Q7", "Q8"):
    check(f"#{qid} (#1310 CR): {Q1310[qid].__doc__}", Q1310[qid](cv))

check("#1310: the refusals around the three fixes hold on the fixed source",
      q1310_neighbour_refusals(cv) == set(), str(q1310_neighbour_refusals(cv)))

Q1310_MUTANTS = [
    ("M-G, a map key back to the last word only for the strong words (#1310 point 5)",
     [("    if any(w in MAP_CRED_WORDS for w in words):\n        return True",
       "    if False:\n        return True")],
     "Q1"),
    ("M-H, the colon requirement back on the slash-crossing userinfo test (CR)",
     [('    return "/" in rest.rsplit("@", 1)[0]',
       '    return "/" in rest.rsplit("@", 1)[0] and ":" in rest.rsplit("@", 1)[0]')],
     ("Q6", "Q8")),
    ("M-H2, an `@` that starts a path segment no longer dropped before the test (opens Q2 again)",
     [('    rest = rest.replace("/@", "/")\n', '    rest = rest.replace("/@", "/") if False else rest\n')],
     "Q2"),
    ("M-H3, every `@` normalised away, not only the one that starts a path segment",
     [('    rest = rest.replace("/@", "/")', '    rest = rest.replace("@", "/")')],
     ("Q6", "Q8")),
    ("M-I, `auth` counted again before a selector word (#1310 point 4)",
     [("            if w == WEAK_CRED_WORD and i + 1 < len(words) and words[i + 1] in SELECTOR_WORDS:\n"
       "                continue",
       "            if False:\n                continue")],
     "Q3"),
    ("M-J, an `@` path word exempted from the token test again (CR: opens Q5)",
     [('and name_shaped(seg[1:])', 'and True')],
     "Q5"),
    ("M-G2, the compound credential words dropped for a map key (CR: opens Q7)",
     [("    if any(c in norm for c in MAP_CRED_COMPOUNDS):\n        return True",
       "    if False:\n        return True")],
     "Q7"),
]
for mname, snippets, own in Q1310_MUTANTS:
    try:
        variant = load_variant(snippets)
    except AssertionError as e:
        check(f"mutant {mname} applies to the source", False, str(e))
        continue
    flipped = {qid for qid, fn in Q1310.items() if not fn(variant)}
    # `own` is a finding id, or a tuple when one cause carries two findings
    expected = set(own) if isinstance(own, tuple) else {own}
    check(f"mutant {mname} flips its own finding and no other", flipped == expected,
          f"flipped {sorted(flipped)}, expected {sorted(expected)}")
    broke = q1310_neighbour_refusals(variant)
    check(f"mutant {mname} opens no neighbour refusal", broke == set(), str(broke))

if FAILURES:
    print(f"\n{len(FAILURES)} failure(s)")
    sys.exit(1)
print("\nall config-view pins hold")
