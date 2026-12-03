#!/usr/bin/env python3
"""Self-executing pins for memory-index-census.py (#1316, queue item 4).

The instrument exists because a lane's own hand count of its memory index is
not a measurement. These pins cover the four places such a count lies:
  * characters vs bytes (a French index counts its accents once);
  * an ORPHAN is a file on disk that no index line links — including a fiche
    linked only by its frontmatter `name:` through a wikilink;
  * a DEAD link is reported, never dropped (the harness treats `[[name]]` with
    no file as "worth writing later", so that set is expected to be non-empty);
  * an `archive/` sub-folder is NOT scanned: retired fiches are not orphans,
    and counting them would make a thinning look like a regression.
Plus the two exit-code contracts: a missing folder and a missing MEMORY.md are
instrument failures (exit 2), never an empty census (exit 0).

Run: python scripts/tests/test_memory_index_census.py   (or under pytest)
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "..", "memory-index-census.py")

# #1186 -- the encoding contract: child bytes pinned to UTF-8 and a reader that
# always asks for UTF-8 text with errors="replace" (a reader with no encoding=
# decodes with the SEAT's locale; a strict reader dies in _readerthread, #1175).
_CHILD_ENV = {**os.environ, "PYTHONIOENCODING": "utf-8"}


def run_child(argv, timeout=None):
    # No **kwargs on purpose: the static guard in
    # test_subprocess_encoding_contract.py skips an unverifiable spread, so
    # this call must stay literal for the guard to see it.
    p = subprocess.run(argv, capture_output=True, text=True,
                       encoding="utf-8", errors="replace",
                       env=_CHILD_ENV, timeout=timeout)
    p.stdout, p.stderr = p.stdout or "", p.stderr or ""
    return p


spec = importlib.util.spec_from_file_location("memory_index_census", _SCRIPT)
mic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mic)

FAILS = []


def check(name, cond, detail=""):
    print("%s %s%s" % ("ok  " if cond else "FAIL", name, (" — " + detail) if detail else ""))
    if not cond:
        FAILS.append(name)


def fiche(root, name, fm_name=None, body="body\n"):
    text = body if fm_name is None else "---\nname: %s\n---\n\n%s" % (fm_name, body)
    with open(os.path.join(root, name), "w", encoding="utf-8", newline="") as fh:
        fh.write(text)


def build(root):
    """One index, five fiches, one archived fiche, one sub-folder fiche:
    - a.md      linked by Markdown
    - b.md      linked by wikilink [[b]]
    - c.md      ORPHAN on disk, but its frontmatter name `c-name` IS wikilinked
    - d.md      ORPHAN, never referenced
    - e.md      linked TWICE (Markdown + wikilink)
    - archive/old.md  retired: must not be counted at all
    - [[ghost]]  a dead wikilink, expected and reported
    - an external URL and a repo doc link: not fiches, never counted
    """
    index = (
        "# Lane memory\n"
        "\n"
        "- [A](a.md) — résumé accentué\n"
        "- [[b]] — wikilink\n"
        "- [[c-name]] — links the fiche by its frontmatter name, not its filename\n"
        "- [E](e.md) and also [[e]] — linked twice\n"
        "- [[ghost]] — no such file yet\n"
        "- [retired](archive/old.md) — archived, not scanned\n"
        "- [doc](docs/reference/ops-scripts.md) — not a memory fiche target here\n"
        "- [ext](https://example.com/x.md) — external, ignored\n"
        "- [anchor](#section) — pure anchor, ignored\n"
    )
    with open(os.path.join(root, "MEMORY.md"), "w", encoding="utf-8", newline="") as fh:
        fh.write(index)
    for n in ("a.md", "b.md", "e.md"):
        fiche(root, n, fm_name=n[:-3])
    fiche(root, "c.md", fm_name="c-name")
    fiche(root, "d.md")  # no frontmatter at all: still a file on disk
    os.mkdir(os.path.join(root, "archive"))
    fiche(root, os.path.join("archive", "old.md"), fm_name="old")
    return index


def test_chars_vs_bytes_and_counts():
    with tempfile.TemporaryDirectory() as tmp:
        index = build(tmp)
        res = mic.census(tmp)
        check("chars = len(text), bytes counted separately (accents count once)",
              res["index_chars"] == len(index)
              and res["index_bytes"] == len(index.encode("utf-8"))
              and res["index_bytes"] > res["index_chars"],
              "chars=%d bytes=%d" % (res["index_chars"], res["index_bytes"]))
        check("lines counted by splitlines",
              res["index_lines"] == len(index.splitlines()))
        check("disk fiches: 5 at top level, archive/ NOT scanned",
              res["fiches_on_disk"] == 5, "got %d" % res["fiches_on_disk"])
        check("orphans = files no link resolves to (c.md by name only, d.md never)",
              res["orphans"] == ["c.md", "d.md"], repr(res["orphans"]))
        check("linked-by-frontmatter-name is reported, not hidden",
              res["linked_by_frontmatter_name_only"] == ["c.md"],
              repr(res["linked_by_frontmatter_name_only"]))
        check("dead links carry the reference AS WRITTEN ([[c-name]] names a fiche "
              "the index never loads by filename; [[ghost]] has no file)",
              res["dead_links"] == ["c-name", "ghost"], repr(res["dead_links"]))
        check("external URL and pure anchor never become links",
              all("example.com" not in d and "section" not in d for d in res["dead_links"]),
              repr(res["dead_links"]))
        check("a fiche linked twice is reported once as duplicated",
              res["duplicate_links"] == {"e.md": 2}, repr(res["duplicate_links"]))
        check("links LEAVING the folder are listed apart, never counted dead "
              "(a move to archive/ must not read as a regression)",
              res["archived_refs"] == ["archive/old.md", "docs/reference/ops-scripts.md"],
              repr(res["archived_refs"]))
        check("no leaving-folder target pollutes the dead-link set",
              not ({"old.md", "ops-scripts.md"} & set(res["dead_links"])))


def test_basename_resolution():
    cases = {
        "a.md": "a.md",
        "a": "a.md",
        "./a.md": "a.md",
        "sub/dir/a.md#frag": "a.md",
        "a.md?x=1": "a.md",
        "<a.md>": "a.md",
    }
    for raw, want in cases.items():
        got = mic._basename(raw)
        check("basename %r -> %r" % (raw, want), got == want, "got %r" % got)
    for raw in ("https://example.com/a.md", "mailto:x@y.z", "#frag", ""):
        check("non-file target %r ignored" % raw, mic._basename(raw) is None)


def test_windows_case_link_is_not_an_orphan():
    with tempfile.TemporaryDirectory() as tmp:
        with open(os.path.join(tmp, "MEMORY.md"), "w", encoding="utf-8") as fh:
            fh.write("- [x](My-Fiche.md)\n")
        fiche(tmp, "my-fiche.md", fm_name="my-fiche")
        res = mic.census(tmp)
        check("case-insensitive match: the fiche is linked, not orphaned",
              res["orphans"] == [] and res["linked_fiches"] == 1,
              "orphans=%r" % res["orphans"])
        check("the case mismatch itself is surfaced",
              res["case_mismatch"] == ["my-fiche.md"], repr(res["case_mismatch"]))


def test_case_mismatch_survives_an_uppercase_disk_name():
    # Regression pin, from this lane's own index on 2026-12-03: the disk file
    # gh-api-f-vs-F-body-trap.md carries an upper-case F, the index writes it
    # lower-case. A rule that lowercases BOTH sides before comparing reports
    # the mismatch away — the census printed nothing for that file.
    with tempfile.TemporaryDirectory() as tmp:
        with open(os.path.join(tmp, "MEMORY.md"), "w", encoding="utf-8") as fh:
            fh.write("- [x](gh-api-f-vs-f-body-trap.md)\n")
        fiche(tmp, "gh-api-f-vs-F-body-trap.md")
        res = mic.census(tmp)
        check("upper-case letter ON DISK: linked, not orphaned, and still reported",
              res["orphans"] == [] and res["case_mismatch"] == ["gh-api-f-vs-F-body-trap.md"],
              "orphans=%r mismatch=%r" % (res["orphans"], res["case_mismatch"]))
        check("dead links keep the reference AS WRITTEN (no invented .md on a wikilink)",
              res["dead_links"] == [], repr(res["dead_links"]))


def test_frontmatter_name_read_stops_at_the_fence():
    with tempfile.TemporaryDirectory() as tmp:
        p = os.path.join(tmp, "f.md")
        with open(p, "w", encoding="utf-8", newline="") as fh:
            fh.write('---\nname: "quoted-name"\ndescription: x\n---\nname: BODY-MUST-NOT-WIN\n')
        check("frontmatter name is unquoted and read above the fence only",
              mic.frontmatter_name(p) == "quoted-name", repr(mic.frontmatter_name(p)))
        q = os.path.join(tmp, "g.md")
        with open(q, "w", encoding="utf-8") as fh:
            fh.write("no frontmatter\nname: nope\n")
        check("a file without frontmatter yields None, not a body match",
              mic.frontmatter_name(q) is None)


def test_empty_index_is_a_valid_census():
    with tempfile.TemporaryDirectory() as tmp:
        with open(os.path.join(tmp, "MEMORY.md"), "w", encoding="utf-8") as fh:
            fh.write("")
        fiche(tmp, "solo.md")
        res = mic.census(tmp)
        check("an empty index still censuses: 0 chars, 1 orphan, no error",
              res["index_chars"] == 0 and res["orphans"] == ["solo.md"])


def test_cli_json_and_exit_codes():
    with tempfile.TemporaryDirectory() as tmp:
        build(tmp)
        r = run_child([sys.executable, _SCRIPT, tmp, "--json", "--list-orphans"], timeout=120)
        check("cli --json: exit 0 even with orphans and dead links (facts, not failures)",
              r.returncode == 0, "rc=%d stderr=%s" % (r.returncode, r.stderr[:200]))
        try:
            payload = json.loads(r.stdout)
        except ValueError:
            payload = None
        check("cli --json: parseable payload with the four headline numbers",
              isinstance(payload, dict) and payload.get("fiches_on_disk") == 5
              and len(payload.get("orphans", [])) == 2
              and payload.get("index_chars", 0) > 0)
        r2 = run_child([sys.executable, _SCRIPT, tmp, "--target", "8000"], timeout=120)
        check("cli text: the target line says within/OVER without gating",
              r2.returncode == 0 and "target: 8000 chars ->" in r2.stdout,
              r2.stdout.splitlines()[2] if len(r2.stdout.splitlines()) > 2 else r2.stdout[:120])
        check("cli text: the not-scanned note is printed",
              "not scanned" in r2.stdout and "never read" in r2.stdout)
        r3 = run_child([sys.executable, _SCRIPT, tmp, "--list-orphans"], timeout=120)
        check("cli --list-orphans prints the file names",
              "orphan: d.md" in r3.stdout and "orphan: c.md" in r3.stdout)

        missing = os.path.join(tmp, "no-such-dir")
        r4 = run_child([sys.executable, _SCRIPT, missing], timeout=120)
        check("missing folder: exit 2, not an empty census",
              r4.returncode == 2 and "not a directory" in r4.stderr,
              "rc=%d" % r4.returncode)
        empty = os.path.join(tmp, "empty")
        os.mkdir(empty)
        r5 = run_child([sys.executable, _SCRIPT, empty], timeout=120)
        check("folder without MEMORY.md: exit 2, says an absent index is not empty",
              r5.returncode == 2 and "not an empty census" in r5.stderr,
              "rc=%d stderr=%s" % (r5.returncode, r5.stderr[:120]))


def test_child_encoding_contract():
    # #1186 -- the runtime half, on the carrier: U+00C1 is UTF-8 C3 81 and
    # cp1252 C1; 0x81 is undefined in cp1252, so a strict cp1252 reader raises
    # instead of mis-reading. See run_child().
    p = run_child([sys.executable, "-c", "print(chr(0xC1))"])
    check("child encoding: U+00C1 survives the reader",
          p.stdout.strip() == "Á", "stdout=%r" % p.stdout)


if __name__ == "__main__":
    for fn in [test_chars_vs_bytes_and_counts, test_basename_resolution,
               test_windows_case_link_is_not_an_orphan,
               test_case_mismatch_survives_an_uppercase_disk_name,
               test_frontmatter_name_read_stops_at_the_fence,
               test_empty_index_is_a_valid_census,
               test_cli_json_and_exit_codes,
               test_child_encoding_contract]:
        print("## %s" % fn.__name__)
        fn()
    print()
    if FAILS:
        print("FAILED: %d — %s" % (len(FAILS), ", ".join(FAILS)))
        sys.exit(1)
    print("all pins ok")
