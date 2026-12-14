#!/usr/bin/env python3
"""cwd_lane.py — LE parsing du cwd de preambule, une seule copie (#1055 item 2).

Extrait de capture-workspace-attribution.py, ou il etait ne et pince
(#328 M1 : les trois pieges y ont chacun une mesure), pour que
native-consumption.py --leak-policy cesse d'avoir un axe « lane » sans
copie PRIVEE du parsing — c'est exactement la divergence que lib/subagent_flag.py
(#1051) a fermee pour `cc_is_subagent` : deux copies d'un predicat a pieges
divergent, et celle qui diverge ment sans lever d'erreur.

Les cinq pieges, mesures sur corpus :

  * SUFFIXE `(was ...)` — depuis ~2026-09-08 le preambule peut lire
    `d:\\dev\\alpha-lane (was c:\\dev\\alpha-lane)`. Couper sur le
    separateur sans retirer le suffixe rend `alpha-lane)` : 38 des 300
    corps echantillonnes ce jour-la, chaque workspace coupe en deux.
  * ANTISLASH AVANT LE `\\n` — un separateur litteral est `\\\\` et le
    saut de ligne JSON est `\\n` : dezapper `\\\\` EN PREMIER, sinon
    `d:\\dev\\new` se coupe en `d:`.
  * DERNIER MARQUEUR GAGNE — un corps peut citer un preambule plus ancien
    (tool_result, resume de compaction) ; le repertoire de la requete est
    le DERNIER.
  * CR LF EN FIN DE LIGNE — `marker_line` dezappait `\\n`, `\\t` et `\\"`
    mais pas l'echappement de CR : une ligne terminee par CRLF gardait
    antislash + `r` comme dernier segment, donc la lane `r` (15 requetes
    mesurees le 02/12, reproduites sur corps synthetique avec et sans
    suffixe `(was ...)`).
  * EXEMPLE EN CHEVRONS — un corps qui cite `Primary working directory:
    d:\\dev\\<lane-workspace>` (l'exemple de doc de
    capture-workspace-attribution.py, un prompt, un journal) fait du nom
    `<lane-workspace>` une lane : la lettre de lecteur fait passer le garde
    ABSOLUTE, et les chevrons ne sont refuses par rien. 20 requetes
    mesurees le 05/12 21->22Z sur po-2025 (commentaire de #1452). Aucun nom
    de fichier Windows ne porte `<` ni `>` : c'est une citation.

Et la regle de sortie, qui n'est pas du parsing : le basename du cwd,
JAMAIS le chemin (arbitrage coordinateur 15/11). Un chemin est prive
(un identifiant d'utilisateur, de machine, d'organisation s'y lisent) ;
un nom de workspace est un axe de tableau.
"""

import re

MARKER = b"Primary working directory:"
WINDOW = 400
PREVIOUS = re.compile(r"\s+\((?:was|previously)\b[^)]*\)", re.IGNORECASE)
# Un chemin absolu : une lettre de lecteur suivie d'un separateur, une racine
# POSIX, ou un prefixe UNC `\\serveur\...`. Un ANTISLASH SEUL n'en est pas un
# (#1453) : mesure 02/12 sur 45 810 lignes de marqueur, les 72 qui commencent
# par un antislash seul sont TOUTES des sources de regex citees, aucune n'est
# un chemin ecrit par un client. Ce garde les acceptait, et le fragment cite
# devenait une lane (`s*([^`, `n]`, `n`).
ABSOLUTE = re.compile(r"^(?:[A-Za-z]:[\\/]|/|\\\\)")
ROOT = "(root)"
UNPARSED = "(unparsed)"


def marker_line(body: bytes | str) -> str | None:
    """La ligne workspace du DERNIER preambule du corps, dezappee.

    Accepte bytes (lecture fichier de l'instrument canonique) et str (le
    pool de lecture de blind_spot rend du texte decode) — le marqueur et
    les echappements sont ASCII, la coercition est sans perte pour eux.
    """
    if isinstance(body, str):
        body = body.encode("utf-8", "replace")
    idx = body.rfind(MARKER)
    if idx < 0:
        return None
    chunk = body[idx + len(MARKER): idx + len(MARKER) + WINDOW].decode("utf-8", "replace")
    chunk = chunk.replace("\\\\", "\x00")          # a literal path separator
    chunk = (chunk.replace("\\n", "\n").replace("\\t", "\t")
             .replace('\\"', '"').replace("\\r", "\r"))
    chunk = chunk.replace("\x00", "\\")
    line = chunk.split("\n", 1)[0].split('"', 1)[0]
    return line.strip().rstrip("\\").strip()


def lane_key(body: bytes | str):
    """(basename du cwd, vient_de_claude_code), ou (None, False) sans marqueur.

    Le basename est en MINUSCULES, comme l'instrument canonique : un axe de
    tableau se compare, pas se devine. None n'est pas un workspace : c'est
    « pas de preambule CC ici », et seul l'appelant sait quel seau non-CC
    (l'instrument canonique garde ses signatures Hermes, la leak-policy
    garde son seau (non-cc) unique).

    Le marqueur existe aussi DANS DU CODE QUOTE (un script ou un prompt qui
    discute de cette chaine) : une telle ligne n'est pas un repertoire, et
    le seau visible est UNPARSED — jamais un workspace fabrique sur un
    fragment de source.
    """
    line = marker_line(body)
    if line is None:
        return None, False
    path = PREVIOUS.sub("", line).strip()
    if not ABSOLUTE.match(path):
        return UNPARSED, True
    if "<" in path or ">" in path:
        # Un exemple en chevrons n'est pas un repertoire : `<lane-workspace>`
        # (20 requetes mesurees le 05/12 21->22Z sur po-2025) et
        # `<your-workspace>` (l'exemple de ce module et de
        # capture-workspace-attribution.py) passent le garde ABSOLUTE par
        # leur lettre de lecteur. Aucun nom de fichier Windows ne peut porter
        # ces deux caracteres (#1452 AC4, cinquieme forme).
        return UNPARSED, True
    path = path.replace("\\", "/").rstrip("/")
    leaf = path.split("/")[-1].strip() if path else ""
    # Pas de retrait generique de ponctuation finale : un workspace peut
    # legitimement finir par `)`. Un rendu inconnu doit s'afficher comme
    # lui-meme, pas se fondre dans le seau voisin.
    return (leaf.lower() or ROOT), True


# #1698 -- the leaf of a WORKTREE, seen from a `usage-ledger/1` line.  The line
# carries `cwd_tail` only (the last segment, #116), so the PARENT that the
# capture readers fold to (`<parent>(wt)`) is not in it.  What can be said
# without the parent is that the leaf names a worktree, not a workspace.  The
# shapes are the ones the reference pass of #116 folded (comment 7671299152):
# `wt-*`, `cs0*`, a number, `.tmp`, `CoursIA-N-<digits>...`.
WORKTREE_LEAF = re.compile(r"^(?:wt[-_].*|cs\d.*|\d+|\.tmp|coursia-\d+.*)$", re.IGNORECASE)


def is_worktree_leaf(leaf: str) -> bool:
    """True when `leaf` (the last segment of a working directory) names a worktree.

    Says nothing of the parent: a leaf cannot.  A parent is declared by the
    operator (`usage_store.py --fold <leaf>=<workspace>`), never derived here.
    """
    return bool(leaf) and WORKTREE_LEAF.match(leaf) is not None
