#!/usr/bin/env python3
"""One plan week of the hub's usage, as a snapshot that can be replayed (#1726).

Each plan has its own week, ending at the reset its provider announces. For the last week closed at `--at`,
the snapshot gives `machine:workspace` x role x payer (upstream attempts and tokens, from the usage store),
the percent readings `plan-quotas.py` recorded, each at its own time, and what neither of them can see.

It reads two local files and asks no provider: replaying an old snapshot is not a fresh measurement.

Run on the hub seat:
  python scripts/plan-week-snapshot.py --out <snapshot.json>        every plan, its last closed week
  python scripts/plan-week-snapshot.py --plan minimax --at 2026-12-29T12:00Z
  python scripts/plan-week-snapshot.py --replay <snapshot.json>     the same weeks, computed again and compared

Exit 0: printed, or the replay is identical. 1: the replay differs. 2: the ask is wrong or a file cannot be
read. 3: no weekly reset is recorded for a plan asked, so its week cannot be placed.

No provider figure goes on GitHub: the snapshot is a local file.
"""
import argparse
import datetime as dt
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import sqlite3
import sys

_HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, _HERE / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


export = _load('hub_traffic_export', 'hub-traffic-export.py')
quotas = _load('plan_quotas', 'plan-quotas.py')
usage_store, usage_query = export.usage_store, export.usage_query
# usage-query.py loads its own copy of usage_store.py, so its refusal is a second class.
STORE_ERRORS = (usage_store.StoreError, usage_query.usage_store.StoreError)

SCHEMA = 'plan-week/1'
UTC = dt.timezone.utc
WEEK = dt.timedelta(days=7)
# A reading, or the oldest line of the store, further than this from the bound it should reach is said.
EDGE_S = 3600
NOT_OBSERVED = ('usage that never crossed the hub (direct provider clients, provider cloud agents, autonomous '
                'sidecars) is unknown, not zero')
MEASURES = ('attempts', 'in', 'cache_read', 'cache_create', 'out')


def stamp(moment):
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


def _family(plan):
    dims = usage_store._dims()
    return {'zai': dims.ZAI, 'minimax': dims.MINIMAX, 'kimi': dims.KIMI, 'anthropic': dims.ANTHROPIC,
            'openai': dims.OPENAI}.get(plan.split(' #')[0])


def weekly_rows(history, at):
    """{plan: its weekly readings recorded at or before `at`}, for the plans the ledger can name."""
    found = {}
    for row in quotas.load(history, at - 6 * WEEK):
        if row['t'] <= at and row.get('window') == 'semaine' and _family(row['plan']):
            found.setdefault(row['plan'], []).append(row)
    return found


def week_of(rows, at):
    """(start, end, flags) of the last week closed at `at`, or None when no row announced a reset.

    The end is the latest announced reset, moved back by whole weeks until it is behind `at`."""
    resets = [quotas.instant(row['reset']) for row in rows if row.get('reset')]
    if not resets:
        return None
    anchor = max(resets)
    end = anchor + WEEK * math.floor((at - anchor) / WEEK)
    seen = [reset for reset in resets if abs((reset - end).total_seconds()) <= quotas.SAME_RESET_S]
    flags = [] if seen else ['reset_inferred']
    end = max(seen) if seen else end
    start = end - WEEK
    margin = dt.timedelta(seconds=quotas.SAME_RESET_S)
    if any(start + margin < reset < end - margin for reset in resets):
        flags.append('reset_moved_inside_the_week')
    return start, end, flags


def readings_of(rows, start, end):
    """(summary, digest, flags) of the percents that count this week: read inside it, announcing its end."""
    counted = {}
    for row in rows:
        seen = quotas.instant(row.get('seen')) or row['t']
        if start <= seen < end and row.get('reset') and quotas.same_reset(row['reset'], stamp(end)):
            counted[stamp(seen)] = row['used']
    points = [{'at': at, 'used': used} for at, used in sorted(counted.items())]
    flags = []
    if not points:
        flags.append('no_reading')
    else:
        if (quotas.instant(points[0]['at']) - start).total_seconds() > EDGE_S:
            flags.append('first_reading_late')
        if (end - quotas.instant(points[-1]['at'])).total_seconds() > EDGE_S:
            flags.append('last_reading_early')
    if quotas.early_resets([row for row in rows if start <= row['t'] < end]):
        flags.append('counter_fell_before_its_reset')
    summary = {'count': len(points), 'first': points[0] if points else None,
               'last': points[-1] if points else None}
    return summary, hashlib.sha256(json.dumps(points).encode('ascii')).hexdigest(), flags


def ledger_of(db, family, start, end, session_map=None):
    """The week's lines of one provider family, and what the store holds of the week as a whole."""
    dims = usage_store._dims()
    first_s, end_s = int(start.timestamp()), int(end.timestamp())
    first_hour = export._hour(start)
    after_hour = export._hour(end + dt.timedelta(seconds=3599))
    label = None
    if session_map:
        label = export._session_lanes(db, session_map, first_hour, after_hour)[1]
        if label is None:
            raise ValueError('the session map %s names no session: run without --session-map' % session_map)
    digest, groups, seen, lines, unnamed = hashlib.sha256(), {}, set(), 0, 0
    previous, silence = first_s, 0
    conn = usage_query._open(str(db))
    try:
        fold = usage_store.meta_get(conn, 'fold', {})
        fleet = usage_store.meta_get(conn, 'fleet')
        oldest = conn.execute('SELECT MIN("ts_s") FROM requests').fetchone()[0]
        errors = conn.execute('SELECT COUNT(*) FROM parse_errors WHERE hour >= ? AND hour < ?',
                              (first_hour, after_hour)).fetchone()[0]
        for (machine, ws_raw, cwd_tail, session, provider, model, parser, role_raw, model_req,
             n_in, cache_read, cache_create, n_out, ts_s, line_hash) in conn.execute(
                'SELECT "machine", "workspace", "cwd_tail", "session8", "provider", "model_served", "parser",'
                ' "role", "model_req", "in", "cache_read", "cache_create", "out", "ts_s", "line_hash"'
                ' FROM requests WHERE "ts_s" >= ? AND "ts_s" < ? ORDER BY "ts_s", "line_hash"', (first_s, end_s)):
            lines += 1
            silence, previous = max(silence, ts_s - previous), ts_s
            if machine is not None:
                seen.add(machine)
            if dims.provider_family(provider, model, parser) != family:
                continue
            digest.update(line_hash)
            machine = '(none)' if machine is None else machine
            workspace = dims.workspace(ws_raw, cwd_tail, fold)
            lane = (label(machine, workspace, export._stated(ws_raw), session) if label
                    else '%s:%s' % (machine, workspace))
            unnamed += lane.endswith((':' + dims.NO_WORKSPACE, ':' + dims.WORKTREE_CLASS))
            key = (lane, dims.role(role_raw, model_req), dims.payer_class(family, provider))
            total = groups.setdefault(key, [0, None, None, None, None])
            total[0] += 1
            for at, value in enumerate((n_in, cache_read, cache_create, n_out), 1):
                usage_store._add(total, at, value)
    finally:
        conn.close()
    silence = max(silence, end_s - previous)
    usage = [dict(zip(('lane', 'role', 'payer'), key), **dict(zip(MEASURES, total)))
             for key, total in sorted(groups.items(), key=lambda item: (-item[1][0], str(item[0])))]
    held = {'lines': lines, 'longest_silence_s': silence, 'parse_errors': errors, 'unnamed_attempts': unnamed,
            'blind': None if fleet is None else [m for m in fleet if m not in seen]}
    flags = []
    if oldest is None or oldest > first_s + EDGE_S:
        flags.append('store_starts_after_the_week')
    if silence > EDGE_S:
        flags.append('ledger_silent_over_1h')
    if errors:
        flags.append('parse_errors')
    if fleet is None:
        flags.append('fleet_not_declared')
    elif held['blind']:
        flags.append('blind_machines')
    return usage, held, digest.hexdigest(), flags


def plan_week(db, rows, plan, at, session_map=None):
    """The entry of one plan, or None when its week cannot be placed."""
    week = week_of(rows, at)
    if week is None:
        return None
    start, end, flags = week
    readings, readings_digest, reading_flags = readings_of(rows, start, end)
    usage, held, ledger_digest, ledger_flags = ledger_of(db, _family(plan), start, end, session_map)
    flags += reading_flags + ledger_flags
    if ' #' in plan:
        flags.append('the_ledger_does_not_say_which_account')
    return {'family': _family(plan), 'week': {'start': stamp(start), 'end': stamp(end)}, 'readings': readings,
            'usage': usage, 'ledger': held, 'digest': {'ledger': ledger_digest, 'readings': readings_digest},
            'flags': flags}


def build(db, history, at, plans=None, session_map=None):
    """(snapshot, the plans asked whose week cannot be placed)."""
    rows = weekly_rows(Path(history), at)
    entries, unplaced = {}, []
    for plan in plans or sorted(rows):
        entry = plan_week(db, rows.get(plan, []), plan, at, session_map)
        if entry is None:
            unplaced.append(plan)
        else:
            entries[plan] = entry
    return {'schema': SCHEMA, 'at': stamp(at), 'provider_queried': False, 'session_map': bool(session_map),
            'not_observed': NOT_OBSERVED, 'plans': entries}, unplaced


def differences(old, new):
    """['plan: field'] for everything the recomputed plans no longer say as the snapshot did."""
    found = []
    for plan, entry in old['plans'].items():
        other = new['plans'].get(plan)
        if other is None:
            found.append('%s: its week can no longer be placed' % plan)
            continue
        found += ['%s: %s' % (plan, field) for field in entry if entry[field] != other.get(field)]
    return found


def _count(value):
    return '-' if value is None else format(value, ',')


def render(snapshot):
    out = ['# Plan weeks, as of %s' % snapshot['at'], '',
           'No provider was asked: the percents are the readings plan-quotas.py recorded, at their own times.',
           'Not observed: %s.' % snapshot['not_observed']]
    for plan, entry in snapshot['plans'].items():
        readings, held = entry['readings'], entry['ledger']
        said = ('no reading' if not readings['count'] else '%g %% at %s -> %g %% at %s (%d readings)' % (
            readings['first']['used'], readings['first']['at'], readings['last']['used'], readings['last']['at'],
            readings['count']))
        out += ['', '## %s: %s -> %s' % (plan, entry['week']['start'], entry['week']['end']),
                'Provider: %s' % said,
                'Ledger: %s attempts of %s out of %s lines, longest silence %d min, %s without a workspace'
                % (_count(sum(row['attempts'] for row in entry['usage'])), entry['family'], _count(held['lines']),
                   held['longest_silence_s'] // 60, _count(held['unnamed_attempts'])),
                'Flags: %s' % (', '.join(entry['flags']) or 'none')]
        if held['blind']:
            out.append('No line from: %s' % ', '.join(held['blind']))
        out += ['', '| machine:workspace | role | payer | attempts | in | cache read | cache write | out |',
                '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |']
        out += ['| %s | %s | %s | %s |' % (row['lane'], row['role'] or '-', row['payer'],
                                           ' | '.join(_count(row[name]) for name in MEASURES))
                for row in entry['usage']]
    return '\n'.join(out) + '\n'


def _instant(text):
    seconds, _hour = usage_store.parse_ts(text)
    if seconds is None:
        raise ValueError('expected an ISO 8601 time, got %r' % text)
    return dt.datetime.fromtimestamp(seconds, UTC)


def main(argv=None, now=None):
    parser = argparse.ArgumentParser(prog='plan-week-snapshot.py', description=__doc__.splitlines()[0])
    parser.add_argument('--db', default=usage_store.DEFAULT_DB, metavar='STORE', help='usage store to read')
    parser.add_argument('--history', type=Path, default=quotas.HISTORY, help='readings of plan-quotas.py')
    parser.add_argument('--session-map', metavar='JSON', help='the hub session map, to name lanes')
    parser.add_argument('--plan', action='append', metavar='NAME', help='one plan (repeatable; default: all)')
    parser.add_argument('--at', metavar='TIME', help='take the last week closed at this time (default: now)')
    parser.add_argument('--out', metavar='JSON', help='also write the snapshot to this file')
    parser.add_argument('--replay', type=Path, metavar='JSON', help='compute a snapshot again and compare')
    parser.add_argument('--json', action='store_true', help='print the snapshot as JSON')
    args = parser.parse_args(argv)
    if args.replay and (args.plan or args.at or args.out):
        parser.error('--replay takes its plans and its time from the snapshot')
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    try:
        if args.replay:
            old = json.loads(args.replay.read_text(encoding='utf-8'))
            if not isinstance(old, dict) or old.get('schema') != SCHEMA:
                raise ValueError('%s is not a %s snapshot' % (args.replay, SCHEMA))
            if old['session_map'] != bool(args.session_map):
                raise ValueError('the snapshot was made %s --session-map: replay it the same way'
                                 % ('with' if old['session_map'] else 'without'))
            new, _unplaced = build(args.db, args.history, _instant(old['at']), sorted(old['plans']),
                                   args.session_map)
            changed = differences(old, json.loads(json.dumps(new)))
            for line in changed:
                print('differs: ' + line)
            if not changed:
                print('identical: %d plan week(s) as of %s; no provider was asked' % (len(old['plans']), old['at']))
            return 1 if changed else 0
        at = _instant(args.at) if args.at else (now or dt.datetime.now(UTC)).replace(microsecond=0)
        snapshot, unplaced = build(args.db, args.history, at, args.plan, args.session_map)
        if unplaced or not snapshot['plans']:
            print('plan-week-snapshot: no weekly reset recorded at or before %s for %s in %s'
                  % (stamp(at), ', '.join(unplaced) or 'any plan', args.history), file=sys.stderr)
            if not snapshot['plans']:
                return 3
        if args.out:
            export.write_atomic(args.out, snapshot)
    except (*STORE_ERRORS, sqlite3.Error, OSError, ValueError, KeyError) as error:
        print('plan-week-snapshot: %s: %s' % (type(error).__name__, error), file=sys.stderr)
        return 2
    print(json.dumps(snapshot, ensure_ascii=False, indent=2) if args.json else render(snapshot), end='')
    return 3 if unplaced else 0


if __name__ == '__main__':
    sys.exit(main())
