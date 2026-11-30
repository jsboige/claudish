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

Since #1296 (the coordinator's review of 30/11) three fail-open paths are
closed: the `--path` prefix is rendered with its parent chain, a LEAF key
inside an allowlisted subtree is denied on ANY credential word (a MAP key
keeps the last-word rule, so `qwen-token-plan` stays readable), and a userinfo
that crosses a slash is refused whatever the scheme.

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
# #1310 point 5 — words that make a MAP key a credential holder wherever they
# stand in its name (`secret_value`, `password_hash`). Deliberately WITHOUT the
# short generic words (`key`, `keys`, `token`, `auth`, `bearer`): a map key
# that merely contains one of those is a live shape (`qwen-token-plan`), and
# for those the last word still decides.
MAP_CRED_WORDS = frozenset({
    "secret", "secrets", "password", "passwd", "credential", "credentials",
})
# The same idea for names the word split BREAKS: `accessToken` arrives as
# `access` + `token`, so no single word matches. These are looked up in the
# name with its separators removed (review of 30/11, #1319).
MAP_CRED_COMPOUNDS = frozenset({
    "apikey", "accesstoken", "refreshtoken", "authtoken", "clientsecret",
})
# #1310 point 4 — `auth` is a weak word: it names a KIND of credential as
# often as a credential (`authType`, `authMode`). It does not count on a leaf
# when a selector word follows it. A strong word on the same key still does.
WEAK_CRED_WORD = "auth"
SELECTOR_WORDS = frozenset({"type", "mode", "kind", "method", "scheme"})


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


def userinfo_spans_slash(s: str) -> bool:
    """True when a userinfo part CROSSES a slash (`user:pa/ss@host`).

    RFC 3986 forbids `/` inside a userinfo, so such a value is not a legal
    URL: it is a credential pasted into a URL field, and the per-segment
    test missed it (review of 30/11, #1296).

    The rule reads NO other test (no scheme test): it must stand on its
    own, or a mutant that lowers the scheme test would disable this guard
    too and hide its own leak.

    An `@` that STARTS a path segment (#1310 point 3) is a path word, not a
    userinfo: `/users/@me` differs from `tok/en@host` by POSITION, not by a
    colon (a colon-less userinfo is the most common credential-in-URL, and a
    base64 token contains `/`). So that `@` is dropped before the rule runs,
    and the rule itself is unchanged. `tok/en@host/users/@me` still matches.
    A first cut required a colon here instead: it printed such a userinfo
    (review of 30/11, #1319)."""
    rest = s.split("://", 1)[1] if "://" in s else s
    rest = rest.replace("/@", "/")
    if "@" not in rest:
        return False
    return "/" in rest.rsplit("@", 1)[0]


def userinfo_shaped(s: str) -> bool:
    """True when `s` carries a userinfo part (`user:pass@host`).

    A `:` before an `@` in the same slash-separated segment. The routing
    syntax `provider@model[:concurrency]` puts the colon AFTER the `@`, and
    `role:sonnet` has no `@` at all: both keep printing (review of 29/11,
    which saw `user:pass@host` come out through `name_shaped`).

    Since #1296 the shape is also caught when the userinfo spans a slash
    (`user:pa/ss@host`), for a value with a scheme too: the per-segment
    test saw only `http:` and `ss@host` there."""
    if any(USERINFO.match(seg) for seg in s.split("/")):
        return True
    return userinfo_spans_slash(s)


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
    closed on a name that merely ends like one (`monkey`): a second look.

    This rule governs MAP keys (a key that holds an object): the wider rule
    of `credential_leaf` would darken a whole endpoint (`qwen-token-plan`),
    so it is not used there.

    Since #1310 point 5 a MAP key is also refused when ANY of its words is
    one of MAP_CRED_WORDS: `secret_value` holding an object kept its
    subtree readable. The short generic words (`key`, `token`, `auth`,
    `bearer`) stay last-word-only for a map, for the reason above."""
    if not key:
        return False
    words = [w.lower() for w in CAMEL.findall(re.sub(r"[^A-Za-z0-9]+", " ", key))]
    if words and words[-1] in CRED_WORDS:
        return True
    if any(w in MAP_CRED_WORDS for w in words):
        return True
    norm = re.sub(r"[^A-Za-z0-9]+", "", key).lower()
    if any(c in norm for c in MAP_CRED_COMPOUNDS):
        return True
    return norm.endswith(CRED_SUFFIX)


def credential_leaf(key: str | None) -> bool:
    """True when a LEAF key name designates a credential, by ANY of its words.

    `credential_key` counts only the LAST word, which is right for a map key
    and too loose for a leaf: inside an allowlisted subtree the subtree
    allowlist would print any name-shaped string, so `secret_value`,
    `api_key_value`, `password_hash`, `client_secret_id` and `authHeader`
    printed their value (measured 30/11, #1296).

    The wider rule applies to LEAF keys ONLY, for two reasons:
      - a MAP key is not a leaf, and a map key that merely CONTAINS a
        credential word (`qwen-token-plan`) must keep its whole subtree
        readable - the false positive that hid a live endpoint once;
      - a leaf holds the value itself, so the risk is the value, not a name.

    A word must match WHOLE: `secretariat`, `tokenizer`, `author` and
    `authorship` are not credential names (the word split keeps them in one
    piece), and the pinned false-positive direction stays green. The
    ending rule of `credential_key` is kept, so a lower-case compound the
    word split cannot break (`secretkey`) is still caught.

    One word is weak (#1310 point 4): `auth` before a selector word names
    a KIND, not a credential (`authType: "oauth"` was fingerprinted). It is
    skipped there; any other credential word on the key still refuses it
    (`authTokenType`)."""
    if not key:
        return False
    words = [w.lower() for w in CAMEL.findall(re.sub(r"[^A-Za-z0-9]+", " ", key))]
    for i, w in enumerate(words):
        if w in CRED_WORDS:
            if w == WEAK_CRED_WORD and i + 1 < len(words) and words[i + 1] in SELECTOR_WORDS:
                continue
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


# #1310 point 3 - a path word that STARTS with `@` (`/users/@me`) is a path
# segment, not a userinfo. It is printed as is ONLY when the word after the
# `@` is name-shaped: the `@` is a position, never an exemption from the
# token test (a first cut exempted it and printed `@<hex32>`, review #1319).
AT_SEGMENT = re.compile(r"@[A-Za-z0-9][A-Za-z0-9._-]{0,31}")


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
    # A userinfo that CROSSES a slash (`http://user:pa/ss@host`) is not
    # parsed as a userinfo by `urlsplit`: the host it finds is the one
    # AFTER the `@`, and the credential part would have shown up as a path
    # segment. Such a value is refused whole, since it is not a URL that
    # can be rebuilt without guessing (#1296).
    if userinfo_spans_slash(s):
        return redacted(s)
    segs = []
    for seg in parts.path.split("/"):
        if seg == "" or name_shaped(seg) or (
                AT_SEGMENT.fullmatch(seg) and name_shaped(seg[1:])):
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
    if under_cred or credential_leaf(key):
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


def render_path_prefix(path: str) -> str:
    """The `--path` prefix, rendered with the PARENT chain the walker uses.

    `render_key(s, None)` (the parent-less form) printed a key NAME verbatim
    even under an `inbound…` parent, where the whole view fingerprints it
    (review of 30/11, #1296): `--path inboundKeys/<name>` printed the name
    the whole view refuses. Each segment is now rendered against its own
    parent, exactly like `walk` does."""
    segs = [s for s in path.split("/") if s]
    if not segs:
        return ""
    rendered = []
    parent = None
    for seg in segs:
        rendered.append(render_key(seg, parent))
        parent = seg
    return "/" + "/".join(rendered)


def view(doc, path: str = "", names_only: bool = False) -> list[str]:
    node, key, parent, sub = select(doc, path)
    out: list[str] = []
    prefix = render_path_prefix(path)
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
        # The missing segment is rendered against its own parent, like every
        # other key name (#1296): a segment under an `inbound…` parent is
        # fingerprinted, not echoed.
        print(f"path not found at segment {idx + 1}: {render_key(segs[idx], segs[idx - 1] if idx else None)}",
              file=sys.stderr)
        return 3
    for line in lines:
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
