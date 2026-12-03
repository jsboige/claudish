#!/usr/bin/env python3
"""Census one lane's MEMORY.md against the fiche files it claims to index (#1316).

WHY THIS ORGAN. The 2026-11-30 user mandate thins the always-loaded memory of
every workspace. A lane cannot report "before 16 085 chars, after 7 900" from a
hand count: on po-2023:claudish (measured 2026-12-02 23:43Z) the index held 127
bullets while 80 fiches on disk were linked from nowhere. That number — the
orphan count — is the one a thinning session must not invent, and it is also
the one that says whether a move to memory/archive/ actually shrank the index
or merely renamed files. One instrument, the same answer for every lane.

WHAT IS READ. `MEMORY.md` in full (it is the always-loaded file, its character
count IS the measurement) and, for every other `*.md` directly in the folder,
its frontmatter `name:` field and — for the one-level hop, from the fiches the
index links only — its links. A linked fiche's body is therefore READ, because
its links are what makes the hop possible; it is never reported, never quoted,
and no content is ever printed. Fiche content can hold credentials, client IPs
and user words; an index census has no business with any of it.
Sub-folders (an `archive/` holding retired fiches) are NOT scanned: retired
files are not orphans, and counting them would make a thinning look like a
regression.

WHAT "ORPHAN" MEANS, now that the number has a consumer. A fiche that
`MEMORY.md` does not link by filename is not necessarily unreachable: the index
may link a SUB-INDEX (`index-*.md`), which links the fiche. The census therefore
follows ONE hop — it reads the links of the files `MEMORY.md` itself links, and
prints `reachable only via a sub-index: N`. A fiche linked by its frontmatter
`name:` through a `[[name]]` wikilink is reachable too, and is reported apart.
`orphans` — the headline, the one a thinning session archives from — is what
remains: linked by no filename, no frontmatter name, and no sub-index. Reported
as three classes rather than folded into one, because on ai-01 the difference was
104 of 107 (the three `index-*.md` linked the rest): a count that high is not an
orphan count, it is an index-shape measurement.

WHAT COUNTS AS A LINK. Two forms are in use on this fleet:
  * Markdown — `- [title](fiche.md)`, optionally `#anchor`;
  * wikilink — `[[fiche-name]]`, optionally `[[fiche-name|display]]`.
Both resolve to a file basename; `.md` is optional. A bare mention of a fiche
name in prose is NOT a link (an index line that only talks about a file does
not load it). A `[[name]]` matching no file is reported as a DEAD link, not
silently dropped: the harness treats it as "something worth writing later", so
it is expected to be non-empty — the census just makes the size of that set
visible instead of letting it grow unseen.

CHARACTERS, NOT BYTES. `len(text)` after decoding UTF-8, because the #1316
target (8 000) is a prompt-cost proxy, and a lane writing French counts its
accents once, not twice. Both numbers are printed so a byte-budget reader is
never misled. Lines are counted as `splitlines()` (no trailing-newline debate).

EXIT CODES. 0 = census produced (orphans and dead links are FACTS, not
failures — the lane's thinning session decides what to do with them);
2 = the instrument could not read what it was asked to read (missing folder,
missing MEMORY.md, undecodable index). Never a third state: a folder that does
not exist is not an empty census.
"""
import argparse
import json
import os
import re
import sys

# Markdown inline link: [title](target "optional title"). Reference-style and
# bare URLs are out of scope on purpose — no fleet index uses them for fiches.
MD_LINK = re.compile(r"\[[^\]]*\]\(\s*<?([^)<>\s]+)>?(?:\s+\"[^\"]*\")?\s*\)")
WIKI_LINK = re.compile(r"\[\[([^\[\]|]+)(?:\|[^\[\]]*)?\]\]")
FRONTMATTER_NAME = re.compile(r"^name\s*:\s*(.+?)\s*$")


def _basename(target):
    """A link target -> the fiche file basename it claims, or None if the
    target is not a file reference at all (absolute URL, mailto, pure anchor).
    A path inside a sub-folder (archive/x.md) resolves to its basename and is
    reported separately by the caller, since the census does not scan there."""
    t = target.strip()
    if t.startswith("<") and t.endswith(">"):
        t = t[1:-1].strip()
    if not t or t.startswith("#"):
        return None
    if "://" in t or t.startswith("mailto:"):
        return None
    t = t.split("#", 1)[0].split("?", 1)[0]
    if not t:
        return None
    t = t.replace("\\", "/").rstrip("/")
    base = t.rsplit("/", 1)[-1]
    if not base:
        return None
    if not base.lower().endswith(".md"):
        base += ".md"
    return base


def links_in_index(text):
    """Every fiche reference the index makes, as (basename, raw target)."""
    out = []
    for m in MD_LINK.finditer(text):
        b = _basename(m.group(1))
        if b:
            out.append((b, m.group(1)))
    for m in WIKI_LINK.finditer(text):
        b = _basename(m.group(1))
        if b:
            out.append((b, m.group(1)))
    return out


def frontmatter_name(path):
    """The `name:` of a fiche's frontmatter, or None. Reads the head of the
    file only, and stops at the closing `---`; a fiche without frontmatter is
    still a file on disk (it counts as an orphan if unlinked). Decoded
    `utf-8-sig`: PowerShell 5.1 writes a BOM on this fleet, and a BOM before
    `---` would otherwise hide every frontmatter of the folder."""
    try:
        with open(path, encoding="utf-8-sig", errors="strict") as fh:
            first = fh.readline()
            if not first.startswith("---"):
                return None
            for _ in range(60):  # a frontmatter block is a few lines, never 60
                line = fh.readline()
                if not line:
                    return None
                if line.startswith("---"):
                    return None
                m = FRONTMATTER_NAME.match(line)
                if m:
                    return m.group(1).strip().strip('"').strip("'")
    except (OSError, UnicodeError):
        return None
    return None


def links_of_file(path):
    """The fiche basenames ONE file links (Markdown + wikilinks). Used for the
    single sub-index hop; a fiche that cannot be decoded contributes nothing
    rather than failing the census — an unreadable sub-index is not a reason to
    report every fiche behind it as an orphan."""
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as fh:
            text = fh.read()
    except OSError:
        return set()
    return {b.lower() for b, _raw in links_in_index(text)}


def census(directory):
    """Pure measurement. Returns a dict; raises OSError/UnicodeError when the
    instrument cannot read (the CLI maps that to exit 2)."""
    index_path = os.path.join(directory, "MEMORY.md")
    with open(index_path, encoding="utf-8-sig", errors="strict") as fh:
        index_text = fh.read()
    disk = sorted(
        n for n in os.listdir(directory)
        if n.lower().endswith(".md") and n != "MEMORY.md"
        and os.path.isfile(os.path.join(directory, n))
    )
    refs = links_in_index(index_text)
    linked = {}
    for base, raw in refs:
        linked.setdefault(base.lower(), []).append(raw)
    disk_set = {n.lower(): n for n in disk}
    # A fiche MEMORY.md does not link by FILENAME may still be reachable three
    # ways: by its frontmatter name (a [[name]] wikilink), or through a sub-index
    # the file does link. `orphans` is what none of those reach -- the only
    # number a thinning session may archive from.
    not_linked = [n for n in disk if n.lower() not in linked]
    # Keep the raw target too: a dead wikilink must be reported AS WRITTEN
    # ([[ghost]] -> "ghost"), because the harness' [[name]] form links by NAME,
    # and appending ".md" to a name-only reference would invent a filename.
    dead_by_base = {}
    for base, raw in refs:
        if base.lower() not in disk_set:
            dead_by_base.setdefault(base, raw.strip())
    # A link that LEAVES the folder (archive/, docs/) is not a dead fiche and not
    # a live one either: the census does not scan outside, so it says so once,
    # per target, and keeps it out of the dead-link set.
    archived_refs = sorted(
        {raw for _, raw in refs if "/" in raw.replace("\\", "/")}
    )
    outside_set = {b for b, raw in refs if raw in archived_refs}
    dead = sorted(v for b, v in dead_by_base.items() if b not in outside_set)
    # A link whose target differs from the on-disk name ONLY by case still
    # resolves on Windows; report the mismatch instead of hiding it. Compared on
    # the raw target's own basename, never on its lowercased form: the fiche
    # gh-api-f-vs-F-body-trap.md carries an upper-case F on purpose, and
    # lowercasing both sides would report the mismatch away (measured on this
    # lane's own index, 2026-12-03).
    case_mismatch = sorted(
        {disk_set[b.lower()] for b, raw in refs
         if b.lower() in disk_set and b != disk_set[b.lower()]}
    )
    duplicates = sorted(
        {disk_set[b]: len(v) for b, v in linked.items() if b in disk_set and len(v) > 1}.items()
    )
    names = {}
    for n in disk:
        fm = frontmatter_name(os.path.join(directory, n))
        if fm:
            names[n] = fm
    # A frontmatter name that no wikilink could resolve is a fact worth one
    # line: the [[name]] form links by NAME, not by filename.
    name_only = sorted(
        n for n, fm in names.items()
        if n.lower() not in linked and fm.lower() + ".md" in linked
    )
    # ONE hop, and only over files MEMORY.md itself links: a sub-index linked by
    # the index, whose own links are read. Two levels deep would make "orphan"
    # unfalsifiable; none would make it 35x too high (ai-01, 2026-12-03).
    indirect = set()
    for base in linked:
        if base in disk_set:
            indirect |= links_of_file(os.path.join(directory, disk_set[base]))
    name_only_set = set(name_only)
    subindex_reachable = sorted(
        n for n in not_linked if n not in name_only_set and n.lower() in indirect
    )
    sub_set = set(subindex_reachable)
    orphans = [
        n for n in not_linked if n not in name_only_set and n not in sub_set
    ]
    return {
        "directory": os.path.abspath(directory),
        "index_chars": len(index_text),
        "index_bytes": len(index_text.encode("utf-8")),
        "index_lines": len(index_text.splitlines()),
        "fiches_on_disk": len(disk),
        "linked_fiches": len([b for b in linked if b in disk_set]),
        "index_links": len(refs),
        "not_linked_by_filename": not_linked,
        "orphans": orphans,
        "orphans_subindex_reachable": subindex_reachable,
        "dead_links": dead,
        "duplicate_links": dict(duplicates),
        "case_mismatch": case_mismatch,
        "archived_refs": archived_refs,
        "linked_by_frontmatter_name_only": name_only,
    }


def render(res, target=None, list_orphans=False):
    L = []
    L.append("memory-index-census: %s" % res["directory"])
    L.append("MEMORY.md: %d chars | %d bytes | %d lines"
             % (res["index_chars"], res["index_bytes"], res["index_lines"]))
    if target:
        L.append("target: %d chars -> %s (%+d)"
                 % (target, "OVER" if res["index_chars"] > target else "within",
                    res["index_chars"] - target))
    L.append("fiches on disk: %d | linked by filename: %d | not linked by filename: %d"
             % (res["fiches_on_disk"], res["linked_fiches"],
                len(res["not_linked_by_filename"])))
    L.append("  of which linked by frontmatter name: %d"
             % len(res["linked_by_frontmatter_name_only"]))
    L.append("  reachable only via a sub-index: %d  (a file MEMORY.md links links it; one hop)"
             % len(res["orphans_subindex_reachable"]))
    L.append("  linked from nowhere: %d" % len(res["orphans"]))
    L.append("index links: %d | dead links: %d | duplicated links: %d"
             % (res["index_links"], len(res["dead_links"]), len(res["duplicate_links"])))
    for label, key in (("dead link", "dead_links"),
                       ("link leaving the folder (not scanned, not counted dead)", "archived_refs"),
                       ("case mismatch", "case_mismatch"),
                       ("linked by frontmatter name only", "linked_by_frontmatter_name_only")):
        for v in res[key]:
            L.append("  %s: %s" % (label, v))
    for k, n in sorted(res["duplicate_links"].items()):
        L.append("  linked %d times: %s" % (n, k))
    if list_orphans:
        for n in res["orphans"]:
            L.append("  orphan: %s" % n)
    L.append("note: sub-folders (archive/) are not scanned; one sub-index hop; "
             "a linked fiche's body is read for its links and never printed.")
    return "\n".join(L)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("directory", help="the lane's memory/ folder (holds MEMORY.md)")
    ap.add_argument("--json", action="store_true", help="print the census as JSON")
    ap.add_argument("--target", type=int, default=0,
                    help="#1316 index target in chars (informational, never a gate)")
    ap.add_argument("--list-orphans", action="store_true",
                    help="also print every orphan file name")
    args = ap.parse_args(argv)
    if not os.path.isdir(args.directory):
        print("not a directory: %s" % args.directory, file=sys.stderr)
        return 2
    try:
        res = census(args.directory)
    except FileNotFoundError:
        print("no MEMORY.md under %s — an absent index is not an empty census"
              % args.directory, file=sys.stderr)
        return 2
    except (OSError, UnicodeError) as e:
        print("cannot read the index: %s" % e, file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        print(render(res, target=args.target, list_orphans=args.list_orphans))
    return 0


if __name__ == "__main__":
    sys.exit(main())
