#!/usr/bin/env python3
"""blind_spot.py — declaration de l'angle mort AUTONOMOUS des lecteurs hub (#933).

Un corpus hub ne contient QUE les captures NOMINALES : une requete relayee par
un sidecar est capturee par le hub (champ `machine` preserve par le saut). Les
captures AUTONOMOUS d'un sidecar vivent sur SON disque, et n'atteignent le
corpus que par la reconciliation horaire (`reconcile/outage-<machine>-*.7z`,
#927) — au mieux une heure plus tard, seulement si le task -Register a tourne,
seulement quand l'operateur est connecte (LogonType Interactive).

Un lecteur qui affiche « 0 » pour une machine dans cette fenetre ment donc par
omission : « aucune capture » peut vouloir « pas de trafic » OU « autonome, pas
encore reconcilie » (#912 point 2, cas mesure 06/11 : une fenetre d'outage
entiere lue comme absence de trafic). Ce module rend la difference EXPLICITE.

Semantique (AC #933) :
  fleet     = machines declarees (--fleet, l'appelant connait sa flotte)
              U machines nommees par une archive reconcile/outage-*.7z presente
              (une machine qui a deja reconcile prouve qu'elle porte un sidecar).
              Aucune scan complet du corpus : les tete-lectures hors fenetre
              couteraient cher pour un signal que --fleet donne deja.
  nominal   = requetes req-*.json dans la fenetre dont l'enveloppe porte
              machine=<M> (toutes lanes confondues — tout req-* du corpus hub
              est une capture hub-side).
  archives  = archives outage-<M>-<start>_<end>.7z dont la fenetre
              [start, end] (UTC, encodee dans le nom) chevauche la fenetre
              demandee. Sources (union, dedoublonnee par nom) : --reconcile-dir
              (defaut : le dossier GDrive ou reconcile-outage-captures.ps1
              depose les archives — le corpus hub n'a PAS de reconcile/ local,
              #940) et <corpus>/reconcile (staging local d'un siege sidecar,
              qui garde sa copie apres l'upload GDrive).
  BLIND     = machine de la fleet avec nominal == 0 ET archives == 0.
              La formulation nomme l'INCONNU, jamais « pas de trafic ».
  PARTIAL   = (#1898) des parties packed de la fenetre n'ont PAS ete lues
              (lecteur declaratif, ou partie illisible) : nominal n'est pas
              un total — borne basse ou absence de mesure. La ligne le dit,
              n'imprime NI un 0 pour nominal NI BLIND ; un 0 non mesure ne
              fonde aucun verdict. Le lecteur exact (native-consumption
              --leak-policy) ouvre les parties, additionne leurs requetes
              (count_packed_requests) et rend le verdict.

Charge : un listdir du repertoire + un listdir par repertoire d'archives + la
lecture des tetes (400 octets) des SEULS req-*.json dans la fenetre — sauf si
le lecteur tend deja ses comptes par machine (nominal_counts, le cas de
traffic-consumption.py qui lit chaque tete pour l'appariement).
"""

import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

# Champ d'enveloppe #98 — la machine vit en tete du fichier req-*.
MACHINE_FIELD = re.compile(r'"machine"\s*:\s*"([^"]*)"')
# req-1-0001-2026-10-19T04-35-22-223Z-direct.json (suffixe src quelconque)
REQ_FN = re.compile(r"^req-\d+-\d+-(\d{4}-\d{2}-\d{2}T[\d\-]+Z)-.+\.json$")
# outage-myia-po-2024-20261019T043522_20261106T182443.7z — fenetre UTC encodee.
OUTAGE_FN = re.compile(
    r"^outage-(?P<machine>[A-Za-z0-9][A-Za-z0-9-]*)"
    r"-(?P<start>\d{8}T\d{6})_(?P<end>\d{8}T\d{6})\.7z$")

# Formulation AC3, verbatim : nomme l'inconnu, jamais « pas de trafic ».
BLIND_TEXT = ("no capture from {machine} in this window, "
              "outage traffic may not be reconciled yet")

# #1898 — formulation d'un compte nominal INCOMPLET : des conteneurs packed de
# la fenetre (parties de jour, archive de jour) n'ont pas ete lus. Nomme
# l'inconnu et son remede ; le BLIND se lit chez le lecteur exact, jamais devine
# sur un 0 non mesure.
PARTIAL_NOMINAL_TEXT = ("{n} packed day part(s)/archive(s) of the window not read — "
                        "the nominal count is not a total, the blind verdict "
                        "is not measured; open them for it "
                        "(native-consumption --leak-policy)")

# Ou reconcile-outage-captures.ps1 depose les archives ($GDriveDir + reconcile).
# Le corpus hub n'a pas de reconcile/ local : sans ce dossier separat, le demi-
# decompte « archives » du predicat BLIND ne mesure rien (#940 CR point 1).
# Q85: la racine Drive est seat config (CLAUDISH_GDRIVE_ROOT), '' quand absente
# — le hub la definit, un siege sans Drive n'a simplement pas de reconcile/.
def _gdrive(*parts):
    root = os.environ.get("CLAUDISH_GDRIVE_ROOT", "").strip()
    return os.path.join(root, *parts) if root else ""


GDRIVE_RECONCILE_DIR = _gdrive("MyIA", "backups", "claudish-captures", "reconcile")


def default_reconcile_dir():
    """Repertoire d'archives par defaut : env CLAUDISH_RECONCILE_DIR (tests,
    siege sans G:) sinon le dossier GDrive du script de reconciliation."""
    return os.environ.get("CLAUDISH_RECONCILE_DIR") or GDRIVE_RECONCILE_DIR


# #997 — les tete-lectures passent en pool BORNE. Sur UNC, chaque ouverture
# coute ~95 ms (mesure ai-01 : 150 ouvertures = 14,27 s) : la passe serie du
# census et des verdicts depassait 30 min sur une fenetre de 8 h (exit 124
# avant tout verdict). Le plafond sert a diviser la LATENCE reseau, pas a
# ouvrir le corpus a 10 000 threads simultanes.
DEFAULT_HEAD_WORKERS = 16


def read_head(path, size=400):
    """Premiers `size` octets de `path` (tout le fichier si size=None),
    decode utf-8/replace, ou None sur OSError — le chemin serie faisait
    try/except + continue ; le None porte le meme sens, l'appelant decide.

    Lecture BINAIRE puis decode : equivalent au mode texte errors=replace
    pour les en-tetes ASCII parses ici (les regex ne voient pas \r\n), et
    `size` compte des octets, pas des caracteres.
    """
    try:
        with open(path, "rb") as fh:
            return (fh.read() if size is None else fh.read(size)).decode(
                "utf-8", errors="replace")
    except OSError:
        return None


def read_heads(paths, size=400, workers=DEFAULT_HEAD_WORKERS):
    """Tetes de `paths` -> liste dans L'ORDRE DES ENTREES, quel que soit
    l'ordre de completion (ex.map) : la sortie reste deterministe, identique
    a la passe serie. workers <= 1 -> chemin exactement serie, SANS pool :
    `--workers 1` est le temoin d'equivalence, pas un pool a un thread.
    Une OSError rend None a sa place (voir read_head).
    """
    if workers <= 1 or len(paths) <= 1:
        return [read_head(p, size) for p in paths]
    with ThreadPoolExecutor(max_workers=workers) as ex:
        return list(ex.map(lambda p: read_head(p, size), paths))


def _parse_capture_ts(ts):
    """`2026-11-06T18-24-43-488Z` -> datetime UTC (tirets, pas de deux-points)."""
    try:
        return datetime.strptime(ts[:19], "%Y-%m-%dT%H-%M-%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_tag(tag):
    """`20261019T043522` -> datetime UTC."""
    try:
        return datetime.strptime(tag, "%Y%m%dT%H%M%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def outage_archives(corpus_dir, reconcile_dir=None):
    """{machine: [(start_dt, end_dt, fname), ...]} — toutes fenetres confondues.

    Sert deux roles : source de fleet (une archive prouve un sidecar) et
    decompte par fenetre. Sources = UNION dedoublonnee par nom de
    --reconcile-dir (dossier GDrive du script de reconciliation, #940) et de
    <corpus>/reconcile (staging local : le siege garde sa copie apres l'upload,
    et le dossier separat absent => fallback). Un repertoire absent rend
    simplement rien — le repertoire lui-meme est une source optionnelle, pas
    une erreur.
    """
    out = {}
    seen = set()
    dirs = []
    if reconcile_dir:
        dirs.append(reconcile_dir)
    dirs.append(os.path.join(corpus_dir, "reconcile"))
    for rdir in dirs:
        if not os.path.isdir(rdir):
            continue
        for fn in os.listdir(rdir):
            m = OUTAGE_FN.match(fn)
            if not m or fn in seen:
                continue
            start, end = _parse_tag(m.group("start")), _parse_tag(m.group("end"))
            if start is None or end is None:
                continue
            seen.add(fn)
            out.setdefault(m.group("machine"), []).append((start, end, fn))
    return out


def _tally_requests(paths, window_start, window_end, skip_names, workers):
    """{machine: n} des req-*.json de `paths` dans la fenetre — le comptage
    UNIQUE, partage par le census loose (count_nominal_by_machine) et la
    jambe packed (count_packed_requests) : meme regex de nom, meme borne de
    fenetre, meme dedup par nom, meme lecture de tete en pool borne (#997).
    Une tete illisible (None) vaut le `continue` de l'OSError serie.
    """
    jobs = []
    for p in paths:
        fn = os.path.basename(p)
        if fn in skip_names:
            continue
        m = REQ_FN.match(fn)
        if not m:
            continue
        dt = _parse_capture_ts(m.group(1))
        if dt is None or dt < window_start or dt >= window_end:
            continue
        skip_names.add(fn)
        jobs.append(p)
    counts = {}
    for head in read_heads(jobs, size=400, workers=workers):
        if head is None:
            continue
        mm = MACHINE_FIELD.search(head)
        machine = mm.group(1) if mm else ""
        counts[machine] = counts.get(machine, 0) + 1
    return counts


def count_nominal_by_machine(corpus_dir, window_start, window_end,
                             workers=DEFAULT_HEAD_WORKERS, skip_names=None):
    """{machine: n} des req-*.json dans la fenetre, par champ d'enveloppe.

    Tete de 400 octets : le champ machine vit en debut d'enveloppe (#98),
    avant le body. machine absente -> "" (trafic direct du hub, compte a part
    mais jamais BLIND : un client direct n'a pas de mode autonome).

    #997 : les tetes passent par read_heads (pool borne, `workers` threads).
    Le resultat est identique a la passe serie — aggregation par cle, une
    tete illisible (None) vaut le `continue` de l'OSError serie.

    skip_names (#1180) : noms de fichier deja comptes par une AUTRE racine de
    corpus. Le lecteur passe le MEME set d'une racine a l'autre, qui est mute
    ici : une capture presente dans deux racines compte une fois, comme
    l'union du scan. None -> set local (comportement mono-racine inchange).

    LOOSE seulement : les captures packed dans des parties de jour ne sont
    plus dans ce repertoire — la jambe packed est count_packed_requests
    (#1898), le lecteur exact somme les deux.
    """
    if skip_names is None:
        skip_names = set()
    try:
        names = os.listdir(corpus_dir)
    except OSError:
        return {}
    return _tally_requests(
        [os.path.join(corpus_dir, fn) for fn in names],
        window_start, window_end, skip_names, workers)


def count_packed_requests(paths, window_start, window_end,
                          skip_names=None, workers=DEFAULT_HEAD_WORKERS):
    """{machine: n} des req-*.json deja EXTRAITS d'une partie packed (#1898).

    Jambe PACKED du coverage nominal : une partie packed a quitte le corpus
    loose, donc `count_nominal_by_machine` ne la voit pas, et une machine dont
    TOUTES les captures de la fenetre sont packed est lue « nominal 0 » ->
    BLIND a tort (la reponse existe, packed). Le lecteur exact SOMME loose +
    packed. Ces fichiers sont ceux que `partial_parts.read_members()` (le SEUL
    lecteur du format d'archive) vient d'extraire : on ne re-ouvre AUCUNE
    archive ici — on compte les memes tetes, par le MEME comptage que le
    loose (_tally_requests), donc sur la meme fenetre.

    - `paths` : tout ce que l'extraction a rendu (req ET resp) ; seuls les
      req-*.json dans [window_start, window_end) comptent — la MEME borne que
      le census loose, pour que la ligne de couverture soit identique avant
      et apres packing (le filtre d'extraction porte lui since/until, qui
      defaut differemment quand --since est absent).
    - `skip_names` : basenames deja comptes loose (dedup loose/packed par NOM,
      comme #1180) — une capture loose ET packed compte UNE fois ; le set est
      mute pour etre reutilise d'une partie a l'autre. None -> set local.
    - Champ machine absent -> "" (direct), illisible -> saute (le PARTIAL de
      la partie nomme l'undercount ; pas de double avertissement).
    """
    if skip_names is None:
        skip_names = set()
    return _tally_requests(list(paths), window_start, window_end,
                           skip_names, workers)


def assess(corpus_dir, window_start, window_end, fleet_extra=(),
           reconcile_dir=None, nominal_counts=None,
           workers=DEFAULT_HEAD_WORKERS, archives=None,
           unread_packed=0):
    """-> {machine: {"nominal": n, "archives": n, "blind": bool}}, + "" inclus.

    "" (direct) est rapporte mais jamais BLIND : un client direct du hub n'a
    pas de sidecar, donc pas d'angle mort. Une machine hors fleet et sans
    archive n'est pas claimee sidecar — l'absence d'une machine inconnue
    n'est pas un mensonge du corpus.

    nominal_counts : comptes {machine: n} deja etablis par le lecteur sur la
    MEME fenetre (traffic-consumption.py lit deja chaque tete req-* pour
    l'appariement — lui faire relire est le cout releve mesure sur UNC, #940).
    None -> census locale (tetes 400 o des seuls req-* dans la fenetre).

    archives : resultat DEJA calcule de outage_archives(). Un lecteur qui rend
    PLUSIEURS fenetres (serie par jour, traffic-consumption --per-day) liste
    les dossiers d'archives une fois, pas une par fenetre ; le predicat BLIND
    reste celui d'ici, jamais recopie chez l'appelant. None -> liste locale.

    unread_packed (#1898) : nombre de conteneurs PACKED de la fenetre que le
    lecteur n'a PAS lus (parties de jour non ouvertes en mode declaratif, ou
    illisibles ; archive de jour pour la serie par jour). Tant qu'il en reste,
    `nominal` n'est pas un total : c'est une borne basse (au moins n) ou une
    absence de mesure (0 loose, inconnu packed). Un 0 non mesure ne peut pas
    fonder un verdict BLIND -> blind est False pour toute la fenetre et chaque
    machine porte "nominal_unread_packed": n. La ligne (render) dit PARTIAL et
    n'imprime ni 0 ni BLIND. Le verdict exact se lit chez le lecteur qui OUvre
    les parties (native-consumption --leak-policy), qui passe ici le compte
    loose + packed avec unread_packed = 0.
    """
    if archives is None:
        archives = outage_archives(corpus_dir, reconcile_dir)
    fleet = set(m for m in fleet_extra if m)
    fleet |= set(archives)
    if nominal_counts is None:
        nominal = count_nominal_by_machine(corpus_dir, window_start, window_end,
                                           workers=workers)
    else:
        nominal = dict(nominal_counts)
    partial = unread_packed > 0
    res = {}
    for machine in sorted(fleet | set(nominal)):
        n_arch = sum(
            1 for (s, e, _fn) in archives.get(machine, ())
            if s < window_end and e >= window_start)
        n_nom = nominal.get(machine, 0)
        row = {
            "nominal": n_nom,
            "archives": n_arch,
            "blind": (not partial) and bool(machine) and machine in fleet
                     and n_nom == 0 and n_arch == 0,
        }
        if partial:
            row["nominal_unread_packed"] = unread_packed
        res[machine] = row
    return res


def render(corpus_dir, window_start, window_end, fleet_extra=(),
           reconcile_dir=None, res=None, workers=DEFAULT_HEAD_WORKERS):
    """-> liste de lignes a imprimer (section complete, vide = rien a dire).

    Fleet vide -> UNE ligne d'inactivite (une section silencieuse cacherait la
    capacite elle-meme). Chaque machine de la fenetre (fleet ou vue) est
    listee avec ses deux compteurs ; les BLIND ajoutent la formulation AC3.
    res : verdict assess() DEJA calcule (evite le double passage du lecteur
    qui appelle assess pour le JSON puis render pour le texte).
    """
    if res is None:
        res = assess(corpus_dir, window_start, window_end, fleet_extra,
                     reconcile_dir=reconcile_dir, workers=workers)
    if not res:
        return [
            "angle mort AUTONOMOUS: aucune machine flotte declaree "
            "(--fleet m1,m2) ni archive reconcile/ -> verification inactive"
        ]
    lines = []
    for machine, r in res.items():
        label = machine if machine else "(direct hub)"
        unread = r.get("nominal_unread_packed", 0)
        if unread:
            # #1898 — un compte INCOMPLET ne s'imprime ni comme un total ni
            # comme un 0 : borne basse quand du loose a ete compte, absence
            # de mesure sinon. Jamais BLIND sur une partie non lue.
            nom = (f"nominal at least {r['nominal']} req" if r["nominal"]
                   else "nominal not counted")
            line = (f"  {label}: {nom}, archives outage {r['archives']}"
                    f" -> PARTIAL — {PARTIAL_NOMINAL_TEXT.format(n=unread)}")
        else:
            line = (f"  {label}: nominal {r['nominal']} req, "
                    f"archives outage {r['archives']}")
        if r["blind"]:
            line += (f" -> BLIND — {BLIND_TEXT.format(machine=machine)}")
        lines.append(line)
    return lines


def section(corpus_dir, window_start, window_end, fleet_extra=(),
            reconcile_dir=None, workers=DEFAULT_HEAD_WORKERS):
    """-> lignes pretes a imprimer, en-tete de section inclus."""
    body = render(corpus_dir, window_start, window_end, fleet_extra,
                  reconcile_dir=reconcile_dir, workers=workers)
    head = ("== angle mort AUTONOMOUS (nominal 0 = peut-etre autonome "
            "non reconcile, pas forcement absence de trafic) ==")
    return [head] + body
