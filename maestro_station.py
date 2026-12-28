"""Station: projections and routines backed by Maestro's existing job/turn queue."""
from __future__ import annotations

import functools
import hashlib
import json
import re
import time
import uuid

PROJECT_ROOM = {'casa': 'home', 'nas': 'nas', 'media': 'media'}

ROLE_ROOM = {
    'scout': 'research', 'analysis': 'research', 'architecture': 'command',
    'implementation': 'engineering', 'review': 'security', 'synthesis': 'archive',
}


def _short(v, limit=180):
    return str(v or '')[:limit]


def _agent(node):
    """«Motor · DeepSeek (deepseek-flash · só leitura API)» → «DeepSeek»."""
    name = re.sub(r'^Motor · |\s*\(.*$', '', str(node.get('actual_agent') or '')).strip()
    return _short(name or str(node.get('engine') or 'Agente').capitalize(), 40)


def _room(node, project):
    return PROJECT_ROOM.get(project, ROLE_ROOM.get(node.get('role'), 'command'))


def _acts(owner):
    """Ações e notas públicas que o próprio agente já mostra na conversa."""
    return [dict(kind=e.get('kind'), text=_short(e.get('text'), 300), ts=e.get('ts'))
            for e in (owner.get('progress_events') or [])[-10:]]


HUBERT, MAESTRO = dict(name='Hubert', room='command'), dict(name='Maestro', room='command')


def dialogue(turn_id, plan, project=''):
    """Quem disse o quê a quem numa missão com vários agentes, a partir do plano que foi mesmo executado.

    Só entra texto que o Maestro entregou de facto: o pedido, as instruções, os resultados passados
    a quem depende deles, os erros e as orientações do Hubert."""
    nodes = plan.get('nodes') or []
    who = {n['id']: dict(name=_agent(n), room=_room(n, project), node=n['id']) for n in nodes}
    out = []

    def say(key, ts, source, to, kind, text):
        text = str(text or '').strip()
        if ts and text:
            out.append(dict(id=turn_id + ':' + key, ts=ts, source=source, to=to, kind=kind, text=_short(text, 900)))

    start = plan.get('created_at')
    say('ask', start, HUBERT, [MAESTRO], 'ask', plan.get('objective'))
    say('plan', start and start + .001, MAESTRO, [HUBERT], 'plan', plan.get('reason'))
    for n in nodes:
        me, result = who[n['id']], (n.get('result') or {}).get('text')
        say(n['id'] + ':order', n.get('started_at'), MAESTRO, [me], 'order',
            str(n.get('title') or '') + '\n' + str(n.get('instruction') or ''))
        for g in n.get('guidance') or []:
            say(n['id'] + ':' + str(g.get('id')), g.get('ts'), HUBERT, [me], 'guide', g.get('text'))
        heirs = [who[o['id']] for o in nodes if n['id'] in (o.get('depends_on') or [])]
        if n.get('status') == 'done':
            say(n['id'] + ':result', n.get('finished_at'), me, heirs or [MAESTRO], 'result', result)
        elif n.get('status') == 'failed':
            say(n['id'] + ':error', n.get('finished_at'), me, [MAESTRO], 'error', n.get('error') or result)
    return sorted(out, key=lambda m: m['ts'])


@functools.lru_cache(maxsize=24)
def _finished(path, _mtime):
    return json.loads(path.read_text())


def _main_room(job):
    return 'laboratory' if job.get('local') else PROJECT_ROOM.get(job.get('project'), 'command')


def talk(folder, tasks, jobs, limit=6):
    """Conversas das missões a correr e das últimas que tiveram mais do que um agente."""
    by_id, missions, live = {t.get('id'): t for t in tasks}, [], set()
    for job in jobs:
        plan = job.get('workflow') or {}
        turn = str(job.get('task_id') or '')
        if plan.get('nodes'):
            live.add(turn)
            said = dialogue(turn, plan, job.get('project'))
            nodes = {n['id']: n for n in plan.get('nodes') or []}
            who = {nid: dict(name=_agent(n), room=_room(n, job.get('project')), node=nid) for nid, n in nodes.items()}
            seen = {m['id'] for m in said}
            for c in job.get('children') or []:
                nid = c.get('node_id')
                if nid not in who:
                    continue
                heirs = [who[o['id']] for o in nodes.values() if nid in (o.get('depends_on') or [])]
                for ev in c.get('progress_events') or []:
                    if ev.get('kind') == 'update' and ev.get('text') and ev.get('ts'):
                        mid = f'{turn}:{nid}:u:{ev["ts"]}'
                        if mid not in seen:
                            seen.add(mid)
                            said.append(dict(id=mid, ts=ev['ts'], source=who[nid], to=heirs or [MAESTRO], kind='update', text=_short(ev['text'], 600)))
            said.sort(key=lambda m: m['ts'])
            missions.append(dict(id=turn, chat_id=_short(job.get('chat_id')), title=_short(plan.get('objective'), 120),
                                 running=True, ts=time.time(), messages=said))
        elif turn:
            task = by_id.get(turn) or {}
            title = _short(task.get('text') or job.get('current_step') or job.get('agent_label'), 120)
            main_name = _agent({'actual_agent': job.get('agent_label')})
            main_who = dict(name=main_name, room=_main_room(job), node=turn)
            t0 = float(job.get('t0') or task.get('ts') or time.time())
            said = []
            if task.get('text'):
                said.append(dict(id=turn + ':ask', ts=t0, source=HUBERT, to=[MAESTRO], kind='ask', text=_short(task.get('text'), 900)))
            said.append(dict(id=turn + ':order', ts=t0 + .001, source=MAESTRO, to=[main_who], kind='order',
                             text=_short(task.get('text') or job.get('current_step') or title, 900)))
            for ev in job.get('collab') or []:
                src = ev.get('source') or main_who
                if isinstance(src, dict) and 'id' in src and 'node' not in src:
                    src = dict(name=src.get('name', 'Subagente'), room=src.get('room', 'research'), node=src['id'])
                tos = []
                for t in (ev.get('to') or [main_who]):
                    if isinstance(t, dict) and 'id' in t and 'node' not in t:
                        tos.append(dict(name=t.get('name', 'Subagente'), room=t.get('room', 'research'), node=t['id']))
                    elif isinstance(t, dict):
                        tos.append(t)
                said.append(dict(id=f'{turn}:{ev["id"]}', ts=ev.get('ts') or time.time(),
                                 source=src, to=tos or [MAESTRO], kind=ev.get('kind') or 'order', text=_short(ev.get('text'), 600)))
            subs = [dict(name=s.get('name', 'Subagente'), room=s.get('room', 'research'), node=s.get('id'))
                    for s in (job.get('subagents') or []) if s.get('id')]
            for ev in job.get('progress_events') or []:
                if ev.get('kind') == 'update' and ev.get('text') and ev.get('ts'):
                    said.append(dict(id=f'{turn}:u:{ev["ts"]}', ts=ev['ts'], source=main_who,
                                     to=subs or [MAESTRO], kind='update', text=_short(ev['text'], 600)))
            said.sort(key=lambda m: m['ts'])
            if said:
                live.add(turn)
                missions.append(dict(id=turn, chat_id=_short(job.get('chat_id')), title=title,
                                     running=True, ts=time.time(), messages=said))
    files = []
    for path in folder.glob('*.json'):
        try:
            files.append((path.stat().st_mtime_ns, path))
        except OSError:
            continue
    for mtime, path in sorted(files, reverse=True)[:40]:
        if len(missions) >= limit + len(live):
            break
        try:
            plan = _finished(path, mtime)
        except (OSError, ValueError):
            continue
        if path.stem in live or len(plan.get('nodes') or []) < 2:
            continue
        task = by_id.get(path.stem) or {}
        said = dialogue(path.stem, plan, task.get('project'))
        if any(m['kind'] == 'result' for m in said):
            missions.append(dict(id=path.stem, chat_id=_short(task.get('chat_id')), title=_short(plan.get('objective'), 120),
                                 running=False, ts=plan.get('finished_at') or plan.get('updated_at') or mtime / 1e9, messages=said))
    return dict(missions=missions)


def snapshot(tasks, jobs, paused):
    """Produce a compact snapshot without attachments, raw logs or credentials."""
    queue = [
        dict(id=_short(t.get('id')), chat_id=_short(t.get('chat_id')),
             status=t['status'], reason=_short(t.get('reason')),
             project=_short(t.get('project')), title=_short(t.get('text'), 120))
        for t in tasks if t.get('status') in ('queued', 'running', 'interrupted')
        # paradas: só as das últimas 48 h; as substituídas por orientação nunca são trabalho pendente
        or (t.get('status') == 'stopped' and t.get('reason') != 'steer' and float(t.get('ts') or 0) > time.time() - 172800)
    ]
    workers = []
    for job in jobs:
        if job.get('status') != 'running':
            continue
        nodes = (job.get('workflow') or {}).get('nodes') or []
        if nodes:
            children = {c.get('node_id'): c for c in job.get('children') or []}
            for n in nodes:
                workers.append(dict(chat_id=_short(job.get('chat_id')), id=_short(n.get('id')),
                                    title=_short(n.get('title')), status=_short(n.get('status')),
                                    model=_short(n.get('actual_agent') or n.get('model_id') or n.get('engine')),
                                    room=_room(n, job.get('project')), agent=_agent(n), turn_id=_short(job.get('task_id')),
                                    acts=_acts(children.get(n.get('id')) or {}) if n.get('status') == 'running' else [],
                                    step=_short(n.get('reason')), read_only=n.get('read_only') is True,
                                    depends_on=[_short(d) for d in n.get('depends_on', [])]))
        else:
            workers.append(dict(chat_id=_short(job.get('chat_id')), id=_short(job.get('task_id')),
                                title=_short(job.get('agent_label')), status='running',
                                agent=_agent({'actual_agent': job.get('agent_label')}), acts=_acts(job),
                                model=_short(job.get('agent_label')),
                                room=_main_room(job),
                                step=_short(job.get('current_step'))))
            for sub in job.get('subagents') or []:
                workers.append(dict(chat_id=_short(job.get('chat_id')), id=_short(sub.get('id')),
                                    title=_short(sub.get('name')), status=_short(sub.get('status') or 'running'),
                                    model=_short(job.get('agent_label')),
                                    room=_short(sub.get('room') or 'research'),
                                    agent=_short(sub.get('name') or 'Subagente'),
                                    acts=[], step=_short(sub.get('step')),
                                    depends_on=[]))
    return dict(schema_version=1, queue=queue, workers=workers, paused=bool(paused), checked_at=time.time())


def dispatch_routine(W, schedule, occurrence=None):
    """A scheduled prompt enters the ordinary cloud-aware Maestro queue once per occurrence.

    A deterministic chat/request pair prevents duplication after a restart. Manual runs
    receive their own occurrence. No extra inference engine or policy bypass is created.
    """
    goal = str(schedule.get('target') or '').strip()
    if not goal or len(goal) > 12000:
        raise ValueError('Escreve um objetivo entre 1 e 12000 caracteres.')
    ident = str(schedule.get('id') or '')
    occurrence = occurrence or uuid.uuid4().hex
    key = hashlib.sha256((ident + ':' + occurrence).encode()).hexdigest()[:32]
    cid = 'chat-station-' + key
    with W.TURN_QUEUE.lock, W.CHAT_STORAGE_LOCK:
        existing = next((t for t in W.TURN_QUEUE.tasks
                         if t.get('request_id') == key and t.get('chat_id') == cid), None)
        if existing:
            return dict(chat_id=cid, task_id=existing['id'], status=existing['status'])
        chat = W.load_chat(cid)
        if not chat:
            now = time.time()
            chat = W.save_chat(dict(id=cid, title='Rotina: ' + _short(schedule.get('name'), 56),
                                    project='nas', engine='auto', pinned=False,
                                    created_at=now, updated_at=now, messages=[]))
        W.enqueue_turn(dict(id=cid, project='nas', engine='auto', text=goal,
                            request_id=key, images=[], docs=[]))
        task = next(t for t in W.TURN_QUEUE.tasks
                    if t.get('request_id') == key and t.get('chat_id') == cid)
        return dict(chat_id=cid, task_id=task['id'], status=task['status'])
