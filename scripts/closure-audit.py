#!/usr/bin/env python3
r"""Closure audit: the open issues that a merged pull request said it closed.

GitHub closes an issue when a pull request merged into the default branch
names it with a closing keyword, in plain text. When the keyword is not
parsed the fix goes live and the issue stays open, with nothing to say so.
Three times it took an accident to find:

  - 12/09, #65 / #79 / #80: a descriptive mention, no keyword (CLAUDE.md,
    "Build, Release, Versioning").
  - 07/12, #1509: the keyword sat between backticks in the body of #1529.
  - 14/12, #1321: same shape in the body of #1713, found by a hand sweep on
    17/12. GitHub's records say it plainly: `closingIssuesReferences` 0, and
    no `closed` event on the issue until it was closed by hand.

Each time the sweep was somebody's memory. This makes it a command.

    python scripts/closure-audit.py                     # the last 30 days
    python scripts/closure-audit.py --since 2026-12-01  # merges of a window
    python scripts/closure-audit.py --json              # the same rows, as JSON

It reads the merged pull requests and the open issues. For each open issue
that a merged PR names with a closing keyword it then reads two records of
GitHub itself, and the verdict comes from those, never from the body:

  the pull request's base   only a merge into the default branch closes
  closingIssuesReferences   what GitHub parsed in the PR body
  the issue's timeline      was it ever closed (every page is read)

  ORPHAN       merged into the default branch, never closed, nothing parsed.
               The body is read again, only to say where the keyword sits:
               a code span, a code block, or plain text (then read the body:
               the form, a list, another repository).
  REOPENED     closed at or after the last merge that names it toward the
               default branch, then opened again: that merge kept its promise.
               Usually on purpose: read the issue before touching it. A
               closure from BEFORE that merge proves nothing about it: the
               merge is judged on its own records, and the earlier closure is
               only named on the line.
  PARSED-OPEN  parsed toward the default branch, never closed. The base
               branch is printed.
  MERGED-ELSEWHERE  merged into a branch that is not the default branch: a
               keyword closes nothing there. GitHub parses a keyword only
               toward the default branch, so `closingIssuesReferences` is
               empty on such a pull request, whatever its body says.

Two closing-keyword forms are read, the two GitHub reads: `#N`, and the issue
URL `https://github.com/<owner>/<repo>/issues/N`. A keyword before another
repository's issue URL is not read: that issue is not this one. `owner/repo#N`
is never read (a cross-repository reference).

Not judged, and said so on every run: an open issue a merged PR cites
without a closing keyword. That is the 12/09 shape, and it is also how a
tracker cites its grains; a number cannot tell them apart.

The script closes nothing and comments on nothing.

Exit codes: 0 = measured, no ORPHAN; 1 = at least one ORPHAN; 2 = not
measured (gh failed, an answer is not what was asked for, or a listing came
back empty).

`gh` must be authenticated for the repository: the caller sets `GH_TOKEN`.
"""

import argparse
import datetime
import json
import re
import subprocess
import sys
from collections import Counter, namedtuple

# GitHub's closing keywords, then the issue number or its URL. `Refs #N`,
# `See #N` and a bare `#N` are references: they never close. The URL form is
# the one GitHub parses for `Closes https://github.com/<owner>/<repo>/issues/N`.
KEYWORD = re.compile(
    r"\b(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s*:?\s*"
    r"(?:https?://(?:www\.)?github\.com/(?P<slug>[\w.-]+/[\w.-]+)/issues/(?P<url>\d+)"
    r"|#(?P<num>\d+))",
    re.IGNORECASE,
)
# A citation, for the blind-spot count. `owner/repo#N` is another repository's.
CITED = re.compile(r"(?<![\w/])#(\d+)")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
BACKTICKS = re.compile(r"`+")
SINCE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
REPO = re.compile(r"^[\w.-]+/[\w.-]+$")

WINDOW_DAYS = 30
# `gh issue list --limit`: at this count the listing may be cut and says so.
ISSUES_LIMIT = 1000

Mention = namedtuple("Mention", "issue keyword where line")

ORPHAN = "ORPHAN"
REOPENED = "REOPENED"
PARSED_OPEN = "PARSED-OPEN"
ELSEWHERE = "MERGED-ELSEWHERE"


class NotMeasured(Exception):
    """The instrument did not measure: gh failed, an answer was not what was
    asked for, or a listing came back empty."""


def mask_inline(line):
    """One line with its code spans replaced by spaces.

    A run of backticks opens a span that the next run of the same length
    closes. A run with no twin is a literal backtick: it masks nothing.
    """
    runs = list(BACKTICKS.finditer(line))
    chars = list(line)
    i = 0
    while i + 1 < len(runs):
        opener = runs[i]
        closer = next(
            (run for run in runs[i + 1:] if len(run.group(0)) == len(opener.group(0))),
            None,
        )
        if closer is None:
            i += 1
            continue
        for k in range(opener.start(), closer.end()):
            chars[k] = " "
        i = runs.index(closer) + 1
    return "".join(chars)


def mask_code(body, spans=True):
    """`body` with its fenced blocks (and, under `spans`, its code spans)
    replaced by spaces. Line ends are kept: a position in the mask is the
    same position in the body.
    """
    out = []
    fence = None
    for line in body.split("\n"):
        mark = FENCE.match(line)
        if fence is None and mark:
            fence = mark.group(1)[0]
            out.append(" " * len(line))
            continue
        if fence is not None:
            # Only the character that opened the fence closes it.
            if mark and mark.group(1)[0] == fence:
                fence = None
            out.append(" " * len(line))
            continue
        out.append(mask_inline(line) if spans else line)
    return "\n".join(out)


def closing_mentions(body, repo=None):
    """Every closing keyword and issue number in `body`, and where it sits.

    Two forms are read: `#N`, and the issue URL GitHub also parses
    (`Closes https://github.com/<owner>/<repo>/issues/N`). With `repo` given,
    a URL that points at another repository is skipped: that issue is not
    this one, and GitHub closes nothing here.
    """
    text = body or ""
    blocks = mask_code(text, spans=False)
    codes = mask_code(text)
    found = []
    for match in KEYWORD.finditer(text):
        slug = match.group("slug")
        if slug and repo and slug.lower() != repo.lower():
            continue
        start = match.start()
        if blocks[start] == " ":
            where = "code-block"
        elif codes[start] == " ":
            where = "code-span"
        else:
            where = "text"
        found.append(
            Mention(
                int(match.group("url") or match.group("num")),
                match.group(1).lower(),
                where,
                text.count("\n", 0, start) + 1,
            )
        )
    return found


def parse_instant(text):
    """An aware UTC instant from a timestamp gh prints (`...Z`), or None.

    None for anything that is not a readable timestamp: an absent or garbled
    instant proves nothing about the order of two events.
    """
    if not isinstance(text, str) or not text:
        return None
    try:
        value = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=datetime.timezone.utc)
    return value


def audit(pull_requests, issues, parsed_numbers, timeline, default_branch="main", repo=None):
    """One row per open issue that a merged PR names with a closing keyword,
    and the open issues these PRs cite without one.

    `parsed_numbers(pr)` returns the issue numbers GitHub parsed in that
    PR's body; `timeline(issue)` returns that issue's timeline events. Both
    are read for a candidate only, and the verdict is theirs. A merge into a
    branch other than `default_branch` closes nothing, whatever the body
    says; GitHub parses no closing keyword toward it, so the PR's base is
    read as well.

    REOPENED means a merge that names the issue toward `default_branch` kept
    its promise and someone opened the issue again: a `closed` event at or
    after the mergedAt of the LAST merge that names it that way. When every
    `closed` event predates that merge, the closure speaks for an earlier
    merge, not for this one: the row is judged on the last merge's own
    records (PARSED-OPEN / MERGED-ELSEWHERE / ORPHAN) and the earlier
    closure is only named in `why`.
    """
    open_numbers = {issue["number"] for issue in issues}
    rows = {}
    cited_without_keyword = set()
    for pr in pull_requests:
        body = pr.get("body") or ""
        mentions = closing_mentions(body, repo=repo)
        named = {mention.issue for mention in mentions}
        for mention in mentions:
            if mention.issue not in open_numbers:
                continue
            row = rows.setdefault(mention.issue, {"issue": mention.issue, "prs": []})
            row["prs"].append(
                {
                    "pr": pr["number"],
                    "mergedAt": pr.get("mergedAt"),
                    "base": pr.get("baseRefName") or "",
                    "keyword": mention.keyword,
                    "where": mention.where,
                    "line": mention.line,
                }
            )
        for cited in CITED.finditer(body):
            number = int(cited.group(1))
            if number in open_numbers and number not in named:
                cited_without_keyword.add(number)

    for number in sorted(rows):
        row = rows[number]
        events = timeline(number)
        closed = [event for event in events if event.get("event") == "closed"]
        places = sorted({pr["where"] for pr in row["prs"]})
        row["places"] = places
        # Review of #1793 (18/12): a REOPENED verdict says a merge that named
        # the issue kept its promise and someone opened it again. Only a
        # closed event at or after the LAST merge that names it toward the
        # default branch supports that claim. An issue closed on 01/12 and
        # reopened on purpose on 03/12, then named by a merge on 15/12 that
        # GitHub never parsed, is an ORPHAN -- REOPENED would hide it.
        named_to_default = [
            (parse_instant(pr["mergedAt"]), pr["mergedAt"])
            for pr in row["prs"]
            if pr["base"] == default_branch
        ]
        named_to_default = [pair for pair in named_to_default if pair[0] is not None]
        last_named = max(named_to_default) if named_to_default else None
        reopened_after = None
        if last_named is not None:
            for event in closed:
                stamp = parse_instant(event.get("created_at"))
                if stamp is not None and stamp >= last_named[0]:
                    reopened_after = event.get("created_at")
        if reopened_after:
            row["verdict"] = REOPENED
            row["why"] = "closed %s, open again" % reopened_after
        else:
            # A closure that predates the last naming merge cannot speak for
            # it: only the merges that came after the last closure (all of
            # them when there is no closure) are judged on their parsed
            # references.
            counted = row["prs"]
            closed_instants = [
                parse_instant(event.get("created_at"))
                for event in closed
            ]
            closed_instants = [instant for instant in closed_instants if instant is not None]
            if closed_instants:
                last_closed = max(closed_instants)
                counted = [
                    pr
                    for pr in row["prs"]
                    if (parse_instant(pr["mergedAt"]) or last_closed) >= last_closed
                ]
            parsed = set()
            for pr in counted:
                parsed.update(parsed_numbers(pr["pr"]))
            if number in parsed:
                row["verdict"] = PARSED_OPEN
                row["why"] = "keyword parsed, never closed; base %s" % ", ".join(
                    sorted({pr["base"] or "?" for pr in row["prs"]})
                )
            elif not any(pr["base"] == default_branch for pr in row["prs"]):
                row["verdict"] = ELSEWHERE
                row["why"] = (
                    "merged into %s, not the default branch (%s): a keyword closes nothing there"
                    % (", ".join(sorted({pr["base"] or "?" for pr in row["prs"]})), default_branch)
                )
            else:
                row["verdict"] = ORPHAN
                if places == ["code-span"]:
                    row["why"] = "no keyword parsed: it sits in a code span"
                elif places == ["code-block"]:
                    row["why"] = "no keyword parsed: it sits in a code block"
                elif places == ["text"]:
                    row["why"] = "no keyword parsed, and it sits in plain text: read the PR body"
                else:
                    row["why"] = "no keyword parsed: keyword in %s" % ", ".join(places)
            if closed:
                earlier = closed[-1].get("created_at") or "?"
                if last_named is not None:
                    row["why"] += (
                        "; closed earlier (%s), before the last merge that names it (%s)"
                        % (earlier, last_named[1])
                    )
                else:
                    row["why"] += (
                        "; closed earlier (%s), no merge into %s names it"
                        % (earlier, default_branch)
                    )
    return [rows[number] for number in sorted(rows)], sorted(cited_without_keyword)


def one_line(text):
    return " ".join((text or "").split())[:300]


def run_gh(args):
    """The stdout of `gh args`, as text. Any failure is NotMeasured."""
    try:
        proc = subprocess.run(
            ["gh", *args],
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise NotMeasured("gh %s: %s" % (args[0], exc))
    if proc.returncode != 0:
        raise NotMeasured(
            "gh %s exited %d: %s" % (args[0], proc.returncode, one_line(proc.stderr))
        )
    return proc.stdout or ""


def json_documents(text):
    """Every JSON document in `text`, in order.

    `gh api --paginate` prints one page per line. A close event can sit on a
    later page of a busy issue, so every page is read.
    """
    documents = []
    decoder = json.JSONDecoder()
    i, size = 0, len(text)
    while True:
        while i < size and text[i] in " \r\n\t":
            i += 1
        if i >= size:
            return documents
        try:
            document, i = decoder.raw_decode(text, i)
        except ValueError as exc:
            raise NotMeasured("an answer is not JSON (%s)" % exc)
        documents.append(document)


def read_listing(gh, args):
    """The one JSON list a listing call answers."""
    documents = json_documents(gh(args))
    if len(documents) != 1 or not isinstance(documents[0], list):
        raise NotMeasured("%s listing: not one JSON list" % args[0])
    return documents[0]


def read_default_branch(gh, repo):
    """The repository's default branch: the only branch a keyword closes toward."""
    documents = json_documents(gh(["api", "repos/%s" % repo]))
    try:
        name = documents[0]["default_branch"]
    except (IndexError, KeyError, TypeError) as exc:
        raise NotMeasured("default branch of %s: unexpected answer (%s)" % (repo, exc))
    if not isinstance(name, str) or not name:
        raise NotMeasured("default branch of %s: unexpected answer" % repo)
    return name


def make_parsed_numbers(gh, repo):
    """`parsed_numbers(pr)`: the issues GitHub parsed in that PR's body."""
    owner, name = repo.split("/", 1)
    cache = {}

    def read(pr_number):
        if pr_number not in cache:
            query = (
                "query($owner:String!,$name:String!,$number:Int!)"
                "{repository(owner:$owner,name:$name){pullRequest(number:$number)"
                "{closingIssuesReferences(first:100){nodes{number state}}}}}"
            )
            documents = json_documents(
                gh(
                    [
                        "api",
                        "graphql",
                        "-f",
                        "query=" + query,
                        "-F",
                        "owner=" + owner,
                        "-F",
                        "name=" + name,
                        "-F",
                        "number=%d" % pr_number,
                    ]
                )
            )
            try:
                nodes = documents[0]["data"]["repository"]["pullRequest"][
                    "closingIssuesReferences"
                ]["nodes"]
                numbers = {int(node["number"]) for node in nodes}
            except (IndexError, KeyError, TypeError, ValueError) as exc:
                raise NotMeasured(
                    "closingIssuesReferences of PR %d: unexpected answer (%s)"
                    % (pr_number, exc)
                )
            cache[pr_number] = numbers
        return cache[pr_number]

    return read


def make_timeline(gh, repo):
    """`timeline(issue)`: the events of that issue, every page."""
    cache = {}

    def read(issue_number):
        if issue_number not in cache:
            pages = json_documents(
                gh(["api", "repos/%s/issues/%d/timeline" % (repo, issue_number), "--paginate"])
            )
            if not pages or not all(isinstance(page, list) for page in pages):
                raise NotMeasured("timeline of issue %d: unexpected answer" % issue_number)
            cache[issue_number] = [
                {"event": event.get("event"), "created_at": event.get("created_at")}
                for page in pages
                for event in page
                if isinstance(event, dict)
            ]
        return cache[issue_number]

    return read


def ascii_safe(text):
    """The console may be cp1252: a byte it cannot map must not stop the run."""
    return str(text).encode("ascii", "replace").decode("ascii")


def render(out, repo, since, pull_requests, issues, rows, blind, limit_reached=False, limit=0,
           issues_limit_reached=False, issues_limit=0):
    def say(text):
        out.write(ascii_safe(text) + "\n")

    say(
        "closure audit %s: %d merged pull request(s) since %s, %d open issue(s)"
        % (repo, len(pull_requests), since, len(issues))
    )
    if limit_reached:
        # The window may hold more merges than were read: say it, the count
        # alone reads as the whole window.
        say("  limit reached: the window may hold more merges than the %d read (--limit)" % limit)
    if issues_limit_reached:
        # Same for the open issues: an issue past the cut would never be named.
        say("  limit reached: the repository may hold more open issues than the %d read" % issues_limit)
    for row in rows:
        prs = "; ".join(
            "#%d merged %s base %s" % (pr["pr"], pr["mergedAt"], pr["base"] or "?")
            for pr in row["prs"]
        )
        say("  #%-5d %-11s %s -- %s" % (row["issue"], row["verdict"], prs, row["why"]))
    if not rows:
        say("  no open issue is named with a closing keyword by these merges")
    if blind:
        say(
            "  not judged: %d open issue(s) cited without a closing keyword: %s"
            % (len(blind), ", ".join("#%d" % n for n in blind))
        )
    counts = Counter(row["verdict"] for row in rows)
    say(
        "verdict: %d ORPHAN, %d REOPENED, %d PARSED-OPEN, %d MERGED-ELSEWHERE"
        % (counts[ORPHAN], counts[REOPENED], counts[PARSED_OPEN], counts[ELSEWHERE])
    )


def main(argv=None, gh=run_gh, out=None, err=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    out = out if out is not None else sys.stdout
    err = err if err is not None else sys.stderr
    parser = argparse.ArgumentParser(
        description="Name the open issues that a merged pull request said it closed."
    )
    parser.add_argument("--repo", default="jsboige/claudish")
    parser.add_argument(
        "--since",
        help="YYYY-MM-DD: merges of that day and after (default: %d days back)"
        % WINDOW_DAYS,
    )
    parser.add_argument("--limit", type=int, default=300, help="merges read at most")
    parser.add_argument("--json", action="store_true", help="print the rows as JSON")
    args = parser.parse_args(argv)
    if not REPO.match(args.repo):
        parser.error("--repo must be owner/name")
    if args.since is not None and not SINCE.match(args.since):
        parser.error("--since must be YYYY-MM-DD")
    if args.limit < 1:
        parser.error("--limit must be at least 1")
    since = args.since or (
        datetime.datetime.now(datetime.timezone.utc).date() - datetime.timedelta(days=WINDOW_DAYS)
    ).isoformat()

    try:
        pull_requests = read_listing(
            gh,
            [
                "pr",
                "list",
                "--repo",
                args.repo,
                "--state",
                "merged",
                "--limit",
                str(args.limit),
                "--search",
                "merged:>=" + since,
                "--json",
                "number,mergedAt,baseRefName,body",
            ],
        )
        issues = read_listing(
            gh,
            [
                "issue",
                "list",
                "--repo",
                args.repo,
                "--state",
                "open",
                "--limit",
                str(ISSUES_LIMIT),
                "--json",
                "number,title,createdAt",
            ],
        )
        # An empty listing is not a green run: it is how an instrument dies
        # quietly (a search that matches nothing, a repository name that
        # resolves elsewhere).
        if not pull_requests:
            raise NotMeasured("no merged pull request read since %s" % since)
        if not issues:
            raise NotMeasured("no open issue read under %s" % args.repo)
        default_branch = read_default_branch(gh, args.repo)
        rows, blind = audit(
            pull_requests,
            issues,
            make_parsed_numbers(gh, args.repo),
            make_timeline(gh, args.repo),
            default_branch=default_branch,
            repo=args.repo,
        )
    except NotMeasured as exc:
        err.write("NOT MEASURED: %s\n" % ascii_safe(exc))
        return 2

    limit_reached = len(pull_requests) >= args.limit
    issues_limit_reached = len(issues) >= ISSUES_LIMIT
    if args.json:
        out.write(
            json.dumps(
                {
                    "repo": args.repo,
                    "since": since,
                    "mergedPullRequests": len(pull_requests),
                    "openIssues": len(issues),
                    "defaultBranch": default_branch,
                    "limitReached": limit_reached,
                    "issuesLimitReached": issues_limit_reached,
                    "rows": rows,
                    "citedWithoutKeyword": blind,
                },
                indent=2,
            )
            + "\n"
        )
    else:
        render(
            out,
            args.repo,
            since,
            pull_requests,
            issues,
            rows,
            blind,
            limit_reached=limit_reached,
            limit=args.limit,
            issues_limit_reached=issues_limit_reached,
            issues_limit=ISSUES_LIMIT,
        )
    return 1 if any(row["verdict"] == ORPHAN for row in rows) else 0


if __name__ == "__main__":
    sys.exit(main())
