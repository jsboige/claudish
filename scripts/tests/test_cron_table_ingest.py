#!/usr/bin/env python3
"""Regression tests for cron-table-ingest.py, on bodies shaped like the 15/12 DMs."""

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(os.environ.get(
    "CRON_TABLE_INGEST", pathlib.Path(__file__).resolve().parents[1] / "cron-table-ingest.py"))
SPEC = importlib.util.spec_from_file_location("cron_table_ingest", SCRIPT)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

RAW = ("CronList : c8ff6112 — 7,37 * * * * (recurring) [session-only], next run Dec 15 7:19pm: "
       "/adjoint-secretary. Fuseau : heure locale.")
HUMAN = ("CronList complet vérifié : 8dbaead2 — Every 5 hours at :41 (recurring) [session-only], "
         "next run Dec 15 9:11pm local : /executor. Expression 41 */5 * * * ; cadence voulue 5 h.")
REFORMATTED = ("CronList relu : c2339966 — Every 5 hours at :43 (recurring), session-only ; "
               "prochain tir 15/12 21:13 locale. Ancien job 7d736600 (2 h) supprimé.")
EMPTY = "CronList complet : « No scheduled jobs. » Cadence habituelle inchangée : 43 */5 * * *"
# Verbatim shapes sent by myia-ai-01:CoursIA-2 on 15/12 (18:25Z and 18:27Z).
DASHED = ("Sortie complete de CronList **apres** rearmement :\n```\n"
          "0f1bbefe — 7,37 * * * * — /coordinate-sibling — recurring — prochain tir Dec 15 7:38pm (18:38Z)\n"
          "```\nUn seul job, aucun doublon.")
LABELLED = ("Sortie complète de CronList (relevée à l'instant dans la session titulaire) :\n"
            "- id : 339bd8f8\n- expression : 7,37 * * * *\n- récurrent : oui (recurring, session-only)\n"
            "- prochain tir : Dec 15 7:28pm (heure locale)\n- début du prompt : /coordinate-sibling\n\n"
            "Cadence voulue pour cette lane : 30 min (CoursIA-2).")


def registry(**seats):
    return {"schema": "cron-declared/1", "updated_utc": "2026-12-15T00:00:00Z", "seats": dict(seats)}


def message(seat, body, ts="2026-12-15T18:16:44.606Z", msg_id="m1", subject=None):
    out = {"id": msg_id, "from": seat, "timestamp": ts, "body": body}
    if subject is not None:
        out["subject"] = subject
    return out


class ParseBodyTests(unittest.TestCase):
    def test_raw_expression_line(self):
        crons, notes = MOD.parse_body(RAW)
        self.assertEqual(notes, [])
        self.assertEqual(crons, [{"id": "c8ff6112", "expr": "7,37 * * * *", "recurring": True,
                                  "tz_offset_h": 1, "next_run_local": "Dec 15 7:19pm",
                                  "prompt_head": "/adjoint-secretary. Fuseau : heure locale."}])

    def test_human_schedule_is_converted_and_agrees_with_the_stated_expression(self):
        crons, notes = MOD.parse_body(HUMAN)
        self.assertEqual(notes, [])
        self.assertEqual((crons[0]["id"], crons[0]["expr"], crons[0]["next_run_local"]),
                         ("8dbaead2", "41 */5 * * *", "Dec 15 9:11pm"))
        self.assertTrue(crons[0]["prompt_head"].startswith("/executor."))

    def test_dashed_line_without_parentheses(self):
        crons, notes = MOD.parse_body(DASHED)
        self.assertEqual(notes, [])
        self.assertEqual(crons, [{"id": "0f1bbefe", "expr": "7,37 * * * *", "recurring": True,
                                  "tz_offset_h": 1, "next_run_local": "Dec 15 7:38pm",
                                  "prompt_head": "/coordinate-sibling"}])

    def test_dashed_line_keeps_a_hyphen_inside_the_expression(self):
        crons, _ = MOD.parse_body("a1b2c3d4 — 43 1-23/2 * * * — /coordinate-adjoint — recurring")
        self.assertEqual((crons[0]["expr"], crons[0]["next_run_local"]), ("43 1-23/2 * * *", None))

    def test_a_deleted_job_line_is_history_not_a_live_cron(self):
        # Verbatim lines of myia-po-2024:CoursIA-2, 15/12 18:30:06Z.
        body = ("Sortie complete de CronList apres correction :\n\n"
                "2fb30bc4 — 4,34 * * * * (recurring) [session-only], next run Dec 15 7:37pm: /continue\n\n"
                "Ancien job supprime : d92ed8aa — 4-59/10 * * * * (recurring) [session-only] "
                "(10 min -> 30 min, minute 4 conservee).\n"
                "Old job 7d736600 — 43 */2 * * * — /executor — recurring")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"]) for c in crons], [("2fb30bc4", "4,34 * * * *")])

    def test_labelled_list_with_one_job(self):
        crons, notes = MOD.parse_body(LABELLED)
        self.assertEqual(notes, [])
        self.assertEqual(crons, [{"id": "339bd8f8", "expr": "7,37 * * * *", "recurring": True,
                                  "tz_offset_h": 1, "next_run_local": "Dec 15 7:28pm",
                                  "prompt_head": "/coordinate-sibling"}])

    def test_labelled_list_recurrence_is_never_guessed(self):
        bare = LABELLED.replace("- récurrent : oui (recurring, session-only)\n", "")
        crons, notes = MOD.parse_body(bare)
        self.assertEqual((crons[0]["recurring"], notes), (None, ["339bd8f8 : récurrence non déclarée"]))
        once = LABELLED.replace("oui (recurring, session-only)", "non (one-shot)")
        self.assertIs(MOD.parse_body(once)[0][0]["recurring"], False)

    def test_labelled_list_with_two_ids_stays_unread(self):
        two = LABELLED.replace("- id : 339bd8f8\n", "- id : 339bd8f8\n- id : 0f1bbefe\n")
        self.assertEqual(MOD.parse_body(two), (None, []))

    def test_stated_expression_followed_by_a_comma(self):
        crons, notes = MOD.parse_body(REFORMATTED + " Expression 43 */5 * * *, un seul job.")
        self.assertEqual((crons[0]["expr"], notes), ("43 */5 * * *", []))

    def test_reformatted_line_without_next_run(self):
        crons, _ = MOD.parse_body(REFORMATTED)
        self.assertEqual([(c["id"], c["expr"], c["next_run_local"]) for c in crons],
                         [("c2339966", "43 */5 * * *", None)])

    def test_explicit_empty_list(self):
        self.assertEqual(MOD.parse_body(EMPTY), ([], []))

    def test_body_without_cronlist_is_unread_not_empty(self):
        crons, _ = MOD.parse_body("Cadence voulue 5 h, je relance plus tard.")
        self.assertIsNone(crons)

    def test_stated_expression_wins_over_a_contradicting_conversion(self):
        crons, notes = MOD.parse_body(HUMAN.replace("Expression 41 */5", "Expression 41 */4"))
        self.assertEqual(crons[0]["expr"], "41 */4 * * *")
        self.assertEqual(len(notes), 1)
        self.assertIn("41 */4 * * *", notes[0])

    def test_unknown_human_form_kept_as_text(self):
        crons, notes = MOD.parse_body("abcdef12 — Every weekday at 9:00am (recurring), next run Dec 16 9:00am: x")
        self.assertIsNone(crons[0]["expr"])
        self.assertEqual(crons[0]["schedule_text"], "Every weekday at 9:00am")
        self.assertEqual(len(notes), 1)

    def test_unknown_human_form_filled_by_a_stated_expression(self):
        crons, notes = MOD.parse_body("abcdef12 — Every weekday at 9:00am (recurring). Expression `0 9 * * 1-5`")
        self.assertEqual((crons[0]["expr"], notes), ("0 9 * * 1-5", []))
        self.assertEqual(crons[0]["schedule_text"], "Every weekday at 9:00am")

    def test_next_run_followed_by_a_parenthesis(self):
        # Shape of the ai-01:CoursIA DM of 15/12 18:21Z.
        crons, _ = MOD.parse_body("619fad9c — 13 1-23/4 * * * (recurring) [session-only], next run Dec 15 "
                                  "9:43pm (heure locale UTC+01:00, soit 20:43Z ; jitter du harnais) : « Lancer »")
        self.assertEqual((crons[0]["next_run_local"], crons[0]["prompt_head"]), ("Dec 15 9:43pm", "« Lancer »"))

    def test_one_shot_and_two_jobs(self):
        body = ("aaaa1111 — 7 */5 * * * (recurring) [session-only], next run Dec 15 8:37pm: cycle\n"
                "bbbb2222 — 30 21 15 12 * (one-shot) [session-only], next run Dec 15 9:30pm: rattrapage")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["recurring"]) for c in crons],
                         [("aaaa1111", True), ("bbbb2222", False)])

    def test_human_forms(self):
        self.assertEqual(MOD.human_to_expr("Every 12 hours at :17"), "17 */12 * * *")
        self.assertEqual(MOD.human_to_expr("Every hour at :07"), "7 * * * *")
        self.assertEqual(MOD.human_to_expr("Every 1 hours at :07"), "7 * * * *")
        self.assertEqual(MOD.human_to_expr("Every 30 minutes"), "*/30 * * * *")
        self.assertEqual(MOD.human_to_expr("every 30m"), "*/30 * * * *")
        self.assertIsNone(MOD.human_to_expr("Every day at 5:23am"))

    # Free-form lines: verbatim shapes of the 15/12 19:00Z DMs the first parser left unread.
    def test_free_line_french_dashes_and_a_deleted_predecessor(self):
        body = ("- `cb38184f` — `23 */10 * * *` — récurrent, session-only, expire automatiquement à 30 jours — "
                "prochain tir 15/12 20:53 heure locale (19:53Z) — prompt `/coordinate`.\n\n"
                "Seul job. L'ancien `7512d9f1` (`23 */12 * * *`, 12 h) a été supprimé par `CronDelete`.")
        crons, notes = MOD.parse_body(body)
        self.assertEqual(notes, [])
        self.assertEqual([(c["id"], c["expr"], c["recurring"], c["next_run_local"]) for c in crons],
                         [("cb38184f", "23 */10 * * *", True, "15/12 20:53 heure locale (19:53Z)")])

    def test_free_line_pipes_and_a_bare_expression(self):
        body = ("SORTIE CRONLIST — 1 job :\n- id: fa22ffc2 | expression: 47 0,6,12,18 * * * | récurrent "
                "(session-only, porteur = session qdrant-0a) | prochain tir : 16/12 01:17 locales (00:17Z) | "
                "début du prompt : « Invoque le skill qdrant-sweep »")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"], c["recurring"], c["prompt_head"]) for c in crons],
                         [("fa22ffc2", "47 0,6,12,18 * * *", True, "« Invoque le skill qdrant-sweep »")])

    def test_free_line_middle_dots(self):
        body = ("myia-po-2026:CoursIA-2 · cron `4ef714d1` · `7,37 * * * *` · session-only, récurrent · "
                "prochain tir : 15/12 20:12 locale (CronList). Prompt : `/continue`.")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"], c["recurring"]) for c in crons], [("4ef714d1", "7,37 * * * *", True)])

    def test_a_quoted_no_scheduled_jobs_of_another_session_does_not_empty_the_seat(self):
        body = ("- id `705efcca` · expression `7,37 * * * *` (heure locale, CET) · recurrent [session-only] · "
                "Next run Dec 15 8:14pm locale (19:14Z) · prompt : `/continue`\n\n"
                "La session predecesseure (0687780e) a confirme : « No scheduled jobs » dans sa session, "
                "cron 8ad6882c supprime a 12:49Z.")
        crons, notes = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"]) for c in crons], [("705efcca", "7,37 * * * *")])
        self.assertEqual(len(notes), 1)
        self.assertIn("705efcca lu sur une ligne libre", notes[0])

    def test_empty_session_naming_the_lane_cron_elsewhere_stays_unread(self):
        body = ("**Sortie complete de `CronList` de CETTE session** :\nCronList -> No scheduled jobs.\n\n"
                "le cron unique de la lane est `339bd8f8`, porte par l'AUTRE session de la meme lane "
                "(msg-20261215T185059-hzhemq).")
        crons, notes = MOD.parse_body(body)
        self.assertIsNone(crons)
        self.assertEqual(len(notes), 1)
        self.assertIn("339bd8f8", notes[0])

    def test_empty_list_naming_only_its_session_or_a_deleted_job_stays_empty(self):
        body = "CronList (session b877cfc0) : No scheduled jobs. Ancien job d92ed8aa supprimé."
        self.assertEqual(MOD.parse_body(body), ([], []))

    def test_a_free_line_saying_its_job_is_gone_after_the_id_is_history(self):
        # myia-po-2026:roo-extensions, 15/12 19:56Z: the replaced job, its deletion stated after the schedule.
        body = ("cd3e1153 — Every 5 hours at :41 (recurring) [session-only], next run Dec 16 1:11am: /executor\n\n"
                "Avant : `9679ea02` — Every 4 hours at :41 — `/executor` — supprimé à la fin du cycle en cours.")
        crons, notes = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"]) for c in crons], [("cd3e1153", "41 */5 * * *")])
        self.assertEqual(notes, ["9679ea02 écarté : la ligne libre le dit supprimé ou antérieur"])

    def test_a_free_line_opening_on_the_replaced_job_is_history(self):
        crons, notes = MOD.parse_body("- id `0a1b2c3d` · `7,37 * * * *` · récurrent\n"
                                      "Before: `9f8e7d6c` · `7 */2 * * *` · recurring")
        self.assertEqual([c["id"] for c in crons], ["0a1b2c3d"])
        self.assertEqual(notes, ["9f8e7d6c écarté : la ligne libre le dit supprimé ou antérieur"])

    def test_a_deletion_word_after_the_schedule_alone_makes_the_line_history(self):
        crons, notes = MOD.parse_body("- `0a1b2c3d` · `7,37 * * * *` · récurrent\n"
                                      "- `9f8e7d6c` · `7 */2 * * *` · recurring · supprimé par CronDelete à 19:54Z")
        self.assertEqual([c["id"] for c in crons], ["0a1b2c3d"])
        self.assertEqual(notes, ["9f8e7d6c écarté : la ligne libre le dit supprimé ou antérieur"])

    def test_a_cronlist_line_outranks_prose_naming_the_same_job_first(self):
        # myia-po-2026:CoursIA 15/12 20:08Z: the CronCreate prose comes before the CronList line it produced.
        body = ("Correction faite à la fin du cycle, dans la session titulaire :\n"
                "- CronDelete `c87f70c3` (`37 3-23/4 * * *`, 4 h) ;\n"
                "- CronCreate `603a4cdd` (`7,37 * * * *`, 30 min, minute 37 conservée ; prompt verbatim `/continue`) ;\n"
                "- CronList relu après création, sortie complète (un seul job) :\n"
                "\n"
                "603a4cdd — 7,37 * * * * (recurring) [session-only], next run Dec 15 9:13pm: /continue\n")
        crons, notes = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"], c["recurring"]) for c in crons],
                         [("603a4cdd", "7,37 * * * *", True)])
        self.assertEqual(crons[0]["prompt_head"], "/continue")
        self.assertEqual(notes, [])

    def test_prose_punctuation_after_an_expression_stays_out_of_it(self):
        # myia-po-2023:Argumentum 15/12 20:23Z: a comma closes the sentence's clause, not the day-of-week field.
        body = ("myia-po-2023:Argumentum : CronList de la session titulaire = caceaa14, seul job récurrent, "
                "53 */5 * * *, heure locale UTC+1 ; prochain tir 16/12 01:23 locale = 00:23Z.\n")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"], c["recurring"]) for c in crons],
                         [("caceaa14", "53 */5 * * *", True)])
        # A list or range inside a field is still one field.
        for expr in ("7,37 * * * *", "37 3-23/4 * * *", "7-59/10 * * * *"):
            crons, _ = MOD.parse_body(f"abcdef12 {expr} récurrent.\n")
            self.assertEqual(crons[0]["expr"], expr)

    def test_free_line_named_ids_and_an_interval(self):
        # myia-ai-01:hermes-agent is no Claude Code session: its ids are names, one schedule an interval.
        body = ("- `hermes-pr-review-ai01` (hermes-pr-review) — `5,35 * * * *` — cron récurrent — "
                "prochain tir 15/12 19:05Z — prompt : « Hermes pr-review »\n"
                "- `hermes-ping-intercom-ai01` (ping-intercom) — `every 30m` (interval 30 min) — récurrent — "
                "prochain tir 15/12 18:59Z\n"
                "- `hermes-notebook-audit` (99adb22edff5) — `20 */2 * * *` — récurrent\n"
                "- Éteints (one-shot 09/12, `enabled: false`) : `hermes-digestion-po2026-a` (`3fdfe7e84aa7`)")
        crons, _ = MOD.parse_body(body)
        self.assertEqual([(c["id"], c["expr"]) for c in crons],
                         [("hermes-pr-review-ai01", "5,35 * * * *"), ("hermes-ping-intercom-ai01", "*/30 * * * *"),
                          ("hermes-notebook-audit", "20 */2 * * *")])
        self.assertEqual(crons[1]["schedule_text"], "every 30m")

    def test_free_line_recurrence_is_never_guessed(self):
        crons, notes = MOD.parse_body("- `ab12cd34` · `7,37 * * * *` · session-only")
        self.assertEqual((crons[0]["recurring"], notes), (None, ["ab12cd34 : récurrence non déclarée"]))

    def test_a_prose_line_with_an_expression_but_no_job_id_is_not_a_job(self):
        self.assertIsNone(MOD.parse_body("Cadence voulue : `41 */5 * * *` (mandat du 15/12 18:03Z).")[0])

    def test_five_numbers_without_a_star_are_not_a_schedule(self):
        self.assertIsNone(MOD.parse_body("- `ab12cd34` relevé le 15 12 2026 19 05, rien d'autre.")[0])


class IngestTests(unittest.TestCase):
    def test_new_updated_stale_and_unread(self):
        reg = registry(**{"m:old": {"reported_utc": "2026-12-15T10:00:00Z", "source_msg": "x",
                                    "crons": [{"id": "11111111", "expr": "41 */4 * * *"}],
                                    "nominal": {"period_min": 300}, "gap": None, "notes": "kept"},
                          "m:fresh": {"reported_utc": "2026-12-15T19:00:00Z", "source_msg": "y",
                                      "crons": [], "nominal": None, "gap": None, "notes": None}})
        lines, unread, changed = MOD.ingest(reg, [
            message("m:old", HUMAN, msg_id="a"),
            message("m:fresh", RAW, msg_id="b"),
            message("m:new", EMPTY, msg_id="c"),
            message("m:bad", "rien de lisible", msg_id="d"),
            message("m:other", RAW, msg_id="e", subject="Re: autre chose"),
        ])
        self.assertTrue(changed)
        self.assertEqual(unread, 1)
        old = reg["seats"]["m:old"]
        self.assertEqual((old["source_msg"], old["reported_utc"], old["nominal"], old["notes"]),
                         ("a", "2026-12-15T18:16:44.606Z", {"period_min": 300}, "kept"))
        self.assertEqual([c["expr"] for c in old["crons"]], ["41 */5 * * *"])
        self.assertEqual(reg["seats"]["m:fresh"]["source_msg"], "y")
        self.assertEqual(reg["seats"]["m:new"]["crons"], [])
        self.assertNotIn("m:bad", reg["seats"])
        self.assertNotIn("m:other", reg["seats"])
        verdicts = [line.split()[0] for line in lines]
        self.assertEqual(sorted(verdicts), sorted(["MIS", "PÉRIMÉ", "NOUVEAU", "ILLISIBLE", "IGNORÉ"]))
        self.assertIn("(avant : 41 */4 * * *)", next(line for line in lines if " m:old " in line))

    def test_a_reply_on_the_relance_thread_is_filed(self):
        # 15/12: po-2028:CoursIA-2 answered the coordinator's relance with
        # "Re: cron-table … — relevé à confirmer"; the subject filter ignored it.
        reg = registry()
        lines, unread, changed = MOD.ingest(reg, [
            message("m:a", RAW, msg_id="re", subject="Re: cron-table m:a — relevé à confirmer"),
            message("m:b", RAW, msg_id="tr", subject="RE: TR: cron-table m:b"),
            message("m:c", RAW, msg_id="other", subject="Re: autre chose, cron-table plus loin")])
        self.assertTrue(changed)
        self.assertEqual(unread, 0)
        self.assertEqual(reg["seats"]["m:a"]["source_msg"], "re")
        self.assertEqual(reg["seats"]["m:b"]["source_msg"], "tr")
        self.assertNotIn("m:c", reg["seats"])
        self.assertTrue(any(line.startswith("IGNORÉ") and " other " in line for line in lines))

    def test_a_dm_declaring_itself_not_official_never_overwrites(self):
        # 15/12: a duplicate session of ai-01:CoursIA sent "No scheduled jobs" 15 s AFTER the
        # titular's official CronList; filing it would have erased the official cron.
        reg = registry()
        lines, unread, _ = MOD.ingest(reg, [
            message("m:a", RAW, ts="2026-12-15T18:21:58Z", msg_id="official"),
            message("m:a", EMPTY, ts="2026-12-15T18:22:13Z", msg_id="dup",
                    subject="cron-table m:a — correctif de la session doublon (pas la version officielle)"),
            message("m:b", "Session doublon, pas la version officielle : " + EMPTY, msg_id="dup2")])
        self.assertEqual((reg["seats"]["m:a"]["source_msg"], unread), ("official", 0))
        self.assertNotIn("m:b", reg["seats"])
        self.assertEqual(sum(line.startswith("IGNORÉ") for line in lines), 2)

    def test_two_messages_of_one_seat_keep_the_newest(self):
        reg = registry()
        MOD.ingest(reg, [message("m:a", RAW, ts="2026-12-15T18:30:00Z", msg_id="late"),
                         message("m:a", HUMAN, ts="2026-12-15T18:00:00Z", msg_id="early")])
        self.assertEqual(reg["seats"]["m:a"]["source_msg"], "late")

    def test_disjoint_ids_close_together_print_a_duplicate_warning(self):
        # 15/12, myia-ai-01:CoursIA-2: 0f1bbefe at 18:25:15Z then 339bd8f8 at 18:27:50Z, two sessions.
        reg = registry()
        lines, _, _ = MOD.ingest(reg, [message("m:a", DASHED, ts="2026-12-15T18:25:15Z", msg_id="one"),
                                       message("m:a", LABELLED, ts="2026-12-15T18:27:50Z", msg_id="two")])
        warn = [line for line in lines if line.startswith("DOUBLON?")]
        self.assertEqual(len(warn), 1)
        self.assertIn("0f1bbefe puis 339bd8f8 à 2 min", warn[0])
        self.assertEqual([c["id"] for c in reg["seats"]["m:a"]["crons"]], ["339bd8f8"])
        far = registry()
        lines, _, _ = MOD.ingest(far, [message("m:a", DASHED, ts="2026-12-15T17:55:00Z", msg_id="one"),
                                       message("m:a", LABELLED, ts="2026-12-15T18:27:50Z", msg_id="two")])
        self.assertFalse(any(line.startswith("DOUBLON?") for line in lines))
        same = registry()
        lines, _, _ = MOD.ingest(same, [message("m:a", LABELLED, ts="2026-12-15T18:25:15Z", msg_id="one"),
                                        message("m:a", LABELLED, ts="2026-12-15T18:27:50Z", msg_id="two")])
        self.assertFalse(any(line.startswith("DOUBLON?") for line in lines))


class CliTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True,
                              text=True, encoding="utf-8", errors="replace")

    def test_write_backup_and_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            reg_path = pathlib.Path(tmp) / "cron-declared.json"
            reg_path.write_text(json.dumps(registry()), encoding="utf-8")
            msgs = pathlib.Path(tmp) / "msgs.json"
            msgs.write_text(json.dumps([message("m:a", RAW)]), encoding="utf-8")
            dry = self.run_cli("--messages", str(msgs), "--registry", str(reg_path), "--dry-run")
            self.assertEqual(dry.returncode, 0, dry.stderr)
            self.assertEqual(json.loads(reg_path.read_text(encoding="utf-8"))["seats"], {})
            done = self.run_cli("--messages", str(msgs), "--registry", str(reg_path))
            self.assertEqual(done.returncode, 0, done.stderr)
            saved = json.loads(reg_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["seats"]["m:a"]["crons"][0]["expr"], "7,37 * * * *")
            self.assertNotEqual(saved["updated_utc"], "2026-12-15T00:00:00Z")
            backups = list(pathlib.Path(tmp).glob("cron-declared.json.bak-*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(json.loads(backups[0].read_text(encoding="utf-8"))["seats"], {})

    def test_unread_exits_one_and_bad_registry_exits_two(self):
        with tempfile.TemporaryDirectory() as tmp:
            reg_path = pathlib.Path(tmp) / "cron-declared.json"
            reg_path.write_text(json.dumps(registry()), encoding="utf-8")
            msgs = pathlib.Path(tmp) / "msgs.ndjson"
            msgs.write_text(json.dumps(message("m:a", "illisible")) + "\n", encoding="utf-8")
            self.assertEqual(self.run_cli("--messages", str(msgs), "--registry", str(reg_path)).returncode, 1)
            reg_path.write_text(json.dumps({"schema": "other"}), encoding="utf-8")
            self.assertEqual(self.run_cli("--messages", str(msgs), "--registry", str(reg_path)).returncode, 2)


if __name__ == "__main__":
    unittest.main()
