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

if FAILURES:
    print(f"\n{len(FAILURES)} failure(s)")
    sys.exit(1)
print("\nall config-view pins hold")
