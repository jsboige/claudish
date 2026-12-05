#!/usr/bin/env python3
"""Pins for lib/session_key.py — the ONE session-id parser (#1453).

It lived inside capture-workspace-attribution.py. The leak-policy of
native-consumption.py could not reach it, so it read a session id by SHAPE (the
two expressions applied anywhere in the body) — which names a different session
than the canonical parser on 175 requests of the 02/12 corpus (157 ai-01, 17
web1, 1 po-2023). One copy, read by both callers, is what makes a session axis
count a session rather than a request.

These pins use `assert`, not the `check()` accumulator (#1449): a collection of
booleans prints its own count, and a test that prints its own count can pass
while asserting nothing.

Run: python scripts/tests/test_session_key.py
"""

import importlib.util
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.join(_HERE, "..")


def _load(name, relative_path):
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(_ROOT, relative_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sk = _load("session_key_lib", os.path.join("lib", "session_key.py"))
wsattr = _load("capture_workspace_attribution", "capture-workspace-attribution.py")
nc = _load("native_consumption", "native-consumption.py")
pc = _load("prefix_concurrent", "prefix-concurrent.py")

# The three shapes the canonical parser reads (synthetic bodies, no capture).
JSON_UID = (b'{"body":{"metadata":{"user_id":"{\\"device_id\\":\\"d\\",\\"session_id\\":\\"'
            b'65230986-1c2d-4e3f-aabb-ccddeeff0011\\"}"}}}')
FLAT_UID = (b'{"body":{"metadata":{"user_id":'
            b'"user_ab12_account_c2608888-1234-4abc-9def-001122334455_'
            b'session_99887766-aaaa-bbbb-cccc-111122223333"}}}')
BARE_BODY = (b'{"metadata":{"user_id":"{\\"session_id\\":\\"'
             b'fedcba98-7654-3210-9876-543210fedcba\\"}"},'
             b'"model":"claude-sonnet-5-5"}')

SHAPES = [
    (JSON_UID, "65230986-1c2d-4e3f-aabb-ccddeeff0011"),   # envelope, JSON user_id
    (FLAT_UID, "99887766-aaaa-bbbb-cccc-111122223333"),   # envelope, flat form
    (BARE_BODY, "fedcba98-7654-3210-9876-543210fedcba"),  # pre-envelope body
]

for body, want in SHAPES:
    assert sk.session_key(body) == want, (body, want, sk.session_key(body))

# The pool of blind_spot returns decoded str; the lib reads one or the other.
for body, want in SHAPES:
    assert sk.session_key(body.decode("utf-8")) == want, body

# A body without metadata is None — non-CC traffic has no session, and a fake
# bucket is worse than a counted absence. A user_id with no session fragment
# is None too.
assert sk.session_key(b'{"body":{"messages":[]}}') is None
assert sk.session_key(b'{"body":{"metadata":{}}}') is None
assert sk.session_key(b'{"body":{"metadata":{"user_id":"opaque-not-a-session"}}}') is None

# A `metadata` that is not a dict is the same absence, never an AttributeError
# (review #1472): `(metadata or {}).get` raised on a non-empty LIST.
assert sk.session_key(b'{"body":{"metadata":["a"],"messages":[]}}') is None
assert sk.session_key(b'{"body":{"metadata":"not-a-mapping","messages":[]}}') is None

# STRUCTURAL MODE (review #1472). A body whose TRANSCRIPT quotes a session id
# is not a request of that session: the canonical lib's last-ditch scan would
# attribute it, the structural mode must not. `prefix-concurrent.py` builds its
# session axis on the request itself, so it calls the structural mode — and
# this pin loads that caller, not just the lib: dropping the flag from the
# wrapper turns `pc.session_key` from None into the quoted id and dies here.
QUOTED_FLAT = (b'{"body":{"metadata":{},"messages":[{"role":"user",'
               b'"content":"the earlier run was user_ab12_account_'
               b'c2608888-1234-4abc-9def-001122334455_'
               b'session_11223344-5566-7788-99aa-bbccddeeff00"}]}}')
assert sk.session_key(QUOTED_FLAT) == "11223344-5566-7788-99aa-bbccddeeff00", \
    "the last-ditch scan is what sees a quoted id — the mode below must be what stops it"
assert sk.session_key(QUOTED_FLAT, structural_only=True) is None
assert pc.session_key(QUOTED_FLAT) is None, "the caller must opt out of the scan"

# The structural mode must not LOSE the structured reads it keeps: the three
# shapes still parse, so the flag is a scan switch, not a parser switch.
for body, want in SHAPES:
    assert sk.session_key(body, structural_only=True) == want, ("structural", body)

# BOTH callers return the SAME key for the same three bodies (#1453 B.2).
# A private parser in the leak-policy — one that returns None on the flat
# form, say — dies on the third comparison; so does a second copy whose
# expressions drift from the canonical read.
for body, want in SHAPES:
    assert wsattr.session_key(body) == want, ("attribution", body)
    assert nc._session_key(body) == want, ("leak-policy", body)
    assert (wsattr.session_key(body) == nc._session_key(body)
            == sk.session_key(body) == want), body

print(f"ok — {len(SHAPES)} shapes (JSON uid, flat uid, bare body), "
      "5 absences (2 of them non-dict metadata), 3 callers agree, "
      "structural mode stops the scan without losing a shape")
