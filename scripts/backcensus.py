#!/usr/bin/env python3
"""Census des backends qui ont SERVI, par jour — noms de fichiers seuls (aucune lecture).

Le discriminant 'facture Anthropic' est le backend qui a servi, pas le modele demande.
Ce script liste, pour chaque jour, la repartition des tags de backend des resp-*.sse.
Usage: python backcensus.py 2026-09-11 2026-09-12 2026-09-13 2026-09-14

--hourly : la meme repartition par HEURE, et la premiere et la derniere reponse de
chaque tag sur le jour (#1644). Un lot `--leak-policy` qui repond « Aucune capture
native dans la fenetre » est un refus honnete sans date, et le census par jour ne la
porte pas non plus : il somme le jour, et un jour qui commence par des reponses
natives les garde dans son total.
Usage: python backcensus.py --hourly 2026-12-10 [2026-12-11 ...]

  - une heure sans reponse est une ligne a zero : une heure absente est un fait ;
  - un nom dont l'horodatage n'est pas <YYYY-MM-DD>THH-MM-SS-mmmZ est compte dans une
    cellule declaree `unparsed-stamp`, jamais rejete en silence : la somme des lignes
    horaires est celle du census du jour ;
  - un horodatage dont la FORME est complete mais l'heure est impossible (T24, minute
    60, seconde 60) est declare lui aussi, jamais place dans une heure : sinon le
    nom serait au census du jour et dans aucune ligne horaire ;
  - une capture resp-* est horodatee a la FERMETURE du flux : le tableau date des
    fermetures. Il date une transition, il n'en attribue pas la cause ;
  - le corpus lu est celui du HUB : une reponse servie par un sidecar en AUTONOMOUS
    n'y est pas, donc une heure a zero peut vouloir dire « rien n'a ete servi » ou
    « le trafic a ete servi par un sidecar ». Le tableau ne l'attribue pas.
"""
import os
import re
import sys
from collections import Counter, defaultdict

D = os.environ.get('CLAUDISH_CAPTURES_ROOT', '//192.168.0.50/d$/claudish-captures')
_ARGS = sys.argv[1:]
HOURLY = '--hourly' in _ARGS
DAYS = [a for a in _ARGS if not a.startswith('--')] or ['2026-09-14']

# resp-<pid>-r<counter4>-<ts>-<clientinfo>.<ext>   -> le backend est DANS clientinfo
NAME = re.compile(r'^resp-\d+-r\d+-(\d{4}-\d{2}-\d{2})T[\d\-]+Z-(.+)$')
# le meme nom, avec heure, minute et seconde degroupees (--hourly) : la forme complete
# de l'horodatage, celle que le proxy ecrit
STAMP = re.compile(
    r'^resp-\d+-r\d+-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-\d{3}Z-(.+)$')
UNPARSED = 'unparsed-stamp'
NO_HOUR = '??'   # la ligne des noms dont l'horodatage n'a pas la forme complete

# Un horodatage hors intervalle (heure 24, minute 60, seconde 60) est IMPOSSIBLE :
# la ligne `??` est le seul endroit ou il peut etre compte, sinon la somme des lignes
# horaires ne serait plus celle du census du jour (le nom existe, la ligne pas).
# La forme du nom ne suffit pas : `T24-00-00-000Z` matche `(\d{2})` comme heure.
def _in_range(*bounds):
    """bounds = ((value, max), ...) : chaque valeur est dans [0, max]."""
    return all(0 <= v <= mx for v, mx in bounds)


def backend_of(rest):
    """rest = <backend>[-<model>][.<ext>] ; le backend est le 1er segment."""
    stem = rest.rsplit('.', 1)[0]
    parts = stem.split('-')
    # backend = 'native' | 'openai' | 'anthropic' | 'direct' ...
    back = parts[0] if parts else '?'
    return 'BILLED(anthropic)' if stem.startswith('native-claude') else back


per_day = defaultdict(Counter)
per_hour = defaultdict(Counter)   # (jour, heure) -> tag -> n
edges = {}                        # (jour, tag) -> (premiere, derniere) HH:MM:SS

for e in os.scandir(D):
    m = NAME.match(e.name)
    if not m:
        continue
    day, rest = m.group(1), m.group(2)
    if day not in DAYS:
        continue
    kind = backend_of(rest)
    per_day[day][kind] += 1
    if not HOURLY:
        continue
    s = STAMP.match(e.name)
    if not s:
        per_hour[(day, NO_HOUR)][UNPARSED] += 1
        continue
    hh, mm, ss = s.group(2), s.group(3), s.group(4)
    if not _in_range((int(hh), 23), (int(mm), 59), (int(ss), 59)):
        # la forme est complete mais l'heure est impossible : declare, jamais place
        per_hour[(day, NO_HOUR)][UNPARSED] += 1
        continue
    per_hour[(day, hh)][kind] += 1
    stamp = f'{hh}:{mm}:{ss}'
    first, last = edges.get((day, kind), (stamp, stamp))
    # forme de largeur fixe : l'ordre des chaines est l'ordre chronologique
    edges[(day, kind)] = min(first, stamp), max(last, stamp)

for day in DAYS:
    c = per_day[day]
    tot = sum(c.values())
    print(f'--- {day} : {tot:,} resp servies')
    for k, v in c.most_common():
        print(f'      {k:26s} {v:6,d}  {100*v/max(1,tot):5.1f}%')
    if not HOURLY:
        continue
    # Colonnes deterministes : `most_common` garde l'ordre d'insertion pour les
    # ex aequo, donc l'ordre du parcours du repertoire — il n'est pas le meme d'une
    # machine a l'autre (mesure : le meme corpus imprime `openai` avant
    # `BILLED(anthropic)` sur le runner CI le 11/12). La colonne d'un backend ne
    # doit pas bouger d'un run a l'autre. Le census du JOUR garde son ordre
    # (c'est la sortie qui existait avant l'option).
    tags = [k for k, _ in sorted(c.items(), key=lambda kv: (-kv[1], kv[0]))]
    if per_hour[(day, NO_HOUR)]:
        tags.append(UNPARSED)
    if tot == 0:
        print('    par heure : aucune reponse ce jour')
        continue
    print('    par heure, a la fermeture du flux :')
    print('    (corpus du hub seul — les reponses servies par un sidecar en AUTONOMOUS ne sont pas dans ce tableau)')
    print('    heure |     total | ' + ' | '.join(f'{k:>26s}' for k in tags))
    hours = [f'{h:02d}' for h in range(24)] + ([NO_HOUR] if per_hour[(day, NO_HOUR)] else [])
    for hh in hours:
        hc = per_hour[(day, hh)]
        row_tot = sum(hc.values())
        cells = ' | '.join(f'{hc.get(k, 0):>26,d}' for k in tags)
        print(f'    {hh:>5s} | {row_tot:8,d} | ' + cells)
    for k in tags:
        first, last = edges.get((day, k), ('-', '-'))
        print(f'    {k:26s} premiere={first} derniere={last}')
