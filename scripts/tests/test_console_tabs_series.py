#!/usr/bin/env python3
r"""The console ledger must be a series you can trust, not a pile of last instants.

Three defects met on 2026-11-03, all in the same subject and all silent:

1. `provider-consoles-reader.py` OVERWROTE `readings/tab-*.txt` every 30 s, so a
   three-week question ("what did the OpenAI credits say before the resets?") had
   no answer anywhere — only the last instant survived. The reader now appends a
   consolidated row per console to this ledger, and keeps a byte copy per snapshot.
2. `log` stamped `ts` with `datetime.now()`. A backfilled reading therefore carried
   TODAY'S clock: a figure observed three weeks ago would enter the series dated
   today, which is the one failure a measurement log must never have. `--observed-at`
   now separates the instant of observation from the instant of the call.
3. The module docstring promised "every entry carries a provenance" while `log` had
   no way to write one — the claim was prose, not a property.

The tests below pin each of the three, and pin the property that matters most:
`extract()` leaves a field ABSENT rather than inventing it, and `series` NAMES the
consoles it could not read instead of printing a clean table that hides them. Since
19/12 they also pin the sibling blind spot: `series` prints the AGE of each provider's
last line and names the providers nobody reads any more — and the whole output, that
line included, survives a cp1252 stream (a seat redirecting to a file writes cp1252).
Since 20/12 (#1831) they also pin that `series` reads the local ledger AND the shared
copy when a seat holds both — one reading on the union of their rows, every file named
with its newest date — where the earlier rule let a stopped local ledger shadow the
fresher shared copy.

Since 22/12 (#1893) they also pin the GEL: a row's `ts` dates the READING, never the
page, so `series` says when the page it read was provably frozen — and then its age is
the figure's — and says `gel non vérifiable` when the page prints no clock at all.

Run standalone:   python scripts/tests/test_console_tabs_series.py
Or under pytest:  pytest scripts/tests/test_console_tabs_series.py
"""

import argparse
import contextlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

_HERE = os.path.dirname(os.path.abspath(__file__))
_MOD_PATH = os.path.join(_HERE, os.pardir, "console-tabs.py")

_spec = importlib.util.spec_from_file_location("console_tabs", _MOD_PATH)
tabs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tabs)

# The seat running these tests may hold a real shared copy (`publish` writes one on the
# seat that runs the console reader). Since #1831 `series` reads it beside the local
# ledger, so every test below would gain rows nobody wrote. None here, unless a test
# names one; `_child` builds its own environment for the same reason.
tabs.SHARED_LEDGER = None


def _with_ledger(rows):
    """Point the module at a throwaway ledger holding `rows`, return its path."""
    fh = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False, encoding="utf-8")
    for r in rows:
        fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    fh.close()
    tabs.READINGS = Path(fh.name)
    return fh.name


def _run(fn, **kwargs):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = fn(argparse.Namespace(**kwargs))
    return rc, buf.getvalue()


# --- extract(): declared patterns only, absence preserved -------------------

CHATGPT_LINES = [
    "Limite hebdomadaire",
    "Réinitialisation dans 1 j et 19 h",
    "4 % restants",
    "54 279 crédits restants",
    "Solde actuel",
]


def test_extract_reads_the_four_declared_fields():
    got = tabs.extract(CHATGPT_LINES)
    assert got["pct"] == "4", got
    assert got["reset"] == "1 j et 19 h", got
    assert got["credits"] == "54 279", got


def test_extract_reads_usd_from_a_payg_page():
    got = tabs.extract(["Total Spend", "$12.37", "$7.81 / $200.00"])
    assert got["usd"] == "12.37", got


def test_extract_invents_nothing_when_nothing_matches():
    # A page that loaded but says nothing we can read must yield NOTHING — the
    # alternative (a default, a zero, a carried-over value) is a fabricated figure.
    got = tabs.extract(["Paramètres", "Compte", "Déconnexion"])
    assert got == {}, got


def test_extract_ignores_a_bare_percent_and_reads_the_leftover_form():
    # The usage page prints both the remaining figure and a decorative 12 %; only the
    # "restants" form is trusted (review #834, CR (iii)). A bare `N %` is a usage
    # figure as often as a remaining one — interpreting it would silently change what
    # the `pct` column means mid-series, so it must stay ABSENT.
    got = tabs.extract(["Utilisation récente du forfait", "12 %", "4 % restants"])
    assert got["pct"] == "4", got


def test_extract_leaves_pct_absent_when_only_a_bare_percent_prints():
    # Positive control for the removal: a page whose ONLY percentage is bare falls to
    # NON INTERPRÉTÉ downstream — the honest default, not a mislabelled figure.
    got = tabs.extract(["Utilisation récente du forfait", "12 %"])
    assert "pct" not in got, got


def test_extract_reads_the_claude_weekly_used_share_in_its_own_column():
    # claude.ai prints a USED share; it must land in `used`, never in `pct` (remaining).
    got = tabs.extract(["Réinitialisation le vendredi 02:00", "73 % utilisés", "100 %"])
    assert got.get("used") == "73", got
    assert "pct" not in got, got
    assert got.get("reset_at") == "vendredi 02:00", got


# Fixtures for the claude.ai weekly shapes met on 2026-12-22 — SYNTHETIC values only.
# The same page words its used share as a sentence and prints BARE `N %` lines beside
# it; the old "N % utilisés" was gone, so the extractor read nothing all morning.
CLAUDE_NEW_WEEK_LINES = [
    "Utilisation",
    "Votre utilisation",
    "Nouvelle semaine. 37% de votre limite hebdomadaire utilisée.",
    "Réinitialisation le vendredi 02:00",
    "37 %",
    "37 %",
    "Jusqu’à 50 % de votre limite hebdomadaire",
    "Réinitialisation le vendredi 02:00",
    "0 % de la limite du modèle Fable",
    "Crédits d’utilisation",
    "0 €",
    "Acheter des crédits d’utilisation · Jusqu’à 30 % de réduction",
]

CLAUDE_WALLED_LINES = [
    "Utilisation",
    "Votre utilisation",
    "Limite atteinte. Vous pourrez envoyer de nouveaux messages lors de la "
    "réinitialisation de votre limite hebdomadaire : vendredi 02:00 UTC+1.",
    "Acheter des crédits d’utilisation",
    "Réinitialisation le vendredi 02:00",
    "100 %",
    "100 %",
    "Jusqu’à 50 % de votre limite hebdomadaire",
    "Réinitialisation le vendredi 02:00",
    "0 % de la limite du modèle Fable",
]

CLAUDE_AVAILABLE_LINES = [
    "Utilisation",
    "Votre utilisation",
    "Aucune utilisation pour le moment. 100 % de votre limite hebdomadaire est disponible.",
    "Réinitialisation le vendredi 02:00",
    "0 %",
    "Jusqu’à 50 % de votre limite hebdomadaire",
    "0 % de la limite du modèle Fable",
]


def test_extract_reads_the_claude_new_week_page_from_the_bare_figure():
    # The sentence and the bare figure carry the same share; the anchored block is what
    # reads it, and the labelled neighbours (offer, Fable) are ignored.
    got = tabs.extract(CLAUDE_NEW_WEEK_LINES)
    assert got.get("used") == "37", got
    assert "pct" not in got, got
    assert got.get("reset_at") == "vendredi 02:00", got


def test_extract_reads_the_claude_walled_page_as_used_100():
    # At the wall the figure is a bare `100 %` line a few lines under the sentence:
    # the sentence anchors it, and the labelled neighbours (offer, Fable) are ignored.
    got = tabs.extract(CLAUDE_WALLED_LINES)
    assert got.get("used") == "100", got
    assert "pct" not in got, got


def test_extract_reads_the_claude_available_page_as_used_zero_and_remaining():
    # On the "Aucune utilisation" page the weekly figure is the bare `0 %` under the
    # reset line (the reviewer's anchor): the used share is 0. The sentence's remaining
    # 100 % is a REMAINING share and stays in its own `pct` column (#834).
    got = tabs.extract(CLAUDE_AVAILABLE_LINES)
    assert got.get("used") == "0", got
    assert got.get("pct") == "100", got
    assert got.get("reset_at") == "vendredi 02:00", got


# The two most frequent wordings of the page (review 7947190835: 211 of 234 rows since
# 15/12 read NOTHING), and the promotional-credit block that the generic "N % utilisés"
# line took for the week. Layout verbatim from the ledger rows; figures synthetic.
CLAUDE_ATTENTION_LINES = [
    "Utilisation",
    "Votre utilisation",
    "Attention. À ce rythme, vous atteindrez votre limite jeudi matin, "
    "avant la réinitialisation prévue vendredi.",
    "Acheter des crédits d’utilisation",
    "Réinitialisation le vendredi 02:00",
    "42 %",
    "42 %",
    "Jusqu’à 50 % de votre limite hebdomadaire",
    "Réinitialisation le vendredi 02:00",
    "0 % de la limite du modèle Fable",
]

CLAUDE_ON_TRACK_LINES = [
    "Utilisation",
    "Votre utilisation",
    "En bonne voie. Vous devriez atteindre la réinitialisation de vendredi avec de la marge.",
    "Réinitialisation le vendredi 02:00",
    "42 %",
    "42 %",
    "Jusqu’à 50 % de votre limite hebdomadaire",
    "Réinitialisation le vendredi 02:00",
    "0 % de la limite du modèle Fable",
]

CLAUDE_ON_TRACK_WITH_CREDIT_LINES = CLAUDE_ON_TRACK_LINES + [
    "Utilisation que nous prenons en charge pour vous",
    "Cette utilisation provient de crédits promotionnels et n’est donc pas "
    "prise en compte dans les limites de votre forfait.",
    "Crédit Projets",
    "96 % utilisés",
    "Réinitialisation de la limite",
]


def test_extract_reads_the_claude_attention_page_from_the_bare_figure():
    got = tabs.extract(CLAUDE_ATTENTION_LINES)
    assert got.get("used") == "42", got
    assert got.get("reset_at") == "vendredi 02:00", got


def test_extract_reads_the_claude_on_track_page_from_the_bare_figure():
    got = tabs.extract(CLAUDE_ON_TRACK_LINES)
    assert got.get("used") == "42", got


def test_extract_prefers_the_weekly_block_over_the_promotional_credit_line():
    # The credit is OUTSIDE the plan's limits; it must never become `used`. The generic
    # "N % utilisés" branch alone would read 96 here (the reviewer's four wrong rows).
    got = tabs.extract(CLAUDE_ON_TRACK_WITH_CREDIT_LINES)
    assert got.get("used") == "42", got


def test_extract_leaves_used_absent_when_the_block_is_open_but_its_figure_unreadable():
    # The reservation is the point, not the ordering: while the "Votre utilisation"
    # block is on the page, NO other pattern may fill `used` from another block's
    # figure. Here the block's bare figure is missing and only the promotional-credit
    # line carries a percentage: the honest answer is no weekly share, not the credit.
    got = tabs.extract([
        "Utilisation",
        "Votre utilisation",
        "En bonne voie. Vous devriez atteindre la réinitialisation de vendredi avec de la marge.",
        "Crédit Projets",
        "96 % utilisés",
    ])
    assert "used" not in got, got


def test_extract_still_reads_a_labelled_used_line_when_the_block_is_absent():
    # Positive control for the fallback: the older layout (no "Votre utilisation" block,
    # no bare figure) keeps its "N % utilisés" reading.
    got = tabs.extract([
        "Crédit Projets",
        "96 % utilisés",
        "Réinitialisation de la limite",
    ])
    assert got.get("used") == "96", got


def test_extract_does_not_take_the_claude_neighbour_lines_for_a_share():
    # Positive control: the offer line and the Fable line both carry a percentage and
    # both say "limite"; neither is the weekly share. Without the block, both stay unread.
    got = tabs.extract([
        "Jusqu’à 50 % de votre limite hebdomadaire",
        "0 % de la limite du modèle Fable",
        "Acheter des crédits d’utilisation · Jusqu’à 30 % de réduction",
    ])
    assert "used" not in got and "pct" not in got, got


def test_extract_reads_the_zai_five_hour_share_split_over_three_lines():
    got = tabs.extract(["Utilisation", "Quota de 5 heures", "8", "%", "Quota MCP", "0", "%"])
    assert got.get("used") == "8", got


def test_extract_does_not_take_the_zai_mcp_quota_for_the_five_hour_one():
    # Positive control: without the 5-hour header, the MCP quota must stay unread.
    got = tabs.extract(["Quota MCP", "0", "%"])
    assert "used" not in got, got


# MiniMax's plan page (#1920) — INVENTED figures, never a real console figure. The page
# names its blocks in this order: "5-hour limit" → its countdown and its "… used" line,
# then "Weekly limit" → its own two, then "Bonus video credits". The generic patterns
# kept the FIRST of each — the 5-hour ones — and `series` printed them as the weekly share.
MINIMAX_PLAN_LINES = [
    "Plan Usage",
    "5-hour limit",
    "Resets in 2 hr 15 min",
    "Total quota 100% · 11% used",
    "Weekly limit",
    "Resets in 3 d 14 hr",
    "Total quota 100% · 22% used",
    "Bonus video credits",
    "Resets in 9 hr 45 min",
    "Credits",
    "0",
    "credits",
]


def test_extract_reads_the_minimax_weekly_used_share_and_its_countdown():
    # Point 1: `used` and `reset` are the WEEKLY block's — its figure and its countdown,
    # never the 5-hour lines printed above them.
    got = tabs.extract(MINIMAX_PLAN_LINES)
    assert got.get("used") == "22", got
    assert got.get("reset") == "3 d 14 h", got


def test_extract_gives_the_minimax_five_hour_share_its_own_key_never_used():
    # Point 2: the 5-hour figure is read, in `used_5h`, and never lands in `used`.
    got = tabs.extract(MINIMAX_PLAN_LINES)
    assert got.get("used_5h") == "11", got
    assert got.get("used") != "11", got


def test_extract_leaves_minimax_used_absent_when_the_weekly_block_figure_is_unreadable():
    # Point 3: the "Weekly limit" block is open but carries no readable figure. The
    # honest answer is no weekly share — it must NOT fall back to the 5-hour figure.
    got = tabs.extract([
        "5-hour limit",
        "Resets in 2 hr 15 min",
        "Total quota 100% · 11% used",
        "Weekly limit",
        "Resets in 3 d 14 hr",
        "Bonus video credits",
        "Resets in 9 hr 45 min",
    ])
    assert "used" not in got, got


def test_extract_leaves_minimax_reset_absent_when_the_weekly_countdown_is_unreadable():
    # #1928 review, P2 1: the "Weekly limit" block prints its figure but no countdown.
    # `reset` is the WEEKLY countdown or nothing — never the 5-hour one above it.
    got = tabs.extract([
        "5-hour limit",
        "Resets in 2 hr 15 min",
        "Total quota 100% · 11% used",
        "Weekly limit",
        "Total quota 100% · 22% used",
    ])
    assert got.get("used") == "22", got
    assert got.get("used_5h") == "11", got
    assert "reset" not in got, got


def test_extract_leaves_minimax_used_5h_absent_when_the_five_hour_figure_is_unreadable():
    # #1928 review, P2 2: the 5-hour block is open but carries no readable figure. The
    # weekly figure below it must not become `used_5h`, nor fall to the 5-hour key.
    got = tabs.extract([
        "5-hour limit",
        "Resets in 2 hr 15 min",
        "Weekly limit",
        "Resets in 3 d 14 hr",
        "Total quota 100% · 22% used",
    ])
    assert got.get("used") == "22", got
    assert got.get("reset") == "3 d 14 h", got
    assert "used_5h" not in got, got


def test_extract_does_not_take_a_used_figure_under_bonus_video_credits_for_the_weekly_share():
    # #1928 review, P2 3: the "Weekly limit" block stops at "Bonus video credits"; a
    # "… used" line in that later section is not the plan's weekly share.
    got = tabs.extract([
        "5-hour limit",
        "Resets in 2 hr 15 min",
        "Total quota 100% · 11% used",
        "Weekly limit",
        "Resets in 3 d 14 hr",
        "Bonus video credits",
        "Resets in 9 hr 45 min",
        "Total quota 100% · 40% used",
    ])
    assert got.get("used_5h") == "11", got
    assert got.get("reset") == "3 d 14 h", got
    assert "used" not in got, got


def test_extract_with_only_the_five_hour_header_leaves_used_absent():
    # #1928 review, P2 4 (a page carrying only one of the two headers): with the
    # "5-hour limit" header alone the named-block rule is on; the 5-hour figure goes to
    # `used_5h` and `used` stays ABSENT — the generic `… used` line must not fill it.
    got = tabs.extract([
        "Plan Usage",
        "5-hour limit",
        "Resets in 2 hr 15 min",
        "Total quota 100% · 11% used",
    ])
    assert got.get("used_5h") == "11", got
    assert "used" not in got, got
    assert "reset" not in got, got


def test_extract_with_only_the_weekly_header_reads_used_and_leaves_used_5h_absent():
    # #1928 review, P2 4 (the other header alone): the "Weekly limit" block is read
    # through itself and nothing is invented for the 5-hour key.
    got = tabs.extract([
        "Plan Usage",
        "Weekly limit",
        "Resets in 3 d 14 hr",
        "Total quota 100% · 22% used",
    ])
    assert got.get("used") == "22", got
    assert got.get("reset") == "3 d 14 h", got
    assert "used_5h" not in got, got


# Fixtures for the three shapes met on 2026-11-22 (#1163) — SYNTHETIC values only,
# never a real console figure: the numbers below were chosen to be obviously fake.
QWEN_LINES = [
    "TokenPlan",
    "Remaining Days",
    "Plan Quota",
    "Usage Statistics",
    "Monthly Usage",
    "Will reset at 2099-01-12 00:00:00 (UTC+8)",
    "42.5%",
    "0%",
    "100%",
    "Quota Add-on",
    "Quota Statistics",
    "Purchase Add-on Quota",
]

MISTRAL_LINES = [
    "Usage",
    "Limites",
    "Utilisation de l'organisation",
    "Coût total estimé",
    "12,34€",
    "Coûts",
    "Tout l'usage est affiché dans UTC+1",
]

OPENAI_FR_LINES = [
    "Limits",
    "Utilisation",
    "Limites de débit",
    "Utilisateurs",
    "Tous les utilisateurs",
    "111 222 333",
    "44 555",
    "5,67 $US",
    "Spend limit",
    "8,90 $US / 100,00 $US",
]


def test_extract_reads_the_qwen_monthly_usage_as_a_used_share():
    # The QwenCloud Token Plan prints its monthly figure BARE, anchored only by the
    # "Monthly Usage" header (and the reset line between them) — no per-line pattern
    # can honestly read it. Semantics proven from the ordered series (#1163): the
    # value sits at 100% while the plan is walled and climbs after the reset, so it
    # is a USED share — putting it in `pct` (remaining) would flip the column's
    # meaning mid-series, the exact #834 objection.
    got = tabs.extract(QWEN_LINES)
    assert got.get("used") == "42.5", got
    assert "pct" not in got, got


def test_extract_reads_the_qwen_absolute_reset_date():
    # "Will reset at <date> (UTC+8)" is an ENGLISH absolute reset: neither the
    # relative `reset` (dans|in Nh) nor the French absolute `reset_at`
    # ("Réinitialisation le …") could read it.
    got = tabs.extract(QWEN_LINES)
    assert got.get("reset_at") == "2099-01-12 00:00:00", got


def test_extract_ignores_a_bare_percent_without_the_monthly_anchor():
    # Positive control: the bare `%` is only trusted under its "Monthly Usage"
    # anchor — anywhere else it stays absent (the #834 rule, unchanged).
    got = tabs.extract(["Usage Statistics", "42.5%"])
    assert "used" not in got and "pct" not in got, got


def test_extract_reads_eur_amounts_in_their_own_key():
    # The Mistral console prints its estimated cost in euros. A € is not a $:
    # folding it into `usd` would mislabel the currency, so it gets its own key.
    got = tabs.extract(MISTRAL_LINES)
    assert got.get("eur") == "12,34", got
    assert "usd" not in got, got


def test_extract_reads_usd_from_the_french_suffix_form():
    # The OpenAI platform's French UI prints the symbol AFTER the amount with a
    # decimal comma ("5,67 $US"); the English UI's "$12.04" reads fine. Same
    # console, same field — the extractor must read both or it goes mute every
    # time the operator's UI language flips.
    got = tabs.extract(OPENAI_FR_LINES)
    assert got.get("usd") == "5,67", got


def test_series_renders_the_eur_column():
    # A eur value the table cannot display would be as lost as one it cannot
    # extract — the column is part of the fix, not decoration.
    _with_ledger([
        {"ts": "2026-11-22T12:00:00Z", "provider": "mistral-studio", "status": "ok",
         "lines": MISTRAL_LINES, "provenance": "verbatim tab-07"},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert "12,34" in out, out
    assert "€" in out, out


# --- log(): ts is the instant of OBSERVATION --------------------------------


def test_log_honours_observed_at_instead_of_now():
    path = _with_ledger([])
    rc, _ = _run(tabs.cmd_log, provider="chatgpt-pro", field=["pct=4"],
                 observed_at="2026-10-11T11:18:49Z", provenance="tab-01", note=None)
    assert rc == 0
    row = json.loads(Path(path).read_text(encoding="utf-8").splitlines()[-1])
    assert row["ts"] == "2026-10-11T11:18:49Z", row
    assert row["provenance"] == "tab-01", row
    assert row["values"] == {"pct": "4"}, row


def test_log_without_observed_at_still_stamps_now():
    # Positive control for the test above: the separation only means something if
    # the default path still behaves as a live reading.
    path = _with_ledger([])
    _run(tabs.cmd_log, provider="kimi", field=["7d=100%"],
         observed_at=None, provenance=None, note=None)
    row = json.loads(Path(path).read_text(encoding="utf-8").splitlines()[-1])
    assert row["ts"].endswith("Z"), row
    seen = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
    assert abs(datetime.now(timezone.utc) - seen) < timedelta(minutes=5), row
    assert "provenance" not in row, row


# --- series(): the consolidation, and what it refuses to hide ---------------


def test_series_consolidates_verbatim_rows_into_fields():
    path = _with_ledger([
        {"ts": "2026-10-31T00:44:00Z", "provider": "chatgpt-pro-codex", "status": "ok",
         "lines": CHATGPT_LINES,
         "provenance": "verbatim tab-01, 2026-10-31T00:44:00Z"},
        {"ts": "2026-11-02T22:47:02Z", "provider": "chatgpt-pro-codex", "status": "ok",
         "lines": ["4 % restants", "54 279 crédits restants"],
         "provenance": "verbatim tab-01, 2026-11-02T22:47:02Z"},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0
    assert "chatgpt-pro-codex" in out
    assert "54 279" in out
    # Two observations, both rendered, oldest first.
    lines = [l for l in out.splitlines() if l.startswith("2026-")]
    assert len(lines) == 2, out
    assert lines[0].startswith("2026-10-31"), out


def test_series_names_a_console_it_could_not_interpret():
    # A silent table would read as "that console is fine, it just has no numbers".
    _with_ledger([
        {"ts": "2026-11-02T22:47:02Z", "provider": "zai-glm-coding", "status": "ok",
         "lines": ["Gestion du plan", "Clé API"], "provenance": "verbatim tab-02"},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0
    assert "NON INTERPRÉTÉ" in out, out
    assert "zai-glm-coding" in out, out


def test_series_renders_rows_written_by_log_too():
    # Both writers feed one file; a series that only understood the reader's shape
    # would drop every human-entered reading.
    _with_ledger([
        {"ts": "2026-10-11T11:18:49Z", "provider": "chatgpt-pro",
         "values": {"weekly_left": "76%", "credits": "54279"}, "provenance": "memoire"},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0
    assert "54279" in out, out


def test_series_days_filter_drops_older_rows():
    # The "recent" row is dated from the clock, never hard-coded: `--days 7`
    # cuts at now - 7 days, so a fixed date rots out of the window (it did on
    # 2026-11-10, 7 days after the 11-02 fixture).
    recent = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _with_ledger([
        {"ts": "2026-01-01T00:00:00Z", "provider": "kimi", "status": "ok",
         "lines": ["10 % restants"], "provenance": "vieux"},
        {"ts": recent, "provider": "kimi", "status": "ok",
         "lines": ["90 % restants"], "provenance": "recent"},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=7, json=False)
    assert rc == 0
    assert "90" in out and "2026-01-01" not in out, out


# --- series(): the age of each provider's last line, and the stale ones NAMED -------
#
# The 06/12 gap, as met on one seat: the console reader died at 18:34Z on a Sunday and
# wrote nothing for twelve days. Every `series` table over that span was complete — it
# only ever printed the rows it HAD. The stamps below are the ledger's own; the page
# text is the "not subscribed" page of a lost session, which carries no figure.

STALE_LINE = "PÉRIMÉS (> 48 h sans ligne) : "


def _ago(**delta):
    return (datetime.now(timezone.utc) - timedelta(**delta)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _row(provider, ts):
    return {"ts": ts, "provider": provider, "status": "ok",
            "lines": ["TokenPlan", "You have not subscribed to the token Plan."],
            "provenance": "verbatim tab-04"}


QWEN_GAP = [
    _row("qwen-token-plan", "2026-12-06T18:25:45Z"),
    _row("qwen-token-plan", "2026-12-06T18:34:38Z"),
]


def _age_row(out, provider):
    """The age block's line for `provider` — '' when the block holds none for it."""
    start = out.find("Âge de la dernière ligne")
    block = out[start:] if start >= 0 else ""
    rows = [l for l in block.splitlines() if l.startswith("  ")]
    return next((l for l in rows if l.split()[:1] == [provider]), "")


def test_series_names_a_provider_silent_for_more_than_48h():
    # The Qwen gap: two rows that Sunday evening, nothing since. A table of the rows it
    # HAS cannot show a console that stopped answering; the age block must.
    _with_ledger([_row("kimi", _ago(hours=1))] + QWEN_GAP)
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out
    qwen = _age_row(out, "qwen-token-plan")
    assert int(re.search(r"(\d+) j", qwen).group(1)) >= 12, out
    assert "PÉRIMÉ" in qwen, out
    kimi = _age_row(out, "kimi")
    assert "PÉRIMÉ" not in kimi and " h" in kimi, out
    assert out.find(qwen) < out.find(kimi), out          # oldest first


def test_series_counts_a_provider_fresh_once_a_newer_line_exists():
    # Same ledger, plus the row the relaunch wrote on 19/12: the gap is over and the
    # block says so — a stale name that never clears would be its own blind spot.
    _with_ledger([_row("kimi", _ago(hours=1))] + QWEN_GAP
                 + [_row("qwen-token-plan", _ago(minutes=5))])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert STALE_LINE + "aucun" in out.splitlines(), out
    qwen = _age_row(out, "qwen-token-plan")
    assert "PÉRIMÉ" not in qwen and "min" in qwen, out


def test_series_stale_is_strictly_more_than_48h():
    # The limit itself, on exact ages: 48 h is not "more than 48 h".
    assert tabs.is_stale(timedelta(hours=48)) is False
    assert tabs.is_stale(timedelta(hours=48, seconds=1)) is True
    assert tabs.is_stale(None) is False
    # And through the table, either side of the line.
    _with_ledger([_row("just-under", _ago(hours=47, minutes=55)),
                  _row("just-over", _ago(hours=48, minutes=5))])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert STALE_LINE + "just-over" in out.splitlines(), out


def test_series_reads_the_age_outside_the_days_window():
    # `--days 2` empties the table of the 06/12 rows; staleness is not a property of
    # the window. Computed after the cut, the block would lose the very console it
    # exists to name.
    _with_ledger([_row("kimi", _ago(hours=1))] + QWEN_GAP)
    rc, out = _run(tabs.cmd_series, provider=None, days=2, json=False)
    assert rc == 0, out
    assert "2026-12-06" not in out, out                            # the table lost them …
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out  # … not the name


def test_series_age_follows_the_provider_filter():
    _with_ledger([_row("kimi", _ago(hours=1))] + QWEN_GAP)
    rc, out = _run(tabs.cmd_series, provider="kimi", days=None, json=False)
    assert rc == 0, out
    assert STALE_LINE + "aucun" in out.splitlines(), out
    assert _age_row(out, "qwen-token-plan") == "", out


def test_series_age_is_the_newest_observation_not_the_last_file_line():
    # `log --observed-at` appends an OLD instant after newer ones: a backfill must not
    # make a live console look silent — whichever order the file holds.
    old, new = _ago(days=5), _ago(hours=1)
    for rows in ([_row("kimi", new), _row("kimi", old)],
                 [_row("kimi", old), _row("kimi", new)]):
        _with_ledger(rows)
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
        assert rc == 0, out
        assert STALE_LINE + "aucun" in out.splitlines(), out
        assert " j " not in _age_row(out, "kimi"), out


def test_series_names_a_provider_whose_dates_are_unreadable():
    # An age nobody can compute is reported, never skipped: absent from the block, the
    # provider would read as "nothing to say".
    _with_ledger(QWEN_GAP + [
        # A dated row, then an undated one for the same provider: the date it HAS wins.
        _row("deepseek-payg", _ago(hours=1)),
        {"provider": "deepseek-payg", "status": "ok", "lines": ["Solde"]},
        {"provider": "mistral-studio", "status": "ok", "lines": ["Utilisation"]},
        {"ts": "pas une date", "provider": "mistral-studio", "status": "ok", "lines": ["Usage"]},
    ])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    row = _age_row(out, "mistral-studio")
    assert "sans date lisible" in row, out
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out   # not counted stale
    assert out.find(row) < out.find(_age_row(out, "qwen-token-plan")), out  # seen first
    assert " h" in _age_row(out, "deepseek-payg"), out


def test_series_reports_a_future_dated_row_without_calling_it_stale():
    # A clock ahead of the reader's dates a row "in the future": neither fresh nor
    # stale — said as such, never clamped to zero.
    _with_ledger([_row("kimi", _ago(hours=-2))])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert "à venir" in _age_row(out, "kimi"), out
    assert STALE_LINE + "aucun" in out.splitlines(), out


def test_series_prints_no_stale_line_on_an_empty_ledger():
    # "aucun" over an empty ledger would read as "every console is fresh" — when in
    # fact nothing is being read at all.
    _with_ledger([])
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert "PÉRIMÉS" not in out, out


def test_series_json_output_carries_no_age_block():
    _with_ledger(QWEN_GAP)
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=True)
    assert rc == 0, out
    assert json.loads(out)[0]["provider"] == "qwen-token-plan"
    assert "PÉRIMÉS" not in out, out


def test_format_age_never_prints_a_figure_without_its_unit():
    assert tabs._format_age(timedelta(days=2, hours=3, minutes=4)) == "2 j 3 h"
    assert tabs._format_age(timedelta(hours=25)) == "1 j 1 h"
    assert tabs._format_age(timedelta(hours=5, minutes=7)) == "5 h 07"
    assert tabs._format_age(timedelta(minutes=9, seconds=30)) == "9 min"
    assert tabs._format_age(timedelta(0)) == "0 min"


# --- gel (#1893): the row's ts dates the READING, never the page -------------------
#
# The 20/12 → 22/12 episode: 202 readings of three frozen tabs, every one stamped
# fresh. The stamps below are synthetic and taken from the seat's own clock, so that
# the ages the series prints are the ones asserted whatever the day the suite runs;
# every console figure is invented.

AT = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)      # a fixed reading's clock
ZONE_SLACK = tabs.TZ_BEHIND_MAX + tabs.GEL_SLACK            # no offset printed: + 12 h 05
FR_MONTHS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août",
             "septembre", "octobre", "novembre", "décembre"]
MM_COUNTDOWN = ["Resets in 4 hr 35 min"]                    # MiniMax's shape, invented figures
DEEPSEEK_PAGE = ["Total cost", "$123.45"]                   # a page with no clock at all


def _now():
    """One clock per test: two stamps read across a second boundary would print an
    asserted age '29 min' instead of '30 min'."""
    return datetime.now(timezone.utc).replace(microsecond=0)


def _at(now, **back):
    return (now - timedelta(**back)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _zai_reset(instant):
    """z.ai's reset line for `instant` (a datetime) — the shape the ledger carries."""
    return (f"Heure de réinitialisation : {instant.day} {FR_MONTHS[instant.month - 1]} "
            f"{instant.year} à {instant.hour:02d} h {instant.minute:02d}")


def _page(ts, lines, provider="minimax-coding"):
    return {"ts": ts, "provider": provider, "status": "ok", "lines": lines,
            "provenance": "verbatim tab-03"}


def _gel_row(out, stamp):
    return next(l for l in out.splitlines() if l.startswith(stamp))


def _series(rows, days=None):
    """`series` over a throwaway ledger holding `rows` — the text output."""
    _with_ledger(rows)
    return _run(tabs.cmd_series, provider=None, days=days, json=False)


def _passed_from(line):
    return tabs.page_clock([line])[1]


def _frozen_stamps(out):
    """Every `FIGÉ depuis <ts>` the output carries — a stamp follows, so the age
    block's header, which quotes the label without one, is not a mark."""
    return re.findall(re.escape(tabs.FROZEN_MARK) + r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)", out)


def test_gel_reads_only_a_countdown_not_a_label_mentioning_reset():
    # A label or a duration that never counts down must not become a clock: read as
    # one, "Quota de 5 heures" would call every reading of every such page frozen.
    for lines in (["5-hour limit", "Resets in 13 hr 35 min"],
                  ["Weekly limit", "Resets in 5 d 9 hr"],
                  ["Limite", "Reset in 2 days 3 hours"],
                  ["Réinitialisation dans 6\u202fj et 11\u202fh"],
                  ["Réinitialisation dans 17\u202fh et 47\xa0min"],
                  ["Réinitialisation dans 9 jours"],
                  ["Réinitialisation dans environ 12 heures"],
                  ["Resets in 10 days on Jan 1, 2027 UTC"]):
        countdowns, _ = tabs.page_clock(lines)
        assert countdowns, (lines, countdowns)
    for lines in (["Reset quota"], ["Reset"], ["5-hour limit"], ["Quota de 5 heures"],
                  ["Utilisez une réinitialisation pour rétablir votre quota sur 5\u00a0heures"],
                  ["Forfait inclus. Réinitialisé le premier jour de chaque mois civil."],
                  ["Réinitialisation le vendredi 02:00"], ["5 days"], ["Limites de débit"],
                  ["Facturation dans 5 jours"]):        # a delay, not a quota's clock
        assert tabs.page_clock(lines) == ((), ()), (lines, tabs.page_clock(lines))


def test_gel_a_countdown_is_read_whole_normalised_and_as_many_as_the_line_carries():
    # The text compared between two readings: ChatGPT's page prints U+202F and U+00A0
    # between its figures — read raw, two renders of the same countdown would differ
    # and no freeze could ever be seen. One line may carry more than one countdown.
    assert tabs.page_clock(["Réinitialisation dans 6\u202fj et 11\u202fh"])[0] == ("6 j et 11 h",)
    assert tabs.page_clock(["Réinitialisation dans 17\u202fh et 47\xa0min"])[0] == ("17 h et 47 min",)
    assert tabs.page_clock(["Resets in 13 hr 35 min"])[0] == ("13 hr 35 min",)
    assert tabs.page_clock(["Resets in 5 d 9 hr \u00b7 Resets in 8 hr 6 min"])[0] == (
        "5 d 9 hr", "8 hr 6 min")
    # The whole countdown is the clock: a fourth quantity is not left at the door.
    assert tabs.page_clock(["Resets in 1 days 2 hours 3 minutes 4 seconds"])[0] == (
        "1 days 2 hours 3 minutes 4 seconds",)
    assert tabs._countdown_step(("1 days 2 hours 3 minutes 4 seconds",)) == timedelta(seconds=1)
    assert tabs._countdown_step(("5 d 9 hr", "8 hr 6 min")) == timedelta(minutes=1)
    assert tabs._countdown_step(()) is None and tabs._countdown_step(("9 jours",)) == timedelta(days=1)
    assert tabs._countdown_step(("17 h et 47 min",)) == timedelta(minutes=1)


def test_gel_marks_the_first_reading_of_the_identical_countdown():
    # Three readings, the same minute countdown, 15 min apart. The first is a first
    # reading; from the second the clock has passed the countdown's resolution and the
    # text has not moved: every one of them is a reading of a figure dated at the FIRST.
    now = _now()
    first, second, third = _at(now, minutes=30), _at(now, minutes=15), _at(now)
    rc, out = _series([_page(first, MM_COUNTDOWN), _page(second, MM_COUNTDOWN),
                       _page(third, MM_COUNTDOWN)])
    assert rc == 0, out
    assert tabs.FROZEN_MARK not in _gel_row(out, first), out      # one reading proves nothing
    for stamp in (second, third):
        assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, stamp), out
    # two table rows, the provider's age line, the summary: one date, four times
    assert _frozen_stamps(out) == [first] * 4, out
    assert tabs.UNVERIFIABLE_MARK not in out, out
    line = _age_row(out, "minimax-coding")
    # AC: the age is the FIGURE's — from the first identical reading — never the row's.
    assert "30 min" in line and f"{tabs.FROZEN_MARK}{first}" in line, out
    assert tabs.WHY_COUNTDOWN in line and "la ligne a 0 min" in line, out
    assert f"{tabs.FROZEN_LINE}minimax-coding ({tabs.FROZEN_MARK}{first})" in out, out


def test_gel_the_freeze_begins_past_the_resolution_and_the_slack_never_at_them():
    # A minute countdown read 3 min later with the same text is inside the slack (the
    # row's ts is written when the snapshot is, the tab's text a little around it).
    # Exactly resolution + slack later, still not frozen — the clock has not PASSED
    # it; one second more, it has.
    for back, frozen in ((dict(minutes=3), False), (dict(minutes=6), False),
                         (dict(minutes=6, seconds=1), True)):
        now = _now()
        rc, out = _series([_page(_at(now, **back), MM_COUNTDOWN), _page(_at(now), MM_COUNTDOWN)])
        assert rc == 0, out
        # One second more, it has — the FIRST reading is dated, the others are readings
        # of a figure that old: the table row, the age line and the summary, three times.
        assert (_frozen_stamps(out) == [_at(now, **back)] * 3) is frozen, (back, out[-700:])


def test_gel_moving_countdown_is_not_frozen_and_has_no_label():
    now = _now()
    first, second = _at(now, minutes=15), _at(now)
    rc, out = _series([_page(first, MM_COUNTDOWN), _page(second, ["Resets in 4 hr 20 min"])])
    assert rc == 0, out
    assert _frozen_stamps(out) == [] and tabs.UNVERIFIABLE_MARK not in out, out
    assert f"{tabs.FROZEN_LINE}aucun" in out.splitlines(), out
    # A page with a moving clock carries no label at all: moving is not a claim about
    # the whole page, only the absence of a proven freeze.
    assert _gel_row(out, second).rstrip().endswith("ok"), out
    assert "0 min" in _age_row(out, "minimax-coding"), out


def test_gel_a_countdown_that_stands_while_the_rest_of_the_page_moves_is_frozen():
    # The countdown is the figure's own clock: another figure moving on the same page
    # (a reading of the tab, a tooltip) does not say the countdown moved.
    now = _now()
    first, second = _at(now, minutes=30), _at(now, minutes=15)
    rc, out = _series([_page(first, MM_COUNTDOWN + ["Used 10 %"]),
                       _page(second, MM_COUNTDOWN + ["Used 12 %"])])
    assert rc == 0, out
    assert tabs.FROZEN_MARK not in _gel_row(out, first), out
    assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, second), out


def test_gel_one_countdown_moving_is_enough_to_say_the_page_moved():
    # MiniMax prints three countdowns. One of them moving between two readings is the
    # page's clock moving: the other two standing still are then the same render.
    now = _now()
    rc, out = _series([_page(_at(now, minutes=30), ["Resets in 5 d 9 hr", "Resets in 8 hr 6 min"]),
                       _page(_at(now, minutes=15), ["Resets in 5 d 9 hr", "Resets in 7 hr 51 min"])])
    assert rc == 0 and _frozen_stamps(out) == [], out


def test_gel_whole_day_countdown_tolerates_its_resolution():
    # The issue's own case: a countdown given in whole days read twice within the same
    # day is NOT frozen. Once the day has passed, the same text is.
    now = _now()
    lines = ["Réinitialisation dans 5 jours"]
    rc, out = _series([_page(_at(now, minutes=30), lines), _page(_at(now), lines)])
    assert rc == 0 and _frozen_stamps(out) == [], out
    first = _at(now, days=1, minutes=30)
    rc, out = _series([_page(first, lines), _page(_at(now), lines)])
    assert rc == 0 and tabs.FROZEN_MARK + first in _gel_row(out, _at(now)), out


def test_gel_whole_hour_countdown_tolerates_its_resolution():
    now = _now()
    lines = ["Resets in 4 hr"]
    rc, out = _series([_page(_at(now, minutes=30), lines), _page(_at(now), lines)])
    assert rc == 0 and _frozen_stamps(out) == [], out
    first = _at(now, hours=1, minutes=30)
    rc, out = _series([_page(first, lines), _page(_at(now), lines)])
    assert rc == 0 and tabs.FROZEN_MARK + first in _gel_row(out, _at(now)), out


def test_gel_finest_unit_sets_the_resolution_of_a_mixed_page():
    # MiniMax prints three countdowns at once; the finest (minutes) is the one that
    # must move. Reading the page at its coarsest unit would blind it for a day.
    now = _now()
    first = _at(now, minutes=30)
    lines = ["Resets in 5 d 9 hr", "Resets in 8 hr 6 min"]
    rc, out = _series([_page(first, lines), _page(_at(now), lines)])
    assert rc == 0 and tabs.FROZEN_MARK + first in _gel_row(out, _at(now)), out


def test_gel_page_without_a_countdown_is_unverifiable_with_a_hint_not_a_verdict():
    # DeepSeek prints no countdown. Two identical readings 30 min apart cannot be
    # proven frozen — and must not read as a fresh page either.
    now = _now()
    first, second = _at(now, minutes=30), _at(now)
    for provider in ("deepseek-payg", "openai-api-payg"):
        rc, out = _series([_page(first, DEEPSEEK_PAGE, provider),
                           _page(second, DEEPSEEK_PAGE, provider)])
        assert rc == 0, out
        assert _frozen_stamps(out) == [], out
        assert f"{tabs.FROZEN_LINE}aucun" in out.splitlines(), out
        for stamp in (first, second):
            assert tabs.UNVERIFIABLE_MARK in _gel_row(out, stamp), out
        line = _age_row(out, provider)
        assert tabs.UNVERIFIABLE_MARK + tabs.NO_CLOCK_NOTE in line, out
        assert "1 état du texte en 48 h (2 relevés)" in line, out       # the comment's hint
        assert "0 min" in line, out          # unverifiable: the row's age, not a figure's


def test_gel_hint_counts_the_states_and_the_readings_it_really_saw_in_48_hours():
    # A page that does move gets a hint above 1 — a count, never a verdict: a page
    # with one state may simply have nothing new to say.
    now = _now()
    rc, out = _series([_page(_at(now, minutes=45), ["Total cost", "$100.00"], "deepseek-payg"),
                       _page(_at(now, minutes=30), ["Total cost", "$100.01"], "deepseek-payg"),
                       _page(_at(now, minutes=15), ["Total cost", "$100.01"], "deepseek-payg")])
    assert rc == 0 and _frozen_stamps(out) == [], out
    assert "2 états du texte en 48 h (3 relevés)" in _age_row(out, "deepseek-payg"), out
    # The window is 48 h: a reading older than that is no state of the page today.
    rc, out = _series([_page(_at(now, days=3), ["Total cost", "$99.00"], "deepseek-payg"),
                       _page(_at(now, minutes=15), ["Total cost", "$100.01"], "deepseek-payg")])
    assert rc == 0, out
    assert "1 état du texte en 48 h (1 relevé)" in _age_row(out, "deepseek-payg"), out


def test_gel_first_reading_ever_is_neither_frozen_nor_fresh():
    # One reading of a page that HAS a countdown: the series has nothing to compare.
    now = _now()
    rc, out = _series([_page(_at(now), MM_COUNTDOWN)])
    assert rc == 0, out
    assert _frozen_stamps(out) == [] and tabs.UNVERIFIABLE_MARK not in out, out


def test_gel_a_manual_log_row_carries_no_page_text_and_is_not_judged():
    # `log` writes values a human read, not a page: "the page prints no countdown"
    # would be a claim nobody measured.
    rc, out = _series([{"ts": _at(_now()), "provider": "chatgpt-pro", "values": {"pct": "42"}}])
    assert rc == 0, out
    assert _frozen_stamps(out) == [] and tabs.UNVERIFIABLE_MARK not in out, out


def test_gel_a_failed_or_empty_reading_is_not_judged():
    # A reading that failed, or one whose text is empty, says nothing about the page:
    # neither "frozen" nor "the page prints no countdown", and it is no text state.
    now = _now()
    failed, empty = _at(now, minutes=15), _at(now, minutes=10)
    rc, out = _series([_page(_at(now, minutes=30), DEEPSEEK_PAGE, "deepseek-payg"),
                       _page(_at(now), DEEPSEEK_PAGE, "deepseek-payg"),
                       {"ts": failed, "provider": "deepseek-payg", "status": "error",
                        "lines": ["net::ERR_TIMED_OUT"], "provenance": "verbatim tab-06"},
                       _page(empty, [], "deepseek-payg")])
    assert rc == 0, out
    for stamp in (failed, empty):
        assert tabs.UNVERIFIABLE_MARK not in _gel_row(out, stamp), out
        assert tabs.FROZEN_MARK not in _gel_row(out, stamp), out
    assert "1 état du texte en 48 h (2 relevés)" in _age_row(out, "deepseek-payg"), out


def test_gel_announced_reset_already_passed_freezes_the_page_from_its_first_reading():
    # z.ai prints no relative countdown, but an instant: a page still announcing a
    # reset that happened is frozen. The instant carries no offset, so it counts as
    # passed only once the reading is ZONE_SLACK past it — sound in every zone.
    now = _now()
    # The text is the same on all three; the instant counts as passed only from the
    # second reading's clock: the first has no verdict, the others are dated from it.
    first, second, third = _at(now, hours=18), _at(now, hours=17), _at(now)
    lines = ["Quota de 5 heures", _zai_reset(now - timedelta(hours=30))]   # passed 17 h 55 ago
    rc, out = _series([_page(first, lines, "zai-glm-coding"), _page(second, lines, "zai-glm-coding"),
                       _page(third, lines, "zai-glm-coding")])
    assert rc == 0, out
    assert tabs.FROZEN_MARK not in _gel_row(out, first), out        # not yet passed
    for stamp in (second, third):
        assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, stamp), out
    assert tabs.UNVERIFIABLE_MARK not in out, out
    line = _age_row(out, "zai-glm-coding")
    assert tabs.WHY_RESET_PASSED in line and f"{tabs.FROZEN_MARK}{first}" in line, out
    assert "18 h" in line and "la ligne a 0 min" in line, out


def test_gel_an_announced_reset_still_ahead_proves_nothing_on_an_unchanged_text():
    # An instant still ahead proves nothing. The first reading of a text is clean —
    # the text is new; the SAME text read again cannot be verified. Read as a clock,
    # an instant ahead kept z.ai's and Qwen's rows clean on runs of one unchanged
    # text hundreds of readings long (review of #1897).
    now = _now()
    lines = ["Quota de 5 heures", _zai_reset(now + timedelta(days=1))]
    first, second = _at(now, hours=1), _at(now)
    rc, out = _series([_page(first, lines, "zai-glm-coding"),
                       _page(second, lines, "zai-glm-coding")])
    assert rc == 0, out
    assert _frozen_stamps(out) == [], out                     # never frozen on it
    row = _gel_row(out, first)
    assert tabs.UNVERIFIABLE_MARK not in row and tabs.FROZEN_MARK not in row, out
    assert tabs.UNVERIFIABLE_MARK in _gel_row(out, second), out
    line = _age_row(out, "zai-glm-coding")
    assert tabs.UNVERIFIABLE_MARK + tabs.AHEAD_NOTE in line, out
    assert tabs.NO_CLOCK_NOTE not in line, out     # the page DOES print a reset time
    assert "1 état du texte en 48 h (2 relevés)" in line, out        # the same hint
    assert f"{tabs.FROZEN_LINE}aucun" in out.splitlines(), out


def test_gel_a_page_printing_only_an_instant_is_clean_while_its_text_changes():
    # The instant is ahead on all three readings and the rest of the page moves
    # between them: each reading is the first of its text — none reads unverifiable.
    now = _now()
    reset = _zai_reset(now + timedelta(days=1))
    rc, out = _series([_page(_at(now, minutes=30), ["Quota de 5 heures", "11 %", reset], "zai-glm-coding"),
                       _page(_at(now, minutes=15), ["Quota de 5 heures", "12 %", reset], "zai-glm-coding"),
                       _page(_at(now), ["Quota de 5 heures", "13 %", reset], "zai-glm-coding")])
    assert rc == 0, out
    assert _frozen_stamps(out) == [] and tabs.UNVERIFIABLE_MARK not in out, out


def test_gel_one_text_goes_unverifiable_then_frozen_once_the_instant_passes():
    # One run of one text: clean at its first reading, unverifiable while the
    # instant is ahead, frozen — dated from the run's FIRST reading — once passed.
    now = _now()
    first, second, third = _at(now, hours=30), _at(now, hours=13), _at(now)
    # Reset 20 h ago: counted passed 7 h 55 ago (12 h wait + 5 min of slack) — after
    # the second reading, before the third.
    lines = ["Quota de 5 heures", _zai_reset(now - timedelta(hours=20))]
    rc, out = _series([_page(first, lines, "zai-glm-coding"), _page(second, lines, "zai-glm-coding"),
                       _page(third, lines, "zai-glm-coding")])
    assert rc == 0, out
    assert tabs.UNVERIFIABLE_MARK not in _gel_row(out, first), out
    assert tabs.FROZEN_MARK not in _gel_row(out, second), out
    assert tabs.UNVERIFIABLE_MARK in _gel_row(out, second), out
    assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, third), out
    assert _frozen_stamps(out) == [first] * 3, out          # row, age line, summary
    line = _age_row(out, "zai-glm-coding")
    assert tabs.WHY_RESET_PASSED in line and "1 j 6 h" in line and "la ligne a 0 min" in line, out


def test_gel_a_single_reading_is_never_frozen_on_a_passed_instant_alone():
    # A passed instant says the reset happened; only a SECOND reading of the same
    # text says the page did not follow it.
    now = _now()
    rc, out = _series([_page(_at(now, hours=1), [_zai_reset(now - timedelta(hours=30))],
                            "zai-glm-coding")])
    assert rc == 0 and _frozen_stamps(out) == [], out


def test_gel_passed_instant_is_dated_from_the_first_identical_PAGE_NOT_THE_FIRST_RESET():
    # The reset instant is the same on two readings between which the rest of the page
    # moved: the text that could not change any more is the second one's.
    now = _now()
    reset = _zai_reset(now - timedelta(hours=30))
    lines_a = ["Quota de 5 heures", "11 %", reset]
    lines_b = ["Quota de 5 heures", "12 %", reset]
    third = _at(now, hours=1)
    rc, out = _series([_page(_at(now, hours=18), lines_a, "zai-glm-coding"),
                       _page(_at(now, hours=17), lines_b, "zai-glm-coding"),
                       _page(third, lines_b, "zai-glm-coding")])
    assert rc == 0, out
    assert tabs.FROZEN_MARK not in _gel_row(out, _at(now, hours=18)), out
    assert tabs.FROZEN_MARK not in _gel_row(out, _at(now, hours=17)), out
    assert f"{tabs.FROZEN_MARK}{_at(now, hours=17)}" in _gel_row(out, third), out


def test_gel_reset_instants_respect_the_zone_the_page_prints():
    # "Will reset at … (UTC+8)": the offset the page prints is applied, never guessed.
    # Each instant is the first SECOND at which a reading may call the reset passed.
    assert _passed_from("Will reset at 2026-12-22 08:00:00 (UTC+8)") == (datetime(2026, 12, 22, 0, 5),)
    assert _passed_from("Will reset at 2026-12-22 23:00:00 (UTC+8)") == (datetime(2026, 12, 22, 15, 5),)
    assert _passed_from("Will reset at 2026-12-22 23:00:00 (UTC-5)") == (datetime(2026, 12, 23, 4, 5),)
    # "UTC" printed: GEL_SLACK alone. None printed: the instant waits for
    # TZ_BEHIND_MAX — the latest the wall time can be anywhere on Earth.
    assert _passed_from("Will reset at 2099-01-12 00:00:00 (UTC)") == (datetime(2099, 1, 12, 0, 5),)
    assert _passed_from("Will reset at 2099-01-12 00:00:00") == (datetime(2099, 1, 12, 12, 5),)
    # An offset the shape does not carry is not half-applied: the conservative wait.
    assert _passed_from("Will reset at 2099-01-12 00:00:00 (UTC+5:30)") == (datetime(2099, 1, 12, 12, 5),)
    # A date the calendar refuses names no instant.
    assert _passed_from("Will reset at 2099-02-30 00:00:00 (UTC)") == ()


def test_gel_every_month_name_reads_as_its_month():
    # The table lists accented and unaccented spellings: one read wrong (décembre as
    # november, février as march) would date a freeze a month off — or never see it.
    for month, name in enumerate(FR_MONTHS, 1):
        instant = datetime(2027, month, 15, 19, 9)
        assert tabs.page_clock([_zai_reset(instant)]) == ((), (instant + ZONE_SLACK,)), (name,)
    for name, month in (("fevrier", 2), ("aout", 8), ("decembre", 12)):
        instant = datetime(2027, month, 16, 19, 9)
        assert _passed_from(f"Heure de réinitialisation : 16 {name} 2027 à 19 h 09") == (
            instant + ZONE_SLACK,), name
    # The numeric form, day first: "16/01" cannot be a month.
    instant = datetime(2027, 1, 16, 19, 9)
    assert _passed_from("Heure de réinitialisation : 16/01/2027 19 h 09") == (instant + ZONE_SLACK,)
    assert _passed_from("Heure de réinitialisation : 01/16/2027 19 h 09") == ()


def test_gel_a_reset_given_as_a_date_is_passed_only_once_that_date_is_over():
    # "Resets in 10 days on Jan 1, 2027 UTC" names a DAY: the reset may fall anywhere
    # inside it. Midnight would freeze a page that still had 23 h 59 min to go.
    assert _passed_from("Resets in 10 days on Jan 1, 2027 UTC") == (datetime(2027, 1, 2, 0, 5),)
    assert _passed_from("Resets in 331 hours on Dec 20, 2026") == (datetime(2026, 12, 21, 12, 5),)
    assert _passed_from("Limit resets on Dec 20, 2026") == (datetime(2026, 12, 21, 12, 5),)
    # The countdown on the same line is still read: it is the page's faster clock.
    assert tabs.page_clock(["Resets in 10 days on Jan 1, 2027 UTC"])[0] == ("10 days",)


def test_gel_a_weekday_and_a_time_or_a_date_without_a_year_name_no_instant():
    # claude.ai prints its WEEKLY anchor's wall time — behind the reading five days
    # out of seven on a page that moves. Read as an instant on the real ledger, it
    # froze a live page on 1 097 of 1 490 readings.
    for line in ("Réinitialisation le vendredi 02:00",
                 "Réinitialisation de votre limite hebdomadaire : vendredi 02:00 UTC+1",
                 "Reset at 02:00"):
        assert tabs.page_clock([line]) == ((), ()), (line, tabs.page_clock([line]))
    # Copilot's walled page names a day and a month, no year: the year would be a
    # guess — guessed on the ledger, it read January 2025 for a page announcing
    # January 2027, and froze a healthy page.
    for line in ("Limit resets on Jan 1 UTC.", "Limit resets on Dec 20."):
        assert tabs.page_clock([line]) == ((), ()), (line, tabs.page_clock([line]))


def test_gel_freeze_is_read_on_the_whole_ledger_not_only_the_days_window():
    # A run that began before the `--days` cut is still dated from where it began.
    now = _now()
    first = _at(now, days=3)
    rc, out = _series([_page(first, MM_COUNTDOWN), _page(_at(now), MM_COUNTDOWN)], days=1)
    assert rc == 0, out
    assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, _at(now)), out
    line = _age_row(out, "minimax-coding")
    assert "3 j" in line and "FIGURE PÉRIMÉE (> 48 h depuis le gel)" in line, out
    # The PÉRIMÉS line still measures the ROWS, which are fresh.
    assert f"{STALE_LINE}aucun" in out.splitlines(), out
    # Rows silent for good AND frozen: one measure per line, never both labels.
    silent = _at(now, days=2, hours=12)
    rc, out = _series([_page(_at(now, days=5), MM_COUNTDOWN, "zai-glm-coding"),
                       _page(silent, MM_COUNTDOWN, "zai-glm-coding")])
    assert rc == 0, out
    line = _age_row(out, "zai-glm-coding")
    assert "FIGURE PÉRIMÉE (> 48 h depuis le gel)" in line and "PÉRIMÉ (> 48 h)" not in line, out
    assert f"{STALE_LINE}zai-glm-coding" in out, out          # the row is 2 d 12 h silent


def test_gel_runs_are_read_in_instant_order_whatever_the_file_order():
    # A backfilled old reading must not become the "first" of a later run.
    now = _now()
    first = _at(now, minutes=30)
    rc, out = _series([_page(_at(now), MM_COUNTDOWN), _page(first, MM_COUNTDOWN)])
    assert rc == 0, out
    assert f"{tabs.FROZEN_MARK}{first}" in _gel_row(out, _at(now)), out
    assert tabs.FROZEN_MARK not in _gel_row(out, first), out


def test_gel_the_summary_names_the_frozen_providers_oldest_freeze_first():
    now = _now()
    zai_since, mm_since = _at(now, hours=3), _at(now, minutes=30)
    rc, out = _series([_page(zai_since, ["Resets in 4 hr 35 min"], "zai-glm-coding"),
                       _page(_at(now), ["Resets in 4 hr 35 min"], "zai-glm-coding"),
                       _page(mm_since, MM_COUNTDOWN), _page(_at(now), MM_COUNTDOWN)])
    assert rc == 0, out
    assert (f"{tabs.FROZEN_LINE}zai-glm-coding ({tabs.FROZEN_MARK}{zai_since}), "
            f"minimax-coding ({tabs.FROZEN_MARK}{mm_since})") in out, out


def test_gel_an_undated_row_is_shown_without_a_verdict():
    # Not a reading the series can place in a run: no label either way, and the
    # provider's age stays the dated row's.
    now = _now()
    dated = _at(now, minutes=30)
    rc, out = _series([_page(dated, MM_COUNTDOWN),
                       {"provider": "minimax-coding", "status": "ok", "lines": MM_COUNTDOWN}])
    assert rc == 0, out
    undated = next(l for l in out.splitlines() if l.startswith("?"))
    assert tabs.FROZEN_MARK not in undated and tabs.UNVERIFIABLE_MARK not in undated, out
    assert tabs.FROZEN_MARK not in _gel_row(out, dated), out
    assert "30 min" in _age_row(out, "minimax-coding"), out


def test_gel_json_is_the_rows_themselves():
    # `--json` is what other tools read: the verdicts stay in the text, never in it.
    now = _now()
    rows = [_page(_at(now, minutes=30), MM_COUNTDOWN), _page(_at(now), MM_COUNTDOWN),
            _page(_at(now), DEEPSEEK_PAGE, "deepseek-payg")]
    _with_ledger(rows)
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=True)
    assert rc == 0, out
    assert json.loads(out) == rows, out
    assert tabs.FROZEN_MARK not in out and tabs.UNVERIFIABLE_MARK not in out, out


def test_gel_marks_reach_the_last_line_on_a_cp1252_stream():
    # The new labels — É, the hint's French sentence — are the cp1252 trap's own prey:
    # a seat redirecting to a file must still get the FIGÉS line.
    now = _now()
    _with_ledger([_page(_at(now, minutes=30), MM_COUNTDOWN), _page(_at(now), MM_COUNTDOWN),
                  _page(_at(now), DEEPSEEK_PAGE, "deepseek-payg")])
    p = _child(_SCRIPT, "series", "--ledger", tabs.READINGS)
    out = p.stdout.decode("cp1252", errors="replace")
    assert p.returncode == 0, out[-900:]
    assert tabs.FROZEN_MARK + _at(now, minutes=30) in out, out[-900:]
    assert tabs.UNVERIFIABLE_MARK + tabs.NO_CLOCK_NOTE in out, out[-900:]
    assert "1 état du texte en 48 h (1 relevé)" in out, out[-900:]
    assert f"{tabs.FROZEN_LINE}minimax-coding" in out, out[-900:]


# --- the output must survive the stream it prints to ---------------------------
#
# A seat that redirects the output to a file writes the console's code page: cp1252 on a
# French Windows seat. Under it one character the code page cannot carry — an arrow in
# the NON INTERPRÉTÉ note, a line older than this block — killed `series` before its
# last lines, so the PÉRIMÉS names never reached the reader (reproduced on HEAD ea7841b7,
# 19/12). The script replaces such a character instead; these tests run it as a child,
# the way a seat does.

_SCRIPT = os.path.join(_HERE, os.pardir, "console-tabs.py")


def _child(*argv, ioencoding="cp1252"):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    env["PYTHONIOENCODING"] = ioencoding
    return subprocess.run([sys.executable, "-B", *argv], env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def test_series_reaches_its_last_line_on_a_cp1252_stream():
    # An uninterpreted row (the arrow note), a provider silent for 12 days and a fresh one:
    # every line of the age block must come out, the PÉRIMÉS one included.
    path = _with_ledger(QWEN_GAP + [
        _row("kimi", _ago(minutes=2)),
        {"ts": _ago(minutes=5), "provider": "zai-glm-coding", "status": "ok",
         "lines": ["Gestion du plan", "Clé API"], "provenance": "verbatim tab-02"},
    ])
    p = _child(_SCRIPT, "series", "--ledger", path)
    out = p.stdout.decode("cp1252", errors="replace")
    assert p.returncode == 0, out[-600:]
    assert "NON INTERPRÉTÉ" in out, out[-600:]
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out[-600:]
    assert "PÉRIMÉ" in _age_row(out, "qwen-token-plan"), out[-600:]


def test_the_script_starts_even_when_stdout_is_missing():
    # pythonw, a detached host: sys.stdout is None. The reconfigure must be guarded, not
    # die with AttributeError before main() runs. An empty ledger: `series` answers 0 there
    # whatever the seat holds.
    path = _with_ledger([])
    code = ("import runpy, sys; sys.stdout = None; "
            "sys.argv = ['console-tabs.py', 'series', '--ledger', %r]; "
            "runpy.run_path(%r, run_name='__main__')" % (path, os.path.abspath(_MOD_PATH)))
    p = _child("-c", code, ioencoding="utf-8")
    out = p.stdout.decode("utf-8", errors="replace")
    assert p.returncode == 0, out[-600:]


# --- publish / shared copy: the series must be readable from another seat -----


def _tmpdir():
    return Path(tempfile.mkdtemp(prefix="console-tabs-"))


def test_publish_copies_the_ledger_and_writes_its_manifest():
    src = _with_ledger([
        {"ts": "2026-11-03T11:25:54Z", "provider": "deepseek-payg", "status": "ok",
         "lines": ["$155.67"], "provenance": "verbatim tab-03"},
        {"ts": "2026-11-04T09:14:16Z", "provider": "kimi", "status": "ok",
         "lines": ["10 % restants"], "provenance": "verbatim tab-02"},
    ])
    dest = _tmpdir() / "shared" / "console-readings.jsonl"
    rc, out = _run(tabs.cmd_publish, to=str(dest))
    assert rc == 0, out
    assert dest.read_bytes() == Path(src).read_bytes()
    meta = json.loads((dest.parent / "_meta.json").read_text(encoding="utf-8"))
    assert meta["rows"] == 2 and meta["last_ts"] == "2026-11-04T09:14:16Z", meta
    assert not (dest.parent / "console-readings.jsonl.tmp").exists()


def test_publish_refuses_to_shrink_the_shared_copy():
    # A reset local ledger must never erase the history every other seat reads.
    dest = _tmpdir() / "console-readings.jsonl"
    dest.write_text("\n".join(json.dumps({"ts": f"2026-10-0{i}T00:00:00Z", "provider": "kimi"})
                              for i in range(1, 4)) + "\n", encoding="utf-8")
    before = dest.read_bytes()
    _with_ledger([{"ts": "2026-11-04T00:00:00Z", "provider": "kimi"}])
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        rc, _ = _run(tabs.cmd_publish, to=str(dest))
    assert rc == 3, err.getvalue()
    assert "REFUS" in err.getvalue()
    assert dest.read_bytes() == before


def test_series_reads_an_explicit_ledger():
    _with_ledger([])          # local ledger empty: the figure can only come from --ledger
    other = _tmpdir() / "copy.jsonl"
    other.write_text(json.dumps({"ts": "2026-11-04T09:14:16Z", "provider": "chatgpt-pro-codex",
                                 "status": "ok", "lines": ["49 521 crédits restants"]}) + "\n",
                     encoding="utf-8")
    rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False, ledger=str(other))
    assert rc == 0 and "49 521" in out and str(other) in out, out


def test_series_falls_back_to_the_shared_copy_on_a_seat_without_a_ledger():
    shared = _tmpdir() / "console-readings.jsonl"
    shared.write_text(json.dumps({"ts": "2026-11-04T09:14:16Z", "provider": "deepseek-payg",
                                  "status": "ok", "lines": ["$155.67"]}) + "\n", encoding="utf-8")
    tabs.READINGS = _tmpdir() / "absent.jsonl"
    saved = tabs.SHARED_LEDGER
    tabs.SHARED_LEDGER = shared
    try:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    finally:
        tabs.SHARED_LEDGER = saved
    assert rc == 0 and "155.67" in out and str(shared) in out, out


# --- two ledgers on one seat: the union, each file named (#1831) ------------------
#
# Met 20/12 on the hub seat: its own ledger had stopped on 13/12, the shared copy
# carried rows 18 h old, and `series` — local ledger first, shared copy only when no
# local one exists — answered that no console had been read for 48 h. The stamps below
# are derived from the clock; the figures are the "not subscribed" page of `_row`.


@contextlib.contextmanager
def _both(local_rows, shared_text):
    """A seat holding BOTH ledgers: `local_rows` through READINGS, `shared_text`
    (file content) through SHARED_LEDGER. Yields the shared path; restores after."""
    _with_ledger(local_rows)
    shared = _tmpdir() / "console-readings.jsonl"
    shared.write_text(shared_text, encoding="utf-8")
    saved = tabs.SHARED_LEDGER
    tabs.SHARED_LEDGER = shared
    try:
        yield shared
    finally:
        tabs.SHARED_LEDGER = saved


def _table_lines(out):
    return [l for l in out.splitlines() if re.match(r"\d{4}-\d\d-\d\dT", l)]


def test_series_reads_both_ledgers_on_a_seat_holding_both():
    # The 20/12 reading: the table, the ages and the PÉRIMÉS line are read on the UNION,
    # and each file is named with what it held — so the reader sees that the seat's own
    # registry stopped while the shared one is fed.
    stale = _row("minimax-coding", _ago(days=7))
    fresh = _row("minimax-coding", _ago(hours=1))
    with _both([stale], json.dumps(fresh) + "\n") as shared:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert len(_table_lines(out)) == 2, out
    assert STALE_LINE + "aucun" in out.splitlines(), out
    assert " h" in _age_row(out, "minimax-coding"), out
    assert "2 relevé(s) — source : registre local + copie partagée" in out.splitlines(), out
    assert (f"  registre local : {tabs.READINGS} — 1 ligne(s), plus récente : {stale['ts']}"
            in out.splitlines()), out
    assert (f"  copie partagée : {shared} — 1 ligne(s), plus récente : {fresh['ts']}"
            in out.splitlines()), out


def test_series_keeps_a_row_present_in_both_files_once():
    # The publishing seat holds the same rows twice: `publish` mirrors its local ledger
    # to the shared copy. One observation, one line — whatever the key order each file
    # holds — and the note says how many rows the second file repeated.
    a, b = _row("kimi", _ago(minutes=3)), _row("deepseek-payg", _ago(minutes=4))
    mirror = "".join(json.dumps({k: r[k] for k in reversed(list(r))}) + "\n" for r in (a, b))
    with _both([a, b], mirror) as shared:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert len(_table_lines(out)) == 2, out
    line = (f"  copie partagée : {shared} — 2 ligne(s), plus récente : {a['ts']}, "
            "2 déjà lue(s) dans un fichier précédent")
    assert line in out.splitlines(), out


def test_series_keeps_two_different_rows_of_one_provider_at_the_same_instant():
    # Keyed on the instant alone, a `log` row written the same second as a reader row
    # would vanish from the table. The WHOLE row must match to count as already read.
    stamp = _ago(minutes=9)
    manual = {"ts": stamp, "provider": "kimi", "values": {"pct": "77"}, "provenance": "memoire"}
    with _both([_row("kimi", stamp)], json.dumps(manual) + "\n") as shared:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert len(_table_lines(out)) == 2 and "77" in out, out
    note = f"  copie partagée : {shared} — 1 ligne(s), plus récente : {stamp}"
    assert note in out.splitlines() and "déjà lue(s)" not in out, out


def test_series_names_a_provider_stale_in_the_shared_copy_only():
    # The other way round: a seat whose own ledger never held the console still gets
    # its silence named — the shared copy's rows are read, not shadowed by a local file,
    # and `--days` still narrows the table only.
    with _both([_row("kimi", _ago(minutes=2))], "".join(json.dumps(r) + "\n" for r in QWEN_GAP)):
        rc, out = _run(tabs.cmd_series, provider=None, days=2, json=False)
    assert rc == 0, out
    assert len(_table_lines(out)) == 1 and "kimi" in _table_lines(out)[0], out   # the table lost them …
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out             # … not the name


def test_series_json_output_is_the_union_of_both_files():
    # Read order: the first file's rows, then the second's — not sorted, as on one file.
    a, b = _row("kimi", _ago(minutes=3)), _row("deepseek-payg", _ago(minutes=4))
    with _both([a], json.dumps(b) + "\n"):
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=True)
    assert rc == 0, out
    assert [r["provider"] for r in json.loads(out)] == ["kimi", "deepseek-payg"], out
    assert "source :" not in out, out


def test_series_explicit_ledger_reads_that_file_alone():
    # `--ledger` names THE file to read: a shared copy present on the seat does not
    # join it — the series asked for must not gain rows nobody asked about.
    other = _tmpdir() / "copy.jsonl"
    other.write_text(json.dumps(_row("kimi", _ago(minutes=3))) + "\n", encoding="utf-8")
    with _both([], "".join(json.dumps(r) + "\n" for r in QWEN_GAP)) as shared:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False, ledger=str(other))
    assert rc == 0, out
    assert f"1 relevé(s) — source : {other}" in out.splitlines(), out
    assert str(shared) not in out and "copie partagée" not in out, out
    assert _age_row(out, "qwen-token-plan") == "", out


def test_series_reads_once_when_the_shared_copy_is_the_local_file():
    # A seat pointing the shared copy at its own ledger reads it once: the row is not
    # "already read", and the note stays the single-file one.
    _with_ledger([_row("kimi", _ago(minutes=3))])
    saved = tabs.SHARED_LEDGER
    tabs.SHARED_LEDGER = tabs.READINGS
    try:
        rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    finally:
        tabs.SHARED_LEDGER = saved
    assert rc == 0, out
    assert f"1 relevé(s) — source : {tabs.READINGS}" in out.splitlines(), out
    assert "copie partagée" not in out and "déjà lue(s)" not in out, out


def test_series_dates_a_file_by_its_newest_row_not_its_last_line():
    # A backfill (`log --observed-at`) appends an OLD instant after newer ones: dated by
    # its last line, a fed registry would read as stopped. Dated by its FIRST line, a
    # chronological file with a late backfill would read as older than it is — both
    # orders are read. An empty file is still a source, named with no date.
    old, new = _ago(days=5), _ago(minutes=1)
    for rows in ([_row("kimi", new), _row("kimi", old)],     # the backfill, appended last
                 [_row("kimi", old), _row("kimi", new)]):    # a late backfill of an older row
        with _both(rows, "") as shared:
            rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
        assert rc == 0, out
        assert (f"  registre local : {tabs.READINGS} — 2 ligne(s), plus récente : {new}"
                in out.splitlines()), out
    assert (f"  copie partagée : {shared} — 0 ligne(s), plus récente : aucune date lisible"
            in out.splitlines()), out


def test_series_counts_the_unreadable_lines_of_each_file():
    fresh = _row("kimi", _ago(minutes=1))
    err = io.StringIO()
    with _both([], json.dumps(fresh) + "\n{pas du json\n\n"):
        with contextlib.redirect_stderr(err):
            rc, out = _run(tabs.cmd_series, provider=None, days=None, json=False)
    assert rc == 0, out
    assert "ligne illisible ignorée : {pas du json" in err.getvalue(), err.getvalue()
    assert f"1 ligne(s), plus récente : {fresh['ts']}, 1 illisible(s)" in out, out


def test_series_names_both_files_on_a_cp1252_stream():
    # The two source lines carry a label, a path and a date each: on the cp1252 stream a
    # seat writes they must come out whole, the PÉRIMÉS line after them. The child gets
    # its own home (its local ledger) and its own shared copy.
    home = _tmpdir()
    (home / ".claudish").mkdir()
    (home / ".claudish" / "console-readings.jsonl").write_text(
        json.dumps(QWEN_GAP[0]) + "\n", encoding="utf-8")
    shared = _tmpdir() / "shared.jsonl"
    shared.write_text(json.dumps(_row("kimi", _ago(minutes=2))) + "\n", encoding="utf-8")
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("PYTHON") and k != "CLAUDISH_GDRIVE_ROOT"}
    # The child's home travels on BOTH variables: Path.home() reads USERPROFILE on
    # Windows and HOME on linux. USERPROFILE alone left the child on the runner's own
    # home, where no local ledger exists (CI ubuntu: one source read, this pin red).
    env.update(PYTHONIOENCODING="cp1252", USERPROFILE=str(home), HOME=str(home),
               CLAUDISH_CONSOLE_LEDGER_SHARED=str(shared))
    p = subprocess.run([sys.executable, "-B", _SCRIPT, "series"], env=env,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    out = p.stdout.decode("cp1252", errors="replace")
    assert p.returncode == 0, out[-600:]
    assert "2 relevé(s) — source : registre local + copie partagée" in out, out
    assert f"copie partagée : {shared} — 1 ligne(s)" in out, out
    assert STALE_LINE + "qwen-token-plan" in out.splitlines(), out


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"ok   {name}")
            except AssertionError as e:
                failures += 1
                print(f"FAIL {name}: {e}")
    print(f"\n{failures} failure(s)")
    raise SystemExit(1 if failures else 0)
