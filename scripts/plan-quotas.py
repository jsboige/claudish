#!/usr/bin/env python3
"""How full each subscription plan is, when it will hit its wall, and what DeepSeek costs, read from the
providers' own APIs.

No browser: z.ai, MiniMax, Kimi and DeepSeek are asked from inside the hub container, which already holds
their keys; the key never leaves it. OpenAI and Anthropic come from the hub's `/health` (`codexUsage`,
`anthropicUsage`), which reads them on the answers it relays. Each run appends its readings to `~/.claudish/plan-quotas.jsonl`, and that history gives three things a single reading cannot:
the pace of the last hours with the time of the wall it leads to; a counter that went down before its
announced reset (a gift from the provider, or a reset card); and the money spent on DeepSeek, which has no
plan: the falls of its balance, whoever spent them (#1940).

Hub seat only. Exit 0: every plan answered. 1: at least one did not, and it is named. 2: no hub to ask."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

UTC = dt.timezone.utc
HISTORY = Path.home() / '.claudish' / 'plan-quotas.jsonl'
HEALTH = 'http://127.0.0.1:3000/health'
CONTAINER = 'claudish-proxy'
# Two announced resets closer than this are the same one: Kimi rounds its own to the second.
SAME_RESET_S = 600
# A five-hour window is judged on its last hours. A week or a month is judged on the last day: the average since
# its reset keeps an old burst alive, and three hours do not see the night (user, 23/12).
PACE_HOURS = {'5 h': 3}
LONG_PACE_H = 24
# The pace needs this much time between its first and last reading: percents are whole numbers.
MIN_SPAN_S = 1200
# The task reads every half hour: a window whose first reading comes later than this is not whole.
LATE_START_H = 1
SPEND_HOURS = (24, 168)
# About one bad day of overflow: under this, the balance may not last until someone looks again.
LOW_BALANCE = 60

# Runs in the container (`node` there is bun's, which reads no script on stdin). Prints one JSON line per plan: a payload, or an error. Never a key: the
# four endpoints echo none, and a text that would carry one is masked before it is printed.
READER = r"""
const cfg = JSON.parse(require('fs').readFileSync('/root/.claudish/config.json', 'utf8'));
const key = (name) => {
  const raw = process.env[name] || (cfg.apiKeys || {})[name] || '';
  return raw.startsWith('${') ? process.env[raw.slice(2, -1)] || '' : raw;
};
const PLANS = [
  ['zai', ['ZAI_API_KEY', 'GLM_CODING_API_KEY'], 'https://api.z.ai/api/monitor/usage/quota/limit', (k) => k],
  ['minimax', ['MINIMAX_CODING_API_KEY'], 'https://api.minimax.io/backend/account/token_plan/remains_percent', (k) => 'Bearer ' + k],
  ['kimi', ['KIMI_CODING_API_KEY'], 'https://api.kimi.com/coding/v1/usages', (k) => 'Bearer ' + k],
  ['deepseek', ['DEEPSEEK_API_KEY'], 'https://api.deepseek.com/user/balance', (k) => 'Bearer ' + k],
];
(async () => {
  for (const [plan, names, url, auth] of PLANS) {
    const out = { plan };
    const k = names.map(key).find(Boolean);
    try {
      if (!k) throw new Error('no key');
      const r = await fetch(url, { headers: { Authorization: auth(k), Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      const text = (await r.text()).split(k).join('***');
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      out.payload = JSON.parse(text);
    } catch (e) {
      out.error = String(e.message || e).split(k || '\0').join('***').slice(0, 160);
    }
    console.log(JSON.stringify(out));
  }
})();
"""


def instant(value):
    """A provider's reset time in UTC, whatever zone it was written in: ISO text, or epoch seconds or milliseconds."""
    if isinstance(value, bool) or value in (None, ''):
        return None
    if isinstance(value, (int, float)):
        return dt.datetime.fromtimestamp(value / 1000 if value > 1e11 else value, UTC)
    moment = dt.datetime.fromisoformat(value)
    if moment.tzinfo is None:
        raise ValueError(f'no time zone in {value!r}')
    return moment.astimezone(UTC)


def percent(value):
    return float(str(value).strip().rstrip('%'))


def gauge(plan, window, used, reset):
    reset = instant(reset)
    return {'plan': plan, 'window': window, 'used': round(used, 1),
            'reset': reset.strftime('%Y-%m-%dT%H:%M:%SZ') if reset else None}


def read_zai(payload):
    names = {(3, 5): '5 h', (6, 1): 'semaine', (5, 1): 'mois'}
    found = []
    for limit in payload['data']['limits']:
        if limit['type'] == 'TOKENS_LIMIT':  # TIME_LIMIT counts the web tools, not the models
            window = names.get((limit['unit'], limit['number']), f"unité {limit['unit']}x{limit['number']}")
            found.append(gauge('zai', window, percent(limit['percentage']), limit.get('nextResetTime')))
    return found


def read_minimax(payload):
    row = next(r for r in payload['model_remains'] if r['model_name'] == 'general')
    return [gauge('minimax', '5 h', percent(row['current_interval_used_percent']), row['end_time']),
            gauge('minimax', 'semaine', percent(row['current_weekly_used_percent']), row['weekly_end_time'])]


def read_kimi(payload):
    def used(block):                        # the provider leaves out the one of `used` and `remaining` that is zero
        if 'remaining' in block:
            return 100 * (1 - float(block['remaining']) / float(block['limit']))
        return 100 * float(block['used']) / float(block['limit'])
    found = []
    for limit in payload['limits']:
        window = limit['window']
        minutes = window['duration'] if window['timeUnit'] == 'TIME_UNIT_MINUTE' else None
        found.append(gauge('kimi', '5 h' if minutes == 300 else f"{window['duration']} {window['timeUnit']}",
                           used(limit['detail']), limit['detail'].get('resetTime')))
    found.append(gauge('kimi', 'semaine', used(payload['usage']), payload['usage'].get('resetTime')))
    month = (payload.get('usages') or {}).get('limit_month_total')
    if month:
        found.append(gauge('kimi', 'mois', 100 * month['used_ratio'], month.get('reset_time')))
    return found


def read_openai(health):
    accounts = (health.get('codexUsage') or {}).get('accounts') or []
    found = []
    for account in accounts:
        name = 'openai' if len(accounts) == 1 else f"openai #{account['slot']}"
        # No reset beside the percent: the hub read the empty slot and says 0 % whatever the week is (#1857).
        if account.get('weeklyUsedPercent') is None or account.get('weeklyResetAt') is None:
            found.append({'plan': name, 'error': '/health publishes no weekly reading with its reset'})
            continue
        found.append(dict(gauge(name, 'semaine', percent(account['weeklyUsedPercent']), account.get('weeklyResetAt')),
                          seen=instant(account.get('observedAtMs')).strftime('%Y-%m-%dT%H:%M:%SZ')))
    return found


def read_anthropic(health):
    """`/health` keeps one reading per ACCESS TOKEN, and one login changes token several times a day: the freshest
    reading of a window speaks for the account. Two resets still to come, read within the same hour, are two
    accounts: no token says whose it is, so neither is shown rather than both under one name."""
    names = {'5h': '5 h', '7d': 'semaine'}
    held = {}
    for token in (health.get('anthropicUsage') or {}).get('credentials') or []:
        for window, read in token['windows'].items():
            if read.get('utilization') is not None and read.get('resetAt') is not None:
                # The percent's own read time, never the reset's: #1876 ages the two fields separately, and a
                # reset refreshed alone must not make an old percent look fresh (the ML mutant of #1960).
                held.setdefault(window, []).append((instant(token['readAtMs']['windows'][window]['utilization']), read))
    found = []
    for window, reads in held.items():
        seen, last = max(reads, key=lambda r: r[0])
        if any(seen - at < dt.timedelta(hours=1) and instant(read['resetAt']) > seen
               and not same_reset(read['resetAt'], last['resetAt']) for at, read in reads):
            found.append({'plan': 'anthropic', 'error': f'{window}: two resets to come, so two accounts'})
            continue
        found.append(dict(gauge('anthropic', names.get(window, window), 100 * last['utilization'], last['resetAt']),
                          seen=seen.strftime('%Y-%m-%dT%H:%M:%SZ'),
                          # A percent this window carried across its own reset is older than the count it
                          # claims to measure: another token went through that reset and reads LOWER, so the
                          # newest reading cannot hide it behind next week's date. A higher reading after a
                          # reset is another account's week, not a stale one.
                          stale_since=next((instant(read['resetAt']).strftime('%Y-%m-%dT%H:%M:%SZ')
                                            for at, read in reads
                                            if at < instant(read['resetAt']) <= seen
                                            and read['utilization'] > last['utilization']), None)))
    return found


def read_deepseek(payload):
    dollars = next(b for b in payload['balance_infos'] if b['currency'] == 'USD')
    return [{'plan': 'deepseek', 'window': 'solde', 'balance': float(dollars['total_balance'])}]


READERS = {'zai': read_zai, 'minimax': read_minimax, 'kimi': read_kimi, 'anthropic': read_anthropic,
           'openai': read_openai, 'deepseek': read_deepseek}


def ask(container, health_url):
    """{plan: payload or Exception}. Raises OSError when the container itself cannot be asked."""
    try:
        run = subprocess.run(['docker', 'exec', container, 'node', '-e', READER], capture_output=True, text=True,
                             encoding='utf-8', timeout=90)
    except (FileNotFoundError, subprocess.TimeoutExpired) as error:
        raise OSError(f'docker : {type(error).__name__}') from error
    if run.returncode:
        said = next((line for line in run.stderr.splitlines() if line.strip()), '')
        raise OSError(f'docker exec {container} : code {run.returncode} {said[:120]}'.rstrip())
    answers = {}
    for line in run.stdout.splitlines():
        row = json.loads(line)
        answers[row['plan']] = ValueError(row['error']) if 'error' in row else row['payload']
    try:
        with urllib.request.urlopen(health_url, timeout=10) as response:
            answers['openai'] = answers['anthropic'] = json.load(response)
    except (OSError, ValueError) as error:
        answers['openai'] = answers['anthropic'] = error
    return answers


def normalise(answers):
    """(gauges, {plan: reason}) — a payload whose shape changed is a failure of that plan, never a silence."""
    gauges, failed = [], {}
    for plan, reader in READERS.items():
        answer = answers.get(plan, ValueError('no answer'))
        try:
            if isinstance(answer, Exception):
                raise answer
            got = reader(answer)
            if not got:
                raise ValueError('no gauge in the answer')
            for one in got:
                if 'error' in one:          # one account of a plan can fail while its neighbour answers
                    failed[one['plan']] = one['error']
                else:
                    gauges.append(one)
        except (KeyError, TypeError, ValueError, AttributeError, StopIteration, ZeroDivisionError, OSError) as error:
            failed[plan] = f'{type(error).__name__}: {error}'[:160]
    return gauges, failed


def load(path, since):
    rows = []
    if path.exists():
        for line in path.read_text(encoding='utf-8').splitlines():
            try:
                row = json.loads(line)
                row['t'] = instant(row['ts'])
                float(row['balance'] if row['plan'] == 'deepseek' else row['used'])
            except (KeyError, TypeError, ValueError):
                continue                    # a torn last line must not cost the whole history
            if row['t'] >= since:
                rows.append(row)
    return sorted(rows, key=lambda r: r['t'])


def same_reset(a, b):
    a, b = instant(a), instant(b)
    if a is None or b is None:
        return a is b
    return abs((a - b).total_seconds()) <= SAME_RESET_S


def same_window(a, b):
    """Two readings of one count, for the pace and the early resets.

    `same_reset` answers another question — could these two TOKENS be one account — and its ten minutes of
    tolerance would bridge two ACCOUNTS whose weekly resets sit close together (#1967): a switch is neither
    a gift nor a shared pace. Two ROWS of one window, on the other hand, differ only by the provider's
    rounding (Kimi's reset wobbles by a second), so a few seconds is still the same count; a jump of minutes
    between two rows is a window the provider moved, which starts another count just like a reset."""
    a, b = instant(a), instant(b)
    return a is not None and b is not None and abs((a - b).total_seconds()) <= 5


def early_resets(rows):
    """Counters that went down before the reset they announced: [(before, after)]."""
    found = []
    for before, after in zip(rows, rows[1:]):
        due = instant(before['reset'])
        if not same_window(before['reset'], after['reset']):
            continue                        # another account, or another announced window: not a gift
        if after['used'] < before['used'] - 1 and (due is None or after['t'] < due):
            found.append((before, after))
    return found


def outlook(rows, now, hours):
    """(points per hour, time of the wall, hours covered) over the last `hours`, inside the window running now."""
    last = rows[-1]
    run = [last]
    for row in reversed(rows[:-1]):
        if (not same_window(row['reset'], last['reset']) or row['used'] > run[-1]['used']
                or row['t'] < now - dt.timedelta(hours=hours)):
            break                           # a reset, announced or not, starts another count
        run.append(row)
    span = (last['t'] - run[-1]['t']).total_seconds()
    if span < MIN_SPAN_S:
        return None, None, None
    pace = (last['used'] - run[-1]['used']) / span * 3600
    wall = last['t'] + dt.timedelta(hours=(100 - last['used']) / pace) if pace > 0 else None
    return pace, wall, span / 3600


def spent(rows, now, hours):
    """(dollars, hours the readings cover) — the falls of the balance. A rise is a top-up: it counts for nothing,
    and what was spent between its two readings is lost with it."""
    rows = [r for r in rows if r['t'] >= now - dt.timedelta(hours=hours)]
    falls = sum(max(0, a['balance'] - b['balance']) for a, b in zip(rows, rows[1:]))
    return falls, (rows[-1]['t'] - rows[0]['t']).total_seconds() / 3600


def render_spend(rows, now, hours):
    balance = rows[-1]['balance']
    lines = ['', f"## DeepSeek, payé à l'usage : solde {balance:.2f} ${' — SOLDE BAS' * (balance < LOW_BALANCE)}", '',
             '| sur | dépensé | par mois à ce rythme | solde à zéro vers |', '| --- | --- | --- | --- |']
    for width in sorted({hours, *SPEND_HOURS}):
        falls, covered = spent(rows, now, width)
        if covered < width - LATE_START_H:
            lines.append(f"| {width:g} h (relevés sur {covered:.1f} h) | {f'{falls:.2f} $' if covered else '—'} | — | — |")
            if rows[0]['t'] >= now - dt.timedelta(hours=width):
                break                       # the whole history is inside: a wider window holds the same readings
            continue                        # a hole in the readings: a wider window can still be filled
        month = empty = '—'
        if width >= 24 and falls:
            month = f'{falls / covered * 720:.0f} $'
            empty = f'{now + dt.timedelta(hours=balance / falls * covered):%d/%m}'
        lines.append(f'| {width:g} h | {falls:.2f} $ | {month} | {empty} |')
    return lines


def clock(moment, now):
    if moment is None:
        return '—'
    return moment.strftime('%H:%MZ' if moment.date() == now.date() else '%d/%m %H:%MZ')


def verdict(last, pace, wall, now):
    reset = instant(last['reset'])
    seen = instant(last.get('seen'))
    # A reading held on the answers can outlive the reset it announced. For a hub gauge, `seen` is when the
    # provider last answered, and the reset the percent crossed may be the one of an older reading of the
    # same window: `stale_since` is such a reset, taken from the history or from the other tokens. The reset
    # is passed by definition there — no comparison with `seen`, which is the answer's time, not the field's.
    if instant(last.get('stale_since')):
        return 'remise à zéro passée : plus rien lu depuis'
    if reset and reset <= now and (seen is None or seen < reset):
        return 'remise à zéro passée : plus rien lu depuis'
    if last['used'] >= 100:
        return f'PLEIN jusqu\'à {clock(reset, now)}'
    if pace is None:
        return 'rythme inconnu (trop peu de relevés)'
    if wall is None:
        return 'à l\'arrêt'
    if reset and wall >= reset:
        return 'tient jusqu\'à la remise à zéro'
    early = f', {(reset - wall).total_seconds() / 3600:.0f} h avant la remise à zéro' if reset else ''
    return f'MUR vers {clock(wall, now)}{early}'


def render(gauges, failed, history, now, hours=None):
    lines = [f'# Forfaits — {now:%d/%m %H:%MZ}', '',
             '| forfait | fenêtre | utilisé | points/h | remise à zéro | lecture |', '| --- | --- | --- | --- | --- | --- |']
    gifts, spend = [], []
    for one in gauges:
        rows = [r for r in history if (r['plan'], r['window']) == (one['plan'], one['window'])]
        if 'balance' in one:
            spend = render_spend(rows, now, hours or 3)
            continue
        pace, wall, covered = outlook(rows, now, hours or PACE_HOURS.get(one['window'], LONG_PACE_H))
        speed = '—' if pace is None else f'{pace:.1f} (sur {covered:.0f} h)'
        # The reset a stale percent crossed may only survive in the history: #1876 replaces the field, so a
        # reset refreshed after the percent was read leaves the old date nowhere else (#1967 case F). The
        # proof is an earlier reading whose reset was still TO COME when it was taken, has passed since, and
        # is NEWER than the percent itself: that window ended after this percent was written, and the
        # provider never dated it again. A percent read after that reset is the new count, never stale.
        # The earlier reading may have been RECORDED after this percent (the task runs every half hour and
        # the hub only answers when a native request crosses): what counts is that it predates its own reset.
        seen = instant(one.get('seen'))
        crossed = [instant(r['reset']) for r in rows[:-1]
                   if seen and instant(r['reset']) and seen <= instant(r['reset']) <= now
                   and (instant(r['reset']) > r['t'] or r['t'] <= now)]
        shown = dict(one, stale_since=one.get('stale_since')
                     or (min(crossed).strftime('%Y-%m-%dT%H:%M:%SZ') if crossed else None))
        note = f" (vu à {clock(seen, now)})" if one.get('seen') else ''
        lines.append(f"| {one['plan']} | {one['window']} | {one['used']:g} % | {speed} | "
                     f"{clock(instant(one['reset']), now)} | {verdict(shown, pace, wall, now)}{note} |")
        gifts += [f"- {one['plan']}, {one['window']} : de {a['used']:g} % à {b['used']:g} % entre {clock(a['t'], now)} et "
                  f"{clock(b['t'], now)}, avant la remise à zéro annoncée ({clock(instant(a['reset']), now)})."
                  for a, b in early_resets(rows)]
    lines += [f'| {plan} | — | — | — | — | **NON LU** : {reason} |' for plan, reason in failed.items()]
    lines += spend
    if gifts:
        lines += ['', '## Compteurs remis à zéro en avance (7 derniers jours)', '', *gifts]
    return '\n'.join(lines) + '\n'


def main(argv=None):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--hours', type=float,
                        help='width of the pace (default: 3 for a five-hour window, 24 for a week or a month)')
    parser.add_argument('--json', action='store_true', help='the readings of this run, as JSON')
    parser.add_argument('--no-record', action='store_true', help='read without adding to the history')
    parser.add_argument('--history', type=Path, default=HISTORY)
    parser.add_argument('--container', default=os.environ.get('CLAUDISH_HUB_CONTAINER', CONTAINER))
    parser.add_argument('--health', default=HEALTH)
    args = parser.parse_args(argv)
    if args.hours is not None and args.hours <= 0:
        parser.error('--hours must be positive')
    try:
        answers = ask(args.container, args.health)
    except OSError as error:
        print(f'pas de hub à interroger ici : {error}', file=sys.stderr)
        return 2
    now = dt.datetime.now(UTC)
    gauges, failed = normalise(answers)
    stamp = now.strftime('%Y-%m-%dT%H:%M:%SZ')
    fresh = [{'ts': stamp, **one} for one in gauges]
    history = load(args.history, now - dt.timedelta(days=7)) + [{**row, 't': now} for row in fresh]
    if not args.no_record and fresh:
        args.history.parent.mkdir(parents=True, exist_ok=True)
        torn = args.history.exists() and not args.history.read_bytes().endswith(b'\n')
        with args.history.open('a', encoding='utf-8', newline='\n') as out:
            out.write('\n' * torn + ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in fresh))
    if args.json:
        print(json.dumps({'ts': stamp, 'gauges': gauges, 'failed': failed}, ensure_ascii=False, indent=2))
    else:
        print(render(gauges, failed, history, now, args.hours), end='')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
