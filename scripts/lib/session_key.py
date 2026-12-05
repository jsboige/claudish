#!/usr/bin/env python3
"""session_key.py — LE parsing de l'identifiant de session, une seule copie (#1453).

Extrait de capture-workspace-attribution.py, ou il etait ne et pince, pour que
la leak-policy de native-consumption.py lise son axe session avec le MEME
parseur que l'instrument d'attribution — le pattern lib/cwd_lane.py (#1055
item 2) et lib/subagent_flag.py (#1051) : deux copies d'un predicat divergent,
et celle qui diverge ment sans lever d'erreur.

Pourquoi une seule copie, mesuree : lire l'identifiant par sa FORME (les deux
expressions ci-dessous appliquees a tout le corps) nomme une session
DIFFERENTE du parseur canonique sur 175 requetes du corpus du 02/12 (157
myia-ai-01, 17 myia-web1, 1 myia-po-2023). Un axe bati sur la forme attribue
donc une requete a une session qui ne l'a pas emise.

Le parseur lit `metadata.user_id`. Trois formes, c'est le contrat que
`scripts/tests/test_session_key.py` epingle :

  * l'enveloppe de capture `{"body": {…}}` et le corps nu d'avant l'enveloppe
    sont deux formes de FICHIER, pas deux formes de session : les deux sont
    lues ;
  * un user_id JSON (`{"device_id":…, "session_id":…}`, Claude Code >= 2.1) ;
  * la forme plate `user_<hash>_account_<uuid>_session_<uuid>`.

Un corps sans metadata rend None — jamais un seau fabrique : le trafic non-CC
n'a pas de session, et l'appelant sait quel seau nommer. Un user_id qui ne
porte aucun fragment de session rend None aussi.

Le dernier recours (scan du corps entier par SESSION_JSON / SESSION_FLAT) ne
tourne QUE quand la lecture structuree n'a rien trouve : un identifiant cite
dans une transcription est un hazard reel (le piege 3 du marqueur cwd), et
c'est pourquoi il ne passe jamais en premier.

`structural_only=True` le COUPE : un corps sans metadata rend None au lieu du
premier jeton de forme session trouve n'importe ou dans les octets. C'est le
mode des appelants dont l'axe est construit sur la requete elle-meme
(`prefix-concurrent.py`, revue #1472) : son ancien parseur prive n'avait aucun
scan, et le scan transformerait une requete NON ATTRIBUEE en attribution a une
session qu'elle se contente de citer.

`raw` accepte bytes (lecture fichier de l'instrument canonique) et str (le pool
de lecture de blind_spot rend du texte decode) : le motif porte sur des octets,
la coercition est sans perte pour les formes ASCII qu'il cherche.
"""

import json
import re

SESSION_JSON = re.compile(rb'"session_id"\s*:\s*"([0-9a-fA-F-]{8,})"')
SESSION_FLAT = re.compile(rb"_session_([0-9a-f-]{8,})")


def session_key(raw: bytes | str, structural_only: bool = False) -> str | None:
    """The request's session id, from `metadata.user_id` — or None.

    A capture file is an ENVELOPE (`{"body": {…the request…}}`); before the
    envelope existed the file was the bare body, so both shapes are read. The
    user_id is either a JSON string (Claude Code >= 2.1: `{"device_id":…,
    "session_id":…}`) or the flat `user_<hash>_account_<uuid>_session_<uuid>`.
    A body without metadata is NOT an error: non-CC traffic has none, and a
    missing session stays `None` rather than a fake bucket.

    `structural_only=True` never runs the last-ditch scan: with no
    `metadata.user_id` the answer is None, never a session id quoted in the
    transcript bytes. A `metadata` that is not a dict (a list, a string) is
    the same absence, not an AttributeError.
    """
    rawb = raw.encode("utf-8", "replace") if isinstance(raw, str) else raw
    payload = None
    try:
        env = json.loads(raw)
        if isinstance(env, dict):
            payload = env.get("body") if isinstance(env.get("body"), dict) else env
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        metadata = payload.get("metadata")
        # A non-dict `metadata` (a list, a string) is an absence like any
        # other: `(list or {}).get` raised AttributeError on that shape.
        uid = metadata.get("user_id") if isinstance(metadata, dict) else None
        if isinstance(uid, str):
            if uid.lstrip().startswith("{"):
                try:
                    sid = (json.loads(uid) or {}).get("session_id")
                    if isinstance(sid, str) and sid:
                        return sid
                except ValueError:
                    pass
            m = re.search(r"_session_([0-9a-f-]{8,})", uid)
            if m:
                return m.group(1)
            return None
    # Envelope unparseable or metadata absent: last-ditch scan. Quoted session
    # ids inside transcript content are a real hazard (the marker's TRAP 3),
    # which is why this path only runs when the structured read found nothing
    # — and why a caller can switch it off entirely.
    if structural_only:
        return None
    m = SESSION_JSON.search(rawb) or SESSION_FLAT.search(rawb)
    return m.group(1).decode("ascii", "replace") if m else None
