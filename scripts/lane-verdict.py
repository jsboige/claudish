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
its `[DONE]`. A row carries its numbers and its blind spots.

THE FIVE VERDICTS (checked in this order)
----------------------------------------
  doublon                 two cron sessions of the lane fired within `--gap`
                          minutes of each other in the window;
  produit                 >= 1 PR created or merged in the window;
  consomme sans produire  0 PR and `out` tokens above `--seuil-out`;
  arrete                  0 ledger line and 0 cron fire in the window;
  sous le seuil           everything else (activity, no PR, below threshold).

THE INPUTS (all read-only)
--------------------------
  * the hub usage ledger (`usage-YYYY-MM-DD.ndjson`), one line per finished
    upstream attempt: `machine`, `workspace`, `session8`, `workload`,
    `model_served`, `out`, `in`, `cache_*`, `final`, `ts_req`/`ts`;
  * the cron declarations (`~/.claudish/cron-declared.json`, registry
    `cron-declared/1`) -- optional: they name lanes expected to fire;
  * the PRs of the window: GitHub search, or a JSON file (`--prs`) with
    search-shaped items (tests, offline runs). Attribution, never guessed:
    the first `Grain:` line carrying `lane <machine:workspace>` (the CoursIA
    rule -- the `Lane:` trailer is lost at its squash) and any `Lane:` line
    of the body; a PR nobody attributes lands in a named bucket.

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
DEFAULT_LEDGER = Path('D:/claudish-captures/usage-ledger')
REPOS = ['jsboige/claudish', 'jsboige/CoursIA', 'jsboige/roo-extensions',
         'jsboige/vllm', 'ArgumentumGames/Argumentum']
UTC = dt.timezone.utc
VERDICTS = ('doublon', 'produit', 'consomme sans produire', 'arrete', 'sous le seuil')
GRAIN_LANE = re.compile(r'lane\s+<([^>\s]+:[^>\s]+)>', re.IGNORECASE)
LANE_LINE = re.compile(r'(?im)^\s*(?:\*\*)?lane:(?:\*\*)?\s*([A-Za-z0-9._-]+:[A-Za-z0-9._-]+)')


def _lane_table():
    spec = importlib.util.spec_from_file_location('lane_table', ROOT / 'lib' / 'lane_table.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


lane_table = _lane_table()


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
    """(machine:session8 -> workspace) from a `{"sessions": {"machine:ws:session": {...}}}` file."""
    if not path:
        return {}
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    result = {}
    sessions = data.get('sessions') if isinstance(data, dict) else None
    if not isinstance(sessions, dict):
        return result
    for key, value in sessions.items():
        parts = str(key).split(':', 2)
        if len(parts) == 3 and parts[2]:
            result[parts[0] + ':' + parts[2][:8]] = parts[1]
    return result


def lane_of(row, sessions=None):
    machine = row.get('machine') or '(machine absente)'
    workspace = row.get('workspace')
    if (not workspace or workspace == '-') and sessions:
        workspace = sessions.get(machine + ':' + (row.get('session8') or ''))
    if not workspace or workspace in ('-', '.tmp', 'c23'):
        workspace = '(non attribue)'
    return str(machine) + ':' + str(workspace)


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

    - the FIRST `Grain:` line that carries `lane <machine:workspace>`
      (the CoursIA rule: the `Lane:` trailer does not survive the squash);
    - any `Lane: machine:workspace` line of the body.
    """
    lanes = set()
    text = body or ''
    for line in text.splitlines():
        stripped = line.strip().strip('*').strip()
        if stripped.lower().startswith('grain:'):
            match = GRAIN_LANE.search(line)
            if match:
                lanes.add(match.group(1))
            break
    for match in LANE_LINE.finditer(text):
        lanes.add(match.group(1))
    return lanes


def gh_search(query):
    """Search items for a query, or None when gh is unavailable / refused."""
    try:
        proc = subprocess.run(
            ['gh', 'api', '-X', 'GET', 'search/issues', '--paginate', '--slurp',
             '-f', 'q=' + query, '-f', 'per_page=100'],
            capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
        if proc.returncode:
            return None
        pages = json.loads(proc.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    items = []
    for page in pages if isinstance(pages, list) else [pages]:
        if isinstance(page, dict) and isinstance(page.get('items'), list):
            items.extend(page['items'])
        elif isinstance(page, dict) and page.get('number') is not None:
            items.append(page)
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
    return {'repo': repo, 'number': item.get('number'),
            'created_at': timestamp(item.get('created_at')), 'merged_at': merged,
            'lanes': sorted(parse_pr_attribution(item.get('body') or ''))}


def collect_prs(repos, since, until, prs_file=None):
    """PRs created or merged in the window. Returns (items, source, unattributed)."""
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
    """lane -> {'created','merged'} + the unattributed bucket."""
    counts = collections.defaultdict(lambda: {'created': 0, 'merged': 0})
    unattributed = {'created': 0, 'merged': 0}
    for pr in items:
        created = pr['created_at'] is not None and since <= pr['created_at'] <= until
        merged = pr['merged_at'] is not None and since <= pr['merged_at'] <= until
        if not created and not merged:
            continue
        targets = pr['lanes']
        if not targets:
            unattributed['created'] += created
            unattributed['merged'] += merged
            continue
        for lane in targets:
            counts[lane]['created'] += created
            counts[lane]['merged'] += merged
    return counts, unattributed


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


def compute(rows, items, declared, since, until, gap, seuil_out, sessions=None, pr_source='-'):
    groups = collections.defaultdict(list)
    for row in rows:
        groups[lane_of(row, sessions)].append(row)
    prs, unattributed_prs = pr_counts(items, since, until)
    entries = {}
    for lane in sorted(set(groups) | set(declared) | set(prs)):
        lane_rows = groups.get(lane, [])
        out = sum(int(r.get('out') or 0) for r in lane_rows)
        into = sum(int(r.get('in') or 0) for r in lane_rows)
        cache_read = sum(int(r.get('cache_read') or 0) for r in lane_rows)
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
        pr = prs.get(lane, {'created': 0, 'merged': 0})
        entry = {'lane': lane, 'requests': requests, 'ledger_rows': len(lane_rows),
                 'out': out, 'in': into, 'cache_read': cache_read, 'cache_create':
                 sum(int(r.get('cache_create') or 0) for r in lane_rows),
                 'payg_out': payg_out, 'cron_sessions': len(spans), 'fires': fires,
                 'doublon': [list(p) for p in pairs], 'pr_created': pr['created'],
                 'pr_merged': pr['merged'], 'declared': declared.get(lane),
                 'last_fire': iso(last_fire), 'last_request': iso(last_request)}
        if pairs:
            verdict = 'doublon'
        elif pr['created'] + pr['merged'] > 0:
            verdict = 'produit'
        elif out > seuil_out:
            verdict = 'consomme sans produire'
        elif len(lane_rows) == 0 and fires == 0:
            verdict = 'arrete'
        else:
            verdict = 'sous le seuil'
        if lane.endswith(':(non attribue)'):
            verdict = 'non attribue'
        entry['verdict'] = verdict
        notes = []
        if verdict == 'doublon':
            notes.append('sessions ' + ', '.join(a + ' & ' + b for a, b in entry['doublon']))
        if verdict == 'arrete':
            notes.append('0 ligne lue ; sidecar AUTONOMOUS possible (n\'ecrit rien)')
        if verdict == 'non attribue':
            notes.append('workspace absent du journal')
        entry['notes'] = '; '.join(notes)
        entries[lane] = entry
    return {'entries': entries, 'unattributed_prs': unattributed_prs, 'pr_source': pr_source,
            'seuil_out': seuil_out, 'gap_minutes': gap, 'window': {'since': iso(since), 'until': iso(until)}}


def rollup(entries):
    seats = collections.defaultdict(collections.Counter)
    for lane, entry in entries.items():
        seat = lane.split(':', 1)[0]
        seats[seat][entry['verdict']] += 1
    return {seat: dict(counter) for seat, counter in sorted(seats.items())}


def tok(value):
    return f'{value / 1000:.0f}k' if value else '0'


def render(result, ledger_info, compact=False):
    """Plain ASCII on purpose: a cp1252 hub console, a grep, a paste on #362."""
    entries = result['entries']
    window = result['window']
    lines = []
    warn = ("ATTENTION PR non lues : les colonnes PR et les verdicts produit / consomme sans produire "
            "ne sont pas concluants.")
    pr_blind = 'indisponible' in result['pr_source'] or 'illisible' in result['pr_source']
    if not compact:
        lines.append(f"Verdict par lane -- fenetre {window['since']} .. {window['until']} "
                     f"(seuil out {result['seuil_out']}, gap {result['gap_minutes']} min)")
        lines.append(f"journal : {ledger_info['lines']} lignes lues, {ledger_info['malformed']} illisibles, "
                     f"{len(ledger_info['missing'])} fichier(s) absent(s) ; PR : {result['pr_source']}")
        if pr_blind:
            lines.append(warn)
    elif pr_blind:
        print(warn, file=sys.stderr)
    header = ('lane', 'verdict', 'PR c/m', 'out', 'PAYG out', 'req', 'tirs', 'sess', 'note')
    if compact:
        header = header[:-1]
    table = [header]
    for lane in sorted(entries):
        e = entries[lane]
        row = (lane, e['verdict'], f"{e['pr_created']}/{e['pr_merged']}", tok(e['out']),
               tok(e['payg_out']), str(e['requests']), str(e['fires']),
               str(e['cron_sessions']), e['notes'])
        table.append(row[:-1] if compact else row)
    widths = [max(len(str(row[i])) for row in table) for i in range(len(header))]
    for row in table:
        lines.append('  '.join(str(row[i]).ljust(widths[i]) for i in range(len(header))).rstrip())
    if compact:
        return '\n'.join(lines)
    unattributed = result['unattributed_prs']
    for seat, counter in rollup(entries).items():
        parts = ', '.join(f'{name}={counter[name]}' for name in VERDICTS if counter.get(name))
        extra = f", non attribue={counter['non attribue']}" if counter.get('non attribue') else ''
        lines.append(f"  {seat}: {parts}{extra}")
    lines.append(f"PR non attribuees sur la fenetre : {unattributed['created']} creee(s), "
                 f"{unattributed['merged']} fusionnee(s) -- jamais comptees a une lane.")
    lines.append("Angles morts : un sidecar AUTONOMOUS n'ecrit aucune ligne (une lane peut lire arrete a tort) ; "
                 "une session qui enchaine ses tours masque ses tirs ; un tir sans requete est invisible ; "
                 "un cron de 3 h ou plus a besoin de plusieurs jours de journal ; "
                 "l'attribution d'une PR ne lit que la ligne Grain: ou le trailer Lane: (perdu au squash).")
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
    parser.add_argument('--seuil-out', type=int, default=1000000)
    parser.add_argument('--declared', type=Path)
    parser.add_argument('--sessions', type=Path)
    parser.add_argument('--repos', default=','.join(REPOS))
    parser.add_argument('--prs', type=Path)
    parser.add_argument('--json', type=Path)
    args = parser.parse_args(argv)
    until = timestamp(args.now) if args.now else dt.datetime.now(UTC)
    if until is None:
        parser.error('--now is not an ISO timestamp')
    since = until - dt.timedelta(hours=args.hours)
    paths = args.ledgers or ledger_files(args.ledger_dir or DEFAULT_LEDGER, since, until)
    rows, info = read_ledger(paths, since, until)
    if info['lines'] == 0:
        print('aucun journal lisible : ' + ', '.join(str(p) for p in paths) +
              ' -- rien n\'est mesure, pas de verdict.', file=sys.stderr)
        return 2
    sessions = session_workspaces(args.sessions)
    declared = declared_lanes(args.declared)
    items, pr_source = collect_prs(
        [r for r in args.repos.split(',') if r], since, until, args.prs)
    result = compute(rows, items, declared, since, until, args.gap, args.seuil_out,
                     sessions=sessions, pr_source=pr_source)
    result['ledger'] = info
    result['rollup'] = rollup(result['entries'])
    print(render(result, info, compact=args.compact))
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
