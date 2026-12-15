#!/usr/bin/env python3
"""Generate a read-only, lane-level fleet snapshot from the usage ledger."""
import argparse
import collections
import datetime as dt
import html
import importlib.util
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent
HOME = Path.home() / '.claudish'
LEDGER = Path('D:/claudish-captures/usage-ledger')
FOLDS = {('myia-po-2024', 'wt-1701'): 'claudish', ('myia-web2', 'wt-5047-guard-redirect-spec'): 'roo-extensions'}
SESSION_FOLDS = {('myia-po-2028', '7ded875b'): 'CoursIA-2'}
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


def fold(machine, workspace, session):
    workspace = SESSION_FOLDS.get((machine, session), FOLDS.get((machine, workspace), workspace))
    if workspace and workspace.startswith('wt-'):
        workspace += ' (worktree?)'
    return workspace or '(non attribué)'


def merge_sessions(cache, sessions):
    for key, value in sessions.items():
        parts = key.split(':', 2)
        if len(parts) != 3 or not isinstance(value, dict):
            continue
        machine, workspace, session = parts
        n = value.get('n')
        if not isinstance(n, (int, float)) or isinstance(n, bool) or n <= 0:
            continue
        bucket = cache.setdefault(machine + ':' + session[:8], {})
        # A rolling window overlaps the previous run. Max avoids inflating counts.
        bucket[workspace] = max(bucket.get(workspace, 0), n)
    return cache


def seat_for(row, cache):
    machine = row.get('machine') or '(inconnue)'
    sid = row.get('session8') or ''
    choices = cache.get(machine + ':' + sid, {}) if sid else {}
    workspace = row.get('workspace') or (max(choices, key=choices.get) if choices else None)
    return machine + ':' + fold(machine, workspace, sid)


def saturation(rows):
    roles = collections.Counter(r.get('role') for r in rows if not r.get('subagent'))
    if not roles:
        return None
    role = roles.most_common(1)[0][0]
    series = sorted((r for r in rows if not r.get('subagent') and r.get('role') == role), key=lambda r:r['_time'])
    series = [(r['_time'], sum(int(r.get(k) or 0) for k in ('in','cache_read','cache_create'))) for r in series]
    if not series:
        return None
    drops = [(t, cur) for (_, prev), (t, cur) in zip(series, series[1:]) if prev >= 100000 and 5000 <= cur <= .6 * prev]
    floor = statistics.median(v for _, v in drops) if drops else None
    intervals = [(b[0]-a[0]).total_seconds()/60 for a,b in zip(drops,drops[1:])]
    span = (series[-1][0]-series[0][0]).total_seconds()/3600
    rate = len(drops)/span if span else None
    peak = max(v for _, v in series)
    # compaction-census.py: >=2 compactions, >=1/h, >=30 priced requests;
    # SAT floor/peak >= .75. Ledger drop-based floor differs from capture census.
    return {'role': role, 'compactions':len(drops), 'floor':floor, 'interval_min':statistics.median(intervals) if intervals else None,
            'rate_h':rate, 'current':series[-1][1], 'peak':peak,
            'thrash':len(drops)>=2 and rate is not None and rate>=1 and sum(value > 0 for _, value in series)>=30,
            'sat':floor is not None and peak>0 and floor/peak>=.75}


def aggregate(rows, cache, now):
    groups = collections.defaultdict(list)
    for row in rows:
        groups[seat_for(row, cache)].append(row)
    result = {}
    for seat, items in groups.items():
        sessions = collections.defaultdict(list)
        models = collections.Counter()
        for r in items:
            if r.get('session8'):
                sessions[r['session8']].append(r)
            models[(r.get('role') or '?', r.get('provider') or '?', r.get('model_served') or '?')] += 1
        sats = [(sid, saturation(rs)) for sid,rs in sessions.items()]
        sats = [(sid,s) for sid,s in sats if s]
        sats.sort(key=lambda x:(x[1]['thrash'], x[1]['sat'], x[1]['rate_h'] or 0, x[1]['peak']), reverse=True)
        ctx = sum(sum(int(r.get(k) or 0) for k in ('in','cache_read','cache_create')) for r in items)
        cr = sum(int(r.get('cache_read') or 0) for r in items)
        active = {r.get('session8') for r in items if r.get('session8') and (now-r['_time']).total_seconds()<=3600}
        cron = {r.get('session8') for r in items if r.get('session8') and r.get('workload')=='cron' and (now-r['_time']).total_seconds()<=3600}
        n = len(items)
        result[seat] = {'requests':n, 'out':sum(int(r.get('out') or 0) for r in items), 'context':ctx,
                        'cache_share':cr/ctx if ctx else None,
                        'payg_share':sum(lane_table.plan_of(r.get('model_served') or '')=='payg' for r in items)/n,
                        'subagent_share':sum(bool(r.get('subagent')) for r in items)/n,
                        'cron_share':sum(r.get('workload')=='cron' for r in items)/n,
                        'errors':sum(r.get('status') not in ('ok', 'success') for r in items),
                        'models':[{'role':a,'provider':b,'model':c,'share':v/n} for (a,b,c),v in models.most_common(3)],
                        'last_minutes':(now-max(r['_time'] for r in items)).total_seconds()/60,
                        'active_sessions':len(active), 'cron_sessions':len(cron), 'session_count':len(sessions),
                        'worst_session':sats[0][0] if sats else None, 'saturation':sats[0][1] if sats else None}
    return result


def render(board):
    def pct(x): return '?' if x is None else f'{100*x:.0f}%'
    headers = ['Lane','Dernière requête (min)','Sessions actives','Crons déclarés / sonde','Saturation','Requêtes','Sortie','Contexte','Cache','PAYG','Sous-agent','Cron','Erreurs','Modèles','Productivité']
    rows = []
    for seat, r in sorted(board['lanes'].items()):
        s = r.get('saturation') or {}
        sat = (' '.join(x for x in ('THRASH' if s.get('thrash') else '', 'SAT' if s.get('sat') else '') if x) or '—') + f" ctx={s.get('current','?')} pic={s.get('peak','?')} plancher={s.get('floor','?')} comp/h={s.get('rate_h','?')} intervalle={s.get('interval_min','?')}"
        models = '; '.join(f"{m['role']} → {m['provider']}@{m['model']} {pct(m['share'])}" for m in r.get('models', []))
        last = r.get('last_minutes')
        rows.append([seat, round(last) if last is not None else 'inconnu', r.get('active_sessions',0), r.get('cron_display','inconnu'), sat, r.get('requests',0), r.get('out',0), r.get('context',0), pct(r.get('cache_share')), pct(r.get('payg_share')), pct(r.get('subagent_share')), pct(r.get('cron_share')), r.get('errors',0), models, r.get('productivity_display','inconnu')])
    intro = [f"Généré UTC : {board['generated_utc']} ; fenêtre : {board['hours']} h", board['sources'], 'Angles morts : trafic AUTONOMOUS des sidecars et sessions ne passant pas par le hub invisibles ; journal disponible depuis le 15/12 à 06:58 UTC.', 'Alertes : ' + (', '.join(board['flags']) or 'aucune détectée')]
    def esc_md(v): return str(v).replace('|','\\|').replace('\n',' ')
    md = '# Tableau des lanes\n\n' + '\n\n'.join(intro) + '\n\n| ' + ' | '.join(headers) + ' |\n| ' + ' | '.join('---' for _ in headers) + ' |\n' + ''.join('| ' + ' | '.join(esc_md(v) for v in row) + ' |\n' for row in rows)
    ht = '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tableau des lanes</title><style>body{font:15px system-ui;margin:1em} .scroll{overflow-x:auto}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:.4em;vertical-align:top}th{background:#eee}td:first-child{white-space:nowrap}</style><h1>Tableau des lanes</h1>' + ''.join('<p>'+html.escape(x)+'</p>' for x in intro) + '<div class="scroll"><table><thead><tr>' + ''.join('<th>'+html.escape(x)+'</th>' for x in headers) + '</tr></thead><tbody>' + ''.join('<tr>'+''.join('<td>'+html.escape(str(v))+'</td>' for v in row)+'</tr>' for row in rows) + '</tbody></table></div></html>'
    fleet = board.get('fleet', [])
    fh = ['Fournisseur', 'Modèle', 'Requêtes', 'Sortie', 'Plan']
    fr = [[x['provider'],x['model'],x['requests'],x['out'],x['plan']] for x in fleet]
    md += '\n## Flotte par fournisseur et modèle\n\n| ' + ' | '.join(fh) + ' |\n| ' + ' | '.join('---' for _ in fh) + ' |\n' + ''.join('| ' + ' | '.join(esc_md(v) for v in row) + ' |\n' for row in fr)
    ht = ht.replace('</html>', '<h2>Flotte par fournisseur et modèle</h2><div class="scroll"><table><tr>' + ''.join('<th>'+html.escape(x)+'</th>' for x in fh) + '</tr>' + ''.join('<tr>'+''.join('<td>'+html.escape(str(v))+'</td>' for v in row)+'</tr>' for row in fr) + '</table></div></html>')
    return md, ht


REPOS = ['jsboige/claudish', 'jsboige/CoursIA', 'jsboige/roo-extensions', 'jsboige/vllm']


def declarations_text(data):
    lines = []
    for seat, info in sorted(data.get('seats', {}).items()):
        if not isinstance(info, dict):
            continue
        for cron in info.get('crons', []):
            if isinstance(cron, dict) and cron.get('recurring') and isinstance(cron.get('expr'), str):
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
    try:
        cache = json.loads(cachefile.read_text(encoding='utf-8'))
    except (OSError,ValueError):
        cache = {}
    result, states = {}, []
    repos = REPOS[:]
    try:
        if subprocess.run(['gh','repo','view','jsboige/Argumentum'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8).returncode == 0:
            repos.append('jsboige/Argumentum')
    except (OSError,subprocess.TimeoutExpired):
        states.append('Argumentum inconnu')
    for repo in repos:
        since = (now - dt.timedelta(days=7)).date().isoformat()
        try:
            proc = subprocess.run(['gh','pr','list','--repo',repo,'--state','merged','--search','merged:>='+since,'--limit','300','--json','number,title,mergedAt,additions,deletions,commits'],capture_output=True,text=True,encoding='utf-8',timeout=12)
            if proc.returncode:
                raise ValueError('gh exit '+str(proc.returncode))
            prs = json.loads(proc.stdout)
            if not isinstance(prs,list): raise ValueError('unexpected gh output')
            cache[repo] = {'at':now.isoformat(),'prs':prs}
            states.append(repo+' ok')
        except (OSError,ValueError,subprocess.TimeoutExpired):
            saved = cache.get(repo, {})
            prs = saved.get('prs',[])
            at = timestamp(saved.get('at'))
            states.append(repo + (' cache %.1f h' % ((now-at).total_seconds()/3600) if at else ' indisponible'))
        for pr in prs:
            merged = timestamp(pr.get('mergedAt'))
            if not merged or not now-dt.timedelta(days=7) <= merged <= now:
                continue
            for seat in pr_lanes(pr) or {repo+':(non attribué)'}:
                entry=result.setdefault(seat,{'pr_24h':0,'pr_7d':0,'lines_24h':0,'lines_7d':0})
                lines=(pr.get('additions') or 0)+(pr.get('deletions') or 0)
                entry['pr_7d']+=1; entry['lines_7d']+=lines
                if merged >= now-dt.timedelta(hours=24):
                    entry['pr_24h']+=1; entry['lines_24h']+=lines
    atomic(cachefile,json.dumps(cache,ensure_ascii=False))
    return result, '; '.join(states)


def probe(paths, livefile, declarations, tmp):
    script=ROOT/'cron-fire-probe.py'
    if not script.exists(): return {}, 'sonde absente (#1748)'
    usable=[str(x) for x in paths if x.exists()]
    if not usable: return {}, 'sonde : journaux absents'
    decl=Path(tmp)/'declared.txt'; decl.write_text(declarations_text(declarations),encoding='utf-8')
    out=Path(tmp)/'probe.json'
    cmd=[sys.executable,str(script),'--gap','12','--declared',str(decl),'--json',str(out)]
    if livefile.exists(): cmd += ['--sessions',str(livefile)]
    cmd += usable
    try:
        p=subprocess.run(cmd,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=20)
        if p.returncode: return {}, 'sonde : échec code '+str(p.returncode)
        data=json.loads(out.read_text(encoding='utf-8'))
        if not isinstance(data.get('seats'),dict): raise ValueError('schema')
        return data['seats'], 'sonde #1748 présente (verdicts en revue)'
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


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--hours', type=float, default=24)
    p.add_argument('--attrib-hours', type=float, default=1.5)
    p.add_argument('--rebuild-attrib', action='store_true')
    p.add_argument('--out-dir', type=Path, default=HOME/'lane-board')
    p.add_argument('--publish-dir', type=Path, default=Path('G:/Mon Drive/Backups-Cloud/claudish/lane-board'))
    args = p.parse_args()
    if args.hours <= 0 or args.attrib_hours <= 0:
        p.error('hours must be positive')
    started=time.monotonic(); now=dt.datetime.now(UTC)
    cachefile=HOME/'lane-board/session-ws.json'
    try: cache=json.loads(cachefile.read_text(encoding='utf-8'))
    except (OSError,ValueError): cache={}
    attrib_hours = args.hours if args.rebuild_attrib or not cache else args.attrib_hours
    live_status='inconnu'; live_duration=None
    with tempfile.TemporaryDirectory(prefix='lane-board-') as tmp:
        livefile=Path(tmp)/'live.json'; t=time.monotonic()
        try:
            proc=subprocess.run([sys.executable,str(ROOT/'live-consumption.py'),'--hours',str(attrib_hours),'--json',str(livefile)],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=95)
            live_duration=time.monotonic()-t
            if proc.returncode == 0:
                merge_sessions(cache,json.loads(livefile.read_text(encoding='utf-8')).get('sessions',{}))
                atomic(cachefile,json.dumps(cache,ensure_ascii=False))
                live_status=f'ok {attrib_hours} h'
            else: live_status=f'échec code {proc.returncode}'
        except (OSError,ValueError,subprocess.TimeoutExpired) as e:
            live_duration=time.monotonic()-t; live_status=f'échec {type(e).__name__}'
        if live_status.startswith('échec') and attrib_hours > args.attrib_hours:
            t=time.monotonic()
            try:
                proc=subprocess.run([sys.executable,str(ROOT/'live-consumption.py'),'--hours',str(args.attrib_hours),'--json',str(livefile)],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=35)
                if proc.returncode: raise ValueError('exit '+str(proc.returncode))
                merge_sessions(cache,json.loads(livefile.read_text(encoding='utf-8')).get('sessions',{}))
                atomic(cachefile,json.dumps(cache,ensure_ascii=False))
                live_status += f' ; repli {args.attrib_hours} h ok {time.monotonic()-t:.1f} s'
            except (OSError,ValueError,subprocess.TimeoutExpired):
                live_status += ' ; repli indisponible'
        paths=files_for_window(now,args.hours)
        rows, stats=read_ledger(paths,now,args.hours)
        lanes=aggregate(rows,cache,now)
        try:
            declared=json.loads((HOME/'cron-declared.json').read_text(encoding='utf-8'))
            if declared.get('schema') != 'cron-declared/1' or not isinstance(declared.get('seats'),dict): raise ValueError('schema')
            declared_status='crons déclarés mis à jour '+str(declared.get('updated_utc','inconnu'))
        except (OSError,ValueError,AttributeError):
            declared={}; declared_status='crons déclarés absents ou illisibles'
        observed, probe_status=probe(paths,livefile,declared,tmp)
        prod, gh_status=productivity(now,HOME/'lane-board/gh-cache.json')
        pulse_data=pulse()
        pulse_text='pulse absent ou illisible'
        if pulse_data:
            readings, malformed=pulse_data
            valid=[r for r in readings if r['until'] <= now]
            if valid:
                day=max(r['since'] for r in valid)
                reading=max((r for r in valid if r['since']==day),key=lambda r:r['at'])
                pulse_text='pulse '+day.date().isoformat()+' : par auteur tous tags confondus ; DONE/BLOCKED par auteur inconnus (source agrégée)'
                for seat,count in reading['byAuthor'].items():
                    prod.setdefault(seat,{})['pulse_total']=count
        for seat in set(declared.get('seats',{})) | set(prod):
            lanes.setdefault(seat,{'requests':0,'payg_share':None,'cron_sessions':0,'active_sessions':0,'last_minutes':None,'models':[]})
        flags=[]
        fleet=collections.defaultdict(lambda: {'requests':0,'out':0})
        for r in rows:
            key=(r.get('provider') or '?',r.get('model_served') or '?')
            fleet[key]['requests']+=1; fleet[key]['out']+=int(r.get('out') or 0)
        for seat,r in lanes.items():
            info=declared.get('seats',{}).get(seat,{})
            nominal=info.get('nominal') or {}
            observed_seat=observed.get(seat,{})
            verdict=(observed_seat.get('declared') or {}).get('verdict','inconnu') if isinstance(observed_seat,dict) else 'inconnu'
            cron_labels = [str(c.get('id','?'))+' '+str(c.get('expr','?')) for c in info.get('crons',[]) if isinstance(c,dict)]
            r['cron_display']=((', '.join(cron_labels) or 'aucun déclaré')+' ; nominal '+str(nominal.get('period_min','?'))+' min ('+str(nominal.get('source') or '?')+') ; sonde : '+str(verdict)) if declared else declared_status+' ; '+probe_status
            pr=prod.get(seat,{})
            incomplete = 'indisponible' in gh_status
            pr24 = pr.get('pr_24h', '?') if incomplete else pr.get('pr_24h', 0)
            pr7 = pr.get('pr_7d', '?') if incomplete else pr.get('pr_7d', 0)
            lines24 = pr.get('lines_24h', '?') if incomplete else pr.get('lines_24h', 0)
            lines7 = pr.get('lines_7d', '?') if incomplete else pr.get('lines_7d', 0)
            r['productivity_display']=f"PR 24h/7j {pr24}/{pr7} ; lignes {lines24}/{lines7} ; pulse total {pr.get('pulse_total','?')}" + (' (incomplet)' if incomplete else '')
            s=r.get('saturation') or {}; last=r.get('last_minutes'); period=nominal.get('period_min')
            silent=isinstance(last,(int,float)) and isinstance(period,(int,float)) and period>0 and last>2*period
            for name,condition in [('silencieuse',silent),('split-brain',r['cron_sessions']>=2),('THRASH',s.get('thrash')),('SAT',s.get('sat')),('PAYG ≥ 30%',r.get('payg_share') is not None and r['payg_share']>=.3)]:
                if condition: flags.append(seat+' '+name)
        last_ledger = max((r['_time'] for r in rows), default=None)
        ledger_age = ('%.1f min' % ((now-last_ledger).total_seconds()/60)) if last_ledger else 'inconnu'
        unknown_plan = sum(lane_table.plan_of(r.get('model_served') or '') == 'unknown' for r in rows)
        board={'generated_utc':now.isoformat(),'hours':args.hours,'sources':f"Journal : {stats['lines']} lignes, {stats['malformed']} malformées, {len(stats['missing'])} fichiers absents, dernière requête {ledger_age} ; {unknown_plan} plans inconnus (PAYG sous-estimé possible) ; attribution : {live_status}, {live_duration:.1f} s ; {declared_status} ; {probe_status} ; gh : {gh_status} ; {pulse_text}", 'stats':stats,'lanes':lanes,'flags':flags,'fleet':[{'provider':a,'model':b,'plan':lane_table.plan_of(b),**v} for (a,b),v in sorted(fleet.items())]}
        md,ht=render(board)
        for name,text in [('lane-board.md',md),('lane-board.html',ht),('lane-board.json',json.dumps(board,ensure_ascii=False,indent=2))]: atomic(args.out_dir/name,text)
        if args.publish_dir.drive and not Path(args.publish_dir.drive+'/').exists():
            print('Publication ignorée : lecteur G: absent',file=sys.stderr)
        else:
            for name,text in [('lane-board.md',md),('lane-board.html',ht)]: atomic(args.publish_dir/name,text)
    print(f"{len(lanes)} lanes ; attribution {live_duration:.1f}s ; total {time.monotonic()-started:.1f}s")


if __name__ == '__main__': main()
