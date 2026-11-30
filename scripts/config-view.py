#!/usr/bin/env python3
r"""Read a claudish JSON config without ever printing a credential: an ALLOWLIST view.

Why this exists. On 29/11 ~00:56Z a lane needed one fact from the hub's
`config.json` (which URL the `vllm-myia` endpoint calls). It read the block
with a line filter that removed lines matching `apikey|"key"|token|secret`.
The filter did not match `VLLM_API_KEY` (an underscore sits between API and
KEY), so four credential values reached the session transcript. This was
the third time the same class of mistake happened (26/10, 27/10, 29/11). The
lesson written after the first two was "allowlist, never denylist", and a
written rule did not stop the third. An instrument does.

The rule this tool applies, in one line: **a string value is printed only
when its key is on the allowlist AND the string itself is name-shaped.**
Everything else is reduced to `<str len=N fp=XXXXXXXX>`, where fp is
sha256[:8] of the UTF-8 value: the fleet's convention for naming a secret
without showing it.

What is printed verbatim:
  - numbers, booleans and null, anywhere (they carry structure:
    maxConcurrency, contextLimit, enabled);
  - a string under an allowlisted leaf key (`url`, `format`, `kind`, `model`,
    any key ending in `_URL`/`Url`, ...) or anywhere inside an allowlisted
    subtree (`models`, `modelMap`, `routing`), but only if it is name-shaped
    (see `name_shaped`) AND its key does not name a credential (see
    `credential_key`: `apiKey`, `API_KEY`, `token`, `secret`, `password`,
    `auth`, `bearer`). A URL goes through `safe_url` instead, so a userinfo
    part, a query string or a token-shaped path segment never comes out;
  - an environment reference `${NAME}`, anywhere (a reference, not a value),
    even under a credential-named key: it names a variable and holds none;
  - a dict key name, if it is name-shaped, and its parent's key does not
    mention `inbound` (inbound-key maps can be keyed BY the secret).

The two guards are independent, and each one alone stops a shape:
  - the URL test accepts a scheme in ANY case (`HTTP://` is the same URL to
    every client), so an upper-case scheme is rebuilt, not leaked;
  - `name_shaped` refuses a userinfo part (a `:` before an `@` in the same
    segment), which is what the routing syntax `provider@model[:concurrency]`
    does NOT look like: there the colon comes AFTER the `@`.

Residual risk, stated (four limits, each a shape in which a credential
WOULD print, kept because the config needs it or because it cannot be told
apart from a legitimate value):
  - a key NAME that is a low-entropy secret (letters only, shorter than 28)
    under a parent not named `inbound` would print. A config that keys a map
    by credentials must use an `inbound...` parent name;
  - numbers, booleans and null print everywhere, so a NUMERIC credential
    would print. Fine for a claudish config, but a stated limit, not an
    accident;
  - inside the allowlisted subtrees (`models`, `modelMap`, `routing`) a
    low-entropy string still prints when its key does not name a credential:
    routing values are free strings, and the credential denylist narrows by
    KEY NAME only;
  - a scheme-less `token@host` is indistinguishable from `provider@model` and
    prints. The `user:pass@host` form (a colon before the `@`) is refused
    everywhere, and a URL with any scheme is rebuilt without its userinfo.

Usage:
    python -I scripts/config-view.py <config.json>
    python -I scripts/config-view.py <config.json> --path /customEndpoints/vllm-myia
    python -I scripts/config-view.py <config.json> --names-only

`--path` takes a slash-separated key path (slash, because model ids contain
dots). The leading slash is optional: write `customEndpoints/vllm-myia` from
Git Bash, whose MSYS layer rewrites a leading `/x` into a Windows path.
Output: one line per leaf, `path = value`.

Exit: 0 printed · 2 unreadable / not JSON / refused (a `.env*` file is never
opened) · 3 the `--path` does not exist.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from urllib.parse import urlsplit

# Leaf keys whose string value may be printed (if name-shaped / URL-safe).
LEAF_ALLOW = frozenset({
    "url", "baseUrl", "base_url", "format", "kind", "type", "provider", "model",
    "name", "label", "streamFormat", "transport", "defaultProvider", "mode",
    "role", "direction",
})
# Key names matching this are URL-valued leaves (VLLM_BASE_URL, upstreamUrl).
URL_KEY = re.compile(r"(?:^|_)URL$|Url$|^url$")
# Keys whose whole subtree holds model ids / routing patterns.
SUBTREE_ALLOW = frozenset({"models", "modelMap", "routing"})
# Parents whose child KEY NAMES are never printed (maps keyed by a secret).
OPAQUE_KEYS_PARENT = re.compile(r"inbound", re.IGNORECASE)

ENV_REF = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$")
NAME_CHARS = re.compile(r"^[A-Za-z0-9*][A-Za-z0-9_.\-@:/*!\[\]+ ]*$")
ALNUM_RUN = re.compile(r"[A-Za-z0-9]+")
# A URL is anything with a scheme, in ANY case: `HTTP://` is the same URL to
# every client, and the lower-case-only test missed it (review of 29/11).
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*://")
# A userinfo part: a `:` before an `@` in the SAME segment (`user:pass@host`).
# The routing syntax `provider@model[:concurrency]` puts the colon AFTER the
# `@`, and `role:sonnet` has no `@` at all: both keep printing.
USERINFO = re.compile(r"^[^/?#]*:[^/?#]*@")
# Words a credential key NAME ENDS with (`apiKey`, `API_KEY`, `accessToken`).
CRED_WORDS = frozenset({
    "key", "keys", "apikey", "token", "tokens", "accesstoken", "refreshtoken",
    "authtoken", "secret", "secrets", "clientsecret", "password", "passwd",
    "auth", "bearer", "credential", "credentials", "authorization",
})
# The same list, matched as a suffix of the name with its separators removed
# (`x-api-key`, `secretKey`, `oauth`).
CRED_SUFFIX = (
    "key", "keys", "token", "tokens", "secret", "secrets", "password",
    "passwd", "auth", "bearer", "credential", "credentials",
)
# A camelCase / snake_case word split, used to read a key name as words.
CAMEL = re.compile(r"[A-Z]+(?![a-z])|[A-Z][a-z0-9]*|[a-z0-9]+")


def fp(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:8]


def redacted(value: str) -> str:
    return f"<str len={len(value)} fp={fp(value)}>"


def token_shaped_run(s: str) -> bool:
    """True if `s` holds an alphanumeric run that looks like a credential:
    >= 16 chars mixing letters and digits, or >= 28 chars of anything."""
    for run in ALNUM_RUN.findall(s):
        if len(run) >= 28:
            return True
        if len(run) >= 16 and re.search(r"[A-Za-z]", run) and re.search(r"[0-9]", run):
            return True
    return False


def userinfo_shaped(s: str) -> bool:
    """True when a segment of `s` carries a userinfo part (`user:pass@host`).

    A `:` before an `@` in the same slash-separated segment. The routing
    syntax `provider@model[:concurrency]` puts the colon AFTER the `@`, and
    `role:sonnet` has no `@` at all: both keep printing (review of 29/11,
    which saw `user:pass@host` come out through `name_shaped`)."""
    return any(USERINFO.match(seg) for seg in s.split("/"))


def credential_key(key: str | None) -> bool:
    """True when a key NAME designates a credential.

    A denylist layered ON TOP of the allowlist: it can only narrow what
    prints, never widen it. `apiKey`, `API_KEY`, `accessToken`, `password`,
    `auth`, `bearer` are refused wherever they appear, INCLUDING inside the
    allowlisted `models`/`modelMap`/`routing` subtrees, where the subtree
    allowlist would otherwise print any name-shaped string (review of 29/11).

    It is the LAST word of the name that counts, not any word: `qwen-token-plan`
    is a model, not a token, and a name that merely CONTAINS one of these
    words keeps its subtree readable (measured on a live seat config, where
    the wider rule hid a whole endpoint). A lower-case compound the word
    split cannot break (`secretkey`) is caught by its ending, which fails
    closed on a name that merely ends like one (`monkey`): a second look."""
    if not key:
        return False
    words = [w.lower() for w in CAMEL.findall(re.sub(r"[^A-Za-z0-9]+", " ", key))]
    if words and words[-1] in CRED_WORDS:
        return True
    norm = re.sub(r"[^A-Za-z0-9]+", "", key).lower()
    return norm.endswith(CRED_SUFFIX)


def name_shaped(s: str) -> bool:
    """A model id, a provider name, a routing pattern: short, restricted
    charset, no token-shaped run, no userinfo part. Fails closed (False) on
    anything else."""
    if not s or len(s) > 96:
        return False
    if not NAME_CHARS.match(s):
        return False
    if userinfo_shaped(s):
        return False
    return not token_shaped_run(s)


def safe_url(s: str) -> str:
    """scheme://host[:port]/path with userinfo, query and fragment withheld,
    and any token-shaped path segment replaced by its fingerprint."""
    try:
        parts = urlsplit(s)
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        return redacted(s)
    if parts.scheme not in ("http", "https", "ws", "wss") or not host:
        return redacted(s)
    if not name_shaped(host):
        return redacted(s)
    segs = []
    for seg in parts.path.split("/"):
        if seg == "" or name_shaped(seg):
            segs.append(seg)
        else:
            segs.append(f"<seg fp={fp(seg)}>")
    out = f"{parts.scheme}://{host}" + (f":{port}" if port else "") + "/".join(segs)
    withheld = []
    if parts.username or parts.password:
        withheld.append("userinfo")
    if parts.query:
        withheld.append("query")
    if parts.fragment:
        withheld.append("fragment")
    if withheld:
        out += f" <{'+'.join(withheld)} withheld>"
    return out


def render_key(key: str, parent_key: str | None) -> str:
    if parent_key is not None and OPAQUE_KEYS_PARENT.search(parent_key):
        return f"<key len={len(key)} fp={fp(key)}>"
    if name_shaped(key):
        return key
    return f"<key len={len(key)} fp={fp(key)}>"


def render_string(value: str, key: str | None, in_subtree: bool,
                  under_cred: bool = False) -> str:
    if ENV_REF.match(value):
        return value
    if under_cred or credential_key(key):
        return redacted(value)
    allowed = in_subtree or (key is not None and (key in LEAF_ALLOW or URL_KEY.search(key)))
    if not allowed:
        return redacted(value)
    if SCHEME.match(value):
        return safe_url(value)
    if name_shaped(value):
        return value
    return redacted(value)


def render_scalar(value, key: str | None, in_subtree: bool,
                  under_cred: bool = False) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return render_string(value, key, in_subtree, under_cred)
    return f"<{type(value).__name__}>"


def walk(node, path: str, key: str | None, parent_key: str | None, in_subtree: bool,
         names_only: bool, out: list[str], under_cred: bool = False) -> None:
    if isinstance(node, dict):
        if not node:
            out.append(f"{path or '/'} = {{}}")
        for k, v in node.items():
            shown = render_key(k, key)
            sub = in_subtree or k in SUBTREE_ALLOW
            cred = under_cred or credential_key(k)
            walk(v, f"{path}/{shown}", k, key, sub, names_only, out, cred)
    elif isinstance(node, list):
        if not node:
            out.append(f"{path or '/'} = []")
        for i, v in enumerate(node):
            # A list element inherits its list's key for the allowlist test.
            walk(v, f"{path}[{i}]", key, parent_key, in_subtree, names_only, out,
                 under_cred)
    else:
        if names_only:
            out.append(f"{path} : {type(node).__name__}")
        else:
            out.append(f"{path} = {render_scalar(node, key, in_subtree, under_cred)}")


def select(doc, path: str):
    """Follow a slash path. Returns (node, key, parent_key, in_subtree) or
    raises KeyError naming the first missing segment's index."""
    node, key, parent, sub = doc, None, None, False
    segs = [s for s in path.split("/") if s]
    for i, seg in enumerate(segs):
        if not isinstance(node, dict) or seg not in node:
            raise KeyError(i)
        parent, key = key, seg
        sub = sub or seg in SUBTREE_ALLOW
        node = node[seg]
    return node, key, parent, sub


def view(doc, path: str = "", names_only: bool = False) -> list[str]:
    node, key, parent, sub = select(doc, path)
    out: list[str] = []
    prefix = "/" + "/".join(render_key(s, None) for s in path.split("/") if s) if path.strip("/") else ""
    walk(node, prefix, key, parent, sub, names_only, out)
    return out


def load(path: str):
    base = os.path.basename(path)
    if base.startswith(".env"):
        raise PermissionError("refused: a .env file is never opened by this tool")
    with open(path, "rb") as f:
        raw = f.read()
    try:
        return json.loads(raw.decode("utf-8-sig"))
    except UnicodeDecodeError as e:
        raise ValueError(f"not UTF-8 (byte offset {e.start})") from None
    except json.JSONDecodeError as e:
        # e.msg + position only: never e.doc, which is the file's content.
        raise ValueError(f"not JSON: {e.msg} at line {e.lineno} column {e.colno}") from None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Allowlist view of a claudish JSON config.")
    ap.add_argument("config")
    ap.add_argument("--path", default="", help="slash-separated key path, e.g. /customEndpoints/vllm-myia")
    ap.add_argument("--names-only", action="store_true", help="print leaf paths and types, no values")
    args = ap.parse_args(argv)
    try:
        doc = load(args.config)
    except PermissionError as e:
        print(str(e), file=sys.stderr)
        return 2
    except (OSError, ValueError) as e:
        print(f"cannot read {args.config}: {e.__class__.__name__}: {e}", file=sys.stderr)
        return 2
    try:
        lines = view(doc, args.path, args.names_only)
    except KeyError as e:
        idx = e.args[0]
        segs = [s for s in args.path.split("/") if s]
        print(f"path not found at segment {idx + 1}: {render_key(segs[idx], None)}", file=sys.stderr)
        return 3
    for line in lines:
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
