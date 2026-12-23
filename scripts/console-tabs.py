#!/usr/bin/env python3
"""Catalogue of the subscription / PAYG consoles, and a durable reading log.

Why this exists: the quota walls that drive the cascade are only legible from the
providers' own consoles, and every session used to rediscover which tab answers
which question. This script is the single source of that catalogue — the URLs, the
question each console answers, and the auth model. It never drives a browser: the
playwright MCP owns the profile, and a second process would fight it for the lock.

    python scripts/console-tabs.py list            # the catalogue, grouped by role
    python scripts/console-tabs.py urls            # bare URLs, one per line
    python scripts/console-tabs.py log --provider kimi --field "7d=100%" ...
                                                   # append a reading to the JSONL
    python scripts/console-tabs.py series --days 30
                                                   # consolidate the log into a table

    python scripts/console-tabs.py publish         # mirror the ledger to the shared Drive
    python scripts/console-tabs.py series --ledger <path>
                                                   # read another copy (a sibling's seat)

Readings go to `~/.claudish/console-readings.jsonl` (machine-local, never in git):
one object per observation, so a series accumulates instead of being overwritten.

The browser profile is per MACHINE, not exclusive to ai-01 — measured 03/12 on the hub
seat (po-2025): its own playwright profile was authenticated on MiniMax and on z.ai in
the same run. What stays single-writer is the LEDGER: the seat that publishes owns the
shared copy, a seat that only reads appends to its own local file. And a series
nobody else can open is not a consolidated reading (user, 04/11: « accessible à tes
siblings et tous ceux qui cherchent à approfondir l'analyse de notre conso »).
`publish` mirrors it to `SHARED_LEDGER` on the private Drive every machine mounts —
the Drive, never git: console usage figures are internal and never reach GitHub. The
copy is atomic (temp + replace, so a reader mid-sync never sees half a file) and it
REFUSES to shrink the shared copy: a reset local ledger must not erase the history
everyone else reads. `series` reads the local ledger AND the shared copy when a seat
holds both — the union of their rows — and names every file it read: a local ledger
that shadowed the fresher shared copy told the hub seat on 20/12 that no console had
been read for 48 h (#1831).

Two writers feed it, and they are deliberately different:
- `provider-consoles-reader.py` (outside this repo, on ai-01) appends the console text
  VERBATIM under `lines`, every `CONSOLE_SNAP_EVERY_S` (default 900 s). It observes; it
  does not parse — a reader that guessed would fabricate a measurement.
- `log` appends `values` an operator has already read off the page. `--observed-at`
  sets the INSTANT OF OBSERVATION, which is what `ts` means; a backfill without it
  would carry the call's clock and silently move a three-week-old figure to today.

`series` is the only place interpretation happens: it applies the declared
`FIELD_PATTERNS` to `lines`, and reports the consoles it could not read rather than
filling them with a default. It also prints, per provider, the AGE of its newest row and
names the providers silent for more than 48 h (`STALE_AFTER`): a console nobody reads is
a blind spot, not a quiet console — one seat's reader was dead for twelve days and no
table said so. That age is read on the whole ledger: `--days` narrows the table, never
the staleness. Text output only — `--json` returns the rows unchanged.

A row's `ts` dates the READING, never the page (20/12 → 22/12: 202 readings of three
frozen tabs, every one stamped fresh). So `series` also says, per row, whether the page
it read was provably frozen — `FIGÉ depuis <ts of the first identical reading>`, and then
the age it shows for that provider is the FIGURE's, not the row's — or that it cannot
tell: `gel non vérifiable`, a page that prints no countdown. See `gel_states`.

Every READER entry carries a `provenance` string, because the tab set MOVES: the user
opens and closes consoles, and a catalogue that presents an unobserved URL as
canonical sends the next session to a page with no session (2026-11-02 review).
`verbatim tab-NN, <instant>` means the URL was read off that open tab at that
instant; `jamais observé` means it is a standard console path still to confirm.
A `log` entry carries `provenance` only when `--provenance` is passed — a manual
reading has no tab to cite, and the field is deliberately absent rather than empty.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import socket
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

READINGS = Path.home() / ".claudish" / "console-readings.jsonl"


def _gdrive(*parts):
    """Drive-rooted subpath from CLAUDISH_GDRIVE_ROOT ('' when unset). Q85:
    the Drive mount is seat config, never a hardcoded repo default."""
    root = os.environ.get("CLAUDISH_GDRIVE_ROOT", "").strip()
    return os.path.join(root, *parts) if root else ""


# The shared Drive copy, in claudish's own folder (the one that already holds the
# capture archives). Overridable for a seat that mounts it elsewhere. Unset
# CLAUDISH_GDRIVE_ROOT leaves it None — NOT Path(""), which is Path('.') and
# .exists() True: a wrong-but-plausible "shared copy" would be the CWD.
_shared = os.environ.get("CLAUDISH_CONSOLE_LEDGER_SHARED") or _gdrive(
    "Backups-Cloud", "claudish", "console-readings", "console-readings.jsonl")
SHARED_LEDGER = Path(_shared) if _shared else None

# `role` says WHAT the console answers, which is the part every session lost.
# `auth` documents how the session is held, so a lost cookie is diagnosed rather
# than guessed (see docs/reference/subscription-consoles.md).
# `provenance` says WHEN the URL was last seen on a real tab — a catalogue that
# claims to be the single source must say what it observed and when.
CONSOLES = [
    {
        "id": "minimax",
        "name": "MiniMax API Platform — Plan Usage",
        "url": "https://platform.minimax.io/console/usage",
        "role": "Fenêtre 5 h + quota hebdo (le mur qui arme haiku→sonnet). Source du relevé mono-observateur et de ~/.claudish/minimax-plan-watch.log.",
        "auth": "profil playwright persistant (session console longue durée)",
        "fields": ["5-hour %", "weekly %", "resets-in"],
        "provenance": "verbatim tab-00, 2026-11-02 20:35 local",
    },
    {
        "id": "zai",
        "name": "Z.AI — GLM Coding Plan / Usage",
        "url": "https://z.ai/manage-apikey/coding-plan/personal/usage",
        "role": "Quota 5 h du Coding Plan (nominal de la lane sonnet), quota MCP, réinitialisations disponibles, tokens cumulés par modèle.",
        "auth": "OAuth chat.z.ai (Google) — le cookie se perd sans prévenir, la page renvoie alors un mur de connexion",
        "fields": ["5h quota %", "mcp quota %", "resets available", "tokens 7d/30d"],
        "provenance": "verbatim tab-01, 2026-11-02 20:35 local",
    },
    {
        "id": "kimi",
        "name": "Kimi — Abonnement",
        "url": "https://www.kimi.ai/settings/subscription",
        "role": "Fenêtre 5 h ET fenêtre 7 jours du plan Code — c'est le 7 j qui a maxé depuis avant le week-end.",
        "auth": "session navigateur",
        "fields": ["5h %", "7d %", "resets-in", "total %"],
        "provenance": "verbatim tab-02, 2026-11-02 20:35 local (absente des 11 onglets relevés par ai-01 à 09:46Z — la session a été rouverte depuis)",
    },
    {
        "id": "deepseek",
        "name": "DeepSeek Platform — Usage",
        "url": "https://platform.deepseek.com/usage",
        "role": "Le PAYG réel : solde rechargé, coût 30 jours, requêtes et tokens. C'est le compteur de la facture.",
        "auth": "session navigateur",
        "fields": ["balance", "cost 30d", "requests 30d", "tokens 30d"],
        "provenance": "verbatim tab-03, 2026-11-02 20:35 local",
    },
    {
        "id": "qwen",
        "name": "QwenCloud — Token Plan Usage",
        "url": "https://home.qwencloud.com/analytics/token-plan/individual",
        "role": "Quota MENSUEL du Token Plan (remise à zéro horodatée) — la lane restée murée jusqu'au 11/11.",
        "auth": "session navigateur (l'URL reçoit des paramètres de traçage, non nécessaires)",
        "fields": ["monthly remaining %", "reset time", "plan quota"],
        "provenance": "verbatim tab-06, 2026-11-02 20:35 local ; ai-01 a relevé le même jour à 09:46Z un second point d'entrée, modelstudio.console.alibabacloud.com/ap-southeast-1/subscription/token-plan/personal (tab-04) — les deux mènent au Token Plan, la session décide lequel répond",
    },
    {
        "id": "mistral",
        "name": "Mistral Admin — Abonnement",
        "url": "https://admin.mistral.ai/subscription",
        "role": "Forfait API inclus dans l'abonnement Pro (remis à zéro le 1er du mois) — c'est ce budget qui rend le 402 'API budget exhausted'.",
        "auth": "session navigateur",
        "fields": ["included API allowance", "reset date", "used"],
        "provenance": "verbatim tab-07, 2026-11-02 20:35 local",
    },
    {
        "id": "claude",
        "name": "claude.ai — Utilisation",
        "url": "https://claude.ai/new#settings/usage",
        "role": "Limite hebdomadaire du forfait Anthropic, réinitialisation, et crédits d'utilisation au-delà.",
        "auth": "session claude.ai",
        "fields": ["weekly warning", "reset day", "spend limit"],
        "provenance": "verbatim tab-05, 2026-11-02 20:35 local",
    },
    {
        "id": "chatgpt",
        "name": "ChatGPT — Utilisation (Codex)",
        "url": "https://chatgpt.com/settings/usage?tab=overview",
        "role": "Limite hebdomadaire partagée Codex / Work / agents d'espace.",
        "auth": "session chatgpt.com",
        "fields": ["weekly remaining %", "resets-in"],
        "provenance": "verbatim tab-04, 2026-11-02 20:35 local",
    },
    {
        "id": "copilot",
        "name": "GitHub — Copilot features",
        "url": "https://github.com/settings/copilot/features",
        "role": "Crédits AI mensuels du plan Pro (réservoir très peu entamé).",
        "auth": "session github.com",
        "fields": ["credits used / total", "reset date"],
        "provenance": "verbatim tab-08, 2026-11-02 20:35 local",
    },
    {
        "id": "openrouter",
        "name": "OpenRouter — Activity / Billing",
        "url": "https://openrouter.ai/workspaces/default/activity",
        "role": "PAYG agrégateur — ce que la flotte paie quand un étage direct est muré et que la route retombe sur `or@`/`openrouter@`.",
        "auth": "session openrouter.ai",
        "fields": ["credits remaining", "usage 30d", "per-model spend"],
        "provenance": "verbatim tab-10, 2026-11-02 09:46Z (relevé ai-01) — fermée au 20:35 local",
    },
    # --- not yet opened by the user (02/11) ---
    {
        "id": "anthropic-payg",
        "name": "Anthropic Console — Billing / Usage",
        "url": "https://console.anthropic.com/settings/billing",
        "role": "PAYG Anthropic (différent du forfait claude.ai : c'est le compteur de l'API native), alimenté par un crédit mensuel dont le niveau vit dans le relevé, pas ici.",
        "auth": "session console.anthropic.com (à authentifier)",
        "fields": ["credit balance", "usage 30d"],
        "provenance": "jamais observé — chemin standard du Console, à confirmer à la première ouverture",
        "todo": True,
    },
    {
        "id": "openai-payg",
        "name": "OpenAI Platform — Usage / Billing",
        "url": "https://platform.openai.com/settings/organization/usage",
        "role": "PAYG OpenAI (le plan hebdo de l'onglet chatgpt est un autre compteur).",
        "auth": "session platform.openai.com (à authentifier)",
        "fields": ["usage 30d", "cost", "credit balance"],
        "provenance": "verbatim tab-09, 2026-11-02 09:46Z (relevé ai-01) — chemin /settings/organization/usage, pas /usage",
        "todo": True,
    },
]


def cmd_list(as_json: bool = False) -> int:
    if as_json:
        print(json.dumps(CONSOLES, indent=2, ensure_ascii=False))
        return 0
    for c in CONSOLES:
        flag = "  [À AUTHENTIFIER]" if c.get("todo") else ""
        print(f"\n{c['id']} — {c['name']}{flag}")
        print(f"  url    : {c['url']}")
        print(f"  vu     : {c.get('provenance', 'provenance absente — à vérifier avant usage')}")
        print(f"  répond : {c['role']}")
        print(f"  auth   : {c['auth']}")
        print(f"  champs : {', '.join(c['fields'])}")
    print(f"\n{len(CONSOLES)} consoles ({sum(1 for c in CONSOLES if c.get('todo'))} restantes à ouvrir).")
    print("La liste d'onglets BOUGE : `vu` date la dernière observation réelle — une entrée")
    print("dont la provenance est ancienne se re-vérifie avant de rouvrir quoi que ce soit.")
    print(f"Relevés      : {READINGS}")
    print("Relevé d'une console : roosync playwright, onglet N, puis le probe JS de")
    print("docs/reference/subscription-consoles.md, puis `console-tabs.py log`.")
    return 0


def cmd_urls() -> int:
    for c in CONSOLES:
        if not c.get("todo"):
            print(c["url"])
    return 0


def cmd_log(args) -> int:
    try:
        values = dict(kv.split("=", 1) for kv in args.field)
    except ValueError:
        print("--field attend clé=valeur", file=sys.stderr)
        return 2
    READINGS.parent.mkdir(parents=True, exist_ok=True)
    # `ts` is the INSTANT OF OBSERVATION, not the instant of the call (03/11). The two
    # coincide for a live reading and diverge for a backfill: writing a three-week-old
    # console figure under today's clock fabricates a measurement nobody made, which is
    # the one thing a series must never do. A backfill therefore MUST pass --observed-at.
    ts = args.observed_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    row = {
        "ts": ts,
        "provider": args.provider,
        "values": values,
    }
    # The module docstring promises every entry carries a provenance, and until 03/11
    # `log` could not write one at all — the claim was prose, not a property.
    if args.provenance:
        row["provenance"] = args.provenance
    if args.note:
        row["note"] = args.note
    with READINGS.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(json.dumps(row, ensure_ascii=False))
    return 0


# Declared extractors for the raw `lines` the console reader appends. They are few and
# explicit on purpose: an extractor that guesses produces a number nobody measured, and
# a series of those is worse than no series. Anything a pattern cannot read stays ABSENT
# and is reported as such — never filled with a default.
# No bare `N %` pattern, deliberately (review #834): a page that prints only a USAGE
# percentage would land its figure in the same `pct` column the "restants" form fills —
# a silently mislabelled number. Such a page falls to NON INTERPRÉTÉ instead.

# The relative countdown a console prints ("Resets in 4 d 17 hr", "Réinitialisation dans
# 1 j et 19 h"). Named once: the generic line pattern reads it on a page without named
# blocks, and the MiniMax weekly block reads it through its own block only (#1920).
RESET_COUNTDOWN = re.compile(
    r"(?:r[ée]initialisation|reset)[^\n]{0,40}?(?:dans|in)\s+([0-9]+\s*[jhd]\s*(?:et\s*)?[0-9]*\s*h?)", re.I)

FIELD_PATTERNS = [
    ("pct", re.compile(r"(\d+(?:[.,]\d+)?)\s*%\s*(?:restants?|remaining)", re.I)),
    ("reset", RESET_COUNTDOWN),
    ("credits", re.compile(r"([0-9][0-9\s.,]{2,}?)\s*cr[ée]dits?", re.I)),
    # USD in both UI shapes of the same console (#1163): the English UI prints
    # "$12.04" (symbol first, dot decimal), the French UI "5,67 $US" (symbol after,
    # comma decimal). An extractor that reads only one goes mute every time the
    # operator's UI language flips — measured on openai-api-payg: 759/958 dumps read
    # while the French ones all fell to NON INTERPRÉTÉ. First alternative wins.
    ("usd", re.compile(r"\$\s?([0-9][0-9.,]*)|([0-9][0-9.,]*)\s*\$US\b")),
    # Euros are their own key, never folded into `usd` — a € is not a $, and a column
    # that changes currency mid-series is the #834 defect with a different unit
    # (#1163: the Mistral console prints "28,61€", every dump unread until now).
    ("eur", re.compile(r"([0-9][0-9\s.,]{0,10}?)\s*€")),
    # USED, not remaining — its own column, never folded into `pct` (review #834's
    # objection applies in reverse: the two must not share a column). claude.ai prints
    # "73 % utilisés" for the weekly plan (measured 04/11, 88 rows unread until then).
    ("used", re.compile(r"(\d+(?:[.,]\d+)?)\s*%\s*(?:utilis[ée]e?s?|used)\b", re.I)),
    # The same page when nothing is used yet (reset morning, measured 22/12 08:23:21Z):
    # "Aucune utilisation pour le moment. 100 % de votre limite hebdomadaire est
    # disponible." — a REMAINING share, so `pct`, never `used`. The weekly used figure
    # (the bare `0 %` under the reset line) is read by the anchored block below. The
    # sentence "Nouvelle semaine. N% de votre limite hebdomadaire utilisée." needs no
    # branch of its own: its figure is the block's bare `N %` line too.
    ("pct", re.compile(
        r"(\d+(?:[.,]\d+)?)\s*%\s*de\s+votre\s+limite\s+hebdomadaire\s+est\s+disponible\b", re.I)),
    # An absolute reset ("Réinitialisation le vendredi 02:00") next to the relative one.
    ("reset_at", re.compile(r"r[ée]initialisation\s+le\s+([^\s\d]+\.?\s+\d{1,2}[:h]\s?\d{2})", re.I)),
    # The English absolute reset (QwenCloud Token Plan: "Will reset at 2099-01-12
    # 00:00:00 (UTC+8)") — same key, second shape, French form keeps precedence.
    ("reset_at", re.compile(r"Will reset at\s+(\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?)")),
]

# Patterns that span lines, applied to the dump joined by "\n". Z.AI splits its 5-hour
# figure over three lines ("Quota de 5 heures" / "8" / "%"), which no per-line pattern
# can see; it is a USED share (the page's own wording: quota consumed).
JOINED_PATTERNS = [
    # claude.ai's weekly share (#1878): ONE anchor covers every wording of the page —
    # "Nouvelle semaine. N% …", "Attention. À ce rythme…", "En bonne voie…", "Limite
    # atteinte…", "Aucune utilisation…" — because the figure is ALWAYS the first BARE
    # `N %` line after the block's own `Réinitialisation le …`, whatever the sentence
    # says. The bare `N %` is read here and nowhere else (the #834 rule holds: it is the
    # block that makes it the plan's USED share; measured 19/12 → 22/12 on the ledger,
    # 244 rows, the series climbs to the wall, reads 0 on the reset morning and climbs
    # again). A labelled neighbour ("0 % de la limite du modèle Fable", "Jusqu'à 50 % de
    # votre limite hebdomadaire") is not a bare line and cannot match.
    ("used", re.compile(
        r"^Votre utilisation\s*\n"
        r"(?:[^\n]*\n){0,6}?"
        r"r[ée]initialisation\s+le\s[^\n]*\n"
        r"(?:[^\n]*\n){0,2}?"
        r"(\d+(?:[.,]\d+)?)\s*%\s*(?:\n|$)", re.I | re.M)),
    ("used", re.compile(r"Quota de 5 heures\s*\n\s*(\d+(?:[.,]\d+)?)\s*\n\s*%", re.I)),
    # QwenCloud Token Plan (#1163): the monthly figure is BARE ("42.5%") with no
    # restants|utilisés|used anywhere near it — only the "Monthly Usage" header (and
    # the optional reset line between them) anchors it. Semantics proven from the
    # ordered series, not guessed: the value sits at 100% while the plan is walled
    # and climbs after the reset — a USED share, never a `pct` (remaining).
    ("used", re.compile(r"Monthly Usage\s*\n(?:Will reset at[^\n]*\n)?(\d+(?:[.,]\d+)?)\s*%", re.I)),
]


# Opening line of claude.ai's weekly usage block. While this block is on the page,
# `used` is read through it ONLY — see extract().
CLAUDE_USAGE_BLOCK_OPEN = re.compile(r"^Votre utilisation\s*$", re.I | re.M)

# MiniMax's plan page names its blocks (#1920), in this order: "5-hour limit" with its
# own "Resets in …" and "Total quota 100% · N% used" lines, then "Weekly limit" with
# its own two, then "Bonus video credits". The generic line patterns kept the FIRST
# `N % used` and the FIRST `Resets in …` — the 5-HOUR ones — and `series` printed them
# as the weekly share. While a named block opens the page, `used` and `reset` are the
# WEEKLY block's, read through it only (absent when its figure cannot be read), and the
# 5-hour figure is its own key, `used_5h` — never `used`.
MINIMAX_HOURLY_BLOCK = re.compile(r"^5-hour limit\s*$", re.I | re.M)
MINIMAX_WEEKLY_BLOCK = re.compile(r"^Weekly limit\s*$", re.I | re.M)
# Where a block stops: the page's next block title, or a section that starts another one.
MINIMAX_BLOCK_STOPS = (
    re.compile(r"^Bonus video credits\s*$", re.I),
    re.compile(r"^MiniMax Usage Details\s*$", re.I),
    re.compile(r"^Credits\s*$", re.I),
)
# "Total quota 100% · 12% used" — the block's own USED figure; the leading "100%" is the
# quota's total and is not read (no bare `N %`, #834).
MINIMAX_BLOCK_USED = re.compile(r"^Total quota\b[^\n]*?(\d+(?:[.,]\d+)?)\s*%\s*used\b", re.I)


def _minimax_block(lines, header, other_header):
    """Lines of ONE named MiniMax block: after its header line, up to the next block
    title (or the other named header). Empty when the header is absent."""
    out, inside = [], False
    for line in lines:
        text = str(line).strip()
        if not inside:
            inside = bool(header.match(text))
            continue
        if not text:
            continue
        if other_header.match(text) or any(stop.match(text) for stop in MINIMAX_BLOCK_STOPS):
            break
        out.append(text)
    return out


def _minimax_block_fields(lines) -> dict:
    """#1920 — `used` and `reset` from the WEEKLY block only, `used_5h` from the 5-hour
    block only. A block whose figure cannot be read leaves its key ABSENT."""
    out: dict = {}
    weekly = _minimax_block(lines, MINIMAX_WEEKLY_BLOCK, MINIMAX_HOURLY_BLOCK)
    for line in weekly:
        m = MINIMAX_BLOCK_USED.search(line)
        if m:
            out["used"] = m.group(1).strip()
            break
    for line in weekly:
        m = RESET_COUNTDOWN.search(line)
        if m:
            out["reset"] = m.group(1).strip()
            break
    for line in _minimax_block(lines, MINIMAX_HOURLY_BLOCK, MINIMAX_WEEKLY_BLOCK):
        m = MINIMAX_BLOCK_USED.search(line)
        if m:
            out["used_5h"] = m.group(1).strip()
            break
    return out


def extract(lines) -> dict:
    """Pull declared fields out of a verbatim console dump; leave the rest absent."""
    def _first_group(m):
        # Patterns may carry alternation branches (#1163's usd): the value is the
        # first capturing group that participated in the match.
        return next((g for g in m.groups() if g is not None), None)

    out: dict = {}
    joined = "\n".join(lines)
    # A page that OPENS the usage block reads its weekly share through that block
    # ONLY (#1878 review). While the block is open no other pattern may fill `used`
    # from another block's figure: the same page prints a promotional-credit line
    # ("Crédit Projets" / "N % utilisés", outside the plan's limits), and the generic
    # label pattern below took it for the week on 21/12 23:50Z → 22/12 00:35Z. The
    # block's figure is read, or `used` stays absent.
    # #1920: the same rule for MiniMax's named plan blocks — `used` AND `reset` are the
    # WEEKLY block's (read through it only, below); the 5-hour figure is `used_5h`.
    minimax_plan = bool(MINIMAX_HOURLY_BLOCK.search(joined)) or bool(MINIMAX_WEEKLY_BLOCK.search(joined))
    reserved = {"used"} if CLAUDE_USAGE_BLOCK_OPEN.search(joined) else set()
    if minimax_plan:
        reserved |= {"used", "reset"}
    for key, pat in FIELD_PATTERNS:
        if key in out or key in reserved:
            continue
        for line in lines:
            m = pat.search(line)
            if m:
                val = _first_group(m)
                if val is not None:
                    out[key] = val.strip()
                    break
    if minimax_plan:
        out.update(_minimax_block_fields(lines))
    for key, pat in JOINED_PATTERNS:
        if key in out:
            continue
        m = pat.search(joined)
        if m:
            val = _first_group(m)
            if val is not None:
                out[key] = val.strip()
    return out


def _count_rows(path: Path) -> int:
    return sum(1 for line in path.read_text(encoding="utf-8").splitlines() if line.strip())


def cmd_publish(args) -> int:
    """Mirror the local ledger to the shared copy, atomically, never shrinking it."""
    src = READINGS
    dest = Path(args.to) if getattr(args, "to", None) else SHARED_LEDGER
    if dest is None:
        print("aucune copie partagée configurée : ni --to, ni "
              "CLAUDISH_CONSOLE_LEDGER_SHARED, ni CLAUDISH_GDRIVE_ROOT", file=sys.stderr)
        return 1
    if not src.exists():
        print(f"aucun registre local à publier : {src}", file=sys.stderr)
        return 1
    data = src.read_bytes()
    rows = sum(1 for line in data.decode("utf-8").splitlines() if line.strip())
    # A shared copy longer than the local one means the local ledger was reset or
    # truncated. Overwriting would erase history every other seat reads — refuse.
    if dest.exists():
        have = _count_rows(dest)
        if have > rows:
            print(f"REFUS : la copie partagée a {have} relevés, le registre local {rows} — "
                  f"publier effacerait {have - rows} relevés. Rien n'est écrit ({dest}).",
                  file=sys.stderr)
            return 3
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".tmp")
    with open(tmp, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, dest)
    last_ts = None
    for line in reversed(data.decode("utf-8").splitlines()):
        if line.strip():
            try:
                last_ts = json.loads(line).get("ts")
            except json.JSONDecodeError:
                pass
            break
    meta = {
        "published_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_machine": socket.gethostname(),
        "source_path": str(src),
        "rows": rows,
        "bytes": len(data),
        "last_ts": last_ts,
        "sha256_16": hashlib.sha256(data).hexdigest()[:16],
    }
    meta_path = dest.with_name("_meta.json")
    meta_tmp = meta_path.with_name(meta_path.name + ".tmp")
    meta_tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(meta_tmp, meta_path)
    print(json.dumps(meta, ensure_ascii=False))
    return 0


def ledger_sources(explicit: str | None) -> list[tuple[str, Path]]:
    """The files `series` reads, in read order: `--ledger` alone; else the local ledger
    and the shared copy, each one that exists.

    BOTH when both exist (#1831). The earlier rule — local ledger first, shared copy
    only when no local ledger exists — read ONE file, so a seat holding a local
    ledger never saw the shared copy, however much fresher. Measured 20/12: the hub
    seat's own ledger had stopped on 13/12, the shared copy carried rows 18 h old,
    and `series` there answered that no console had been read for 48 h.
    """
    if explicit:
        return [("fichier --ledger", Path(explicit))]
    sources: list[tuple[str, Path]] = []
    if READINGS.exists():
        sources.append(("registre local", READINGS))
    if (SHARED_LEDGER is not None and SHARED_LEDGER.exists()
            and all(path != SHARED_LEDGER for _, path in sources)):
        sources.append(("copie partagée", SHARED_LEDGER))
    # Neither exists: named all the same, so that "aucun relevé" says WHICH file is missing.
    return sources or [("registre local", READINGS)]


def read_sources(sources):
    """The rows of every source, each distinct row once, and one note per source.

    A note is (label, path, rows read, rows kept, rows already read from an earlier
    source, rows unreadable, newest dated instant or None). Two rows are the same
    observation only when the WHOLE row is the same object: the shared copy is a
    mirror of its publisher's local ledger, so on that seat every row arrives twice
    and must print once. Keyed on the instant alone, two different rows of one
    provider at the same second (a `log` row beside a reader row) would collapse.
    The newest instant is the MAXIMUM of the file's dates, not its last line: a
    backfill (`log --observed-at`) appends an old instant after newer ones.
    """
    rows, seen, notes = [], set(), []
    for label, path in sources:
        got, unreadable = [], 0
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                got.append(json.loads(line))
            except json.JSONDecodeError:
                unreadable += 1
                print(f"ligne illisible ignorée : {line[:80]}", file=sys.stderr)
        kept = 0
        for r in got:
            key = json.dumps(r, sort_keys=True, ensure_ascii=False)
            if key in seen:
                continue
            seen.add(key)
            rows.append(r)
            kept += 1
        stamps = [t for t in (_parse_ts(r.get("ts")) if isinstance(r, dict) else None
                              for r in got) if t is not None]
        notes.append((label, path, len(got), kept, len(got) - kept, unreadable,
                      max(stamps) if stamps else None))
    return rows, notes


_TS_FORMAT = "%Y-%m-%dT%H:%M:%SZ"

# A console nobody has read for two days is a blind spot, not a quiet console. On one
# seat the reader died on a Sunday evening and nothing said so for twelve days: `series`
# only ever printed the rows it HAD.
STALE_AFTER = timedelta(hours=48)


def _parse_ts(stamp):
    """The instant a row's `ts` names, or None when it is absent or unreadable."""
    try:
        return datetime.strptime(stamp, _TS_FORMAT).replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def is_stale(age):
    """Past the limit, strictly: a row exactly 48 h old is not "more than 48 h" old."""
    return age is not None and age > STALE_AFTER


def _format_age(age):
    """Days and hours, hours and minutes, or minutes — never a figure without its unit."""
    if age.total_seconds() < 0:
        return f"(à venir : {_format_age(-age)})"
    hours, minutes = age.seconds // 3600, (age.seconds % 3600) // 60
    if age.days:
        return f"{age.days} j {hours} h"
    if hours:
        return f"{hours} h {minutes:02d}"
    return f"{minutes} min"


def last_line_ages(rows, now):
    """Per provider, the age of its NEWEST dated row — None when no row of its dates.

    The newest observation, not the last line of the file: a backfill (`log
    --observed-at`) appends an OLD instant after newer ones, and that must not make a
    live console look silent. A provider whose rows carry no readable date gets None:
    an age nobody can compute is reported, never skipped.
    """
    newest: dict = {}
    for r in rows:
        provider = r.get("provider", "?")
        t = _parse_ts(r.get("ts"))
        if t is None:
            newest.setdefault(provider, None)
        elif newest.get(provider) is None or t > newest[provider]:
            newest[provider] = t
    return {provider: None if t is None else now - t for provider, t in newest.items()}


# --- gel (#1893): a row's `ts` dates the READING, never the page -------------------
#
# From 20/12 10:25:08Z to 22/12 12:55:40Z one seat's reader took 202 readings of three
# tabs whose text never changed. Every row carried a fresh `ts`, so `series` looked
# current, and a decision built on it announced for "that night" a reset that had
# happened a day and a half earlier. The reader cannot know whether the page behind a
# tab still updates; the series can read it off the page itself:
#
# - a RELATIVE countdown ("Resets in 13 hr 35 min", "Réinitialisation dans 6 j et
#   11 h", "… dans 9 jours") MUST MOVE. The same text in two readings is the same
#   render once the clock between them has passed the countdown's own resolution: a
#   minute countdown after one minute, a whole-hour one after one hour, a whole-day
#   one after one day — plus GEL_SLACK for the reading's own jitter. A coarse
#   countdown therefore tolerates its resolution, and standing still inside it is
#   never called frozen.
# - an ABSOLUTE reset instant ("Heure de réinitialisation : 20 décembre 2026 à
#   11 h 28", "Will reset at 2099-01-12 00:00:00 (UTC+8)") MUST STILL BE AHEAD: a
#   page announcing an instant the reading's clock has passed shows a reset that
#   already happened. An instant still AHEAD proves nothing: such a page has a
#   clock only on the FIRST reading of each text (the text just changed). The same
#   text read again, with nothing but an instant ahead, is `gel non vérifiable`
#   until the instant passes — read as a clock, z.ai and Qwen rows stayed clean on
#   runs of one unchanged text hundreds of readings long (review of #1897).
#
# A page printing neither is `gel non vérifiable`: the series has nothing to read a
# freeze from, and says so where a clean row would read as a fresh page. For those it
# prints how many distinct texts the page showed over the last 48 h — a HINT (a page
# may simply have nothing new to say), never a verdict.
#
# `FIGÉ depuis <ts>` dates a run of identical text from its FIRST reading: no reading
# after it is a new measurement. The age shown for a frozen provider is therefore the
# FIGURE's — read from that instant — never its newest row's.
#
# What the series cannot read stays unsaid, and the page falls to `gel non vérifiable`:
# a countdown split over two lines, an announced instant in another shape, a duration
# whose line has no reset word ("5 days" alone may be a plan's length).

# How long past a countdown's resolution the same text may still be read: the row's
# `ts` is written when the snapshot is, and a tab's text a little before or after.
GEL_SLACK = timedelta(minutes=5)
# An instant printed without its offset is wall-clock time in the page's own zone,
# unknown here. Zones run from UTC-12 to UTC+14, so an instant is earlier than the
# reading's clock in EVERY zone only once that clock is 12 h past it: the verdict
# waits for that, never for a guess about the zone.
TZ_BEHIND_MAX = timedelta(hours=12)

FROZEN_MARK = "FIGÉ depuis "
UNVERIFIABLE_MARK = "gel non vérifiable"
FROZEN_LINE = "FIGÉS (page immobile : la ligne est datée, pas la figure) : "
WHY_COUNTDOWN = "compte à rebours immobile"
WHY_RESET_PASSED = "heure de réinitialisation déjà passée"
NO_CLOCK_NOTE = " — la page ne porte ni compte à rebours ni heure de réinitialisation"
AHEAD_NOTE = " — l'heure de réinitialisation annoncée est encore à venir"

# One quantity of a countdown: a number, its unit. `(?![A-Za-z])` closes the unit, so
# "min" does not match inside "minimum" and "h" not inside "hr".
_QTY = (r"(?:(?:environ|about)\s+)?\d+\s*"
        r"(?:secondes?|seconds?|secs?|s|minutes?|mins?|heures?|hours?|hrs?|h|jours?|days?|d|j)"
        r"(?![A-Za-z])")
# A countdown needs a word that counts down AND the preposition: "Resets in …",
# "Reset in …", "Réinitialisation dans …", "expires dans …", "ends in …". A label
# ("Reset quota", "Quota de 5 heures", "… réinitialisation pour rétablir votre quota
# sur 5 heures") has no preposition after its word and is not a countdown. Every
# quantity that follows is the countdown's — it ends where a number stops being
# followed by a unit ("5 d 9 hr", "6 j et 11 h", "1 days 2 hours 3 minutes 4 seconds").
COUNTDOWN = re.compile(
    r"(?:\bresets?\b|r[ée]initialis\w*|renouvell\w*|renew\w*|expir\w*|\bends?\b)"
    r"[^;.\n]{0,40}?"
    r"\b(?:in|dans)\s+"
    r"((?:" + _QTY + r"(?:\s*(?:,|and|et)\s+|\s+)?)+)", re.I)

# Finest first: the first unit a countdown text carries is its resolution.
_UNIT_RANK = (
    ("s", re.compile(r"\d\s*(?:secondes?|seconds?|secs?|s)(?![A-Za-z])", re.I)),
    ("min", re.compile(r"\d\s*(?:minutes?|mins?)(?![A-Za-z])", re.I)),
    ("h", re.compile(r"\d\s*(?:heures?|hours?|hrs?|h)(?![A-Za-z])", re.I)),
    ("d", re.compile(r"\d\s*(?:jours?|days?|d|j)(?![A-Za-z])", re.I)),
)
_UNIT_STEP = {"s": timedelta(seconds=1), "min": timedelta(minutes=1),
              "h": timedelta(hours=1), "d": timedelta(days=1)}

_MONTHS_FR = {"janvier": 1, "fevrier": 2, "février": 2, "mars": 3, "avril": 4, "mai": 5,
              "juin": 6, "juillet": 7, "aout": 8, "août": 8, "septembre": 9,
              "octobre": 10, "novembre": 11, "decembre": 12, "décembre": 12}
_MONTHS_EN = {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
              "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}
# The reset instants a page ANNOUNCES — never one it reports as past ("last reset",
# "dernière réinitialisation" carry other words and do not match). Four shapes,
# each read off the ledger; every one carries its own date and is compared to the
# reading's clock in `gel_states`.
_RESET_AT = (
    # z.ai: "Heure de réinitialisation : 20 décembre 2026 à 11 h 28"
    re.compile(r"heure\s+de\s+r[ée]initialisation\s*:\s*(\d{1,2})\s+("
               + "|".join(_MONTHS_FR) + r")\s+(\d{4})"
               r"\s+(?:à\s+)?(\d{1,2})\s*h\s*(\d{2})", re.I),
    # z.ai, numeric — day first ("16/01" cannot be a month): "Heure de
    # réinitialisation : 16/01/2027 19 h 09"
    re.compile(r"heure\s+de\s+r[ée]initialisation\s*:\s*(\d{1,2})/(\d{1,2})/(\d{4})"
               r"\s+(?:à\s+)?(\d{1,2})\s*h\s*(\d{2})", re.I),
    # QwenCloud Token Plan: "Will reset at 2099-01-12 00:00:00 (UTC+8)". "(UTC)" alone
    # is offset zero; NO parenthetical is an unknown zone — the two are not the same
    # reading (grouped apart: read as one, "(UTC)" waited twelve hours for nothing).
    re.compile(r"will\s+reset\s+at\s+(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2}):(\d{2})(?::(\d{2}))?"
               r"(?:\s*(\()\s*UTC\s*([+-]?\d{1,2})?\s*\))?", re.I),
    # GitHub Copilot: "Resets in 28 days on Dec 1, 2026", "… on Jan 1, 2027 UTC" —
    # month, day, YEAR, optional "UTC" (no offset digits in the ledger's shapes). A
    # year is required: "Limit resets on Jan 1 UTC." names no instant. Read without
    # one, the year was guessed — and guessed wrong on the ledger (January 2025 for
    # a page announcing January 2027), freezing a healthy page.
    re.compile(r"\bresets?\s+(?:in\s+" + _QTY + r"(?:\s*(?:,|and|et)\s+|\s+)?)*on\s+"
               r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?\s+(\d{1,2})"
               r",\s*(\d{4})(?:\s+(UTC)\b)?", re.I),
    # What is deliberately NOT read: "Réinitialisation le vendredi 02:00" / "Reset at
    # 02:00". It is the WEEKLY anchor's wall time, normally behind the reading for
    # five days out of seven — tried here on the real ledger, it marked a live,
    # changing page frozen on 1 097 of 1 490 readings. No date, no sound instant.
)


def _latest_instant(match):
    """The instant from which a reading may call an announced reset PASSED — naive
    wall-clock time on the reading's own (UTC) clock; None for a date the calendar
    refuses. Without a printed offset the instant is shifted by TZ_BEHIND_MAX, the
    latest it can be anywhere; with one ("UTC+8", "UTC") by exactly that offset."""
    g = match.groups()
    try:
        if len(g) == 8:                                   # ISO date-time, optional "(UTC[±H])"
            wall = datetime(int(g[0]), int(g[1]), int(g[2]), int(g[3]), int(g[4]), int(g[5] or 0))
            if g[6] is None:                              # zone not printed: the latest it can be
                shift = TZ_BEHIND_MAX
            else:
                shift = -timedelta(hours=int(g[7])) if g[7] is not None else timedelta(0)
        elif len(g) == 5:                       # day, month (name or number), year, hour, minute
            month = int(g[1]) if g[1].isdigit() else _MONTHS_FR[g[1].lower()]
            wall = datetime(int(g[2]), month, int(g[0]), int(g[3]), int(g[4]))
            shift = TZ_BEHIND_MAX
        elif len(g) == 4:                                 # English month, day, year, "UTC"
            # A DATE, no time of day: the reset may fall anywhere inside it, so it is
            # passed only once that whole date is behind the reading's clock.
            wall = (datetime(int(g[2]), _MONTHS_EN[g[0].lower()], int(g[1]))
                    + timedelta(days=1))
            shift = timedelta(0) if g[3] is not None else TZ_BEHIND_MAX
        else:                                             # no instant to read here
            return None
    except (ValueError, KeyError):
        return None
    return wall + shift + GEL_SLACK


def _page_text(r):
    """The page a row read — its `lines` as a tuple — or None for a row that is not
    a reading of a page: `log` (values a human read), a reading that failed
    (`status` other than ok), or one whose text is empty. Nothing is judged off a
    row that has none."""
    if not isinstance(r, dict) or r.get("status", "ok") != "ok":
        return None
    lines = r.get("lines")
    if not isinstance(lines, list) or not lines:
        return None
    # A `log` row writes what a human read (`values`), not a page; an empty or a
    # non-ok reading carries no text either. None of them is judged.
    return tuple(lines)


def page_clock(lines):
    """What a page prints that must move with the clock: its relative countdowns
    (texts, whitespace-normalised) and the instants from which a reading may call
    its announced resets passed. Returns `([countdowns], [passed-from])`."""
    countdowns, passed_from = [], []
    for line in lines:
        text = " ".join(str(line).split())
        for m in COUNTDOWN.finditer(text):          # a line may carry more than one
            countdowns.append(" ".join(m.group(1).split()))
        for pat in _RESET_AT:
            m = pat.search(text)
            if m:
                latest = _latest_instant(m)
                if latest is not None:
                    passed_from.append(latest)
                break
    return tuple(countdowns), tuple(passed_from)


def _countdown_step(countdowns):
    """The resolution of a page's countdowns — its finest unit; None without one."""
    step = None
    for text in countdowns:
        for unit, pat in _UNIT_RANK:
            if pat.search(text):
                step = _UNIT_STEP[unit] if step is None else min(step, _UNIT_STEP[unit])
                break
    return step


def _run_starts(keys):
    """For each index, the index where the run of equal neighbours around it begins."""
    starts, start = [], 0
    for i, key in enumerate(keys):
        if i and key != keys[i - 1]:
            start = i
        starts.append(start)
    return starts


def gel_states(rows):
    """Per row — keyed by `id(row)` — what the series can say about the page it read.

    Returns `(frozen_since, why, has_clock)` for every DATED row. `frozen_since` is
    the `ts` of the FIRST reading of the identical text when the page was provably
    frozen at this reading, else None; `why` names the signal; `has_clock` says
    whether the page prints anything that PROVES it moves — a countdown, or an
    announced reset instant on the first reading of a text (the text just changed;
    an instant still ahead proves nothing, so the same text read again has no
    clock until the instant passes). False means no freeze can be proven on this
    reading, None a row that is not a reading of a page (`log`: values a human
    read; a failed or empty reading).
    A row absent from the result, undated, has no clock either.

    Two runs are read per provider, in instant order:
    - identical COUNTDOWNS: the reading is frozen once the clock since the run's
      first reading has passed the countdowns' resolution — the issue's signal;
    - identical PAGE TEXT: a reading whose announced reset has passed is frozen,
      dated from the first reading of that text — the reset instant can be the same
      on two readings between which the rest of the page moved. One reading alone
      never freezes a page: it takes a second reading of the SAME text to say the
      page did not change.
    """
    by_provider: dict = {}
    for r in rows:
        t = _parse_ts(r.get("ts")) if isinstance(r, dict) else None
        if t is not None:                # an undated row cannot be placed in a run
            by_provider.setdefault(r.get("provider", "?"), []).append((t, r))
    out: dict = {}
    for dated in by_provider.values():
        dated.sort(key=lambda tr: tr[0])     # stable: same instant keeps file order
        texts = [_page_text(r) for _, r in dated]
        cache: dict = {}                     # the same render read many times is read once

        def clock(text):
            # Not `cache.setdefault(text, page_clock(text))`: setdefault evaluates its
            # default on every call, so the page was read once per ROW (16 903 times
            # for 1 561 distinct texts on the real ledger), the cache saving nothing.
            if text not in cache:
                cache[text] = page_clock(text) if text is not None else ([], [])
            return cache[text]

        clocks = [clock(text) for text in texts]
        cd_start, text_start = _run_starts([c[0] for c in clocks]), _run_starts(texts)
        for i, (t, r) in enumerate(dated):
            countdowns, passed_from = clocks[i]
            since, why = None, None
            step = _countdown_step(countdowns)
            if step is not None and t - dated[cd_start[i]][0] > step + GEL_SLACK:
                since, why = dated[cd_start[i]][0], WHY_COUNTDOWN
            elif i > text_start[i] and any(t.replace(tzinfo=None) >= p for p in passed_from):
                since, why = dated[text_start[i]][0], WHY_RESET_PASSED
            # A reset instant still ahead is no clock: the page has one only on the
            # first reading of each text, which just changed. The same text read
            # again cannot be verified until the instant passes.
            has_clock = (bool(countdowns) or (bool(passed_from) and i == text_start[i])
                         if texts[i] is not None else None)
            out[id(r)] = (since.strftime(_TS_FORMAT) if since else None, why, has_clock)
    return out


def _unverifiable_note(row):
    """Why a reading of `row`'s page cannot be verified: it prints nothing that must
    move, or only a reset instant that is still ahead (it would otherwise have a
    clock on this reading)."""
    return AHEAD_NOTE if page_clock(_page_text(row) or ())[1] else NO_CLOCK_NOTE


def latest_readings(rows, now, span=STALE_AFTER):
    """One pass over the ledger. Per provider: its NEWEST dated row — the row
    `last_line_ages` dates — and, over the last `span`, `(distinct page texts, rows
    carrying one)` — the HINT for a page that prints no clock. The hint counts the
    same rows as the freeze reads: a page that was read, never a failed or empty
    reading. Returns `(newest, hints)`."""
    since = now - span
    newest: dict = {}
    texts: dict = {}
    counts: dict = {}
    for r in rows:
        t = _parse_ts(r.get("ts")) if isinstance(r, dict) else None
        if t is None:
            continue
        provider = r.get("provider", "?")
        if provider not in newest or t > newest[provider][0]:
            newest[provider] = (t, r)
        text = _page_text(r)
        if text is not None and t >= since:
            texts.setdefault(provider, set()).add(text)
            counts[provider] = counts.get(provider, 0) + 1
    rows_newest = {provider: r for provider, (t, r) in newest.items()}
    hints = {provider: (len(seen), counts[provider]) for provider, seen in texts.items()}
    return rows_newest, hints


def cmd_series(args) -> int:
    """Consolidate the ledger into one table over time."""
    sources = ledger_sources(getattr(args, "ledger", None))
    if len(sources) == 1 and not sources[0][1].exists():
        print(f"aucun relevé : {sources[0][1]} (ni copie partagée : "
              f"{SHARED_LEDGER or '(non configurée)'})", file=sys.stderr)
        return 1
    rows, notes = read_sources(sources)
    if args.provider:
        rows = [r for r in rows if r.get("provider") == args.provider]
    unwindowed = rows        # the ages are read here, before --days narrows the table
    if args.days:
        cutoff = datetime.now(timezone.utc).timestamp() - args.days * 86400
        kept = []
        for r in rows:
            try:
                t = datetime.strptime(r["ts"], _TS_FORMAT).replace(tzinfo=timezone.utc)
            except (KeyError, ValueError):
                kept.append(r)      # an unparseable stamp is kept and shown, not dropped
                continue
            if t.timestamp() >= cutoff:
                kept.append(r)
        rows = kept
    if args.json:
        print(json.dumps(rows, indent=2, ensure_ascii=False))
        return 0

    # Rows written by the console reader carry `lines` (verbatim, never interpreted);
    # rows written by `log` carry `values` (interpreted at the time, by a human).
    # The freeze is read on the WHOLE ledger, like the ages below: a run that began
    # before the `--days` cut is still dated from where it began.
    gels = gel_states(unwindowed)
    table, unresolved = [], {}
    for r in rows:
        fields = dict(r.get("values") or {})
        if "lines" in r:
            got = extract(r["lines"])
            for k, v in got.items():
                fields.setdefault(k, v)
            if not got:
                unresolved[r.get("provider", "?")] = unresolved.get(r.get("provider", "?"), 0) + 1
        etat = str(r.get("status", ""))
        # A row absent from `gels` is undated: no verdict either way.
        frozen_since, _, has_clock = gels.get(id(r), (None, None, None))
        if frozen_since:
            etat += "  " + FROZEN_MARK + frozen_since
        elif has_clock is False:
            # A page text that proves nothing about the page: it carries no clock,
            # or only a reset instant still ahead on a text already read before.
            # Only then does the series know it cannot verify the gel. `log` rows
            # (values a human read) are not judged.
            etat += "  " + UNVERIFIABLE_MARK      # a clean row would read as a fresh page
        table.append((r.get("ts", "?"), r.get("provider", "?"),
                      fields.get("pct", "—"), fields.get("used", "—"),
                      fields.get("reset", fields.get("reset_at", "—")),
                      fields.get("credits", "—"), fields.get("usd", "—"),
                      fields.get("eur", "—"),
                      etat))
    table.sort(key=lambda t: t[0])
    w = max([len(t[1]) for t in table] + [8])
    print(f"{'ts':20}  {'provider':{w}}  {'reste%':>6}  {'util%':>5}  {'reset':>15}  {'crédits':>9}  {'$':>8}  {'€':>8}  état")
    for t in table:
        print(f"{t[0]:20}  {t[1]:{w}}  {t[2]:>6}  {t[3]:>5}  {t[4]:>15}  {t[5]:>9}  {t[6]:>8}  {t[7]:>8}  {t[8]}")
    if len(notes) == 1:
        print(f"\n{len(table)} relevé(s) — source : {notes[0][1]}")
    else:
        # Two files read: each one named with what it held, so that a reader can tell
        # a registry nobody feeds from a seat whose own ledger stopped (#1831).
        print(f"\n{len(table)} relevé(s) — source : " + " + ".join(note[0] for note in notes))
        for label, path, total, kept, dup, unreadable, newest in notes:
            when = newest.strftime(_TS_FORMAT) if newest else "aucune date lisible"
            print(f"  {label} : {path} — {total} ligne(s), plus récente : {when}"
                  + (f", {dup} déjà lue(s) dans un fichier précédent" if dup else "")
                  + (f", {unreadable} illisible(s)" if unreadable else ""))
    if unresolved:
        print("NON INTERPRÉTÉ (relevés présents, aucun champ reconnu) : "
              + ", ".join(f"{k} ×{v}" for k, v in sorted(unresolved.items())))
        print("  → ces lignes sont dans le fichier ; c'est l'extracteur qui ne les lit pas, "
              "pas la console qui n'a rien dit.")

    # The age of each provider's last line, oldest first, and the stale ones named on
    # the last line: a reader of the tail sees what is no longer being read.
    now = datetime.now(timezone.utc)
    ages = last_line_ages(unwindowed, now)
    if ages:
        limit_h = STALE_AFTER.total_seconds() // 3600
        newest, hints = latest_readings(unwindowed, now)
        # The age a line SHOWS is its newest row's — unless that row was read off a
        # frozen page: the row is fresh, the figure is not, and the figure's age is
        # read from the first reading of the identical text (#1893).
        shown, frozen = {}, {}
        for provider, age in ages.items():
            shown[provider] = age
            row = newest.get(provider)
            state = gels.get(id(row)) if row is not None else None
            t = _parse_ts(state[0]) if (age is not None and state and state[0]) else None
            if t is not None:
                shown[provider] = now - t
                frozen[provider] = state
        w = max(len(p) for p in ages)
        print("\nÂge de la dernière ligne, par fournisseur — lu sur tout le registre, "
              "sans la fenêtre --days (" + FROZEN_MARK.rstrip() + " : l'âge est celui de la figure) :")
        for provider, age in sorted(
                ages.items(), key=lambda kv: (kv[1] is not None, -(shown[kv[0]] or timedelta(0)))):
            if age is None:
                shown_age, mark = "?", "  sans date lisible"
            else:
                shown_age, mark = _format_age(shown[provider]), ""
                if provider in frozen:
                    # PÉRIMÉ measures the LINE; the figure's age is another, older
                    # one — a frozen figure is never younger than its newest row.
                    if is_stale(shown[provider]):
                        mark += f"  FIGURE PÉRIMÉE (> {limit_h:.0f} h depuis le gel)"
                    mark += (f"  {FROZEN_MARK}{frozen[provider][0]} ({frozen[provider][1]})"
                             f" — âge de la figure ; la ligne a {_format_age(age)}")
                elif gels.get(id(newest[provider]), (None, None, None))[2] is False:
                    # Nothing on this page proves it moves — no clock at all, or a
                    # reset instant still ahead on an unchanged text: no freeze can
                    # be proven, and no row of it may read as fresh. The count is a
                    # hint, not a verdict.
                    mark += "  " + UNVERIFIABLE_MARK + _unverifiable_note(newest[provider])
                    if provider in hints:
                        states, count = hints[provider]
                        mark += (f" ; {states} état{'s' if states > 1 else ''} du texte en "
                                 f"{limit_h:.0f} h ({count} relevé{'s' if count > 1 else ''})")
                if provider not in frozen and is_stale(age):
                    mark += f"  PÉRIMÉ (> {limit_h:.0f} h)"
            print(f"  {provider:{w}}  {shown_age:>12}{mark}")
        stale = [p for p, a in ages.items() if is_stale(a)]
        print(f"PÉRIMÉS (> {limit_h:.0f} h sans ligne) : "
              + (", ".join(stale) if stale else "aucun"))
        # The frozen ones, oldest freeze first: a reader of the tail sees which figures
        # are older than the rows that carry them.
        named = sorted((state[0], p) for p, state in frozen.items())
        print(FROZEN_LINE + (", ".join(f"{p} ({FROZEN_MARK}{since})" for since, p in named)
                             if named else "aucun"))
    return 0


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    pl = sub.add_parser("list", help="catalogue lisible")
    pl.add_argument("--json", action="store_true")
    sub.add_parser("urls", help="une URL par ligne")
    lg = sub.add_parser("log", help="ajoute un relevé")
    lg.add_argument("--provider", required=True)
    lg.add_argument("--field", action="append", default=[], metavar="CLÉ=VALEUR")
    lg.add_argument("--observed-at", dest="observed_at", metavar="YYYY-MM-DDTHH:MM:SSZ",
                    help="instant de l'OBSERVATION (obligatoire pour un relevé rétroactif : "
                         "sans lui, le relevé porte l'heure de l'appel et fabrique une mesure)")
    lg.add_argument("--provenance", help="d'où vient le chiffre (onglet, archive, page lue)")
    lg.add_argument("--note")
    sr = sub.add_parser("series", help="consolide le journal en une table dans la durée")
    sr.add_argument("--provider")
    sr.add_argument("--days", type=int, help="ne garde que les N derniers jours")
    sr.add_argument("--json", action="store_true")
    sr.add_argument("--ledger", help="lire ce fichier seul (par défaut : registre local et copie "
                                      "partagée, chacun qui existe)")
    # The age block and its PÉRIMÉS line are printed after the table whatever the
    # window: they are computed on the whole ledger, `--days` narrows the table only.
    pb = sub.add_parser("publish", help="copie le registre vers le Drive partagé (atomique, jamais raccourci)")
    pb.add_argument("--to", help=f"destination (défaut : {SHARED_LEDGER or '(non configurée)'})")
    a = p.parse_args(argv)
    if a.cmd == "list":
        return cmd_list(a.json)
    if a.cmd == "urls":
        return cmd_urls()
    if a.cmd == "series":
        return cmd_series(a)
    if a.cmd == "publish":
        return cmd_publish(a)
    return cmd_log(a)


if __name__ == "__main__":
    # A seat that redirects the output to a file writes the console's code page (cp1252 on a
    # French Windows seat). There, one character the code page cannot carry — an arrow in the
    # NON INTERPRÉTÉ note — killed `series` before its last lines: the age block and the
    # PÉRIMÉS names, the ones a reader of the tail comes for. Replaced, never fatal.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    raise SystemExit(main())
