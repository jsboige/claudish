#!/usr/bin/env python3
"""Pins for native-consumption.py --leak-policy (#445).

The coordinator rendered the leak-policy verdict by hand every cycle, and the
hand-rolled pairing kept falling into trap 3 of native-consumption.py: the
resp filename rank rNNNN is NOT the request counter, and both counters reset
at every container restart. The mode reuses the full mode's pairing (reqN and
pid from the response HEADER, request at most 35 min before, latest wins) and
reads envelope heads only.

Pinned on a synthetic corpus:
  1. pairing goes through the header reqN, never the filename rank;
  2. a counter reused after a restart pairs with the request of the RIGHT
     container (latest within 35 min), not the older one;
  3. an Opus in the no-machine bucket refuses the verdict (exit 3);
  4. an unpaired Opus refuses the verdict (exit 3);
  5. a clean corpus gives exit 0, splits natives from Opus per machine, and
     details off-home Opus (device, sub-agent in both capture forms, hour);
  6. --since excludes earlier responses;
  7. a zero-padded request counter (req-1-0100-..., header reqN=100) pairs;
  8. an unpaired response whose 35 min window starts before the first live
     request (the nightly compaction archived its request) is declared
     apart, outside the verdict -- but only inside that window.
  9. (#1453, #1452) the SESSION axis, and the lane axis now counts it:
     `lanes=<bucket>:<sessions>s/<requests>r` — a session appears under
     exactly ONE bucket, its dominant directory (most requests, the most
     recent one on a tie); its other directories stay readable as
     attributes (`multi-dir`, `max-dirs`, `hors-dominant`, `dirs/session`)
     and its requests stay counted per bucket. The key is read by the
     canonical parser (lib/session_key.py) from the SAME phase-5 body read.
     `(unparsed)` is not a directory, an unreadable body is in none of the
     counts, and a per-machine control refuses (exit 3) when the axes do
     not add up — requests (C.4), partition (AC5), attributes, per-bucket.
     No session key reaches the printed table.

Run: python scripts/tests/test_native_leak_policy.py
"""

import collections
import contextlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "native-consumption.py")


def _req(d, pid, n, stamp, machine, model="claude-opus-5-5", device=None, body=None):
    env = {"ts": stamp, "src": "direct", "machine": machine, "model": model}
    if device:
        env["device_id8"] = device
    env["body"] = body or {"model": model, "messages": [{"role": "user", "content": "hi"}]}
    name = f"req-{pid}-{n}-{stamp}-direct.json"
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        json.dump(env, f)


def _resp(d, pid, rank, stamp, model, reqN, hdr_pid=None):
    name = f"resp-{pid}-r{rank}-{stamp}-native-{model}.sse"
    with open(os.path.join(d, name), "w", encoding="utf-8") as f:
        f.write(f"# parser=anthropic-sse model={model} reqN={reqN} pid={hdr_pid or pid}\n")
        f.write('event: message_start\ndata: {"type":"message_start"}\n\n')


def _run(d, *extra, _ioencoding="utf-8"):
    # #1175: the child's stdout contract must NOT depend on the seat. Without
    # PYTHONIOENCODING a piped child encodes with locale.getpreferredencoding()
    # (= cp1252 on the po-2027 seat) while the script prints '—'/'\x97' and
    # '·'/'\xb7'; decoding that as strict utf-8 raised UnicodeDecodeError,
    # stdout became None, and p.stdout + p.stderr raised TypeError instead of
    # reporting the assertion. errors="replace" + (or "") is the structural
    # net: this reader ALWAYS returns text, whatever bytes the child emits.
    empty = tempfile.mkdtemp(prefix="leak-rdir-")
    p = subprocess.run(
        [sys.executable, _SCRIPT, "--leak-policy", "--captures-dir", d,
         "--reconcile-dir", empty, *extra],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        env={**os.environ, "PYTHONIOENCODING": _ioencoding})
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def _run_full(d, *extra, _ioencoding="utf-8"):
    # Same contract as _run (#1175).
    empty = tempfile.mkdtemp(prefix="full-rdir-")
    p = subprocess.run(
        [sys.executable, _SCRIPT, "--captures-dir", d,
         "--reconcile-dir", empty, *extra],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        env={**os.environ, "PYTHONIOENCODING": _ioencoding})
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def _ws_sub(out):
    """La colonne `sub` de la rangee de workspace du mode complet."""
    for line in out.splitlines():
        if line.strip().startswith("(inconnu) "):
            return line.split()[4]
    return None


def _anchor(d):
    # an early unrelated request, so the corpus starts well before the pairs
    # under test and the compaction-truncated exception (8) cannot mask them
    _req(d, 9, 1, "2026-11-09T01-00-00-000Z", "myia-ai-01")


def _row(out, machine):
    # only the leak-policy table: the #933 blind-spot section above it also
    # starts lines with machine names
    table = out.split("Leak-policy (#445)", 1)[-1]
    for line in table.splitlines():
        if line.strip().startswith(machine + " "):
            return line
    return ""


def test_clean_corpus_header_pairing_and_restart():
    d = tempfile.mkdtemp(prefix="leak-ok-")
    _anchor(d)
    # ai-01 Opus: filename rank r900 != header reqN 7 (trap 3)
    _req(d, 1, 7, "2026-11-09T06-00-00-000Z", "myia-ai-01")
    _resp(d, 1, 900, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 7)
    # a decoy whose NUMBER equals the filename rank, from another machine:
    # pairing by rank would attribute the response to it
    _req(d, 1, 900, "2026-11-09T05-59-00-000Z", "myia-po-2027")
    # restart: reqN 3 exists twice, 20 min apart (two restarts 30 min apart is
    # what 09/11 00:16Z/00:46Z did) -- both inside the 35 min window, the
    # response belongs to the late one
    _req(d, 1, 3, "2026-11-09T05-50-00-000Z", "myia-po-2028")
    _req(d, 1, 3, "2026-11-09T06-10-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [{"type": "text", "text": "x-anthropic-billing-header: cc_is_subagent=true"}],
               "messages": []})
    _resp(d, 1, 12, "2026-11-09T06-10-04-000Z", "claude-opus-5-5", 3)
    # second po-2024 Opus, sub-agent in the JSON-key form
    _req(d, 1, 4, "2026-11-09T07-01-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"metadata": {"cc_is_subagent": True}, "messages": []})
    _resp(d, 1, 13, "2026-11-09T07-01-03-000Z", "claude-opus-5-5", 4)
    # a native sonnet counts as native, not Opus
    _req(d, 1, 5, "2026-11-09T07-02-00-000Z", "myia-po-2024", model="claude-sonnet-5-5")
    _resp(d, 1, 14, "2026-11-09T07-02-02-000Z", "claude-sonnet-5-5", 5)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, f"expected exit 0, got {code}\n{out}"
    assert "verdict valide" in out, out
    ai = _row(out, "myia-ai-01").split()
    assert ai[1:3] == ["1", "1"], f"ai-01 row wrong (header pairing?): {ai}\n{out}"
    assert not _row(out, "myia-po-2027"), f"rank-paired decoy attributed:\n{out}"
    assert not _row(out, "myia-po-2028"), f"pre-restart request won the pairing:\n{out}"
    po = _row(out, "myia-po-2024")
    assert po.split()[1:3] == ["3", "2"], f"po-2024 natives/opus wrong: {po}\n{out}"
    assert "sub=2/2" in po, f"sub-agent forms not both detected: {po}"
    assert "dev=0b9b0d8c:2" in po and "09 06h:1" in po and "09 07h:1" in po, po
    assert "Non appariees : natives=0 opus=0" in out, out
    assert "Fenetre tronquee" not in out, out


def test_opus_without_machine_refuses():
    d = tempfile.mkdtemp(prefix="leak-empty-")
    _req(d, 1, 1, "2026-11-09T06-00-00-000Z", "")
    _resp(d, 1, 1, "2026-11-09T06-00-02-000Z", "claude-opus-5-5", 1)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 3, f"expected exit 3, got {code}\n{out}"
    assert "VERDICT REFUSE : 1 Opus sans machine" in out, out


def test_unpaired_opus_refuses():
    d = tempfile.mkdtemp(prefix="leak-unp-")
    _req(d, 1, 1, "2026-11-09T05-00-00-000Z", "myia-ai-01")  # 60 min before: out of window
    _resp(d, 1, 1, "2026-11-09T06-00-00-000Z", "claude-opus-5-5", 1)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 3, f"expected exit 3, got {code}\n{out}"
    assert "1 Opus non apparie" in out, out


def test_padded_request_counter_pairs():
    # live corpus 09/11: req-1-0100-... on disk, reqN=100 in the resp header
    d = tempfile.mkdtemp(prefix="leak-pad-")
    _anchor(d)
    _req(d, 1, "0007", "2026-11-09T06-00-00-000Z", "myia-ai-01")
    _resp(d, 1, "0007", "2026-11-09T06-00-02-000Z", "claude-opus-5-5", 7)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, f"padded counter left unpaired: {code}\n{out}"
    assert "Non appariees : natives=0 opus=0" in out, out
    assert "Fenetre tronquee" not in out, out


def test_compaction_truncated_window_declared():
    # live 09/11: resp at 00:00:08Z, reqN=2506, its req filed on 08/11 and
    # archived by the nightly compaction; the first live req is 00:00:00Z
    d = tempfile.mkdtemp(prefix="leak-trunc-")
    _req(d, 1, 2510, "2026-11-09T00-00-00-032Z", "myia-ai-01")
    _resp(d, 1, 2510, "2026-11-09T00-00-02-000Z", "claude-opus-5-5", 2510)
    _resp(d, 1, 2499, "2026-11-09T00-00-08-349Z", "claude-opus-5-5", 2506)
    # 40 min after the corpus start the window is whole again: this one refuses
    _resp(d, 1, 2600, "2026-11-09T00-40-00-000Z", "claude-opus-5-5", 2599)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 3, f"a whole-window unpaired Opus must still refuse: {code}\n{out}"
    assert "Non appariees : natives=1 opus=1" in out, out
    assert "Fenetre tronquee" in out and "natives=1 opus=1 " in out.split("Fenetre tronquee", 1)[1], out


def test_compaction_truncated_alone_keeps_verdict():
    d = tempfile.mkdtemp(prefix="leak-trunc2-")
    _req(d, 1, 2510, "2026-11-09T00-00-00-032Z", "myia-ai-01")
    _resp(d, 1, 2510, "2026-11-09T00-00-02-000Z", "claude-opus-5-5", 2510)
    _resp(d, 1, 2499, "2026-11-09T00-00-08-349Z", "claude-opus-5-5", 2506)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, f"compaction boundary refused the verdict: {code}\n{out}"
    assert "Non appariees : natives=0 opus=0" in out, out
    assert "Fenetre tronquee" in out, out


def test_since_excludes_earlier():
    d = tempfile.mkdtemp(prefix="leak-since-")
    _req(d, 1, 1, "2026-11-08T22-00-00-000Z", "")
    _resp(d, 1, 1, "2026-11-08T22-00-02-000Z", "claude-opus-5-5", 1)  # would refuse
    _req(d, 1, 2, "2026-11-09T06-00-00-000Z", "myia-ai-01")
    _resp(d, 1, 2, "2026-11-09T06-00-02-000Z", "claude-opus-5-5", 2)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, f"pre-window Opus leaked into the verdict: {code}\n{out}"


def _equivalence(d, *extra):
    """#997 : trois invocations (workers=1 serie, pool 8, defaut 16) ->
    (code, stdout) IDENTIQUES. Le temoin serie n'est pas un pool a 1 thread :
    read_heads prend le chemin sans ThreadPoolExecutor."""
    runs = []
    for w in ("1", "8", None):
        args = [d, *extra] if w is None else [d, "--workers", w, *extra]
        code, out = _run(*args)
        runs.append((code, out))
    assert runs[0] == runs[1], \
        f"pool 8 diverged from serial:\n--- serial ---\n{runs[0][1]}\n--- pool 8 ---\n{runs[1][1]}"
    assert runs[0] == runs[2], \
        f"default (16) diverged from serial:\n{runs[0][1]}\n---\n{runs[2][1]}"
    return runs[0]


def test_pool_equivalence_clean_corpus():
    # #997 : meme verdict, meme tableau, sortie byte-a-byte identique — y
    # compris l'enveloppe PARTAGEE (deux resps citent reqN=20 : la dedup de
    # la phase 3 ne doit compter qu'une lecture mais deux natives).
    d = tempfile.mkdtemp(prefix="leak-eq-")
    _anchor(d)
    _req(d, 1, 20, "2026-11-09T06-00-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"metadata": {"cc_is_subagent": True}, "messages": []})
    _resp(d, 1, 1, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 20)
    _resp(d, 1, 2, "2026-11-09T06-00-09-000Z", "claude-opus-5-5", 20)  # meme req
    _req(d, 1, 21, "2026-11-09T06-30-00-000Z", "myia-ai-01")
    _resp(d, 1, 3, "2026-11-09T06-30-04-000Z", "claude-opus-5-5", 21)
    _req(d, 1, 22, "2026-11-09T07-00-00-000Z", "myia-po-2027",
         model="claude-sonnet-5-5")
    _resp(d, 1, 4, "2026-11-09T07-00-03-000Z", "claude-sonnet-5-5", 22)
    code, out = _equivalence(d, "--since", "2026-11-09T00")
    assert code == 0, f"expected exit 0, got {code}\n{out}"
    po = _row(out, "myia-po-2024")
    assert po.split()[1:3] == ["2", "2"], f"shared envelope miscounted: {po}\n{out}"
    assert "sub=2/2" in po and "dev=0b9b0d8c:2" in po, po
    assert "Non appariees : natives=0 opus=0" in out, out


def test_pool_equivalence_refused_verdict():
    # le verdict REFUS (exit 3) doit tomber identique en serie et en pool :
    # un pool qui perdrait une non-appariee consacrerait un verdict invalide.
    d = tempfile.mkdtemp(prefix="leak-eqr-")
    _anchor(d)
    _req(d, 1, 1, "2026-11-09T05-00-00-000Z", "myia-ai-01")  # 60 min avant
    _resp(d, 1, 1, "2026-11-09T06-00-00-000Z", "claude-opus-5-5", 1)
    _req(d, 1, 2, "2026-11-09T06-10-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"metadata": {"cc_is_subagent": True}, "messages": []})
    _resp(d, 1, 2, "2026-11-09T06-10-04-000Z", "claude-opus-5-5", 2)
    code, out = _equivalence(d, "--since", "2026-11-09T00")
    assert code == 3, f"expected exit 3, got {code}\n{out}"
    assert "Non appariees : natives=1 opus=1" in out, out


def test_lane_axis_basename_only():
    """#1055 item 2 — l'axe lane : basename du cwd, JAMAIS le chemin.

    Le constat fondateur (coordinateur, 15/11) : 9 des 67 Opus du siege
    viennent de CoursIA/CoursIA-2, lus dans le cwd des corps. L'axe rend
    cela une colonne du verdict — pour la machine HOME aussi, pas seulement
    hors home (les 9 l'etaient). Le parsing porte les trois pieges
    (suffixe `(was ...)`, antislash avant le `\\n`, dernier marqueur
    gagne) ; un corps sans preambule CC tombe dans (non-cc), un corps
    illisible reste visible. Arbitrage : basename seulement — un chemin
    est prive, un nom est un axe.
    """
    d = tempfile.mkdtemp(prefix="leak-lane-")
    _anchor(d)
    # home Opus : un marqueur plus ancien cite AVANT (dernier gagne),
    # suffixe (was ...), antislash litteral — les trois pieges d'un coup.
    # HOME par defaut = myia-ai-01 : po-2024 est la machine hors home ici.
    _req(d, 1, 60, "2026-11-09T06-00-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [{"type": "text", "text":
               "Primary working directory: c:\\\\old\\\\place\\nquoted stuff\\n"
               "Primary working directory: d:\\\\Dev\\\\alpha-lane-2 (was c:\\dev\\\\alpha-lane-2)"}],
               "messages": []})
    _resp(d, 1, 70, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 60)
    # meme machine, corps sans preambule CC -> seau (non-cc), pas un gap
    _req(d, 1, 61, "2026-11-09T06-05-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [{"type": "text", "text": "Tu es Hermes"}], "messages": []})
    _resp(d, 1, 71, "2026-11-09T06-05-03-000Z", "claude-opus-5-5", 61)
    # machine HOME (defaut --opus-home myia-ai-01) : l'axe lane seul, le
    # detail sub/dev/heures reste reserve aux hors home
    _req(d, 1, 62, "2026-11-09T06-10-00-000Z", "myia-ai-01",
         body={"system": [{"type": "text", "text":
               "Primary working directory: d:\\\\Dev\\\\alpha-lane"}], "messages": []})
    _resp(d, 1, 72, "2026-11-09T06-10-04-000Z", "claude-opus-5-5", 62)
    # un natif non-Opus ne paie pas de lecture de corps : pas d'axe pour lui
    _req(d, 1, 63, "2026-11-09T06-15-00-000Z", "myia-po-2024", model="claude-sonnet-5-5")
    _resp(d, 1, 73, "2026-11-09T06-15-02-000Z", "claude-sonnet-5-5", 63)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    po = _row(out, "myia-po-2024")
    assert po.split()[1:3] == ["3", "2"], f"po-2024 natives/opus wrong: {po}\n{out}"
    assert "lanes=alpha-lane-2:0s/1r (non-cc):0s/1r" in po, \
        f"lane axis wrong off-home: {po}"
    assert "sessions=0" in po and "(no session):2" in po, \
        f"a body without metadata has no lane: {po}"
    assert "sub=0/2" in po and "dev=0b9b0d8c:2" in po, f"off-home detail lost: {po}"
    ai = _row(out, "myia-ai-01")
    assert "lanes=alpha-lane:0s/1r" in ai, f"lane axis wrong on home row: {ai}"
    assert "sub=" not in ai, f"home row must not carry off-home detail: {ai}"
    # LE CHEMIN NE SORT JAMAIS (arbitrage coordinateur 15/11) : ni le
    # dossier parent, ni l'unite, ni le marqueur plus ancien
    for forbidden in ("Dev", "d:", "place", "old"):
        assert forbidden not in out, f"path fragment {forbidden!r} leaked:\n{out}"


def test_phase5_chunked_bodies_survive_lot_boundary():
    """#1055 item 2 — phase 5 lit les corps par LOTS de 32 : le rejeu 7
    jours (15/11) a fait MemoryError sur le dict tenant tous les corps.
    Le pin traverse la frontiere de lot (40 Opus = 2 lots) : chaque Opus
    doit quand meme rendre son axe lane et son drapeau sous-agent — un
    lot perdu se lirait comme un « (corps illisible) » massif."""
    d = tempfile.mkdtemp(prefix="leak-chunk-")
    _anchor(d)
    for i in range(1, 41):
        sub = i % 2 == 0
        _req(d, 1, 100 + i, f"2026-11-09T06-00-00-000Z", "myia-po-2024",
             device="0b9b0d8c",
             body={"system": [{"type": "text", "text":
                   ("x-anthropic-billing-header: cc_is_subagent=true;"
                    if sub else "x-anthropic-billing-header: cc_version=2.1.322;") +
                   f"\nPrimary working directory: d:\\\\Dev\\\\alpha-lane-{i % 3}"}],
                   "messages": []})
        _resp(d, 1, 500 + i, "2026-11-09T06-01-00-000Z", "claude-opus-5-5", 100 + i)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    po = _row(out, "myia-po-2024")
    assert po.split()[1:3] == ["40", "40"], f"chunk lost responses: {po}\n{out}"
    assert "sub=20/40" in po, f"chunk lost sub flags: {po}"
    assert "(corps illisible)" not in po, po
    for lane, n in (("alpha-lane-0", 13), ("alpha-lane-1", 14), ("alpha-lane-2", 13)):
        assert f"{lane}:0s/{n}r" in po, f"lane {lane} miscounted: {po}"


def test_unreadable_opus_body_lands_in_visible_bucket():
    """#1055 N3 (revue c.6891789440) — un corps d'Opus illisible reste
    VISIBLE : seau `(corps illisible)`, jamais un zero devine. Le mutant
    qui traverse le cas sans compter (continue sans seau) doit devenir
    ROUGE ici.

    In-process : l'enveloppe (tete 1 Ko) et le corps sont le MEME fichier,
    donc un fichier illisible casserait l'appariement avant la phase 5 —
    en subprocess le cas est inconstructible. On appelle leak_policy()
    directement avec un pool stubbe : tetes reelles, corps -> None.
    """
    _spec = importlib.util.spec_from_file_location("nc", _SCRIPT)
    nc = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(nc)

    class _StubPool:
        """Tetes reelles ; le corps ENTIER (size None) echoue -> None."""

        def read_heads(self, paths, size, workers=16):
            if size is None:
                return [None] * len(paths)
            return [self._head(p, size) for p in paths]

        @staticmethod
        def _head(p, size):
            try:
                with open(p, "rb") as fh:
                    return fh.read(size).decode("utf-8", errors="replace")
            except OSError:
                return None

    d = tempfile.mkdtemp(prefix="leak-unread-")
    _anchor(d)
    _req(d, 1, 80, "2026-11-09T06-00-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [{"type": "text", "text":
               "Primary working directory: d:\\\\Dev\\\\alpha-lane"}], "messages": []})
    _resp(d, 1, 90, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 80)
    req_path = os.path.join(d, "req-1-80-2026-11-09T06-00-00-000Z-direct.json")
    resps = [(datetime(2026, 11, 9, 6, 0, 5), 1,
              os.path.join(d, "resp-1-r90-2026-11-09T06-00-05-000Z-native-claude-opus-5-5.sse"))]
    # the anchor's index entry too: a corpus starting at the req's own ts
    # makes the 35 min window read as compaction-truncated (the _anchor
    # trick, applied by hand here since main() is bypassed). Key shape per
    # main(): pid is the STRING from the filename, only the counter is int.
    req_index = {
        ("1", 80): [(datetime(2026, 11, 9, 6, 0, 0), req_path)],
        ("9", 1): [(datetime(2026, 11, 9, 1, 0, 0),
                    os.path.join(d, "req-9-1-2026-11-09T01-00-00-000Z-direct.json"))],
    }
    nc._load_blind_spot = lambda: _StubPool()
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = nc.leak_policy(resps, req_index, "myia-ai-01", workers=1)
    text = out.getvalue()
    assert code == 0, text
    assert "(corps illisible):0s/1r" in text, \
        "an unreadable Opus body must land in its visible bucket:\n" + text
    assert "(non-cc)" not in text, "unreadable is NOT 'no preamble':\n" + text
    po = _row(text, "myia-po-2024")
    assert po.split()[1:3] == ["1", "1"], \
        "native/opus counts must not move on an unreadable body:\n" + text


# ---------------------------------------------------------------------------
# #1453 — the session axis. Bodies are synthetic; the session id is the one
# shape a real capture carries in `metadata.user_id`.
# ---------------------------------------------------------------------------

def _cwd_text(leaf):
    """A cwd preamble as the JSON body holds it: ONE backslash per separator
    once json.dump has escaped it (a real capture writes `d:\\\\Dev\\\\x`)."""
    return "Primary working directory: d:\\Dev\\" + leaf


_QUOTED_SOURCE = 'regex = re.compile(rb"Primary working directory: n]+\') {")'
_SID_A = "aaaaaaaa-1111-4111-8111-111111111111"
_SID_B = "bbbbbbbb-2222-4222-8222-222222222222"


def _session_body(sid, cwd_text):
    body = {"system": [{"type": "text", "text": cwd_text}], "messages": []}
    if sid is not None:
        body["metadata"] = {"user_id": json.dumps(
            {"device_id": "0b9b0d8c", "session_id": sid})}
    return body


def _session_corpus():
    """Four Opus on ONE machine: session A in two directories, session B in
    one, and one body without metadata."""
    d = tempfile.mkdtemp(prefix="leak-sess-")
    _anchor(d)
    _req(d, 1, 30, "2026-11-09T06-00-00-000Z", "myia-ai-01",
         body=_session_body(_SID_A, _cwd_text("dir-a")))
    _resp(d, 1, 30, "2026-11-09T06-00-03-000Z", "claude-opus-5-5", 30)
    _req(d, 1, 31, "2026-11-09T06-01-00-000Z", "myia-ai-01",
         body=_session_body(_SID_A, _cwd_text("dir-b")))
    _resp(d, 1, 31, "2026-11-09T06-01-03-000Z", "claude-opus-5-5", 31)
    _req(d, 1, 32, "2026-11-09T06-02-00-000Z", "myia-ai-01",
         body=_session_body(_SID_B, _cwd_text("dir-c")))
    _resp(d, 1, 32, "2026-11-09T06-02-03-000Z", "claude-opus-5-5", 32)
    _req(d, 1, 33, "2026-11-09T06-03-00-000Z", "myia-ai-01",
         body=_session_body(None, _cwd_text("dir-d")))
    _resp(d, 1, 33, "2026-11-09T06-03-03-000Z", "claude-opus-5-5", 33)
    return d


def test_session_axis_counts_sessions_not_requests():
    """C.5 first pin — two sessions, one of them in two directories, one body
    without metadata. The lane axis COUNTS SESSIONS (#1452 AC1): session A
    has one request in dir-a and one in dir-b — a tie, so the LAST one wins
    and A sits under dir-b; dir-a keeps its request with 0 session (`a
    passage`). The printed count is therefore a number of sessions, and the
    old request figure is still readable beside it."""
    d = _session_corpus()
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert ai.split()[1:3] == ["4", "4"], ai
    assert "lanes=dir-b:1s/1r dir-c:1s/1r dir-a:0s/1r dir-d:0s/1r" in ai, ai
    assert ("sessions=2 multi-dir=1 max-dirs=2 hors-dominant=1 "
            "dirs/session:1x1 2x1 (no session):1") in ai, ai
    # the attribute line names the biggest sessions' directories, counts
    # only — never the key (#1453 C.2)
    assert "sessions (top 2): 2r=dir-b:1,dir-a:1 1r=dir-c:1" in out, out


def test_session_axis_unparsed_is_not_a_basename():
    """C.5 second pin — a session seen under one directory and under
    `(unparsed)` is NOT multi-dir, and its lane is the directory it has:
    the visible bucket is not a directory, it only receives the session
    when there is no named one at all (next pin)."""
    d = tempfile.mkdtemp(prefix="leak-sess-unp-")
    _anchor(d)
    _req(d, 1, 40, "2026-11-09T06-00-00-000Z", "myia-ai-01",
         body=_session_body(_SID_A, _cwd_text("dir-a")))
    _resp(d, 1, 40, "2026-11-09T06-00-03-000Z", "claude-opus-5-5", 40)
    _req(d, 1, 41, "2026-11-09T06-01-00-000Z", "myia-ai-01",
         body=_session_body(_SID_A, _QUOTED_SOURCE))
    _resp(d, 1, 41, "2026-11-09T06-01-03-000Z", "claude-opus-5-5", 41)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=dir-a:1s/1r (unparsed):0s/1r" in ai, ai
    assert ("sessions=1 multi-dir=0 max-dirs=1 hors-dominant=1 "
            "dirs/session:1x1 (no session):0") in ai, ai


def test_session_lane_falls_back_to_the_visible_bucket():
    """#1452 AC1 third pin — a session with NO named directory still sits
    somewhere: its dominant visible bucket. Without that fallback the
    dominant lookup gets an empty pool and raises on any corpus where a
    CC client sent no preamble, killing the whole verdict."""
    d = tempfile.mkdtemp(prefix="leak-sess-nocc-")
    _anchor(d)
    for i, n in enumerate((50, 51)):
        _req(d, 1, n, f"2026-11-09T06-0{i}-00-000Z", "myia-ai-01",
             body=_session_body(_SID_A, "Tu es Hermes"))
        _resp(d, 1, n, f"2026-11-09T06-0{i}-03-000Z", "claude-opus-5-5", n)
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=(non-cc):1s/2r" in ai, ai
    assert ("sessions=1 multi-dir=0 max-dirs=0 hors-dominant=0 "
            "dirs/session:0x1 (no session):0") in ai, ai


def test_session_axis_unreadable_body_is_counted_nowhere():
    """C.5 third pin — an unreadable body enters neither `sessions` nor
    `(no session)`: it stays in `(corps illisible)` and the control still
    adds up (1 keyed + 0 no-session + 1 unreadable = 2 Opus)."""
    _spec = importlib.util.spec_from_file_location("nc", _SCRIPT)
    nc = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(nc)

    class _StubPool:
        """Real heads; the WHOLE body (size None) dies on the dead paths."""

        def __init__(self, dead):
            self.dead = set(dead)

        def read_heads(self, paths, size, workers=16):
            out = []
            for p in paths:
                if size is None and os.path.basename(p) in self.dead:
                    out.append(None)
                else:
                    out.append(self._read(p, size))
            return out

        @staticmethod
        def _read(p, size):
            try:
                with open(p, "rb") as fh:
                    data = fh.read() if size is None else fh.read(size)
                return data.decode("utf-8", errors="replace")
            except OSError:
                return None

    d = tempfile.mkdtemp(prefix="leak-sess-unread-")
    _anchor(d)
    _req(d, 1, 80, "2026-11-09T06-00-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body=_session_body(_SID_A, _cwd_text("dir-a")))
    _resp(d, 1, 90, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 80)
    _req(d, 1, 81, "2026-11-09T06-05-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body=_session_body(_SID_B, _cwd_text("dir-b")))
    _resp(d, 1, 91, "2026-11-09T06-05-05-000Z", "claude-opus-5-5", 81)
    req80 = os.path.join(d, "req-1-80-2026-11-09T06-00-00-000Z-direct.json")
    req81 = os.path.join(d, "req-1-81-2026-11-09T06-05-00-000Z-direct.json")
    resps = [
        (datetime(2026, 11, 9, 6, 0, 5), 1,
         os.path.join(d, "resp-1-r90-2026-11-09T06-00-05-000Z-native-claude-opus-5-5.sse")),
        (datetime(2026, 11, 9, 6, 5, 5), 1,
         os.path.join(d, "resp-1-r91-2026-11-09T06-05-05-000Z-native-claude-opus-5-5.sse")),
    ]
    req_index = {
        ("1", 80): [(datetime(2026, 11, 9, 6, 0, 0), req80)],
        ("1", 81): [(datetime(2026, 11, 9, 6, 5, 0), req81)],
        ("9", 1): [(datetime(2026, 11, 9, 1, 0, 0),
                    os.path.join(d, "req-9-1-2026-11-09T01-00-00-000Z-direct.json"))],
    }
    nc._load_blind_spot = lambda: _StubPool({os.path.basename(req81)})
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = nc.leak_policy(resps, req_index, "myia-ai-01", workers=1)
    text = out.getvalue()
    assert code == 0, text
    po = _row(text, "myia-po-2024")
    assert ("sessions=1 multi-dir=0 max-dirs=1 hors-dominant=0 "
            "dirs/session:1x1 (no session):0") in po, po
    assert "(corps illisible):0s/1r" in po, po


def test_phase5_reads_each_opus_body_exactly_once():
    """C.1 (#1453) — the session key is read on the SAME bytes phase 5 already
    holds: one body read per Opus, never a second pass over the corpus.

    The mutant this pin exists for re-reads the body ("corps relu une 2ᵉ
    fois"): it would double the corpus I/O silently — phase 5 already holds
    the whole body, thousands of MB on a 7-day window — and the values would
    be identical, so no output-level pin can see it. The spy counts the
    (path, size) pairs: a head read at 1024 B per Opus (phase 3, deduped) and
    ONE whole-body read (size None). 40 Opus = two 32-path lots, so the lot
    boundary is crossed too.
    """
    _spec = importlib.util.spec_from_file_location("nc", _SCRIPT)
    nc = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(nc)

    class _SpyPool:
        def __init__(self):
            self.calls = collections.defaultdict(list)

        def read_heads(self, paths, size, workers=16):
            out = []
            for p in paths:
                self.calls[p].append(size)
                try:
                    with open(p, "rb") as fh:
                        data = fh.read() if size is None else fh.read(size)
                    out.append(data.decode("utf-8", errors="replace"))
                except OSError:
                    out.append(None)
            return out

    d = tempfile.mkdtemp(prefix="leak-once-")
    _anchor(d)
    resps, req_index, req_paths = [], {}, []
    for i in range(40):
        counter = 100 + i
        ts_req = f"2026-11-09T06-{i:02d}-00-000Z"
        ts_resp = f"2026-11-09T06-{i:02d}-05-000Z"
        _req(d, 1, counter, ts_req, "myia-po-2024", device="0b9b0d8c",
             body=_session_body(_SID_A, _cwd_text("dir-a")))
        _resp(d, 1, 500 + i, ts_resp, "claude-opus-5-5", counter)
        req_path = os.path.join(d, f"req-1-{counter}-{ts_req}-direct.json")
        req_paths.append(req_path)
        req_index[("1", counter)] = [(datetime(2026, 11, 9, 6, i, 0), req_path)]
        resps.append((datetime(2026, 11, 9, 6, i, 5), "1",
                      os.path.join(d, f"resp-1-r{500 + i}-{ts_resp}"
                                      "-native-claude-opus-5-5.sse")))
    req_index[("9", 1)] = [(datetime(2026, 11, 9, 1, 0, 0),
                            os.path.join(d, "req-9-1-2026-11-09T01-00-00-000Z-direct.json"))]
    spy = _SpyPool()
    nc._load_blind_spot = lambda: spy
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = nc.leak_policy(resps, req_index, "myia-ai-01", workers=1)
    text = out.getvalue()
    assert code == 0, text
    po = _row(text, "myia-po-2024")
    assert po.split()[1:3] == ["40", "40"], po
    assert "dir-a:1s/40r" in po and "sessions=1 " in po, po
    # Each Opus: ONE envelope head (1024 B) and ONE whole body (None) —
    # in that phase order, and exactly once each.
    for p in req_paths:
        assert spy.calls[p] == [1024, None], \
            "an Opus body must be read exactly once (C.1): %s -> %r" \
            % (os.path.basename(p), spy.calls[p])
    whole_body_reads = [p for p, sizes in spy.calls.items() if None in sizes]
    assert len(whole_body_reads) == 40, \
        "one whole-body read per Opus, no more: %d" % len(whole_body_reads)


def test_session_control_refuses_on_disagreement():
    """C.5 fourth pin + #1452 AC5 — an axis that does not add up is a refusal
    that NAMES the machine and both figures, never a PASS.

    One pin per leg, each on a row where the OTHER legs add up: a control
    that only restates what the producer computed would be decoration.
    """
    _spec = importlib.util.spec_from_file_location("nc", _SCRIPT)
    nc = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(nc)

    def rows(**kw):
        base = {"opus": 2, "sess": collections.Counter({"s": 2}), "nosess": 0,
                "lanes": collections.Counter({"dir-a": 2}),
                "sess_dirs": {"s": collections.Counter({"dir-a": 2})},
                "sess_rank": {"s": {"dir-a": 0}},
                "nosess_dirs": collections.Counter()}
        base.update(kw)
        return {"myia-ai-01": base}

    # the coherent witness: every leg holds at once
    assert nc.session_control_offenders(rows()) == []

    # leg 1 — imputation: 2 session requests + 0 + 0 != 3 Opus
    off = nc.session_control_offenders(rows(opus=3))
    assert off == [("myia-ai-01", "imputation", (2, 3))], off
    line = nc._session_refusal(off)
    assert "myia-ai-01" in line and "impute 2 Opus sur 3" in line, line

    # leg 2 — partition: two session keys, only one carries attributes, and
    # the other legs still add up (2 = 2 requests, 1 bucket = 2)
    off = nc.session_control_offenders(rows(
        sess=collections.Counter({"s": 1, "t": 1}),
        sess_dirs={"s": collections.Counter({"dir-a": 2})},
        sess_rank={"s": {"dir-a": 0}}))
    assert ("myia-ai-01", "partition", (1, 1, 2)) in off, off
    assert "apparaitre sous UN seul dossier" in nc._session_refusal(off)

    # leg 3 — dossiers: the session attributes total 1 request, the session
    # axis counts 2
    off = nc.session_control_offenders(rows(
        sess_dirs={"s": collections.Counter({"dir-a": 1})},
        lanes=collections.Counter({"dir-a": 1})))
    assert off == [("myia-ai-01", "dossiers", (1, 2))], off
    assert "dossiers des sessions 1 requetes, requetes de session 2" \
        in nc._session_refusal(off)

    # leg 4 — dossier: the two independent counters name different buckets.
    # The figures are (bucket, requests of sessions, requests without a
    # session, requests counted in the bucket).
    off = nc.session_control_offenders(rows(
        sess_dirs={"s": collections.Counter({"dir-b": 2})},
        lanes=collections.Counter({"dir-a": 2})))
    assert off == [("myia-ai-01", "dossier", ("dir-b", 2, 0, 0))], off
    assert "'dir-b'" in nc._session_refusal(off)


def _build(entries, machine="myia-ai-01", prefix="leak-new-", start=200):
    """A corpus of Opus on ONE machine, in ORDER: each entry is (session
    key or None, cwd text). The order of the entries is the order of the
    responses — it is what `sess_rank` reads."""
    d = tempfile.mkdtemp(prefix=prefix)
    _anchor(d)
    for i, (sid, cwd) in enumerate(entries):
        n = start + i
        stamp = f"2026-11-09T07-{i:02d}-00-000Z"
        _req(d, 1, n, stamp, machine, body=_session_body(sid, cwd))
        _resp(d, 1, n, stamp.replace("00-000Z", "03-000Z"), "claude-opus-5-5", n)
    return d


def _attr_line(out):
    """The `sessions (top N)` line — the attributes of the biggest sessions."""
    for line in out.splitlines():
        if "sessions (top " in line:
            return line.strip()
    return ""


_SID_C = "cccccccc-3333-4333-8333-333333333333"
_SID_D = "dddddddd-4444-4444-8444-444444444444"


def test_session_control_accepts_a_session_less_request_in_a_shared_bucket():
    """The `dossier` leg compares like with like (review po-2026, 06/12).

    A request WITHOUT a session key, in a bucket a session also touches, is
    not an incoherence: the row was right and only the control was wrong —
    the first head refused a coherent corpus (exit 3). The session-less
    requests are counted per bucket (`nosess_dirs`), so the equality is
    EXACT in both directions: an attribute written under the wrong name
    still refuses, and so does a lost one.
    """
    _spec = importlib.util.spec_from_file_location("nc", _SCRIPT)
    nc = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(nc)

    def rows(**kw):
        base = {"opus": 3, "sess": collections.Counter({"s": 2}), "nosess": 1,
                "lanes": collections.Counter({"dir-a": 3}),
                "sess_dirs": {"s": collections.Counter({"dir-a": 2})},
                "sess_rank": {"s": {"dir-a": 0}},
                "nosess_dirs": collections.Counter({"dir-a": 1})}
        base.update(kw)
        return {"myia-ai-01": base}

    # the coherent witness: 2 requests of a session + 1 without, same bucket
    assert nc.session_control_offenders(rows()) == []
    # the same, the request without a session in a bucket sessions ignore
    assert nc.session_control_offenders(rows(
        lanes=collections.Counter({"dir-a": 2, "dir-b": 1}),
        nosess_dirs=collections.Counter({"dir-b": 1}))) == []
    # an attribute under the wrong name still refuses, with the figures:
    # the session claims dir-b, the bucket counter put its 2 requests in
    # dir-a beside the session-less one
    off = nc.session_control_offenders(rows(
        sess_dirs={"s": collections.Counter({"dir-b": 2})}))
    assert off == [("myia-ai-01", "dossier", ("dir-a", 0, 1, 3)),
                   ("myia-ai-01", "dossier", ("dir-b", 2, 0, 0))], off
    assert "'dir-b'" in nc._session_refusal(off)
    # a LOST attribute refuses too — a request the bucket counts and
    # nobody claims (a test on `lanes < sessions` would let it pass)
    off = nc.session_control_offenders({"myia-ai-01": {
        "opus": 2, "sess": collections.Counter({"s": 1, "t": 1}), "nosess": 0,
        "lanes": collections.Counter({"dir-a": 2, "dir-b": 1}),
        "sess_dirs": {"s": collections.Counter({"dir-a": 1}),
                      "t": collections.Counter({"dir-b": 1})},
        "sess_rank": {"s": {"dir-a": 0}, "t": {"dir-b": 1}},
        "nosess_dirs": collections.Counter()}})
    assert off == [("myia-ai-01", "dossier", ("dir-a", 1, 0, 2))], off

    # end to end — the reviewer's C2: 2 requests of a session + 1 without,
    # all in dir-a: a valid verdict (exit 0), not a refusal
    d = _build([(_SID_A, _cwd_text("dir-a")), (_SID_A, _cwd_text("dir-a")),
                (None, _cwd_text("dir-a"))])
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=dir-a:1s/3r" in ai, ai
    assert "(no session):1" in ai, ai
    # its (non-cc) twin (C3): a client that sends no Claude Code preamble
    d = _build([(_SID_A, "Tu es Hermes"), (_SID_A, "Tu es Hermes"),
                (None, "Tu es Hermes")])
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=(non-cc):1s/3r" in ai, ai
    assert "(no session):1" in ai, ai


def test_review_five_corpora_are_a_valid_verdict():
    """The five corpora of the review (po-2026, 06/12, measured on the first
    head), replayed end to end: each carries a request without a session key,
    and C2, C3, C4 put it in a bucket a session also touches. `main` answered
    exit 0 on the five; the first head refused three of them."""
    corpora = (
        # C1 — session x3 in dir-a, session-less x1 in dir-b
        ("C1", [(_SID_A, _cwd_text("dir-a"))] * 3 + [(None, _cwd_text("dir-b"))],
         "lanes=dir-a:1s/3r dir-b:0s/1r"),
        # C2 — session x3 in dir-a, session-less x1 ALSO in dir-a
        ("C2", [(_SID_A, _cwd_text("dir-a"))] * 3 + [(None, _cwd_text("dir-a"))],
         "lanes=dir-a:1s/4r"),
        # C3 — session x2 without a preamble, session-less x1 (same bucket)
        ("C3", [(_SID_A, "Tu es Hermes")] * 2 + [(None, "Tu es Hermes")],
         "lanes=(non-cc):1s/3r"),
        # C4 — session x2 in dir-a and 1 in (unparsed), session-less x1 in
        # (unparsed)
        ("C4", [(_SID_A, _cwd_text("dir-a"))] * 2
               + [(_SID_A, _QUOTED_SOURCE), (None, _QUOTED_SOURCE)],
         "lanes=dir-a:1s/2r (unparsed):0s/2r"),
        # C5 — session x3 in dir-a, session-less x1 without a preamble
        ("C5", [(_SID_A, _cwd_text("dir-a"))] * 3 + [(None, "Tu es Hermes")],
         "lanes=dir-a:1s/3r (non-cc):0s/1r"),
    )
    for name, entries, row in corpora:
        d = _build(entries, prefix=f"leak-{name.lower()}-")
        code, out = _run(d, "--since", "2026-11-09T00")
        assert code == 0, (name, out)
        ai = _row(out, "myia-ai-01")
        assert row in ai, (name, ai)
        assert "(no session):1" in ai, (name, ai)


def test_session_axis_dominant_is_the_most_requested_directory():
    """The PRIMARY rule of the dominant directory is held by a test (review
    po-2026, 06/12): most REQUESTS, the most recent one only on a tie.
    The mutant "the most recent directory wins, whatever the counts" turns
    the axis into the issue's option (a) — "last cwd" — and no corpus of
    the suite saw it: in every one of them the most-requested directory was
    also the most recent one. The attributes are ordered by count first
    too: here the last request is in dir-b."""
    d = _build([(_SID_A, _cwd_text("dir-a")), (_SID_A, _cwd_text("dir-a")),
                (_SID_A, _cwd_text("dir-a")), (_SID_A, _cwd_text("dir-b"))])
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=dir-a:1s/3r dir-b:0s/1r" in ai, ai
    assert "hors-dominant=1" in ai, ai
    assert "4r=dir-a:3,dir-b:1" in _attr_line(out), out


def test_session_axis_line_order_and_caps():
    """The printed line has a shape, and the shape is held (review po-2026,
    06/12: order and cuts were held by no test).

    * the buckets are ordered by SESSIONS first, then by requests — a
      bucket with fewer sessions but more requests comes second;
    * `lanes=` prints at most 5 buckets, then `(+N autres)`;
    * the attribute line prints at most 3 sessions and 4 directories per
      session.
    """
    # order: dir-x holds 2 sessions (2 requests), dir-y one session (3)
    d = _build([(_SID_A, _cwd_text("dir-x")), (_SID_B, _cwd_text("dir-x")),
                (_SID_C, _cwd_text("dir-y")), (_SID_C, _cwd_text("dir-y")),
                (_SID_C, _cwd_text("dir-y"))])
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=dir-x:2s/2r dir-y:1s/3r" in ai, ai

    # caps: session A drifts through 5 directories (1 request each — the
    # tie sends it under the most recent one, dir-e), B, C and D sit in
    # one each: 8 buckets, 4 sessions
    d = _build([(_SID_A, _cwd_text("dir-a")), (_SID_A, _cwd_text("dir-b")),
                (_SID_A, _cwd_text("dir-c")), (_SID_A, _cwd_text("dir-d")),
                (_SID_A, _cwd_text("dir-e")), (_SID_B, _cwd_text("dir-f")),
                (_SID_C, _cwd_text("dir-g")), (_SID_D, _cwd_text("dir-h"))])
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    ai = _row(out, "myia-ai-01")
    assert "lanes=dir-e:1s/1r dir-f:1s/1r dir-g:1s/1r dir-h:1s/1r dir-a:0s/1r (+3 autres)" \
        in ai, ai
    attrs = _attr_line(out)
    assert attrs.startswith("sessions (top 3):"), attrs
    assert "5r=dir-e:1,dir-d:1,dir-c:1,dir-b:1" in attrs, attrs
    assert "dir-a" not in attrs, attrs      # the 5th directory is cut
    assert "dir-h" not in attrs, attrs      # the 4th session is cut


def test_session_axis_prints_no_session_token():
    """C.5 fifth pin — the table carries COUNTS, never a session key: a
    uuid-shaped token in the output would be a private id on a shared
    dashboard."""
    d = _session_corpus()
    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    for sid in (_SID_A, _SID_B):
        assert sid not in out, out
    assert not re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}", out), out


def test_full_mode_and_leak_policy_agree_on_sub():
    """#1051 — le meme corpus, les deux chemins, le MEME compte.

    Avant #1051 le mode complet rendait 0 (la cle JSON n'existe pas dans les
    captures reelles) et --leak-policy rendait tout (il matchait l'echo du
    CLAUDE.md du depot, present dans le prompt systeme de chaque session
    claudish) : 0 contre 165/165 sur le corpus hub du 14/11. Les deux captures
    ci-dessous portent l'echo, donc les deux ANCIENS predicats se separent ;
    le predicat partage doit rendre 1 — celui dont l'en-tete porte le drapeau.
    """
    d = tempfile.mkdtemp(prefix="leak-eq-1051-")
    _anchor(d)
    echo = "`cc_is_subagent=true` is the leak signature, and it lives in the request body"
    # tour principal : en-tete SANS le drapeau, echo du CLAUDE.md a cote
    _req(d, 1, 40, "2026-11-09T06-00-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [
             {"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1.322.245; cc_entrypoint=claude-vscode; cc_workload=cron;"},
             {"type": "text", "text": echo}], "messages": []})
    _resp(d, 1, 1, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 40)
    # sous-agent : en-tete AVEC le drapeau, pas d'echo
    _req(d, 1, 41, "2026-11-09T06-10-00-000Z", "myia-po-2024", device="0b9b0d8c",
         body={"system": [
             {"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1.322.245; cc_is_subagent=true;"}],
             "messages": []})
    _resp(d, 1, 2, "2026-11-09T06-10-05-000Z", "claude-opus-5-5", 41)

    code, out = _run(d, "--since", "2026-11-09T00")
    assert code == 0, out
    po = _row(out, "myia-po-2024")
    assert po.split()[1:3] == ["2", "2"], po
    assert "sub=1/2" in po, f"leak-policy must count exactly one sub-agent: {po}"

    code, out = _run_full(d, "--since", "2026-11-09T00")
    assert code == 0, out
    assert _ws_sub(out) == "1", \
        f"full mode and leak-policy disagree on the same corpus (#1051):\n{out}"


def test_non_utf8_child_output_never_raises():
    # #1175 (file 23b item 3): pin the structural net, on ANY seat. The child
    # is FORCED to cp1252 — the po-2027 seat's real default, where the report's
    # '—' (0x97) and '·' (0xb7) made a strict utf-8 decode raise, stdout come
    # back None, and `p.stdout + p.stderr` die with TypeError instead of the
    # assertion message. A reader that always returns text keeps the ASCII
    # contract of every assertion intact (the decorative bytes are replaced).
    d = tempfile.mkdtemp(prefix="leak-cp1252-")
    _anchor(d)
    _req(d, 1, 7, "2026-11-09T06-00-00-000Z", "myia-ai-01")
    _resp(d, 1, 900, "2026-11-09T06-00-05-000Z", "claude-opus-5-5", 7)
    code, out = _run(d, "--since", "2026-11-09T00", _ioencoding="cp1252")
    assert isinstance(out, str) and out, \
        "reader must return text from a non-utf8 child, never crash on decode"
    assert "Leak-policy" in out, out
    code_full, out_full = _run_full(d, _ioencoding="cp1252")
    assert isinstance(out_full, str) and out_full, \
        "full-mode reader must return text from a non-utf8 child too"


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
        print(f"ok  {t.__name__}")
    print(f"{len(tests)} passed")
