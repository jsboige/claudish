#!/usr/bin/env python3
"""lane-verdict.py -- one verdict per lane, composing the cron roster, the
usage ledger and the PRs of the window (#362).

THE QUESTION THIS FILE SERVES
-----------------------------
#362 asked for an organ that names the lanes that draw credits without
producing, or that run a cron with nobody behind it. Its briques exist
separately (`lane-cron-roster.py`, `cron-fire-probe.py`, `lane-board.py`) and
were never COMPOSED into a verdict per lane. This reader composes them; it
adds no store, no daemon, no actuator and no paid call.

WHAT A LANE IS
--------------
The unit is `machine:workspace` -- the lane a cron is armed for and that posts
its `[DONE]`. It is resolved the way `lane-board.py` resolves a seat
(`seat_for`): the line's own `workspace`, else the session map
`~/.claudish/lane-board/session-map.json`. One definition of a seat; this file
adds no fold of its own.

THE VERDICTS (checked in this order)
------------------------------------
  doublon                 two cron sessions of the lane fired within `--gap`
                          minutes of each other in the window -- to be read
                          against the cron registry before saying split-brain;
  produit                 >= 1 PR created or merged in the window, attributed
                          to the lane;
  consomme sans produire  above the threshold, 0 attributed PR, and NO
                          unattributed PR in the lane's repo;
  arrete                  0 ledger line and 0 cron fire in the window, on a
                          machine where few lines are unreadable;
  sous le seuil           everything else (activity, no PR, below threshold);
  non concluant           the evidence stops short of a verdict:
                            - above the threshold, but the lane's repo has
                              unattributed PRs (they may be the lane's), or the
                              repo is unknown, or the PRs could not be read;
                            - `arrete`, but more than `--seuil-sans-workspace`
                              per cent of the machine's lines carry no
                              workspace: a lane one cannot see is not a lane
                              that stopped;
  non attribue            the lines themselves carry no workspace: a bucket
                          with its numbers, never a lane.

THE THRESHOLD IS A RATE
-----------------------
`--seuil-out` defaults to 1 000 000 `out` tokens per 24 h, scaled to the
window (48 h -> 2 000 000). An explicit value is taken per window, as given.

THE INPUTS (all read-only)
--------------------------
  * the hub usage ledger (`usage-YYYY-MM-DD.ndjson`), one line per finished
    upstream attempt: `machine`, `workspace`, `session8`, `workload`,
    `model_served`, `out`, `in`, `cache_*`, `final`, `ts_req`/`ts`;
  * the session map (`<home>/lane-board/session-map.json`, written by
    `lane-board.py`: `{"machine:session8": {"workspace": ...}}`);
  * the cron declarations (`<home>/cron-declared.json`, registry
    `cron-declared/1`) -- they name lanes expected to fire;
  * the PRs of the window: one GraphQL search per repo and criterion, or a
    JSON file (`--prs`) with search-shaped items (tests, offline runs) that may
    carry `merge_commit_message` / `head_commit_message`. Attribution, never
    guessed, first source that names a lane: the `Lane:` trailer of the merge
    commit, else of the head commit, else the body (the first `Grain:` line
    carrying `lane machine:workspace`, the CoursIA rule, and any `Lane:`
    line). The source is printed per lane; a PR nobody attributes is counted
    per repo, never to a lane -- except one that is no lane's work by its own
    declaration (bot author, or a body opening with `Hors flotte`): counted and
    named apart, it does not suspend a lane's verdict.

BLIND SPOTS (printed, never hidden)
-----------------------------------
  * an AUTONOMOUS sidecar serves locally and writes NO ledger line: a lane
    can read `arrete` by mistake;
  * a session chaining turns without a pause hides its fires; a fire making
    no request is invisible; a 3 h+ cadence needs several days of ledger;
  * `arrete` is a verdict on the window, not on the session's life;
  * an empty ledger (0 line read) is not a verdict: exit 2.
"""
import argparse
import collections
import datetime as dt
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_HOME = Path.home() / '.claudish'
DEFAULT_LEDGER = Path('D:/claudish-captures/usage-ledger')
UTC = dt.timezone.utc
VERDICTS = ('doublon', 'produit', 'consomme sans produire', 'arrete', 'sous le seuil', 'non concluant')
SEUIL_OUT_PAR_24H = 1000000
SOURCES = ('merge', 'head', 'body')  # trailer of the merge commit, of the head commit, PR body
# `lane <machine:workspace>` is the placeholder notation of the CoursIA rule; the bodies write
# `lane machine:workspace`. Both are read, only when the value has that shape.
GRAIN_LANE = re.compile(r'\blane\s+(?:<([^>\s]+:[^>\s]+)>|`?([A-Za-z0-9._-]+:[A-Za-z0-9._-]+))',
                        re.IGNORECASE)
LANE_LINE = re.compile(r'(?im)^\s*(?:\*\*)?lane:(?:\*\*)?\s*([A-Za-z0-9._-]+:[A-Za-z0-9._-]+)')
SEARCH_LIMIT = 1000  # GitHub's search cap: past it, results are silently absent
SEARCH_QUERY = '''query($q: String!, $endCursor: String) {
  search(query: $q, type: ISSUE, first: 100, after: $endCursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number body createdAt mergedAt
      author { __typename }
      repository { nameWithOwner }
      mergeCommit { message }
      commits(last: 1) { nodes { commit { message } } } } } } }'''


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


lane_table = _load('lane_table', ROOT / 'lib' / 'lane_table.py')
# lane-board.py owns what a seat is: `seat_for` (the line's workspace, else the
# session map) and `fold`. What an unreadable workspace is (`-`, `.tmp`, `c23`)
# is `fold`'s own entry list: kept there, in one place, not copied here.
lane_board = _load('lane_board', ROOT / 'lane-board.py')
REPOS = lane_board.REPOS  # the board's own list: one place to add a repo


def timestamp(value):
    try:
        t = dt.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        return t.astimezone(UTC) if t.tzinfo else None
    except (ValueError, TypeError):
        return None


def iso(t):
    return t.astimezone(UTC).isoformat().replace('+00:00', 'Z') if t else None


def ledger_files(ledger_dir, since, until):
    start, end = since.date(), until.date()
    return [ledger_dir / ('usage-' + (start + dt.timedelta(days=i)).isoformat() + '.ndjson')
            for i in range((end - start).days + 1)]


def read_ledger(paths, since, until):
    rows, missing, malformed, total = [], [], 0, 0
    for path in paths:
        try:
            with open(path, encoding='utf-8', errors='replace') as handle:
                for line in handle:
                    total += 1
                    try:
                        row = json.loads(line)
                        if not isinstance(row, dict):
                            raise ValueError('not an object')
                        t = timestamp(row.get('ts_req') or row.get('ts'))
                        if t is None:
                            raise ValueError('no timestamp')
                    except (ValueError, TypeError):
                        malformed += 1
                        continue
                    if since <= t <= until:
                        row['_time'] = t
                        rows.append(row)
        except OSError:
            missing.append(str(path))
    return rows, {'lines': total, 'malformed': malformed, 'missing': missing}


def session_workspaces(path):
    """machine:session8 -> {'workspace': ...}, the form lane-board.py writes.

    The session map is `{"machine:session8": {"workspace", "first_seen",
    "last_seen"}}`. The older `{"sessions": {"machine:ws:session": {}}}`
    shape is converted, so a producer of either form is read.
    """
    if not path:
        return {}
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    result = {}
    if not isinstance(data, dict):
        return result
    legacy = data.get('sessions')
    if isinstance(legacy, dict):
        for key, value in legacy.items():
            parts = str(key).split(':', 2)
            if len(parts) == 3 and parts[2]:
                result[parts[0] + ':' + parts[2][:8]] = {'workspace': parts[1]}
    else:
        for key, value in data.items():
            if isinstance(value, dict) and value.get('workspace'):
                result[str(key)] = value
    return result


def lane_of(row, sessions=None):
    """The lane a ledger line belongs to -- lane-board.py's own resolution."""
    return lane_board.seat_for(row, sessions or {})


def is_bucket(lane):
    """A line whose workspace could not be read: a bucket, never a lane."""
    return lane.split(':', 1)[-1].startswith('(')


def declared_lanes(path):
    """machine:workspace -> joined recurring expressions, from cron-declared/1."""
    if not path:
        return {}
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    result = {}
    seats = data.get('seats') if isinstance(data, dict) else None
    if not isinstance(seats, dict):
        return result
    for seat, info in seats.items():
        if not isinstance(info, dict):
            continue
        exprs = [str(c.get('expr')) for c in info.get('crons', [])
                 if isinstance(c, dict) and c.get('recurring') is not False and c.get('expr')]
        if exprs:
            result[str(seat)] = ' + '.join(exprs)
    return result


def parse_pr_attribution(body):
    """Lanes a PR body attributes. Only the two #362 rules; never guessed.

    - the FIRST `Grain:` line that carries `lane machine:workspace`;
    - any `Lane: machine:workspace` line of the body.
    """
    lanes = set()
    text = body or ''
    for line in text.splitlines():
        stripped = line.strip().strip('*').strip()
        if stripped.lower().startswith('grain:'):
            match = GRAIN_LANE.search(line)
            if match:
                lanes.add((match.group(1) or match.group(2)).rstrip('.'))
            break
    for match in LANE_LINE.finditer(text):
        lanes.add(match.group(1))
    return lanes


def attribute_pr(item, merged):
    """(lanes, source): the first source that names a lane, else (set(), None).

    A squash loses or keeps the trailer depending on how it was written, so the
    head commit and then the body stand behind the merge commit.
    """
    commits = (('merge', item.get('merge_commit_message') if merged else None),
               ('head', item.get('head_commit_message')))
    for source, message in commits:
        lanes = set(LANE_LINE.findall(message or ''))
        if lanes:
            return lanes, source
    lanes = parse_pr_attribution(item.get('body') or '')
    return lanes, 'body' if lanes else None


def off_lane_reason(item):
    """Why a PR no lane is named by is nobody's lane work, or None.

    Two declarations, never a guess: the author is a bot, or the body OPENS with
    `Hors flotte` (a mention further down is not one).
    """
    if (item.get('user') or {}).get('type') == 'Bot':
        return 'bot'
    first = next((line.strip(' *#>') for line in (item.get('body') or '').splitlines() if line.strip()), '')
    return 'hors flotte' if first.lower().startswith('hors flotte') else None


def gh_search(query):
    """PRs for a search query, or None when they could not all be read.

    One GraphQL page carries 100 PRs with the message of their merge commit and
    of their head commit: no call per PR.
    """
    try:
        proc = subprocess.run(
            ['gh', 'api', 'graphql', '--paginate', '--slurp',
             '-f', 'query=' + SEARCH_QUERY, '-f', 'q=' + query],
            capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
        if proc.returncode:
            return None
        pages = json.loads(proc.stdout)
        items = []
        for page in pages if isinstance(pages, list) else [pages]:
            search = page['data']['search']
            if search['issueCount'] > SEARCH_LIMIT:
                return None
            for node in search['nodes']:
                if not node or node.get('number') is None:
                    continue
                commits = (node.get('commits') or {}).get('nodes') or []
                items.append({
                    'repo': (node.get('repository') or {}).get('nameWithOwner'),
                    'number': node['number'], 'body': node.get('body'),
                    'created_at': node.get('createdAt'),
                    'pull_request': {'merged_at': node.get('mergedAt')},
                    'user': {'type': (node.get('author') or {}).get('__typename')},
                    'merge_commit_message': (node.get('mergeCommit') or {}).get('message'),
                    'head_commit_message': commits[0]['commit']['message'] if commits else None})
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        return None
    return items


def normalize_pr(item):
    if not isinstance(item, dict):
        return None
    if item.get('repository_url'):
        repo = str(item['repository_url']).rsplit('/repos/', 1)[-1]
    else:
        repo = str(item.get('repo') or '')
    merged = None
    pull = item.get('pull_request')
    if isinstance(pull, dict) and pull.get('merged_at'):
        merged = timestamp(pull['merged_at'])
    lanes, source = attribute_pr(item, merged)
    return {'repo': repo, 'number': item.get('number'),
            'created_at': timestamp(item.get('created_at')), 'merged_at': merged,
            'lanes': sorted(lanes), 'source': source,
            'off_lane': None if lanes else off_lane_reason(item)}


def collect_prs(repos, since, until, prs_file=None):
    """PRs created or merged in the window. Returns (items, source)."""
    raw, source = [], 'fichier'
    if prs_file:
        try:
            data = json.loads(Path(prs_file).read_text(encoding='utf-8'))
        except (OSError, ValueError):
            raw, source = [], 'fichier illisible'
        else:
            raw = data if isinstance(data, list) else (data.get('items') if isinstance(data, dict) else None) or []
    else:
        raw, source = [], 'gh'
        since_s = iso(since)
        for repo in repos:
            for query in (f'repo:{repo} is:pr created:>={since_s}',
                          f'repo:{repo} is:pr is:merged merged:>={since_s}'):
                found = gh_search(query)
                if found is None:
                    return [], 'gh indisponible'
                raw.extend(found)
    seen, items = set(), []
    for item in raw:
        pr = normalize_pr(item)
        if not pr:
            continue
        key = (pr['repo'], pr['number'])
        if pr['number'] is not None and key in seen:
            continue
        if pr['number'] is not None:
            seen.add(key)
        items.append(pr)
    return items, source


def pr_counts(items, since, until):
    """lane -> {'created','merged','sources'} + the unattributed PRs, total AND per repo."""
    counts = collections.defaultdict(
        lambda: {'created': 0, 'merged': 0, 'sources': collections.Counter()})
    unattributed = {'created': 0, 'merged': 0, 'any': 0, 'by_repo': {}, 'off_lane': {}}
    for pr in items:
        created = pr['created_at'] is not None and since <= pr['created_at'] <= until
        merged = pr['merged_at'] is not None and since <= pr['merged_at'] <= until
        if not created and not merged:
            continue
        if pr['lanes']:
            for lane in pr['lanes']:
                counts[lane]['created'] += created
                counts[lane]['merged'] += merged
                counts[lane]['sources'][pr['source']] += 1
            continue
        if pr.get('off_lane'):
            off = unattributed['off_lane']
            off[pr['off_lane']] = off.get(pr['off_lane'], 0) + 1
            continue
        per_repo = unattributed['by_repo'].setdefault(
            pr['repo'], {'created': 0, 'merged': 0, 'any': 0})
        unattributed['created'] += created
        unattributed['merged'] += merged
        unattributed['any'] += 1
        per_repo['created'] += created
        per_repo['merged'] += merged
        per_repo['any'] += 1
    unattributed['by_repo'] = dict(sorted(unattributed['by_repo'].items()))
    return counts, unattributed


def repo_for_lane(lane, repos=None):
    """The repo a lane works in, read from its workspace name (CoursIA-2 ->
    CoursIA; a path keeps its last folder). None when no listed repo carries
    that name."""
    workspace = lane.split(':', 1)[-1].replace(' (worktree?)', '')
    workspace = re.split(r'[\\/]', workspace)[-1]
    base = re.sub(r'-\d+$', '', workspace).lower()
    for repo in repos if repos is not None else REPOS:
        if repo.rsplit('/', 1)[-1].lower() == base:
            return repo
    return None


def pr_blind(source):
    """True when the PRs of the window could not be read: no `produit`, and no
    `consomme sans produire` may be stated."""
    return 'indisponible' in source or 'illisible' in source


def seuil_for_window(hours, explicit=None):
    """The `out` threshold of the window: a rate per 24 h unless given."""
    if explicit is not None:
        return explicit, f'{explicit} (fixe, par fenetre)'
    seuil = round(SEUIL_OUT_PAR_24H * hours / 24)
    return seuil, f'{seuil} ({SEUIL_OUT_PAR_24H} par 24 h sur {hours:g} h)'


def fire_intervals(times, gap_minutes):
    ordered = sorted(times)
    if not ordered:
        return []
    spans = [[ordered[0], ordered[0]]]
    for t in ordered[1:]:
        if (t - spans[-1][1]).total_seconds() > gap_minutes * 60:
            spans.append([t, t])
        else:
            spans[-1][1] = t
    return spans


def overlapping(a, b, gap_minutes):
    slack = dt.timedelta(minutes=gap_minutes)
    return a[0] <= b[1] + slack and b[0] <= a[1] + slack


def doublon_pairs(session_spans, gap_minutes):
    """Pairs of sessions whose fires overlap within `gap` minutes."""
    names = sorted(session_spans)
    pairs = []
    for i, left in enumerate(names):
        for right in names[i + 1:]:
            for a in session_spans[left]:
                if any(overlapping(a, b, gap_minutes) for b in session_spans[right]):
                    pairs.append((left, right))
                    break
    return pairs


def unreadable_share(groups):
    """Lines whose workspace could not be read: total and per machine.

    A lane can only be hidden by the unreadable lines of ITS machine, so the
    share that suspends `arrete` is the machine's.
    """
    per_machine = {}
    for lane, lane_rows in groups.items():
        seat = lane.split(':', 1)[0]
        entry = per_machine.setdefault(
            seat, {'rows': 0, 'unreadable': 0, 'out': 0, 'out_unreadable': 0})
        bucket = is_bucket(lane)
        for r in lane_rows:
            out = int(r.get('out') or 0)
            entry['rows'] += 1
            entry['out'] += out
            if bucket:
                entry['unreadable'] += 1
                entry['out_unreadable'] += out
    by_machine = {seat: dict(entry, share=round(100 * entry['unreadable'] / entry['rows'], 1))
                  for seat, entry in sorted(per_machine.items())}
    rows = sum(entry['rows'] for entry in by_machine.values())
    unreadable = sum(entry['unreadable'] for entry in by_machine.values())
    return {'rows': rows, 'unreadable': unreadable,
            'share': round(100 * unreadable / rows, 1) if rows else 0.0,
            'by_machine': by_machine}


def compute(rows, items, declared, since, until, gap, seuil_out, sessions=None, pr_source='-',
            seuil_sans_workspace=10, repos=None):
    groups = collections.defaultdict(list)
    for row in rows:
        groups[lane_of(row, sessions)].append(row)
    sans_workspace = unreadable_share(groups)
    prs, unattributed_prs = pr_counts(items, since, until)
    blind = pr_blind(pr_source)
    entries = {}
    for lane in sorted(set(groups) | set(declared) | set(prs)):
        lane_rows = groups.get(lane, [])
        machine = lane.split(':', 1)[0]
        machine_share = sans_workspace['by_machine'].get(machine, {}).get('share', 0.0)
        unreadable = machine_share > seuil_sans_workspace
        repo = repo_for_lane(lane, repos)
        out = sum(int(r.get('out') or 0) for r in lane_rows)
        payg_out = sum(int(r.get('out') or 0) for r in lane_rows
                       if lane_table.plan_of(r.get('model_served') or '') == 'payg')
        requests = sum(1 for r in lane_rows if r.get('final') is True)
        per_session = collections.defaultdict(set)
        for r in lane_rows:
            if r.get('workload') == 'cron':
                per_session[r.get('session8') or '-'].add(r['_time'])
        spans = {name: fire_intervals(times, gap) for name, times in per_session.items()}
        fires = sum(len(v) for v in spans.values())
        pairs = doublon_pairs(spans, gap)
        last_fire = max((s[-1][1] for s in spans.values() if s), default=None)
        last_request = max((r['_time'] for r in lane_rows), default=None)
        pr = prs.get(lane, {'created': 0, 'merged': 0, 'sources': {}})
        entry = {'lane': lane, 'requests': requests, 'ledger_rows': len(lane_rows),
                 'out': out, 'in': sum(int(r.get('in') or 0) for r in lane_rows),
                 'cache_read': sum(int(r.get('cache_read') or 0) for r in lane_rows),
                 'cache_create': sum(int(r.get('cache_create') or 0) for r in lane_rows),
                 'payg_out': payg_out, 'cron_sessions': len(spans), 'fires': fires,
                 'doublon': [list(p) for p in pairs], 'pr_created': pr['created'],
                 'pr_merged': pr['merged'], 'pr_sources': dict(pr['sources']),
                 'declared': declared.get(lane),
                 'repo': repo, 'unreadable_share_machine': machine_share,
                 'last_fire': iso(last_fire), 'last_request': iso(last_request)}
        notes = []
        if pairs:
            verdict = 'doublon'
        elif pr['created'] + pr['merged'] > 0:
            verdict = 'produit'
        elif out > seuil_out:
            verdict = 'consomme sans produire'
            if blind:
                verdict = 'non concluant'
                notes.append('consomme sans produire possible ; PR non lues')
            elif repo is None and unattributed_prs['any']:
                verdict = 'non concluant'
                notes.append("consomme sans produire possible ; depot de la lane inconnu, "
                             f"{unattributed_prs['any']} PR non attribuee(s) sur la fenetre")
            else:
                pending = unattributed_prs['by_repo'].get(repo, {}).get('any', 0)
                if pending:
                    verdict = 'non concluant'
                    notes.append(f'consomme sans produire possible ; {pending} PR non '
                                 f'attribuee(s) sur {repo}')
        elif len(lane_rows) == 0 and fires == 0:
            verdict = 'arrete' if not unreadable else 'non concluant'
            if unreadable:
                notes.append(f'arrete possible ; {machine_share} % des lignes de {machine} '
                             'sans workspace')
        else:
            verdict = 'sous le seuil'
        if is_bucket(lane):
            verdict = 'non attribue'
            notes.append('workspace absent du journal')
        if verdict == 'doublon':
            declared_crons = len(entry['declared'].split(' + ')) if entry['declared'] else 0
            entry['declared_crons'] = declared_crons
            notes.insert(0, 'sessions ' + ', '.join(a + ' & ' + b for a, b in entry['doublon'])
                         + f' ; crons declares : {declared_crons}')
        if verdict == 'arrete':
            notes.append("0 ligne lue ; sidecar AUTONOMOUS possible (n'ecrit rien)")
        if verdict == 'sous le seuil' and unreadable:
            notes.append(f'out sous-estime : {machine_share} % des lignes de {machine} '
                         'sans workspace')
        entry['verdict'] = verdict
        entry['notes'] = '; '.join(notes)
        entries[lane] = entry
    return {'entries': entries, 'unattributed_prs': unattributed_prs, 'pr_source': pr_source,
            'seuil_out': seuil_out, 'gap_minutes': gap, 'seuil_sans_workspace': seuil_sans_workspace,
            'sans_workspace': sans_workspace, 'session_map_size': len(sessions or {}),
            'window': {'since': iso(since), 'until': iso(until)}}


def rollup(entries):
    seats = collections.defaultdict(collections.Counter)
    for lane, entry in entries.items():
        seat = lane.split(':', 1)[0]
        seats[seat][entry['verdict']] += 1
    return {seat: dict(counter) for seat, counter in sorted(seats.items())}


def tok(value):
    """0, 499, 1.5k, 2000k: zero and a few hundred tokens never look alike."""
    value = int(value or 0)
    if value < 1000:
        return str(value)
    if value < 10000:
        return f'{value / 1000:.1f}k'
    return f'{value / 1000:.0f}k'


def sources_text(sources):
    """`merge 3 head 1`: which of the three rules named the lane's PRs."""
    return ' '.join(f'{name} {sources[name]}' for name in SOURCES if sources.get(name)) or '-'


def per_repo_text(unattributed):
    parts = [f"{repo} {counts['created']}/{counts['merged']}"
             for repo, counts in unattributed['by_repo'].items()]
    return ', '.join(parts) if parts else 'aucune'


def off_lane_text(unattributed):
    """The PRs set aside as nobody's lane work: named, so they are never silent."""
    parts = [f'{reason} {n}' for reason, n in sorted(unattributed['off_lane'].items())]
    return ', '.join(parts) if parts else 'aucune'


def render(result, ledger_info, compact=False, seuil_note='', session_map=None):
    """Plain ASCII on purpose: a cp1252 hub console, a grep, a paste on #362."""
    entries = result['entries']
    window = result['window']
    sans = result['sans_workspace']
    lines = []
    warn = ("ATTENTION PR non lues : les colonnes PR et les verdicts produit / consomme sans produire "
            "ne sont pas concluants.")
    blind = pr_blind(result['pr_source'])
    if not compact:
        lines.append(f"Verdict par lane -- fenetre {window['since']} .. {window['until']} "
                     f"(seuil out {seuil_note or result['seuil_out']} ; gap {result['gap_minutes']:g} min ; "
                     f"arrete suspendu au-dela de {result['seuil_sans_workspace']:g} % de lignes sans workspace)")
        lines.append(f"journal : {ledger_info['lines']} lignes lues, {ledger_info['malformed']} illisibles, "
                     f"{len(ledger_info['missing'])} fichier(s) absent(s) ; {sans['rows']} dans la fenetre, "
                     f"{sans['unreadable']} sans workspace ({sans['share']} %) ; "
                     f"carte des sessions : {session_map or 'absente'} ({result['session_map_size']} sessions) ; "
                     f"PR : {result['pr_source']}")
        if blind:
            lines.append(warn)
    elif blind:
        print(warn, file=sys.stderr)
    header = ('lane', 'verdict', 'PR c/m', 'source PR', 'out', 'PAYG out', 'req', 'tirs', 'sess', 'note')
    if compact:
        header = header[:-1]
    table = [header]
    for lane in sorted(entries):
        e = entries[lane]
        row = (lane, e['verdict'], f"{e['pr_created']}/{e['pr_merged']}",
               sources_text(e['pr_sources']), tok(e['out']),
               tok(e['payg_out']), str(e['requests']), str(e['fires']),
               str(e['cron_sessions']), e['notes'])
        table.append(row[:-1] if compact else row)
    widths = [max(len(str(row[i])) for row in table) for i in range(len(header))]
    for row in table:
        lines.append('  '.join(str(row[i]).ljust(widths[i]) for i in range(len(header))).rstrip())
    unattributed = result['unattributed_prs']
    if compact:
        lines.append(f"lignes sans workspace : {sans['unreadable']} sur {sans['rows']} ({sans['share']} %) ; "
                     f"PR non attribuees par depot (creees/fusionnees) : {per_repo_text(unattributed)} ; "
                     f"PR hors lane : {off_lane_text(unattributed)}")
        return '\n'.join(lines)
    for seat, counter in rollup(entries).items():
        parts = ', '.join(f'{name}={counter[name]}' for name in VERDICTS + ('non attribue',)
                          if counter.get(name))
        lines.append(f"  {seat}: {parts}")
    lines.append(f"PR non attribuees sur la fenetre : {unattributed['created']} creee(s), "
                 f"{unattributed['merged']} fusionnee(s) -- jamais comptees a une lane. "
                 f"Par depot (creees/fusionnees) : {per_repo_text(unattributed)}.")
    lines.append(f"PR hors lane, ecartees du calcul (auteur bot ou corps ouvert par « Hors flotte ») : "
                 f"{off_lane_text(unattributed)}.")
    machines = ', '.join(f"{seat} {entry['share']} %" for seat, entry in sans['by_machine'].items()
                         if entry['unreadable'])
    lines.append(f"Lignes sans workspace par machine : {machines or 'aucune'} "
                 '(un bucket non attribue n\'est pas une lane).')
    lines.append("Angles morts : un sidecar AUTONOMOUS n'ecrit aucune ligne (une lane peut lire arrete a tort) ; "
                 "une session qui enchaine ses tours masque ses tirs ; un tir sans requete est invisible ; "
                 "un cron de 3 h ou plus a besoin de plusieurs jours de journal ; "
                 "l'attribution d'une PR lit le trailer Lane: du commit de fusion, sinon du commit de tete, "
                 "sinon le corps ; un trailer porte par un commit anterieur de la branche n'est pas lu ; "
                 "un doublon nomme deux sessions qui tirent ensemble : a recouper avec le registre des crons "
                 "avant de parler de split-brain.")
    return '\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Verdict par lane : roster + journal d\'usage + PR (#362)')
    parser.add_argument('ledgers', nargs='*', type=Path)
    parser.add_argument('--ledger-dir', '--dir', dest='ledger_dir', type=Path,
                        help="dossier des usage-YYYY-MM-DD.ndjson (defaut : la carte du hub, "
                             "D:/claudish-captures/usage-ledger)")
    parser.add_argument('--compact', action='store_true',
                        help="table seule : lane, verdict et chiffres, sans notes ni prose")
    parser.add_argument('--hours', type=float, default=24)
    parser.add_argument('--now')
    parser.add_argument('--gap', type=float, default=12)
    parser.add_argument('--seuil-out', type=int, default=None,
                        help=f"seuil out PAR FENETRE ; defaut {SEUIL_OUT_PAR_24H} par 24 h, "
                             "mis a l'echelle de --hours")
    parser.add_argument('--seuil-sans-workspace', type=float, default=10,
                        help="part (%%) de lignes sans workspace d'une machine au-dela de laquelle "
                             "arrete n'est pas emis (defaut 10)")
    parser.add_argument('--home', type=Path, default=DEFAULT_HOME,
                        help='dossier .claudish : carte des sessions et crons declares (defaut ~/.claudish)')
    parser.add_argument('--sessions', type=Path, default=None,
                        help='carte des sessions (defaut <home>/lane-board/session-map.json)')
    parser.add_argument('--declared', type=Path, default=None,
                        help='crons declares (defaut <home>/cron-declared.json)')
    parser.add_argument('--repos', default=','.join(REPOS))
    parser.add_argument('--prs', type=Path)
    parser.add_argument('--json', type=Path)
    args = parser.parse_args(argv)
    until = timestamp(args.now) if args.now else dt.datetime.now(UTC)
    if until is None:
        parser.error('--now is not an ISO timestamp')
    hours = args.hours
    since = until - dt.timedelta(hours=hours)
    seuil, seuil_note = seuil_for_window(hours, args.seuil_out)
    session_map = args.sessions or args.home / 'lane-board' / 'session-map.json'
    if not session_map.exists():
        if args.sessions:
            print('carte des sessions illisible : ' + str(args.sessions)
                  + ' -- lue comme absente.', file=sys.stderr)
        session_map = None
    declared_path = args.declared if args.declared and args.declared.exists() else None
    if args.declared is None and (args.home / 'cron-declared.json').exists():
        declared_path = args.home / 'cron-declared.json'
    paths = args.ledgers or ledger_files(args.ledger_dir or DEFAULT_LEDGER, since, until)
    rows, info = read_ledger(paths, since, until)
    if info['lines'] == 0:
        print('aucun journal lisible : ' + ', '.join(str(p) for p in paths) +
              ' -- rien n\'est mesure, pas de verdict.', file=sys.stderr)
        return 2
    sessions = session_workspaces(session_map)
    declared = declared_lanes(declared_path)
    repos = [r for r in args.repos.split(',') if r]
    items, pr_source = collect_prs(repos, since, until, args.prs)
    result = compute(rows, items, declared, since, until, args.gap, seuil,
                     sessions=sessions, pr_source=pr_source,
                     seuil_sans_workspace=args.seuil_sans_workspace, repos=repos)
    result['ledger'] = info
    result['seuil_note'] = seuil_note
    result['session_map'] = str(session_map) if session_map else None
    result['declared_source'] = str(declared_path) if declared_path else None
    result['rollup'] = rollup(result['entries'])
    print(render(result, info, compact=args.compact, seuil_note=seuil_note,
                 session_map=result['session_map']))
    if args.json:
        Path(args.json).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return 0


if __name__ == '__main__':
    # A seat's console codepage (cp1252) must not kill a verdict on an accent:
    # PYTHONIOENCODING is ignored under -I, so the stream is pinned here.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is not None:
            try:
                reconfigure(encoding='utf-8', errors='replace')
            except (ValueError, OSError):
                pass
    sys.exit(main())
