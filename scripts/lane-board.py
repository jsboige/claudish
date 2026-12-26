#!/usr/bin/env python3
"""Generate a read-only, lane-level fleet snapshot from the usage ledger."""
import argparse
import bisect
import collections
import datetime as dt
import html
import importlib.util
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent
HOME = Path.home() / '.claudish'
# Bounds of the external calls: one per repository of REPOS, and the probe. Their sum stays under the task's
# own time limit, which kills a run without a line in its log (#1891; checked against its recipe by a test).
GH_TIMEOUT_S = 18
PROBE_TIMEOUT_S = 8
# A loop is little work between two condensations, not many condensations per hour (#1946): LOOP_RUN intervals in a
# row with fewer than SHORT_WORK main-thread requests. 16-23/12/2026, 8 084 intervals: median 41, one in ten under
# 15. The run exists in 6 sessions of 453; more than four condensations within an hour exists in 101.
SHORT_WORK, LOOP_RUN = 10, 3
LEDGER = Path('D:/claudish-captures/usage-ledger')
FOLDS = {('myia-po-2024', 'wt-1701'): 'claudish', ('myia-web2', 'wt-5047-guard-redirect-spec'): 'roo-extensions'}
# A session already filed under its lane whose cache entry a worktree folder overwrote (#1762 hole 5,
# coordinator comment 7945901693 of 22/12 09:45Z). Each line carries the proof used to name the lane.
SESSION_FOLDS = {
    ('myia-po-2028', '7ded875b'): 'CoursIA-2',
    # transcript ~/.claude/projects/d--Dev-CoursIA-2/92a43608-*.jsonl on myia-po-2026: 14 311 lines
    # at cwd d:\Dev\CoursIA-2, then 3 691 at d:\Dev\CoursIA-2\.tmp\31509-formal-papers-20261218
    ('myia-po-2026', '92a43608'): 'CoursIA-2',
    # ledger 22/12 09:23Z: filed under myia-po-2027:wt-26078; the machine's only 30-minute lane without a session
    ('myia-po-2027', '7d533fd1'): 'CoursIA',
    # ledger 22/12 09:23Z: filed under myia-po-2023:wt_r33421, cron seen and undeclared
    ('myia-po-2023', 'cba551e7'): 'CoursIA',
    # ledger 22/12 09:23Z: filed under myia-po-2023:wt_picker_c0266, cron seen and undeclared
    ('myia-po-2023', '7be6a83e'): 'CoursIA',
    # ledger 22/12 09:23Z: filed under myia-po-2024:wt-32236-items12. Coordinator correction of 22/12
    # 11:56Z (PR #1881 review): CoursIA-2, not CoursIA. Usage ledger, one chain of CoursIA-2 sessions
    # with no overlap: d0ac3c82 19/12 09:32 -> 20/12 08:27, 8635bc3a 20/12 08:47 -> 21/12 00:04,
    # 081bae3a 21/12 00:32 -> 08:28, 12c1afc4 21/12 08:43 -> ; CoursIA held by 6bff5877 then 92834d6a.
    ('myia-po-2024', '081bae3a'): 'CoursIA-2',
}
# A lane that closed its cron for a handover is not a silent lane (#1762): the handover command makes
# `[HANDOVER]` on the seat's workspace dashboard the last write of the session that closes. Read from
# the RooSync shared-state dashboards (live + archive); an absent directory keeps yesterday's reading.
DASHBOARDS_DIR = Path(os.environ.get('ROOSYNC_SHARED_PATH') or 'G:/Mon Drive/Synchronisation/RooSync/.shared-state') / 'dashboards'
POST_HEADER_RE = re.compile(r'^### \[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\] ([A-Za-z0-9_.\-]+)\|([A-Za-z0-9_./:\- ]*?)\s*$', re.M)
ARCHIVE_STAMP_RE = re.compile(r'-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})\.md$')
spec = importlib.util.spec_from_file_location('lane_table', ROOT / 'lib/lane_table.py')
lane_table = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lane_table)
UTC = dt.timezone.utc


def timestamp(value):
    try:
        t = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        return t.astimezone(UTC) if t.tzinfo else None
    except (ValueError, TypeError, AttributeError):
        return None


def handover_seats(seats, now, dashboards_dir=None):
    """{seat: iso} for each seat whose newest dashboard post is a `[HANDOVER]` (#1762).

    The handover command (global harness) posts `[HANDOVER]` on the seat's workspace dashboard as
    the last write of the session that closes. That lane then makes no request for more than 2
    periods and read `silencieuse` (myia-po-2026:CoursIA-3, 22/12 18:09Z, a handover the user
    asked for). Only `workspace-<workspace>.md` is read: its archive files are the older slices of
    that one dashboard, so live then archives by condensation stamp IS newest-first (the machine
    dashboard holds this seat's 20:46Z post while its 21:22Z [HANDOVER] sits in the workspace
    archive: it would stop the scan on a stale post). The scan stops at the first file holding a
    post of the seat; `[HANDOVER]` in its newest post means off for handover, any other post
    leaves the lane silent."""
    root = Path(dashboards_dir) if dashboards_dir is not None else DASHBOARDS_DIR
    try:
        live_names = set(os.listdir(root)) if root.is_dir() else set()
        archive_dir = root / 'archive'
        archive_names = os.listdir(archive_dir) if archive_dir.is_dir() else []
    except OSError:
        return {}
    archives = collections.defaultdict(list)
    for name in archive_names:
        m = ARCHIVE_STAMP_RE.search(name)
        if not m: continue
        try:
            stamp = dt.datetime.fromisoformat(f'{m.group(1)}:{m.group(2)}:{m.group(3)}+00:00')
        except ValueError:
            continue
        archives[name[:-len(m.group(0))]].append((stamp, name))
    result = {}
    for seat in seats:
        machine, _, workspace = seat.partition(':')
        if not machine or not workspace: continue
        candidates = []
        prefix = 'workspace-' + workspace
        if prefix + '.md' in live_names:
            candidates.append((True, dt.datetime.max.replace(tzinfo=UTC), root / (prefix + '.md')))
        for stamp, name in archives.get(prefix, []):
            candidates.append((False, stamp, archive_dir / name))
        candidates.sort(key=lambda c: (c[0], c[1]), reverse=True)
        for _, _, path in candidates:
            try:
                text = path.read_text(encoding='utf-8', errors='replace')
            except OSError:
                continue
            matches = list(POST_HEADER_RE.finditer(text))
            newest = None
            for i, m in enumerate(matches):
                if m.group(2) != machine or m.group(3).strip() != workspace: continue
                t = timestamp(m.group(1))
                if t is None: continue
                end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
                if newest is None or t > newest[0]:
                    newest = (t, '[HANDOVER]' in text[m.end():end][:400])
            if newest is not None:
                if newest[1]: result[seat] = newest[0].strftime('%Y-%m-%dT%H:%M:%SZ')
                break
    return result


def silent_flags(silent, handover):
    """#1762: a quiet lane is either off for handover -- its newest dashboard post is [HANDOVER]
    (see handover_seats) -- or silent; the two never overlap, each has its own alert line."""
    return {'silencieuse': [s for s in silent if s not in handover],
            'éteinte pour passation': [s for s in silent if s in handover]}


def atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.lane-board-', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def files_for_window(now, hours):
    start = (now - dt.timedelta(hours=hours)).date()
    end = now.date()
    return [LEDGER / ('usage-' + (start + dt.timedelta(days=i)).isoformat() + '.ndjson') for i in range((end-start).days+1)]


def read_ledger(paths, now, hours):
    rows, malformed, missing, lines = [], 0, [], 0
    for path in paths:
        try:
            with path.open(encoding='utf-8', errors='replace') as f:
                for line in f:
                    lines += 1
                    try:
                        row = json.loads(line)
                        t = timestamp(row.get('ts_req') or row.get('ts'))
                        if not isinstance(row, dict) or t is None:
                            raise ValueError('bad row')
                    except (ValueError, AttributeError, TypeError):
                        malformed += 1
                        continue
                    if now - dt.timedelta(hours=hours) <= t <= now and row.get('final') is True:
                        row['_time'] = t
                        rows.append(row)
        except OSError:
            missing.append(str(path))
    return rows, {'lines': lines, 'malformed': malformed, 'missing': missing}


def lane_name(machine, workspace, session):
    """The lane a folder names: a session fold first, then a folder alias."""
    return SESSION_FOLDS.get((machine, session), FOLDS.get((machine, workspace), workspace))


def fold(machine, workspace, session):
    workspace = lane_name(machine, workspace, session)
    if workspace in ('-', '.tmp', 'c23'):
        return '(workspace illisible: ' + workspace + ')'
    # Only the worktree prefixes are marked: a folder absent from cron-declared.json is not proof of a
    # worktree -- the 22/12 10:23Z board lists real workspaces there as undeclared seats (myia-po-2026:vllm,
    # myia-web1:sk-agent, myia-po-2023:Maintenance, myia-po-2024:jupyter-papermill-mcp-server). A session
    # that moved into a worktree keeps or regains its lane through SESSION_FOLDS and merge_sessions (#1762).
    if workspace and workspace.startswith(('wt-', 'wt_')):
        workspace += ' (worktree?)'
    return workspace or '(non attribué)'


def is_lane(seat):
    """False for the baskets that gather requests of several lanes: two sessions there are not one lane."""
    return not ('(non attribué)' in seat or '(workspace illisible:' in seat or seat.startswith('(machine absente):'))


def worked_seat(machine, session, folders, declared):
    """The declared seat a session worked in most, or None. One rule for this board and for
    lane-saturation.py (#1887): a worktree or scratch folder never beats a seat. `folders` yields
    (folder, requests); the ledger writes folders in lower case, the seats keep their own."""
    seats = {seat.split(':', 1)[1].lower(): seat for seat in declared if seat.startswith(machine + ':')}
    counts = collections.Counter()
    for folder, n in folders:
        seat = seats.get(lane_name(machine, folder, session).lower())
        if seat:
            counts[seat] += n
    return counts.most_common(1)[0][0] if counts else None


def ledger_sessions(rows, names=()):
    """{'machine:folder:session8': {'n', 'first', 'last'}} from the ledger's `cwd_tail` (#1891), which every request
    of a Claude Code session carries: no capture is read. `names` gives the folders their own case back."""
    proper = {name.lower(): name for name in names}
    sessions = {}
    for row in rows:
        machine, session, folder = row.get('machine'), row.get('session8'), row.get('cwd_tail')
        if not (machine and session and folder):
            continue
        entry = sessions.setdefault(f'{machine}:{proper.get(folder.lower(), folder)}:{session}', {'n': 0, 'first': row['_time'], 'last': row['_time']})
        entry['n'] += 1
        entry['first'], entry['last'] = min(entry['first'], row['_time']), max(entry['last'], row['_time'])
    return sessions


def merge_sessions(cache, sessions, now=None, declared=None):
    """Fold one pass of session folders into the cache.

    The declared lane (a seat of cron-declared.json) the session worked in most wins. A pass that reads
    no declared lane -- a worktree folder (#1762 hole 5) -- leaves a declared lane already filed; a later
    pass that reads another declared lane still wins. The folder of the last request stays in
    `last_folder`, so the move remains visible."""
    now = (now or dt.datetime.now(UTC)).isoformat()
    declared = set(declared or ())
    groups = collections.defaultdict(collections.Counter)
    earliest, latest = {}, {}
    for key, value in sessions.items():
        parts = key.split(':', 2)
        if len(parts) != 3 or not isinstance(value, dict):
            continue
        machine, workspace, session = parts
        n = value.get('n')
        if isinstance(n, (int, float)) and not isinstance(n, bool) and n > 0 and session:
            key = machine + ':' + session[:8]
            groups[key][workspace] += n
            if value.get('last') and (key not in latest or value['last'] > latest[key][0]):
                latest[key] = (value['last'], workspace)
            if value.get('first'):
                earliest[key] = min(earliest.get(key, value['first']), value['first'])
    for key, counts in groups.items():
        old = cache.get(key, {})
        machine, _, sid = key.partition(':')
        folder = counts.most_common(1)[0][0]
        last_seen, last_folder = latest.get(key, (None, folder))
        first_seen = earliest[key].isoformat() if key in earliest else now
        previous = old.get('workspace')
        seat = worked_seat(machine, sid, counts.items(), declared)
        if seat:
            folder = seat.split(':', 1)[1]
        elif (isinstance(previous, str) and previous and declared
                and machine + ':' + lane_name(machine, previous, sid) in declared
                and machine + ':' + lane_name(machine, folder, sid) not in declared):
            folder = previous
        cache[key] = {'workspace': folder,
                      'first_seen': old.get('first_seen', first_seen),
                      'last_seen': last_seen.isoformat() if last_seen else now,
                      'last_folder': last_folder}
    return cache


def seat_for(row, cache):
    machine = row.get('machine') or '(machine absente)'
    sid = row.get('session8') or ''
    entry = cache.get(machine + ':' + sid, {}) if sid else {}
    workspace = row.get('workspace') or entry.get('workspace')
    return machine + ':' + fold(machine, workspace, sid)


def condensations(rows):
    """(role, [(time, context)], [(time, before, after)]) of a session's main thread, or None.
    The one condensation rule of the usage ledger, shared with lane-saturation.py (#1887).
    A condensation is a fall to 80 % or less of a context of at least 100k. Against the capture census
    of 22/12 10:08 -> 13:07Z (236 condensations): 60 % found 217 and missed them on the sessions left
    with the most context (24 of 30, 15 of 20); 80 % finds 233.
    A fall that is only another provider counting the same conversation is not one (`recounted`)."""
    main = [(r['_time'], r.get('role'), sum(int(r.get(k) or 0) for k in ('in','cache_read','cache_create')), r.get('provider'))
            for r in rows if not r.get('subagent')]
    main = [r for r in main if r[2] > 0]
    if not main:
        return None
    role = collections.Counter(r[1] for r in main).most_common(1)[0][0]
    # The thread goes on when the user changes its model; a small side call on another role is not the thread.
    thread = {r[1] for r in main if r[2] >= 100000} or {role}
    kept = [(t, context, provider) for t, r, context, provider in sorted(main, key=lambda r:r[0]) if r in thread]
    kept = without_side_bursts(kept)
    drops = [(cur[0], prev[1], cur[1]) for i, (prev, cur) in enumerate(zip(kept, kept[1:]), 1)
             if prev[1] >= 100000 and 5000 <= cur[1] <= .8 * prev[1] and not recounted(kept, i)]
    return role, [(t, context) for t, context, _ in kept], drops


def without_side_bursts(kept):
    """Remove a short low-context burst only when the next request restores the high context.

    Across the 20-26/12 ledger, bursts of at most 30 requests of at most 30k followed by a
    return to at least 90% of a 100k+ context excluded 12 false falls; a low context that
    remains low is retained. An unfinished burst cannot be classified until the return.
    """
    result = []
    i = 0
    while i < len(kept):
        if result and result[-1][1] >= 100000 and kept[i][1] <= 30000:
            j = i
            while j < len(kept) and kept[j][1] <= 30000 and j - i < 30:
                j += 1
            if j < len(kept) and kept[j][1] >= .9 * result[-1][1]:
                i = j
                continue
        result.append(kept[i])
        i += 1
    return result


def recounted(kept, i):
    """True when the fall at `i` is another provider's count and not a condensation (#1942).
    Kimi can count a quarter fewer tokens than GLM on one conversation. Such a fall is given back in one step when
    the first provider counts again; a condensation is not. Measured on the 702 falls of 15-23/12 at a change of
    provider: what the return gives back, over what the fall took, is 0.9 or more for 149 of them, under 0.8 for
    507 and between for 8; the 38 whose first provider never counted again are kept."""
    before, after = kept[i-1], kept[i]
    if before[2] == after[2]:
        return False
    back = next((j for j in range(i+1, len(kept)) if kept[j][2] == before[2]), None)
    return back is not None and kept[back][1] / kept[back-1][1] * after[1] / before[1] >= .9


def work_between(series, drops):
    """Main-thread requests obtained between each condensation and the next one, in order."""
    at = [t for t, _ in series]
    cut = [bisect.bisect_left(at, d[0]) for d in drops]
    return [b - a for a, b in zip(cut, cut[1:])]


def last_loop(work):
    """(first, last) positions in `work` of the latest run of LOOP_RUN short intervals or more, or None.
    The run goes from the condensation `first` to the condensation `last + 1`."""
    found, start = None, None
    for i, n in enumerate(work):
        if n >= SHORT_WORK:
            start = None
            continue
        start = i if start is None else start
        if i - start + 1 >= LOOP_RUN:
            found = (start, i)
    return found


def saturation(rows):
    found = condensations(rows)
    if found is None:
        return None
    role, series, drops = found
    loop = last_loop(work_between(series, drops))
    drops = [(t, cur) for t, _, cur in drops]
    floor = statistics.median(v for _, v in drops) if drops else None
    intervals = [(b[0]-a[0]).total_seconds()/60 for a,b in zip(drops,drops[1:])]
    span = (series[-1][0]-series[0][0]).total_seconds()/3600
    rate = len(drops)/span if span and len(drops) >= 2 else None
    peak = max(v for _, v in series)
    # THRASH is the loop of #1946, not the rate of compaction-census.py; SAT floor/peak >= .75. Ledger drop-based floor differs from capture census.
    return {'role': role, 'compactions':len(drops), 'floor':floor, 'interval_min':statistics.median(intervals) if intervals else None,
            'rate_h':rate, 'current':series[-1][1], 'peak':peak,
            'thrash':loop is not None,
            'sat':floor is not None and peak>0 and floor/peak>=.75}


def payg_tokens(row):
    """Tokens a PAYG provider bills at full rate: uncached input, cache writes and output.
    Cache reads are left out (billed far lower); no price table, on purpose (inbound-key-usage.py)."""
    if lane_table.plan_of(row.get('model_served') or '') != 'payg':
        return 0
    return sum(int(row.get(k) or 0) for k in ('in', 'cache_create', 'out'))


def payg_weights(lanes):
    """Each lane's share of the fleet's PAYG tokens over the same window; returns the fleet total."""
    total = sum(r.get('payg_tokens', 0) for r in lanes.values())
    for r in lanes.values():
        r['payg_weight'] = r.get('payg_tokens', 0) / total if total else None
    return total


def aggregate(rows, cache, now):
    groups = collections.defaultdict(list)
    for row in rows:
        groups[seat_for(row, cache)].append(row)
    result = {}
    for seat, items in groups.items():
        sessions = collections.defaultdict(list)
        models = collections.Counter()
        providers = collections.Counter()
        for r in items:
            if r.get('session8'):
                sessions[(r.get('machine'), r['session8'])].append(r)
            models[(r.get('role') or '?', r.get('provider') or '?', r.get('model_served') or '?')] += 1
            providers[(r.get('provider') or '?', r.get('model_served') or '?')] += 1
        sats = [] if not is_lane(seat) else [(sid, saturation(rs), max(r['_time'] for r in rs)) for sid,rs in sessions.items()]
        sats = [(sid,s,last) for sid,s,last in sats if s]
        sats.sort(key=lambda x:x[2], reverse=True)
        ctx = sum(sum(int(r.get(k) or 0) for k in ('in','cache_read','cache_create')) for r in items)
        cr = sum(int(r.get('cache_read') or 0) for r in items)
        active = {r.get('session8') for r in items if r.get('session8') and (now-r['_time']).total_seconds()<=3600}
        cron = {r.get('session8') for r in items if r.get('session8') and r.get('workload')=='cron' and (now-r['_time']).total_seconds()<=3600}
        n = len(items)
        result[seat] = {'requests':n, 'out':sum(int(r.get('out') or 0) for r in items), 'context':ctx,
                        'cache_share':cr/ctx if ctx else None,
                        'payg_share':sum(lane_table.plan_of(r.get('model_served') or '')=='payg' for r in items)/n,
                        'payg_tokens':sum(payg_tokens(r) for r in items),
                        'subagent_share':sum(bool(r.get('subagent')) for r in items)/n,
                        'cron_share':sum(r.get('workload')=='cron' for r in items)/n,
                        'errors':sum(r.get('status') not in ('ok', 'success') for r in items),
                        'models':[{'role':a,'provider':b,'model':c,'share':v/n} for (a,b,c),v in models.most_common(3)],
                        'main_provider':{'provider':providers.most_common(1)[0][0][0], 'model':providers.most_common(1)[0][0][1]},
                        'last_minutes':(now-max(r['_time'] for r in items)).total_seconds()/60,
                        'active_sessions':len(active), 'cron_sessions':len(cron), 'session_count':len(sessions),
                        'current_session':sats[0][0][1] if sats else None, 'saturation':sats[0][1] if sats else None,
                        'saturation_sessions':len(sats), 'thrash_count':sum(s['thrash'] for _,s,_ in sats), 'sat_count':sum(s['sat'] for _,s,_ in sats)}
    return result


def payg_alerts(rows, cache, now):
    counts=collections.Counter(); paid=collections.Counter()
    for row in rows:
        if now-dt.timedelta(hours=1) <= row['_time'] <= now:
            seat=seat_for(row,cache)
            counts[seat]+=1
            paid[seat]+=lane_table.plan_of(row.get('model_served') or '') == 'payg'
    return {seat for seat in counts if counts[seat]>=20 and paid[seat]/counts[seat]>=.3}


def offset_text(value, sign=''):
    """A fire's offset to its slot; "—" when no slot precedes it, so the list keeps one entry per fire."""
    return '—' if value is None else sign + str(value)


def render(board):
    def pct(x): return '—' if x is None else f'{100*x:.0f}%'
    def tok(x): return '—' if x is None else f'{x/1000:.0f}k'
    def weight(r):
        share, tokens = r.get('payg_weight'), r.get('payg_tokens')
        if share is None: return '—'
        if not tokens: return '0'
        return (f'{100*share:.0f}%' if share >= .01 else '<1%') + ' · ' + tok(tokens)
    def rate(x): return '—' if x is None else f'{x:.1f}'.replace('.', ',') + '/h'
    def esc(x): return str(x).replace('|', '\\|').replace('\n', ' ')
    def table(headers, rows):
        md = '| ' + ' | '.join(headers) + ' |\n| ' + ' | '.join('---' for _ in headers) + ' |\n'
        md += ''.join('| ' + ' | '.join(esc(v) for v in row) + ' |\n' for row in rows)
        ht = '<div class="scroll"><table><tr>' + ''.join('<th>'+html.escape(h)+'</th>' for h in headers) + '</tr>'
        ht += ''.join('<tr>'+''.join('<td>'+html.escape(str(v))+'</td>' for v in row)+'</tr>' for row in rows) + '</table></div>'
        return md, ht
    def sat_text(r):
        s = r.get('saturation')
        if not s: return '—'
        n = r.get('saturation_sessions', 0)
        flags = f"{r.get('thrash_count',0)}/{n} THRASH, {r.get('sat_count',0)}/{n} SAT"
        interval = f"{round(s['interval_min'])} min" if s['interval_min'] is not None else '—'
        return f"{flags} ; contexte {tok(s['current'])}, pic {tok(s['peak'])}, plancher {tok(s['floor'])}, {rate(s['rate_h'])}, intervalle {interval}"
    lanes=board['lanes']
    active=sorted(((seat,r) for seat,r in lanes.items() if r.get('last_minutes') is not None and r['last_minutes'] <= 180), key=lambda x:x[1]['last_minutes'])
    inactive=sorted((seat,r) for seat,r in lanes.items() if r.get('last_minutes') is None or r['last_minutes'] > 180)
    sh=['Lane','Dernière req.','Cron déclaré · tirs vus','Saturation (session active)','Provider principal 3 h','Poids PAYG 3 h','Sortie 24 h','Poids PAYG 24 h','Productivité 7 j']
    summary=[]; details=[]
    for seat,r in active:
        recent=r.get('recent', {})
        provider=recent.get('main_provider')
        model=(provider['provider']+'@'+provider['model']) if provider else '—'
        summary.append([seat, f"{r['last_minutes']:.0f} min",r.get('cron_display','—'),sat_text(recent),model,weight(recent),tok(r.get('out')),weight(r),r.get('productivity_display','—')])
        details.append([seat,str(r.get('requests',0)),tok(r.get('context')),pct(r.get('cache_share')),pct(r.get('subagent_share')),pct(r.get('cron_share')),str(r.get('errors',0)),str(recent.get('active_sessions',0)),r.get('pulse_display','—')])
    flags=board.get('flags', {})
    intro=[f"Généré UTC : {board['generated_utc']} ; présent : 3 h ; consommation : 24 h",board['sources'], 'Angles morts : trafic AUTONOMOUS et sessions hors hub invisibles ; journal depuis le 15/12 à 06:58 UTC.']
    fleet_payg=board.get('payg_fleet')
    if fleet_payg:
        top=sorted(((seat,r) for seat,r in lanes.items() if r.get('payg_tokens')),key=lambda x:-x[1]['payg_tokens'])[:5]
        intro.append('Poids PAYG = part de la lane dans les tokens PAYG de la flotte sur la même fenêtre (entrée hors cache + écriture de cache + sortie ; lectures de cache exclues ; aucun prix) ; '
                     f"flotte : 3 h {tok(fleet_payg.get('3h'))}, 24 h {tok(fleet_payg.get('24h'))}"
                     + ((' ; 24 h, premières lanes : '+', '.join(f'{seat} {weight(r)}' for seat,r in top)) if top else ''))
    def flag_line(name,seats):
        if name=='éteinte pour passation':
            return name+' : '+', '.join(f"{s} (HANDOVER {lanes.get(s,{}).get('handover_utc','?')})" for s in seats)
        return name+' : '+(', '.join(seats) if seats else 'aucune')
    alert_lines=[flag_line(name,seats) for name,seats in flags.items() if seats or name == 'PAYG ≥ 30 % (1 h)'] or ['Aucune alerte détectée']
    sm,shm=table(sh,summary)
    dm,dh=table(['Lane','Requêtes 24 h','Contexte 24 h','Cache 24 h','Sous-agent 24 h','Cron 24 h','Erreurs 24 h','Sessions actives 1 h','Pulse'],details)
    im,ih=table(['Lane inactive','Dernière req.','Cron déclaré','Passation'],[[seat, ('%.0f min' % r['last_minutes']) if r.get('last_minutes') is not None else 'inconnu',r.get('cron_display','—'),r.get('handover_utc') or '—'] for seat,r in inactive])
    fm,fh=table(['Fournisseur','Modèle','Requêtes','Sortie','Plan'],[[v['provider'],v['model'],v['requests'],tok(v['out']),v['plan']] for v in board.get('fleet',[])])
    def last(values, n=12):
        return ('… ' if len(values) > n else '') + ' '.join(str(v) for v in values[-n:]) if values else '—'
    crons=board.get('crons',[])
    verdicts=collections.Counter(c['verdict'] or 'non déclaré' for c in crons)
    cron_intro=('Verdicts : '+', '.join(f'{v} {n}' for v,n in sorted(verdicts.items()))+'. Heures en UTC ; cron en heure locale du siège (UTC+1) ; tolérance de décalage 30 min ; un tir = requêtes cron séparées de plus de 12 min.') if crons else 'Aucune déclaration de cron lue.'
    cm,ch=table(['Lane','Cron déclaré (id)','Période · voulue','Écart déclaré','Verdict sonde','Tirs vus · sessions','Derniers débuts (UTC)','Décalage au créneau (min)','Intervalles (min)','Lecture'],
        [[c['seat'],' + '.join(f"{e} ({i or '?'})" for e,i in zip(c['expressions'],c['ids'])) or 'non déclaré',
          ' + '.join(p or '?' for p in c['periods']) + ' · ' + (f"{c['nominal_min']:g} min" if c['nominal_min'] else '?'),
          c['gap'] or '—', c['verdict'] or '—', (f"{c['fires']} · {c['sessions']}" if c['fires'] is not None else '—'),
          last(c['starts']), last([offset_text(o, '+') for o in c.get('offsets',[])]), last(c['intervals']), c['reading']] for c in crons])
    md='# Tableau des lanes\n\n'+'\n\n'.join(intro)+'\n\n## Alertes\n\n'+'\n\n'.join(alert_lines)+'\n\n## Synthèse\n\n'+sm+'\n## Crons\n\n'+cron_intro+'\n\n'+cm+'\n## Détail\n\n'+dm+'\n## Lanes inactives\n\n'+im+'\n## Flotte par fournisseur et modèle\n\n'+fm
    ht='<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tableau des lanes</title><style>body{font:15px system-ui;margin:1em}.scroll{overflow-x:auto}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:.4em;vertical-align:top}th{background:#eee}td:first-child{white-space:nowrap}</style><h1>Tableau des lanes</h1>' + ''.join('<p>'+html.escape(x)+'</p>' for x in intro) + '<h2>Alertes</h2>'+''.join('<p>'+html.escape(x)+'</p>' for x in alert_lines)+'<h2>Synthèse</h2>'+shm+'<h2>Crons</h2><p>'+html.escape(cron_intro)+'</p>'+ch+'<h2>Détail</h2>'+dh+'<h2>Lanes inactives</h2>'+ih+'<h2>Flotte par fournisseur et modèle</h2>'+fh+'</html>'
    return md,ht


REPOS = ['jsboige/claudish', 'jsboige/CoursIA', 'jsboige/roo-extensions', 'jsboige/vllm', 'ArgumentumGames/Argumentum']


def cron_period(expression):
    """Return the period, or the cyclic gaps, of a supported daily minute/hour cron expression."""
    gaps = cron_gaps(expression)
    if not gaps: return None
    if len(set(gaps)) == 1: return f'{gaps[0]} min'
    return 'irrégulière ('+' / '.join((str(gap//60)+' h') if gap%60==0 else (str(gap)+' min') for gap in gaps)+')'


def cron_gaps(expression):
    """Minutes between consecutive slots over one day, the last gap wrapping past midnight."""
    fields = expression.split()
    if len(fields) != 5 or fields[2:] != ['*', '*', '*']:
        return None
    def values(field, maximum):
        result=set()
        for piece in field.split(','):
            base, sep, step = piece.partition('/')
            stride = int(step) if sep else 1
            if stride <= 0: raise ValueError('step')
            if base == '*': lo, hi = 0, maximum
            elif '-' in base: lo, hi = map(int, base.split('-'))
            elif base.isdigit() and not sep: lo = hi = int(base)
            else: raise ValueError('field')
            if not 0 <= lo <= hi <= maximum: raise ValueError('bounds')
            result.update(range(lo, hi + 1, stride))
        return result
    try:
        minutes=values(fields[0],59); hours=values(fields[1],23)
    except (ValueError,TypeError):
        return None
    ordered=sorted(hour*60+minute for hour in hours for minute in minutes)
    if not ordered: return None
    return [b-a for a,b in zip(ordered,ordered[1:]+[ordered[0]+1440])]


def cron_expression(info):
    jobs = [c for c in info.get('crons', []) if isinstance(c, dict) and c.get('expr')]
    return ' + '.join(str(c['expr']) for c in jobs) if jobs else 'inconnu'


def period_minutes(expression):
    period = cron_period(expression)
    return int(period[:-4]) if period and period.endswith(' min') and period[:-4].isdigit() else None


def midnight_short_step(expression, nominal):
    """True for a step that does not divide 24 h (`41 */5`): every gap is the wanted one except a shorter step across midnight."""
    gaps = cron_gaps(expression)
    return bool(gaps) and len(gaps) > 1 and all(g == nominal for g in gaps[:-1]) and gaps[-1] < nominal


def cron_rows(declared, observed, probe_ok):
    """One row per seat: declared crons, wanted cadence, and what the probe saw in the ledger window."""
    seats = declared.get('seats', {}) if isinstance(declared, dict) else {}
    seats = {k: v for k, v in seats.items() if isinstance(v, dict)}
    observed = observed if isinstance(observed, dict) else {}
    seen = {s for s, o in observed.items() if isinstance(o, dict) and o.get('sessions')}
    rows = []
    anonymous = collections.defaultdict(list)
    for seat in sorted(seen - set(seats)):
        machine, _, workspace = seat.partition(':')
        if workspace.startswith('?'): anonymous[machine].append(seat)
    for seat in sorted(set(seats) | seen, key=lambda x: (x not in seats, x)):
        if any(seat in v for v in anonymous.values()): continue
        info = seats.get(seat, {})
        jobs = [c for c in info.get('crons', []) if isinstance(c, dict) and isinstance(c.get('expr'), str)]
        nominal = (info.get('nominal') or {}).get('period_min')
        nominal = nominal if isinstance(nominal, (int, float)) and nominal > 0 else None
        obs = observed.get(seat) if isinstance(observed.get(seat), dict) else {}
        sessions = [s for s in obs.get('sessions', []) if isinstance(s, dict)]
        fires = []
        for s in sessions:
            for f in s.get('fires', []):
                start, end = timestamp((f or {}).get('start')), timestamp((f or {}).get('end'))
                if start and end: fires.append((start, end))
        fires.sort()
        starts = [a for a, _ in fires]
        longest = round(max(((b - a).total_seconds() / 60 for a, b in fires), default=0))
        intervals = [round((b - a).total_seconds() / 60) for a, b in zip(starts, starts[1:])]
        decl = obs.get('declared') if isinstance(obs.get('declared'), dict) else {}
        slots = sorted(t for t in (timestamp(x) for x in decl.get('expected_slots', []) if isinstance(x, str)) if t)
        # One value per fire, aligned with starts: a fire with no slot before it (the window opens
        # past the day's first slot) carries None, rendered "—", never a shifted rank.
        offsets = []
        for a in starts:
            before = [x for x in slots if x <= a]
            offsets.append(round((a - before[-1]).total_seconds() / 60) if before else None)
        verdict = decl.get('verdict') if probe_ok else None
        periods = [period_minutes(c['expr']) for c in jobs]
        wanted = nominal or next((p for p in periods if p), None)
        gap = info.get('gap') if isinstance(info.get('gap'), str) else None
        if nominal and periods and periods[0] and periods[0] != nominal:
            gap = (gap + ' ; ' if gap else '') + f'déclaré {periods[0]} min ≠ voulu {nominal:g} min'
        elif nominal and jobs and not periods[0] and not midnight_short_step(jobs[0]['expr'], nominal):
            shape = cron_period(jobs[0]['expr']) or 'expression non lue'
            gap = (gap + ' ; ' if gap else '') + f'déclaré {shape} ≠ voulu {nominal:g} min'
        elif nominal and not jobs:
            gap = (gap + ' ; ' if gap else '') + f'aucun cron déclaré, voulu {nominal:g} min'
        if not probe_ok: reading = 'tirs non mesurés : sonde absente (#1748)'
        elif not jobs: reading = 'cron vu dans le journal mais non déclaré' if fires else 'aucun cron déclaré ni vu dans le journal'
        elif not fires: reading = 'aucun tir cron vu dans le journal (lane muette, AUTONOMOUS ou hors hub)'
        elif verdict == 'match': reading = 'conforme'
        elif wanted and longest >= wanted: reading = f'cycle plus long que la cadence : requêtes marquées cron sans pause de 12 min sur {longest} min, tirs indiscernables'
        elif verdict == 'unobservable' and decl.get('eligible_slots', 0) < 2: reading = 'moins de 2 créneaux attendus dans la fenêtre du journal'
        elif verdict == 'unobservable': reading = 'non mesurable (activité continue)'
        elif verdict == 'mismatch': reading = 'écart : tir hors créneau ou créneau sans tir' + (f" ({decl['late_clusters']} tir(s) en retard de plus d'une demi-période)" if decl.get('late_clusters') else '')
        else: reading = verdict or 'expression non lue par la sonde'
        if probe_ok and len(jobs) > 1: reading += f' ; seul le 1er des {len(jobs)} crons est sondé'
        rows.append({'seat': seat, 'ids': [c.get('id') for c in jobs], 'expressions': [c['expr'] for c in jobs],
                     'periods': [cron_period(c['expr']) for c in jobs], 'nominal_min': nominal,
                     'nominal_source': (info.get('nominal') or {}).get('source'), 'gap': gap,
                     'reported_utc': info.get('reported_utc'), 'verdict': verdict if probe_ok else 'sonde absente',
                     'sessions': len(sessions), 'fires': len(fires) if probe_ok else None,
                     'starts': [a.strftime('%d/%m %H:%M') for a in starts], 'intervals': intervals,
                     'offsets': offsets, 'longest_fire_min': longest, 'reading': reading})
    for machine, group in sorted(anonymous.items()):
        sessions = [s for seat in group for s in observed[seat].get('sessions', []) if isinstance(s, dict)]
        n = sum(len(s.get('fires', [])) for s in sessions)
        rows.append({'seat': machine + ':(sessions non attribuées)', 'ids': [], 'expressions': [], 'periods': [],
                     'nominal_min': None, 'nominal_source': None, 'gap': None, 'reported_utc': None, 'verdict': None,
                     'sessions': len(sessions), 'fires': n, 'starts': [], 'intervals': [], 'offsets': [], 'longest_fire_min': None,
                     'reading': f'{len(group)} session(s) cron sans workspace connu : ' + ' '.join(seat.split(':?', 1)[1] for seat in group)})
    return rows


def declarations_text(data):
    lines = []
    for seat, info in sorted(data.get('seats', {}).items()):
        if not isinstance(info, dict):
            continue
        for cron in info.get('crons', []):
            if isinstance(cron, dict) and cron.get('recurring') is not False and isinstance(cron.get('expr'), str):
                lines.append(seat + '=' + cron['expr'].replace('\n', ' '))
                break
    return '\n'.join(lines) + ('\n' if lines else '')


def pr_lanes(pr):
    import re
    result = set()
    for commit in pr.get('commits', []):
        if not isinstance(commit, dict):
            continue
        text = '\n'.join(str(commit.get(k) or '') for k in ('messageHeadline','messageBody','message'))
        for match in re.finditer(r'(?im)^Lane:\s*([^\s]+)\s*$', text):
            result.add(match.group(1))
    return result


def productivity(now, cachefile):
    import concurrent.futures
    import re
    try: cache=json.loads(cachefile.read_text(encoding='utf-8'))
    except (OSError,ValueError): cache={}
    result={}; states=[]
    def fetch(repo):
        saved=cache.get(repo,{})
        at=timestamp(saved.get('at'))
        if at and 0 <= (now-at).total_seconds()<3600 and isinstance(saved.get('commits'),list):
            return repo,saved['commits'],'cache %d min' % ((now-at).total_seconds()/60),False
        since=(now-dt.timedelta(days=7)).isoformat().replace('+00:00','Z')
        try:
            branch = 'master' if repo == 'ArgumentumGames/Argumentum' else 'main'
            p=subprocess.run(['gh','api',f'repos/{repo}/commits?sha={branch}&since={since}&per_page=100','--paginate','--slurp'],capture_output=True,text=True,encoding='utf-8',timeout=GH_TIMEOUT_S)
            if p.returncode: raise ValueError('gh failed')
            pages=json.loads(p.stdout)
            if not isinstance(pages,list) or not all(isinstance(page,list) for page in pages): raise ValueError('schema')
            return repo,[item for page in pages for item in page],'ok',True
        except (OSError,ValueError,subprocess.TimeoutExpired):
            if at and isinstance(saved.get('commits'),list):
                return repo,saved['commits'],'cache périmé %d min' % ((now-at).total_seconds()/60),False
            return repo,[],'indisponible',False
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(REPOS)) as pool:
        responses=list(pool.map(fetch,REPOS))
    for repo,commits,state,fresh in responses:
        states.append(repo+' '+state)
        if fresh: cache[repo]={'at':now.isoformat(),'commits':commits}
        for item in commits:
            commit=item.get('commit') or {}; message=commit.get('message') or ''
            date=timestamp((commit.get('committer') or {}).get('date'))
            if not date or not now-dt.timedelta(days=7)<=date<=now: continue
            seats=set(re.findall(r'(?im)^Lane:\s*([^\s]+)\s*$',message)) or {repo+':(non attribué)'}
            is_pr=bool(re.search(r'\(#\d+\)\s*$',message.splitlines()[0] if message else ''))
            for seat in seats:
                entry=result.setdefault(seat,{'commits_7d':0,'commits_24h':0,'pr_7d':0,'pr_24h':0})
                entry['commits_7d']+=1; entry['pr_7d']+=is_pr
                if date>=now-dt.timedelta(hours=24): entry['commits_24h']+=1; entry['pr_24h']+=is_pr
    atomic(cachefile,json.dumps(cache,ensure_ascii=False))
    return result,' ; '.join(states)


def probe_sessions(cache):
    """The whole session map, not the sessions of this pass alone: a cron session that went quiet
    an hour ago must still be attributed, else its fires land on an anonymous `?session` seat."""
    sessions={}
    for key,value in cache.items():
        machine,_,sid=key.partition(':')
        workspace=value.get('workspace') if isinstance(value,dict) else None
        if sid and isinstance(workspace,str) and workspace:
            workspace=SESSION_FOLDS.get((machine,sid),FOLDS.get((machine,workspace),workspace))
            sessions[f'{machine}:{workspace}:{sid}']={'n':1}
    return {'sessions':sessions}


def refold(seats):
    """Re-key probe seats with the board's own fold, merging seats that fold together."""
    result={}
    for seat,data in seats.items():
        machine,_,workspace=seat.partition(':')
        key=seat if workspace.startswith('?') else machine+':'+fold(machine,workspace,'')
        if not isinstance(data,dict): continue
        if key in result:
            result[key]['sessions']=result[key].get('sessions',[])+data.get('sessions',[])
            if data.get('declared'): result[key]['declared']=data['declared']
        else:
            result[key]=dict(data)
    return result


def probe(paths, cache, declarations, tmp):
    script=ROOT/'cron-fire-probe.py'
    if not script.exists(): return {}, 'sonde absente (#1748)'
    usable=[str(x) for x in paths if x.exists()]
    if not usable: return {}, 'sonde : journaux absents'
    decl=Path(tmp)/'declared.txt'; decl.write_text(declarations_text(declarations),encoding='utf-8')
    sess=Path(tmp)/'probe-sessions.json'; sess.write_text(json.dumps(probe_sessions(cache)),encoding='utf-8')
    out=Path(tmp)/'probe.json'
    cmd=[sys.executable,str(script),'--gap','12','--declared',str(decl),'--json',str(out),'--sessions',str(sess)]
    cmd += usable
    try:
        p=subprocess.run(cmd,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=PROBE_TIMEOUT_S)
        if p.returncode: return {}, 'sonde : échec code '+str(p.returncode)
        data=json.loads(out.read_text(encoding='utf-8'))
        if not isinstance(data.get('seats'),dict): raise ValueError('schema')
        return refold(data['seats']), 'sonde #1748 présente (verdicts en revue)'
    except (OSError,ValueError,subprocess.TimeoutExpired):
        return {}, 'sonde : sortie illisible'


def pulse():
    path=HOME/'lane-pulse.jsonl'
    try:
        spec=importlib.util.spec_from_file_location('lane_pulse', ROOT/'lane-pulse.py')
        mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        records=mod.read_file(path)
        return records
    except (OSError,ValueError,TypeError):
        return None


def write_xlsx(path, board, declared):
    """Export the structured snapshot without making spreadsheets mandatory."""
    try:
        from openpyxl import Workbook
        from openpyxl.utils import get_column_letter
    except ImportError:
        print('XLSX ignoré : openpyxl indisponible', file=sys.stderr)
        return False
    try:
        wb = Workbook()
        ws = wb.active
        ws.title = 'Synthese'
        ws.append(['Lane', 'Dernière req. (min)', 'Cron déclaré · tirs vus', 'THRASH sessions',
                   'SAT sessions', 'Sessions saturation', 'Contexte', 'Pic', 'Plancher',
                   'Taux/h', 'Intervalle (min)', 'Provider principal 3 h', 'Poids PAYG 3 h',
                   'Tokens PAYG 3 h (hors lecture cache)', 'Sortie 24 h (tokens)', 'Poids PAYG 24 h',
                   'Tokens PAYG 24 h (hors lecture cache)', 'Commits 7 j', 'PR 7 j',
                   'Expression cron', 'Période nominale (min)'])
        active = sorted(((seat, r) for seat, r in board['lanes'].items()
                         if r.get('last_minutes') is not None and r['last_minutes'] <= 180),
                        key=lambda item: item[1]['last_minutes'])
        for seat, r in active:
            rec = r.get('recent', {})
            sat = rec.get('saturation') or {}
            provider = rec.get('main_provider')
            info = declared.get('seats', {}).get(seat, {})
            prod = r.get('productivity', {})
            ws.append([seat, r['last_minutes'], r.get('cron_display'), rec.get('thrash_count'),
                       rec.get('sat_count'), rec.get('saturation_sessions'), sat.get('current'),
                       sat.get('peak'), sat.get('floor'), sat.get('rate_h'), sat.get('interval_min'),
                       provider['provider'] + '@' + provider['model'] if provider else None,
                       rec.get('payg_weight'), rec.get('payg_tokens'), r.get('out'),
                       r.get('payg_weight'), r.get('payg_tokens'),
                       prod.get('commits_7d', 0), prod.get('pr_7d', 0),
                       cron_expression(info), (info.get('nominal') or {}).get('period_min')])
            for col in (13, 16): ws.cell(ws.max_row, col).number_format = '0%'
        alerts = wb.create_sheet('Alertes')
        alerts.append(['Alerte', 'Lane'])
        for flag, seats in board.get('flags', {}).items():
            for seat in seats: alerts.append([flag, seat])
        crons = wb.create_sheet('Crons')
        crons.append(['Lane', 'ID', 'Expression', 'Période (min)', 'Période nominale (min)', 'Source nominale', 'Écart', 'Notes',
                      'Verdict sonde', 'Tirs vus', 'Sessions cron', 'Débuts (UTC)', 'Décalage au créneau (min)', 'Intervalles (min)', 'Plus long tir (min)', 'Lecture', 'Relevé UTC'])
        observed = {c['seat']: c for c in board.get('crons', [])}
        for seat, info in sorted(declared.get('seats', {}).items()):
            if not isinstance(info, dict): continue
            nominal = info.get('nominal') or {}
            o = observed.get(seat, {})
            probe_cols = [o.get('verdict'), o.get('fires'), o.get('sessions'), ' '.join(o.get('starts', [])) or None,
                          ' '.join(offset_text(v) for v in o.get('offsets', [])) or None,
                          ' '.join(str(v) for v in o.get('intervals', [])) or None, o.get('longest_fire_min'),
                          o.get('reading'), info.get('reported_utc')]
            # The md table's gap (registry note + computed declared-vs-wanted), and one row even for a
            # seat with a wanted cadence and no cron: the sheet lists the same seats as the md table.
            gap = o['gap'] if 'gap' in o else info.get('gap')
            jobs = [cron for cron in info.get('crons', []) if isinstance(cron, dict)] or [{}]
            for cron in jobs:
                crons.append([seat, cron.get('id'), cron.get('expr'), period_minutes(cron.get('expr') or '') if cron else None,
                              nominal.get('period_min'), nominal.get('source'), gap, info.get('notes')] + probe_cols)
        for seat, o in sorted(observed.items()):
            if seat not in declared.get('seats', {}):
                crons.append([seat, None, None, None, None, None, None, None, o.get('verdict'), o.get('fires'), o.get('sessions'),
                              ' '.join(o.get('starts', [])) or None, ' '.join(offset_text(v) for v in o.get('offsets', [])) or None,
                              ' '.join(str(v) for v in o.get('intervals', [])) or None,
                              o.get('longest_fire_min'), o.get('reading'), None])
        sources = wb.create_sheet('Sources')
        sources.append(['Source', 'Valeur'])
        sources.append(['generated_utc', board['generated_utc']])
        sources.append(['Journal, GitHub et durées', board['sources']])
        sources.append(['Angles morts', 'Trafic AUTONOMOUS et sessions hors hub invisibles ; journal depuis le 15/12 à 06:58 UTC.'])
        for sheet in wb:
            sheet.freeze_panes = 'A2'
            sheet.auto_filter.ref = sheet.dimensions
            for col in sheet.columns:
                width = min(60, max(12, max(len(str(cell.value or '')) for cell in col) + 2))
                sheet.column_dimensions[get_column_letter(col[0].column)].width = width
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=path.parent, prefix='.lane-board-', suffix='.xlsx')
        os.close(fd)
        try:
            wb.save(name)
            os.replace(name, path)
        finally:
            if os.path.exists(name): os.unlink(name)
        return True
    except OSError as exc:
        # A locked workbook (open in Excel) or a cloud-drive sync error must
        # not fail the hourly run: MD/HTML/JSON are already written.
        print(f'XLSX ignoré : écriture impossible ({path}) : {exc}', file=sys.stderr)
        return False


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--hours', type=float, choices=[24], default=24, help='consumption window is fixed at 24 hours')
    p.add_argument('--out-dir', type=Path, default=HOME/'lane-board')
    p.add_argument('--publish-dir', type=Path, default=Path('G:/Mon Drive/Backups-Cloud/claudish/lane-board'))
    p.add_argument('--dashboards-dir', type=Path, default=DASHBOARDS_DIR, help='RooSync shared-state dashboards, read for the [HANDOVER] posts of silent lanes (#1762)')
    args = p.parse_args()
    if args.hours <= 0:
        p.error('hours must be positive')
    started=time.monotonic(); now=dt.datetime.now(UTC)
    cachefile=HOME/'lane-board/session-map.json'
    try: cache=json.loads(cachefile.read_text(encoding='utf-8'))
    except (OSError,ValueError): cache={}
    if not cache:
        legacy=HOME/'lane-board/session-ws.json'
        try:
            old=json.loads(legacy.read_text(encoding='utf-8'))
            observed_at=dt.datetime.fromtimestamp(legacy.stat().st_mtime,UTC).isoformat()
            cache={key:{'workspace':max(value,key=value.get),'first_seen':observed_at,'last_seen':observed_at} for key,value in old.items() if isinstance(value,dict) and value}
        except (OSError,ValueError,TypeError): pass
    timings={}
    # Read before the session pass: merge_sessions keeps a declared lane against a worktree folder.
    try:
        declared=json.loads((HOME/'cron-declared.json').read_text(encoding='utf-8'))
        if declared.get('schema') != 'cron-declared/1' or not isinstance(declared.get('seats'),dict): raise ValueError('schema')
        declared_status='déclarations '+str(declared.get('updated_utc','inconnu'))
    except (OSError,ValueError,AttributeError):
        declared={}; declared_status='déclarations absentes ou illisibles'
    with tempfile.TemporaryDirectory(prefix='lane-board-') as tmp:
        t=time.monotonic(); paths=files_for_window(now,24)
        rows,stats=read_ledger(paths,now,24)
        seats=set(declared.get('seats',{}))
        names=[entry['workspace'] for entry in cache.values() if isinstance(entry,dict) and isinstance(entry.get('workspace'),str)]
        sessions=ledger_sessions(rows,names)
        merge_sessions(cache,sessions,now,seats)
        located={tuple(key.split(':',2)[::2]) for key in sessions}
        unlocated={(r.get('machine'),r['session8']) for r in rows if r.get('session8') and not r.get('workspace')}-located
        live_status=f'du journal, {len(located)} sessions, {len(unlocated)} sans dossier'
        try: atomic(cachefile,json.dumps(cache,ensure_ascii=False))
        except OSError: live_status+=' (carte non écrite)'
        lanes=aggregate(rows,cache,now)
        recent=aggregate([r for r in rows if r['_time']>=now-dt.timedelta(hours=3)],cache,now)
        payg_fleet={'24h':payg_weights(lanes),'3h':payg_weights(recent)}
        for seat,r in lanes.items(): r['recent']=recent.get(seat,{})
        timings['journal']=time.monotonic()-t
        t=time.monotonic()
        observed,probe_status=probe(paths,cache,declared,tmp)
        timings['crons']=time.monotonic()-t
        t=time.monotonic(); prod,gh_status=productivity(now,HOME/'lane-board/gh-cache.json'); timings['productivité']=time.monotonic()-t
        t=time.monotonic()
        pulse_data=pulse(); pulse_reading=None
        if pulse_data:
            records,_=pulse_data
            valid=[r for r in records if r['until']<=now]
            if valid:
                day=max(r['since'] for r in valid)
                pulse_reading=max((r for r in valid if r['since']==day),key=lambda r:r['at'])
        cache_seats={key.split(':',1)[0]+':'+fold(key.split(':',1)[0],value.get('workspace'),key.split(':',1)[1]) for key,value in cache.items() if ':' in key and isinstance(value,dict) and value.get('workspace')}
        for seat in set(declared.get('seats',{})) | set(prod) | cache_seats:
            lanes.setdefault(seat,{'requests':0,'payg_share':None,'last_minutes':None,'models':[],'recent':{}})
        flags={name:[] for name in ('THRASH','SAT','PAYG ≥ 30 % (1 h)','split-brain','silencieuse','éteinte pour passation')}
        payg_seats=payg_alerts(rows,cache,now)
        # Silent seats only: the dashboard files are read when there is at least one to tell apart.
        silent=[seat for seat,r in lanes.items()
                if isinstance(r.get('last_minutes'),(int,float))
                and isinstance(((declared.get('seats',{}).get(seat,{}) or {}).get('nominal') or {}).get('period_min'),(int,float))
                and ((declared.get('seats',{}).get(seat,{}) or {}).get('nominal') or {}).get('period_min')>0
                and r['last_minutes']>2*((declared.get('seats',{}).get(seat,{}) or {}).get('nominal') or {}).get('period_min')]
        handover={}
        if silent:
            t=time.monotonic(); handover=handover_seats(silent,now,args.dashboards_dir); timings['passation']=time.monotonic()-t
        flags.update(silent_flags(silent,handover))
        fleet=collections.defaultdict(lambda: {'requests':0,'out':0})
        for r in rows:
            key=(r.get('provider') or '?',r.get('model_served') or '?'); fleet[key]['requests']+=1; fleet[key]['out']+=int(r.get('out') or 0)
        for seat,r in lanes.items():
            info=declared.get('seats',{}).get(seat,{})
            nominal=info.get('nominal') or {}
            period=nominal.get('period_min')
            nominal_text=f'{period:g} min' if isinstance(period,(int,float)) else '? min'
            jobs=[c['expr'] for c in info.get('crons',[]) if isinstance(c,dict) and isinstance(c.get('expr'),str)]
            expression=' + '.join(f"{expr} ({cron_period(expr) or nominal_text})" for expr in jobs) if jobs else f'inconnu ({nominal_text})'
            obs=observed.get(seat,{})
            fires=sum(len(s.get('fires',[])) for s in obs.get('sessions',[]) if isinstance(s,dict)) if isinstance(obs,dict) and obs else None
            verdict=(obs.get('declared') or {}).get('verdict') if isinstance(obs,dict) and obs else None
            r['cron_display']=f"{expression} · tirs {fires if fires is not None else 'inconnus'}"+(f' · {verdict}' if verdict else '')
            pr=prod.get(seat,{})
            r['productivity']=pr
            r['productivity_display']=f"{pr.get('commits_7d',0)} commits · {pr.get('pr_7d',0)} PR" + (' (partiel)' if 'indisponible' in gh_status else '')
            r['pulse_display']=(str(pulse_reading['since'].date())+' : '+str(pulse_reading['byAuthor'].get(seat,0))+' messages tous tags ; DONE/BLOCKED inconnus') if pulse_reading else 'indisponible'
            rec=r.get('recent',{}); last=r.get('last_minutes')
            if seat in handover: r['handover_utc']=handover[seat]
            conditions={'THRASH':rec.get('thrash_count',0)>0,'SAT':rec.get('sat_count',0)>0,'PAYG ≥ 30 % (1 h)':seat in payg_seats,'split-brain':rec.get('cron_sessions',0)>=2}
            for name,yes in conditions.items():
                if yes: flags[name].append(seat)
        last_ledger=max((r['_time'] for r in rows),default=None)
        ledger_age=('%d min' % ((now-last_ledger).total_seconds()/60)) if last_ledger else 'inconnu'
        unknown_plan=sum(lane_table.plan_of(r.get('model_served') or '')=='unknown' for r in rows)
        timings['assemblage']=time.monotonic()-t
        timing_text=' ; '.join(k+' '+('%.1f' % v).replace('.',',')+' s' for k,v in timings.items())
        board={'generated_utc':now.isoformat(),'hours':24,'sources':f"Journal : {stats['lines']} lignes, {stats['malformed']} malformées, {len(stats['missing'])} fichiers absents, dernière requête {ledger_age} ; {unknown_plan} plans inconnus ; attribution {live_status} ; {declared_status} ; {probe_status} ; GitHub REST : {gh_status} ; durées : {timing_text}", 'stats':stats,'timings':timings,'lanes':lanes,'payg_fleet':payg_fleet,'flags':flags,'fleet':[{'provider':a,'model':b,'plan':lane_table.plan_of(b),**v} for (a,b),v in sorted(fleet.items())],'crons':cron_rows(declared,observed,bool(observed))}
        md,ht=render(board)
        for name,text in [('lane-board.md',md),('lane-board.html',ht),('lane-board.json',json.dumps(board,ensure_ascii=False,indent=2))]: atomic(args.out_dir/name,text)
        write_xlsx(args.out_dir/'lane-board.xlsx', board, declared)
        if args.publish_dir.drive and not Path(args.publish_dir.drive+'/').exists(): print('Publication ignorée : lecteur G: absent',file=sys.stderr)
        else:
            for name,text in [('lane-board.md',md),('lane-board.html',ht)]: atomic(args.publish_dir/name,text)
            write_xlsx(args.publish_dir/'lane-board.xlsx', board, declared)
    print(f"{len(lanes)} lanes ; {timing_text} ; total {time.monotonic()-started:.1f}s")


if __name__ == '__main__': main()
