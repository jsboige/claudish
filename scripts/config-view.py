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
    (see `name_shaped`). A URL goes through `safe_url` instead, so a userinfo
    part, a query string or a token-shaped path segment never comes out;
  - an environment reference `${NAME}`, anywhere (a reference, not a value);
  - a dict key name, if it is name-shaped, and its parent's key does not
    mention `inbound` (inbound-key maps can be keyed BY the secret).

Residual risk, stated: a key NAME that is a low-entropy secret (letters only,
shorter than 28) under a parent not named `inbound` would print. A config
that keys a map by credentials must use an `inbound...` parent name.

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


def name_shaped(s: str) -> bool:
    """A model id, a provider name, a routing pattern: short, restricted
    charset, no token-shaped run. Fails closed (False) on anything else."""
    if not s or len(s) > 96:
        return False
    if not NAME_CHARS.match(s):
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


def render_string(value: str, key: str | None, in_subtree: bool) -> str:
    if ENV_REF.match(value):
        return value
    allowed = in_subtree or (key is not None and (key in LEAF_ALLOW or URL_KEY.search(key)))
    if not allowed:
        return redacted(value)
    if re.match(r"^[a-z]+://", value):
        return safe_url(value)
    if name_shaped(value):
        return value
    return redacted(value)


def render_scalar(value, key: str | None, in_subtree: bool) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return render_string(value, key, in_subtree)
    return f"<{type(value).__name__}>"


def walk(node, path: str, key: str | None, parent_key: str | None, in_subtree: bool,
         names_only: bool, out: list[str]) -> None:
    if isinstance(node, dict):
        if not node:
            out.append(f"{path or '/'} = {{}}")
        for k, v in node.items():
            shown = render_key(k, key)
            sub = in_subtree or k in SUBTREE_ALLOW
            walk(v, f"{path}/{shown}", k, key, sub, names_only, out)
    elif isinstance(node, list):
        if not node:
            out.append(f"{path or '/'} = []")
        for i, v in enumerate(node):
            # A list element inherits its list's key for the allowlist test.
            walk(v, f"{path}[{i}]", key, parent_key, in_subtree, names_only, out)
    else:
        if names_only:
            out.append(f"{path} : {type(node).__name__}")
        else:
            out.append(f"{path} = {render_scalar(node, key, in_subtree)}")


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
