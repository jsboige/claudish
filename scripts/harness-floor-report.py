#!/usr/bin/env python3
"""Privacy-preserving, per-seat harness floor report from local captures.

Usage: python scripts/harness-floor-report.py CAPTURE_DIR [--ledger FILE ...]
       [--hours 3] [--output-dir DIR] [--publish-dir DIR]
Only aggregates, tool names and carrier basenames are persisted. No capture is
read until this command is explicitly run. Timestamps are UTC.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import tempfile

HERE = Path(__file__).resolve().parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


him = load('floor_injection', 'harness-injection-measure.py')
comp = load('floor_compaction', 'compaction-census.py')
cwd = load('floor_cwd', 'lib/cwd_lane.py')
session = load('floor_session', 'lib/session_key.py')
# One fold table with the lane board: a seat working from a worktree folder
# (cwd basename wt-NNNN) is reported under its lane, as the board does.
board = load('floor_board', 'lane-board.py')
FOLDS = {(m, w.lower()): v.lower() for (m, w), v in board.FOLDS.items()}
SESSION_FOLDS = {(m, s): v.lower() for (m, s), v in board.SESSION_FOLDS.items()}
REQ = re.compile(r'^req-(\d+)-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3})Z-.+\.json$')
RESP = re.compile(r'^resp-(\d+)-r(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3})Z-.+\.sse$')
SAFE = re.compile(r'^[A-Za-z0-9_.-]{1,128}$')
REMINDER = re.compile(r'<system-reminder>.*?</system-reminder>', re.S | re.I)
CARRIER = him.CONTENTS_OF
BUILTINS = frozenset(('Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'ToolSearch', 'WebFetch', 'WebSearch', 'NotebookEdit', 'Task', 'TaskOutput', 'TaskStop', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'Skill', 'TodoWrite'))
MCP_NAME = re.compile(r'^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,64}$')
# Invoked skill bodies re-injected after a compaction (#1755): the block opens
# on this sentence, holds one "### Skill: <name>" section per skill, and ends
# at the next recognized harness section or reminder close.
SKILL_BLOCK = 'The following skills were invoked EARLIER'
SKILL_HEAD = re.compile(r'^### Skill: ([^\n]{1,128})$', re.M)
SKILL_END = re.compile(r'The following tools were loaded earlier|deferred tools are (?:now )?available|^Available agent types|The following skills are available|^# MCP Server Instructions|^# Environment|SessionStart hook|</system-reminder>', re.M)


def tool_name(value):
    return value if isinstance(value, str) and (value in BUILTINS or MCP_NAME.fullmatch(value)) else None


def safe(s, fallback='unknown'):
    return s if isinstance(s, str) and SAFE.fullmatch(s) else fallback


def carrier_tail(path):
    p = path.replace('\\', '/')
    leaf = p.rsplit('/', 1)[-1]
    if not leaf.lower().endswith('.md') or not SAFE.fullmatch(leaf): return 'other/unknown'
    low = p.lower()
    if leaf.lower() == 'memory.md': group = 'memory'
    elif '/.claude/rules/' in low: group = 'rules'
    elif '/.claude/' in low and leaf.lower() == 'claude.md': group = 'global'
    else: group = 'repo'
    return group + '/' + leaf


def stamp(s):
    return datetime.strptime(s, '%Y-%m-%dT%H-%M-%S-%f').replace(tzinfo=timezone.utc)


def encoded(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ''.join(b.get('text', '') for b in content if isinstance(b, dict) and isinstance(b.get('text'), str))
    return ''


def role(model):
    match = re.search(r'(?:^|[-_@])(opus|sonnet|haiku|fable)(?:$|[-_\[])', str(model).lower())
    return match.group(1) if match else 'unknown'


def load_ledger(paths):
    # Only the process instance and request number form a durable join key.
    rows = defaultdict(list)
    for path in paths:
        with open(path, encoding='utf-8') as f:
            for line in f:
                try:
                    r = json.loads(line)
                    if r.get('v') != 1 or r.get('final') is not True:
                        continue
                    ts = datetime.fromisoformat(r['ts_req'].replace('Z', '+00:00'))
                    total = sum(int(r.get(k) or 0) for k in ('in', 'cache_read', 'cache_create'))
                    if r.get('instance') and r.get('req_n') is not None:
                        rows[(str(r['instance']), int(r['req_n']))].append((ts, total, r))
                except (ValueError, TypeError, KeyError, AttributeError):
                    continue
    return rows


def response_usage(path, pid, n, instance=None):
    try:
        data = path.read_text(encoding='utf-8', errors='replace')
        h = him.HDR.search(data[:4096])
        if not h or int(h.group(3)) != int(n) or int(h.group(4)) != int(pid):
            return None
        im = re.search(r'^# instance=(\S+)', data[:4096], re.M)
        if instance and im and instance != im.group(1):
            return None
        usage = him.usage_from_sse(data)
        return usage[0] if usage else None
    except OSError:
        return None


def scan(directory, since, until, ledger):
    requests, responses = [], defaultdict(list)
    # Reuse the compaction census enumerator. Its bounds have second precision;
    # check the full millisecond timestamps from the names again below.
    raw_req, raw_responses = comp.scan(str(directory), since.strftime('%Y-%m-%dT%H-%M-%S'),
                                       (until + timedelta(seconds=1)).strftime('%Y-%m-%dT%H-%M-%S'))
    for _, _, _, filename in raw_req:
        path = Path(filename)
        m = REQ.match(path.name)
        if m and since <= stamp(m.group(3)) < until:
            requests.append((stamp(m.group(3)), m.group(1), str(int(m.group(2))), path))
    for entries in raw_responses.values():
        for _, filename, _ in entries:
            path = Path(filename)
            r = RESP.match(path.name)
            if not r: continue
            t = stamp(r.group(3))
            if not since <= t <= until + timedelta(minutes=30): continue
            try:
                with path.open(encoding='utf-8', errors='replace') as f:
                    header = ''.join(f.readline() for _ in range(5))
                h = him.HDR.search(header)
                if h: responses[(str(int(h.group(4))), str(int(h.group(3))))].append((t, path))
            except OSError:
                continue
    by_key = defaultdict(list)
    for t, pid, n, _ in requests:
        by_key[(pid, n)].append(t)
    seats = defaultdict(list)
    counts = Counter()
    for t, pid, n, path in sorted(requests):
        try:
            raw = path.read_text(encoding='utf-8')
            env = json.loads(raw)
            body = env['body']
            if not isinstance(body, dict):
                raise ValueError()
            if comp.subagent_flag(raw) is True:
                counts['subagents_excluded'] += 1
                continue
            sid = session.session_key(raw, structural_only=True)
            lane, _ = cwd.lane_key(raw)
            machine = safe(env.get('machine'))
            lane = safe(lane).lower()
            if not sid or lane == 'unknown' or machine == 'unknown':
                counts['unattributed_excluded'] += 1
                continue
            lane = SESSION_FOLDS.get((machine, sid[:8]), FOLDS.get((machine, lane), lane))
            # A response belongs to the most recent request with the same pid
            # and counter; otherwise process restarts could cross-pair captures.
            later = [rt for rt in by_key[(pid, n)] if rt > t]
            bound = min(later) if later else until + timedelta(minutes=30)
            matches = sorted((rt, p) for rt, p in responses[(pid, n)] if t <= rt < bound and rt <= t + timedelta(minutes=30))
            instance = env.get('instanceId')
            tokens = response_usage(matches[-1][1], pid, n, instance) if matches else None
            source = 'response' if tokens else None
            candidates = [(v, row) for lt, v, row in ledger.get((str(instance), int(n)), []) if instance and abs((lt-t).total_seconds()) <= 2 and row.get('machine') == machine and str(row.get('session8') or '') == sid[:8]]
            request_role = role(body.get('model') or env.get('model'))
            if len(candidates) == 1 and candidates[0][1].get('subagent') is True:
                counts['subagents_excluded'] += 1
                continue
            if len(candidates) == 1:
                tokens, source = candidates[0][0], 'ledger'
                ledger_role = candidates[0][1].get('role')
                if ledger_role in ('opus', 'sonnet', 'haiku', 'fable'):
                    request_role = ledger_role
            called = set()
            for msg in body.get('messages') or []:
                if isinstance(msg, dict) and isinstance(msg.get('content'), list):
                    for block in msg['content']:
                        if isinstance(block, dict) and block.get('type') == 'tool_use':
                            name = tool_name(block.get('name'))
                            if name: called.add(name)
            seats[(machine, lane)].append({'time': t, 'sid': sid, 'role': request_role, 'tokens': tokens, 'source': source, 'path': path, 'called': called})
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            counts['unreadable'] += 1
    return seats, counts


def select(items):
    # Latest principal session by its last request, then its dominant role.
    sid = max(items, key=lambda x: x['time'])['sid']
    items = sorted((x for x in items if x['sid'] == sid), key=lambda x: x['time'])
    roles = Counter(x['role'] for x in items)
    dominant = min(roles, key=lambda x: (-roles[x], x))
    items = [x for x in items if x['role'] == dominant]
    chosen, reason = items[0], 'first_observed_request'
    for prev, cur in zip(items, items[1:]):
        if (prev.get('source') == cur.get('source') == 'ledger' and prev['tokens'] and cur['tokens']
                and prev['tokens'] >= 100000 and 5000 <= cur['tokens'] <= prev['tokens'] * .6):
            chosen, reason = cur, 'after_last_measured_drop'
    return chosen, dominant, reason


def decompose(body):
    # Every character of the three serialized sections is accounted exactly
    # once; JSON syntax and non-text blocks remain in the relevant remainder.
    system = body.get('system') or []
    messages = body.get('messages') or []
    tools = body.get('tools') or []
    result = {'system': {}, 'tools': {}, 'messages': {}}
    st = text(system)
    sys_total = len(encoded(system))
    categories = Counter()
    carriers = Counter()
    # A carrier is delimited by the next Contents-of header or reminder end.
    for m in CARRIER.finditer(st):
        end = len(st)
        nxt = CARRIER.search(st, m.end())
        close = st.find('</system-reminder>', m.end())
        if nxt: end = min(end, nxt.start())
        if close >= 0: end = min(end, close)
        leaf = carrier_tail(m.group(1).strip())
        carriers[leaf] += end - m.start()
    categories['carriers'] = sum(carriers.values())
    # Skills and environment are classified by non-overlapping text lines not
    # already attributed to a carrier.
    masked = list(st)
    for m in CARRIER.finditer(st):
        nxt = CARRIER.search(st, m.end())
        end = nxt.start() if nxt else len(st)
        close = st.find('</system-reminder>', m.end(), end)
        if close >= 0: end = close
        masked[m.start():end] = ' ' * (end - m.start())
    for line in ''.join(masked).splitlines(keepends=True):
        low = line.lower()
        if 'skill' in low: categories['skills'] += len(line)
        elif 'output style' in low: categories['style'] += len(line)
        elif 'environment' in low or 'working directory' in low: categories['environment'] += len(line)
    for key in ('carriers', 'skills', 'style', 'environment'): categories.setdefault(key, 0)
    categories['remainder'] = sys_total - sum(categories.values())
    result['system'] = {'chars': sys_total, 'categories': dict(categories), 'carriers': dict(carriers)}
    groups = Counter()
    definition_counts = Counter()
    names = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        name = tool_name(tool.get('name')) or 'unknown'
        if name != 'unknown': names.append(name)
        parts = name.split('__')
        group = 'mcp:' + safe(parts[1]) if len(parts) >= 3 and parts[0] == 'mcp' else 'builtin'
        groups[group] += len(encoded(tool))
        definition_counts[group] += 1
    total = len(encoded(tools))
    groups['serialization_remainder'] = total - sum(groups.values())
    result['tools'] = {'chars': total, 'groups': dict(groups), 'definition_counts': dict(definition_counts), 'names': sorted(set(names))}
    categories = Counter()
    calls = set()
    moved = 0
    deferred_chars = 0
    deferred_names = set()
    reinjection_total = 0
    skills = Counter()
    for msg in messages:
        if not isinstance(msg, dict): continue
        content = msg.get('content')
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get('type') == 'tool_use':
                    name = tool_name(block.get('name'))
                    if name: calls.add(name)
        s = text(content)
        # Carrier spans are reassigned to system exactly once, including when
        # the wire puts the harness in an inline user reminder.
        mask = list(s)
        spans = []
        for match in CARRIER.finditer(s):
            nxt = CARRIER.search(s, match.end())
            end = nxt.start() if nxt else len(s)
            close = s.find('</system-reminder>', match.end(), end)
            if close >= 0: end = close
            size = end - match.start()
            leaf = carrier_tail(match.group(1).strip())
            carriers[leaf] += size
            moved += size
            spans.append((match.start(), end))
            mask[match.start():end] = '\0' * size
        # Only the canonical one-name-per-line ToolSearch listing is
        # recognized; its header stays in messages. Unknown formats remain in
        # the remainder rather than being guessed from arbitrary prose.
        listing = False
        pos = 0
        for line in s.splitlines(keepends=True):
            stripped = line.strip()
            if 'deferred tools are now available via ToolSearch' in line:
                listing = True
            elif listing:
                name = stripped
                if tool_name(name) and not any(a < pos + len(line) and b > pos for a, b in spans):
                    spans.append((pos, pos + len(line)))
                    mask[pos:pos + len(line)] = '\0' * len(line)
                    deferred_chars += len(line)
                    deferred_names.add(name)
                else:
                    listing = False
            pos += len(line)
        start = s.find(SKILL_BLOCK)
        if start >= 0:
            stop = SKILL_END.search(s, start)
            block_end = stop.start() if stop else len(s)
            heads = [h for h in SKILL_HEAD.finditer(s, start, block_end)]
            # A block without a recognized section head is left to reminders.
            if heads:
                bounds = [(start, heads[0].start(), '(preamble)')]
                for i, head in enumerate(heads):
                    end = heads[i + 1].start() if i + 1 < len(heads) else block_end
                    bounds.append((head.start(), end, safe(head.group(1).strip())))
                for a, b, name in bounds:
                    # Characters already claimed by a carrier or listing stay there.
                    size = sum(1 for c in mask[a:b] if c != '\0')
                    mask[a:b] = '\0' * (b - a)
                    skills[name] += size
                    categories['skills_reinjected'] += size
        masked = ''.join(mask)
        for match in REMINDER.finditer(masked):
            chunk = match.group()
            original = s[match.start():match.end()]
            # Count only characters not claimed by a carrier, listing or skill.
            size = len(chunk) - chunk.count('\0')
            kind = 'reinjection' if 'Contents of ' in original else 'reminders'
            if kind == 'reinjection': reinjection_total += len(original)
            categories[kind] += size
        clean = REMINDER.sub('', masked).replace('\0', '')
        if 'This session is being continued from a previous conversation' in clean:
            categories['summary'] += len(clean)
    result['system']['chars'] += moved
    result['system']['categories']['carriers'] += moved
    result['system']['carriers'] = dict(carriers)
    result['tools']['chars'] += deferred_chars
    result['tools']['groups']['deferred_listing'] = deferred_chars
    result['tools']['deferred_names'] = sorted(deferred_names)
    total = len(encoded(messages)) - moved - deferred_chars
    for key in ('summary', 'reinjection', 'reminders', 'skills_reinjected'): categories.setdefault(key, 0)
    categories['remainder'] = total - sum(categories.values())
    result['messages'] = {'chars': total, 'categories': dict(categories), 'reinjection_observed_chars': reinjection_total, 'skills': dict(skills)}
    result['called_tools'] = sorted(calls)
    return result


def build(items, counts, hours):
    rows = []
    for (machine, lane), requests in sorted(items.items()):
        selected, dominant, why = select(requests)
        try:
            body = json.loads(selected['path'].read_text(encoding='utf-8'))['body']
            breakdown = decompose(body)
        except (OSError, ValueError, KeyError, TypeError):
            counts['unreadable_selected'] += 1
            continue
        chars = sum(breakdown[k]['chars'] for k in ('system', 'tools', 'messages'))
        tokens = round(selected['tokens'] or chars / 4)
        scale = tokens / chars if chars else 0
        buckets = []
        for k in ('system', 'tools', 'messages'):
            field = 'groups' if k == 'tools' else 'categories'
            for name, size in breakdown[k][field].items():
                exact = size * scale
                buckets.append([k, name, int(exact), exact - int(exact)])
        for entry in sorted(buckets, key=lambda x: (-x[3], x[0], x[1]))[:tokens - sum(x[2] for x in buckets)]:
            entry[2] += 1
        for k in ('system', 'tools', 'messages'):
            breakdown[k]['category_tokens'] = {name: n for section, name, n, _ in buckets if section == k}
            breakdown[k]['estimated_tokens'] = sum(breakdown[k]['category_tokens'].values())
        carrier_total = breakdown['system']['category_tokens'].get('carriers', 0)
        carriers = breakdown['system']['carriers']
        carrier_chars = sum(carriers.values())
        carrier_rows = [[name, int(size * carrier_total / carrier_chars), (size * carrier_total / carrier_chars) % 1] for name, size in carriers.items()] if carrier_chars else []
        for entry in sorted(carrier_rows, key=lambda x: (-x[2], x[0]))[:carrier_total - sum(x[1] for x in carrier_rows)]: entry[1] += 1
        breakdown['system']['carrier_tokens'] = {name: n for name, n, _ in carrier_rows}
        skill_total = breakdown['messages']['category_tokens'].get('skills_reinjected', 0)
        skills = breakdown['messages']['skills']
        skill_chars = sum(skills.values())
        skill_rows = [[name, int(size * skill_total / skill_chars), (size * skill_total / skill_chars) % 1] for name, size in skills.items()] if skill_chars else []
        for entry in sorted(skill_rows, key=lambda x: (-x[2], x[0]))[:skill_total - sum(x[1] for x in skill_rows)]: entry[1] += 1
        breakdown['messages']['skill_tokens'] = {name: n for name, n, _ in skill_rows}
        # Levers are ranked by estimated tokens across every category, so the
        # first recommendation is the largest thing the seat can act on.
        levers = []
        called = set(breakdown.pop('called_tools'))
        for request in requests:
            called.update(request.get('called', ()))
        servers = defaultdict(list)
        for n in breakdown['tools']['names']:
            p = n.split('__')
            if len(p) >= 3 and p[0] == 'mcp': servers[p[1]].append(n)
        for server, names in sorted(servers.items()):
            if not any(n in called for n in names) and not (server == 'jupyter-papermill' and lane.startswith('coursia')):
                estimate = breakdown['tools']['category_tokens'].get('mcp:' + server, 0)
                levers.append((estimate, f'MCP without observed calls in captured seat window: {server}; estimated {estimate} tokens per request'))
        carrier_tokens = breakdown['system']['carrier_tokens']
        rules = [n for n in carrier_tokens if n.lower().startswith('rules/')]
        rule_total = sum(carrier_tokens[n] for n in rules)
        if rule_total > 2000:
            levers.append((rule_total, f'{len(rules)} rule carriers estimated {rule_total} tokens per request; path-scope them (paths:) or move detail to docs/'))
        for name, n in sorted(carrier_tokens.items()):
            low = name.lower()
            # global/CLAUDE.md is a fleet-wide carrier, not a per-seat lever.
            if low.startswith(('rules/', 'global/')) or n <= 2000: continue
            if low == 'memory/memory.md':
                levers.append((n, f'MEMORY.md estimated {n} tokens per request; one line per entry, target 2000 or less'))
            else:
                levers.append((n, f'{name} estimated {n} tokens per request; keep pre-action decisions, move detail to docs/'))
        message_tokens = breakdown['messages']['category_tokens']
        remainder = message_tokens.get('remainder', 0)
        if remainder > 10000:
            # Only a request selected after a measured drop is a floor; without a
            # compaction in the window the remainder is live conversation context.
            where = 'after the last compaction' if why == 'after_last_measured_drop' else 'no compaction in window, live context'
            levers.append((remainder, f'Message remainder estimated {remainder} tokens ({where}; messages beyond summary and reminders, e.g. re-attached files); read large files by section'))
        if skill_total > 2000:
            top = sorted(((n, name) for name, n in breakdown['messages']['skill_tokens'].items() if name != '(preamble)'), reverse=True)[:3]
            named = ', '.join(f'{name} {n}' for n, name in top)
            levers.append((skill_total, f'Invoked skill bodies re-injected after compaction estimated {skill_total} tokens ({named}); keep SKILL.md compact, detail in a doc file read on demand (#1755)'))
        summary = message_tokens.get('summary', 0)
        if summary > 8000:
            levers.append((summary, f'Compaction summary estimated {summary} tokens'))
        levers.sort(key=lambda x: (-x[0], x[1]))
        rows.append({'machine': machine, 'workspace': lane, 'role': dominant, 'selected': selected['time'].isoformat(), 'selection': why, 'token_source': selected['source'] or 'chars/4', 'prompt_tokens': round(tokens), 'breakdown': breakdown, 'recommendations': [text for _, text in levers[:3]], 'levers': [{'tokens': n, 'lever': text} for n, text in levers]})
    return {'version': 1, 'generated_utc': datetime.now(timezone.utc).isoformat(), 'hours': hours, 'counts': dict(counts), 'seats': rows, 'limitations': ['Unknown subagent flags are not proof of principal status.', 'Unattributed sessions are excluded.', 'The window may truncate a session and hide its last compaction; the first observed request need not be the first of the session.', 'Tool calls are observed only in captured requests of the seat during the window; missing captures and final response calls are invisible.', 'Character categories are heuristics; JSON framing is in remainder.', 'Only the recognized one-name-per-line deferred tool listing is identified; other formats remain in messages.', 'Re-injected skill bodies are recognized by their block sentence and "### Skill:" heads; a section ends at the next head, recognized harness section or reminder close, so unrecognized trailing text is counted with the last skill.', 'Levers are ranked by estimated tokens; global/CLAUDE.md is a fleet-wide carrier and is never ranked as a seat lever.', 'A seat working from a worktree folder is folded to its lane with the lane board fold table.']}


def markdown(report, details=True):
    lines = ['# Harness floor', '', '| Seat | Role | Selection | Prompt tokens | Source | System | Tools | Messages | Largest lever |', '|---|---|---|---:|---|---:|---:|---:|---|']
    for row in report['seats']:
        b = row['breakdown']
        recommendation = row['recommendations'][0] if row['recommendations'] else 'None observed'
        shares = [100 * b[k]['estimated_tokens'] / row['prompt_tokens'] if row['prompt_tokens'] else 0 for k in ('system', 'tools', 'messages')]
        lines.append(f"| {row['machine']}:{row['workspace']} | {row['role']} | {row['selection']} | {row['prompt_tokens']} | {row['token_source']} | {shares[0]:.1f}% | {shares[1]:.1f}% | {shares[2]:.1f}% | {recommendation} |")
    for row in report['seats'] if details else []:
        lines.extend(['', f"## {row['machine']}:{row['workspace']}", '', '| Section | Category | Characters | Estimated tokens |', '|---|---|---:|---:|'])
        for section in ('system', 'tools', 'messages'):
            info = row['breakdown'][section]
            field = 'groups' if section == 'tools' else 'categories'
            for name, size in sorted(info[field].items()):
                lines.append(f"| {section} | {name} | {size} | {info['category_tokens'][name]} |")
        for name, size in sorted(row['breakdown']['system']['carriers'].items()):
            lines.append(f"| carrier | {name} | {size} | {row['breakdown']['system']['carrier_tokens'][name]} |")
        for name, size in sorted(row['breakdown']['messages']['skills'].items()):
            lines.append(f"| skill | {name} | {size} | {row['breakdown']['messages']['skill_tokens'][name]} |")
        for group, count in sorted(row['breakdown']['tools']['definition_counts'].items()):
            lines.append(f"\n- {group}: {count} tool definitions")
        for rec in row['recommendations']:
            lines.append(f"\n- {rec}")
    lines += ['', '## Limitations', *('- ' + x for x in report['limitations']), '']
    return '\n'.join(lines)


def atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix='.harness-floor-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp): os.unlink(temp)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('capture_dir', type=Path)
    p.add_argument('--ledger', type=Path, action='append', default=[])
    p.add_argument('--hours', type=float, default=3)
    p.add_argument('--output-dir', type=Path, default=Path.home() / '.claudish/lane-board/harness')
    p.add_argument('--publish-dir', type=Path, default=Path('G:/Mon Drive/Backups-Cloud/claudish/lane-board/harness'))
    args = p.parse_args(argv)
    if args.hours <= 0: p.error('--hours must be positive')
    now = datetime.now(timezone.utc)
    since = now - timedelta(hours=args.hours)
    ledger_files = list(args.ledger)
    if not ledger_files:
        day = since.date()
        while day <= now.date():
            path = args.capture_dir / 'usage-ledger' / ('usage-' + day.isoformat() + '.ndjson')
            if path.is_file(): ledger_files.append(path)
            day += timedelta(days=1)
    items, counts = scan(args.capture_dir, since, now, load_ledger(ledger_files))
    report = build(items, counts, args.hours)
    outputs = {'harness-floor.json': json.dumps(report, ensure_ascii=False, indent=2) + '\n', 'harness-floor.md': markdown(report, details=False)}
    for row in report['seats']:
        outputs[f"{row['machine']}__{row['workspace']}.md"] = markdown({**report, 'seats': [row]})
    for name, data in outputs.items(): atomic(args.output_dir / name, data)
    default_publish = Path('G:/Mon Drive/Backups-Cloud/claudish/lane-board/harness')
    available = Path('G:/Mon Drive').is_dir() if args.publish_dir == default_publish else args.publish_dir.parent.is_dir()
    if available:
        for name, data in outputs.items():
            if name.endswith('.md'): atomic(args.publish_dir / name, data)
        print('publication: complete')
    else:
        print('publication: unavailable; local files only')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
