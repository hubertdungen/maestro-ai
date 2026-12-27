"""Station: projections and routines backed by Maestro's existing job/turn queue."""
from __future__ import annotations

import hashlib
import time
import uuid

PROJECT_ROOM = {'casa': 'home', 'nas': 'nas', 'media': 'media'}

ROLE_ROOM = {
    'scout': 'research', 'analysis': 'research', 'architecture': 'command',
    'implementation': 'engineering', 'review': 'security', 'synthesis': 'archive',
}


def _short(v, limit=180):
    return str(v or '')[:limit]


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
            for n in nodes:
                workers.append(dict(chat_id=_short(job.get('chat_id')), id=_short(n.get('id')),
                                    title=_short(n.get('title')), status=_short(n.get('status')),
                                    model=_short(n.get('actual_agent') or n.get('model_id') or n.get('engine')),
                                    room=PROJECT_ROOM.get(job.get('project'), ROLE_ROOM.get(n.get('role'), 'command')),
                                    step=_short(n.get('reason')), read_only=n.get('read_only') is True,
                                    depends_on=[_short(d) for d in n.get('depends_on', [])]))
        else:
            workers.append(dict(chat_id=_short(job.get('chat_id')), id=_short(job.get('task_id')),
                                title=_short(job.get('agent_label')), status='running',
                                model=_short(job.get('agent_label')),
                                room='laboratory' if job.get('local') else PROJECT_ROOM.get(job.get('project'), 'command'),
                                step=_short(job.get('current_step'))))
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
