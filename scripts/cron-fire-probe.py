#!/usr/bin/env python3
"""Cluster cron-tagged usage-ledger requests and compare declared schedules.

Only sessions reaching the hub are visible: AUTONOMOUS sidecar episodes are not.
A session chaining turns without a pause hides its fires. A cadence of 3 hours
or more needs several days of ledger files. A fire making no request is invisible.
"""

import argparse
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import json
import sys
from pathlib import Path


def timestamp(value):
    if not isinstance(value, str):
        raise ValueError('not a timestamp')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('timestamp has no timezone')
    return result.astimezone(timezone.utc)


def iso(value):
    return value.isoformat().replace('+00:00', 'Z') if value else None


def session_seats(path):
    counts = defaultdict(Counter)
    if path:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        for key, value in data.get('sessions', {}).items():
            parts = key.split(':', 2)
            if len(parts) != 3 or not isinstance(value, dict):
                continue
            machine, workspace, session = parts
            n = value.get('n', 0)
            if isinstance(n, (int, float)) and not isinstance(n, bool):
                counts[(machine, session[:8])][workspace] += n
    return {key: key[0] + ':' + counter.most_common(1)[0][0]
            for key, counter in counts.items() if counter}


def declarations(path):
    if not path:
        return {}
    text = Path(path).read_text(encoding='utf-8')
    if text.lstrip().startswith(('{', '[')):
        try:
            result = json.loads(text)
            if not isinstance(result, dict):
                raise ValueError('declarations must be an object')
            return result
        except ValueError as exc:
            print(f'warning: malformed declarations JSON: {exc}', file=sys.stderr)
            return {}
    result = {}
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        parts = line.split('=', 1) if '=' in line else line.split(None, 1)
        if len(parts) != 2 or not all(part.strip() for part in parts):
            print(f'warning: malformed declaration on line {number}', file=sys.stderr)
            continue
        seat, expression = parts
        result[seat.strip()] = expression.strip()
    return result


def field_values(field, low, high, allow_ranges):
    values = set()
    for piece in field.split(','):
        if not piece:
            raise ValueError('empty field')
        base, sep, step_text = piece.partition('/')
        if sep:
            if not step_text.isdigit() or int(step_text) < 1:
                raise ValueError('invalid step')
            step = int(step_text)
        else:
            step = 1
        if base == '*':
            start, end = low, high
        elif '-' in base and allow_ranges:
            parts = base.split('-')
            if len(parts) != 2 or not all(p.isdigit() for p in parts):
                raise ValueError('invalid range')
            start, end = map(int, parts)
        elif base.isdigit() and not sep:
            start = end = int(base)
        else:
            raise ValueError('unsupported field')
        if start < low or end > high or start > end:
            raise ValueError('out of range')
        values.update(range(start, end + 1, step))
    return values


def parse_expression(expression):
    if not isinstance(expression, str):
        raise ValueError('not an expression')
    parts = expression.split()
    if len(parts) != 5 or parts[2:] != ['*', '*', '*']:
        raise ValueError('unsupported expression')
    return field_values(parts[0], 0, 59, False), field_values(parts[1], 0, 23, True)


def slots_between(first, last, minutes, hours, tz):
    current = first.astimezone(tz).replace(second=0, microsecond=0)
    if current.astimezone(timezone.utc) < first:
        current += timedelta(minutes=1)
    end = last.astimezone(tz)
    while current <= end:
        if current.minute in minutes and current.hour in hours:
            yield current.astimezone(timezone.utc)
        current += timedelta(minutes=1)


def run(args):
    seat_of = session_seats(args.sessions)
    declared = declarations(args.declared)
    times = defaultdict(set)
    seen = {}
    first = last = None
    for path in args.ledgers:
        with open(path, encoding='utf-8', errors='replace') as source:
            for line in source:
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict):
                        continue
                    t = timestamp(row.get('ts_req') or row.get('ts'))
                    machine = row.get('machine') or '(direct)'
                    session = row.get('session8') or '-'
                    if not isinstance(machine, str) or not isinstance(session, str):
                        continue
                except (ValueError, TypeError, OverflowError):
                    continue
                first = min(first, t) if first else t
                last = max(last, t) if last else t
                key = (machine, session)
                if key not in seen:
                    seen[key] = [t, t]
                else:
                    seen[key][0] = min(seen[key][0], t)
                    seen[key][1] = max(seen[key][1], t)
                if row.get('workload') == 'cron':
                    times[key].add(t)
    seats = defaultdict(list)
    for (machine, session), values in times.items():
        ordered = sorted(values)
        fires = [[ordered[0], ordered[0]]]
        for t in ordered[1:]:
            if (t - fires[-1][1]).total_seconds() > args.gap * 60:
                fires.append([t, t])
            else:
                fires[-1][1] = t
        seats[seat_of.get((machine, session), f'{machine}:?{session}')].append({
            'session8': session, 'first_seen': iso(seen[(machine, session)][0]),
            'last_seen': iso(seen[(machine, session)][1]), 'cron_requests': len(ordered),
            'fires': [{'start': iso(a), 'end': iso(b)} for a, b in fires],
            'minutes': sorted({a.minute for a, _ in fires}),
            'intervals_minutes': [round((b[0] - a[0]).total_seconds() / 60)
                                  for a, b in zip(fires, fires[1:])],
        })
    result = {'ledger_span': {'first': iso(first), 'last': iso(last)},
              'gap_minutes': args.gap, 'seats': {}}
    print(f'ledger span {iso(first)} -> {iso(last)}  gap={args.gap} min')
    tz = timezone(timedelta(hours=args.tz_offset_hours))
    for seat in sorted(set(seats) | set(declared)):
        sessions = sorted(seats[seat], key=lambda s: s['fires'][0]['start'])
        data = {'split': len(sessions) > 1, 'sessions': sessions}
        flag = f'  <== cron from {len(sessions)} sessions' if data['split'] else ''
        print(f'== {seat}{flag}')
        for s in sessions:
            spans = ' '.join(f"{timestamp(f['start']):%H:%M}-{timestamp(f['end']):%H:%M}" for f in s['fires'])
            print(f"   s={s['session8']} seen {timestamp(s['first_seen']):%H:%M}-{timestamp(s['last_seen']):%H:%M} cron-req={s['cron_requests']} fires={len(s['fires'])} spans(UTC)={spans} min={s['minutes']} iv={s['intervals_minutes']}")
        if seat in declared:
            expression = declared[seat]
            verdict = 'unsupported expression'
            slots = []
            eligible = []
            censored = 0
            hidden_slots = 0
            late_clusters = 0
            try:
                minutes, hours = parse_expression(expression)
                # Refuse a verdict on pathological spans rather than walking billions
                # of minutes or silently clipping a potentially meaningful window.
                if (not first or not last or last - first > timedelta(days=31)
                        or args.offset_max_min > 1440):
                    verdict = 'unobservable'
                else:
                    slots = list(slots_between(first, last, minutes, hours, tz))
                    continuous = any(len(s['fires']) == 1 and
                                     (timestamp(s['fires'][0]['end']) - timestamp(s['fires'][0]['start'])).total_seconds() >= (last - first).total_seconds() * .8
                                     for s in sessions)
                    # The schedule may be irregular: its shortest daily interval
                    # is the conservative bound for merging a silent tool call.
                    daily = sorted(h * 60 + m for h in hours for m in minutes)
                    period = min(b - a for a, b in zip(daily, daily[1:] + [daily[0] + 1440]))
                    starts = []
                    censored = 0
                    for session in sessions:
                        previous = None
                        for fire in session['fires']:
                            start = timestamp(fire['start'])
                            if start - first <= timedelta(minutes=args.gap):
                                censored += 1
                                continue
                            if previous is not None and (start - previous).total_seconds() < period * 30:
                                continue
                            previous = start
                            starts.append(start)
                    # A trailing slot is not judged until its entire tolerance
                    # interval is covered, through the end of its last minute. Similarly, a censored opening cluster
                    # cannot establish whether a slot near the left edge fired.
                    spans = sorted((timestamp(f['start']), timestamp(f['end']))
                                   for session in sessions for f in session['fires'])
                    # Count each declared slot once, even when cluster spans overlap.
                    hidden = set()
                    for start, end in spans:
                        left = bisect_right(slots, start - timedelta(microseconds=1))
                        right = bisect_right(slots, end)
                        hidden.update(slots[left:right])
                    hidden_slots = len(hidden)
                    eligible = [slot for slot in slots
                                if slot not in hidden
                                and slot + timedelta(minutes=args.offset_max_min + 1) <= last
                                and (not censored or slot > first + timedelta(minutes=args.gap))]
                    # A late cluster starts strictly more than half the shortest
                    # schedule period after its immediately preceding declared slot.
                    # Count all clusters, including censored ones and continuations.
                    candidates = list(slots_between(first - timedelta(days=1), last, minutes, hours, tz))
                    late_clusters = sum(
                        1 for start, _ in spans
                        if (i := bisect_right(candidates, start) - 1) >= 0
                        and (start - candidates[i]).total_seconds() > period * 30
                    )
                    tolerance = timedelta(minutes=args.offset_max_min)
                    # The offset is read from the scheduled minute, at minute
                    # granularity: a request stamped slot + 30 min + 1.8 s fired in
                    # minute +30, which the inclusive default tolerance admits.
                    def minute_of(start):
                        return start.replace(second=0, microsecond=0)
                    def on_phase(start):
                        index = bisect_right(candidates, start) - 1
                        return index >= 0 and minute_of(start) - candidates[index] <= tolerance
                    phase_ok = all(on_phase(start) for start in starts)
                    ordered_starts = sorted(starts)
                    index = 0
                    all_slots_matched = True
                    for slot in eligible:
                        while index < len(ordered_starts) and ordered_starts[index] < slot:
                            index += 1
                        if index == len(ordered_starts) or minute_of(ordered_starts[index]) - slot > tolerance:
                            all_slots_matched = False
                            break
                        index += 1
                    if len(eligible) < 2 or continuous or not sessions:
                        verdict = 'unobservable'
                    else:
                        verdict = 'match' if phase_ok and all_slots_matched else 'mismatch'

            except (ValueError, TypeError, OverflowError):
                pass
            data['declared'] = {'expression': expression, 'verdict': verdict,
                                'expected_slots': [iso(slot) for slot in slots],
                                'eligible_slots': len(eligible), 'censored_clusters': censored,
                                'hidden_slots': hidden_slots, 'late_clusters': late_clusters}
            print(f'   declared={expression} {verdict} slots={len(eligible)} censored={censored}')
        result['seats'][seat] = data
    if args.json:
        Path(args.json).write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sessions')
    parser.add_argument('--gap', type=float, default=12)
    parser.add_argument('--json')
    parser.add_argument('--declared')
    parser.add_argument('--tz-offset-hours', type=float, default=1)
    parser.add_argument('--offset-max-min', type=float, default=30)
    parser.add_argument('ledgers', nargs='+')
    args = parser.parse_args()
    if args.gap < 0 or args.offset_max_min < 0 or not -24 < args.tz_offset_hours < 24:
        parser.error('gap and offset must be nonnegative; timezone must be within 24 hours')
    run(args)


if __name__ == '__main__':
    main()
