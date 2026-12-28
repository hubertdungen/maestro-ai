"""Read public CLI events for activity hints without exposing reasoning or tool output."""
import json
import re
import time
import maestro_efficiency as E

_BOX = re.compile(r'^\s*(?:[-*]\s*)?\[([ xX>~-])\]\s+(\S.*)$')


def _subagent_room(text):
    value = str(text or '').lower()
    if re.search(r'\b(edit|write|code|fix|build|impl|codigo|corrig|cria|altera|deploy)\w*', value):
        return 'engineering'
    if re.search(r'\b(test|review|audit|qa|verif|secur|segur|valid)\w*', value):
        return 'security'
    if re.search(r'\b(synth|sintese|resum|sumar|doc|relat|report)\w*', value):
        return 'archive'
    return 'research'


def checklist(text):
    """(tarefas, texto sem a lista) a partir do último bloco de linhas «- [x] feito / - [>] em curso / - [ ] por fazer».

    É o protocolo comum a todos os motores: o Claude Code em modo -p não tem ferramenta de tarefas.
    Menos de duas linhas seguidas não contam como lista."""
    lines = str(text or '').splitlines()
    runs, cur = [], []
    for i, line in enumerate(lines + ['']):
        if _BOX.match(line):
            cur.append(i)
        elif cur:
            runs.append(cur)
            cur = []
    runs = [r for r in runs if len(r) >= 2]
    if not runs:
        return None, str(text or '')
    todos = []
    for i in runs[-1]:
        mark, label = _BOX.match(lines[i]).groups()
        todos.append({'text': label.strip()[:200], 'status': 'completed' if mark in 'xX' else 'in_progress' if mark in '>~-' else 'pending'})
    if not any(t['status'] == 'in_progress' for t in todos):
        nxt = next((t for t in todos if t['status'] == 'pending'), None)
        if nxt:
            nxt['status'] = 'in_progress'
    drop = {i for r in runs for i in r}
    return todos, '\n'.join(l for i, l in enumerate(lines) if i not in drop).strip()


class ActivityStream:
    def __init__(self, provider):
        self.provider = provider
        self.answer = None
        self.plain = []
        self.errors = []
        self.started_tools = False
        self.usage = None
        self.progress_text = ''
        self.session_id = None  # sessão do fornecedor, para orientar sem recomeçar
        self.todos = None       # lista de tarefas que o próprio agente mantém
        self.subagents = {}     # id -> {id, name, room, status, step, ts}
        self.collab = []        # trocas públicas entre o agente principal e subagentes internos
        self._collab_seen = set()

    def _task(self, name, args):
        """Listas de tarefas do Claude: TodoWrite (lista inteira) ou TaskCreate/TaskUpdate (uma a uma)."""
        if name == 'TodoWrite':
            self.todos = [{'text': str(t.get('content') or t.get('subject') or '')[:200], 'status': t.get('status') or 'pending'}
                          for t in args.get('todos') or [] if isinstance(t, dict)]
        elif name == 'TaskCreate':
            self.todos = (self.todos or []) + [{'text': str(args.get('subject') or args.get('description') or '')[:200], 'status': 'pending'}]
        elif name == 'TaskUpdate':
            # ponytail: os ids do TaskCreate são sequenciais a partir de 1; se deixarem de ser, ler o tool_result.
            try:
                item = (self.todos or [])[int(args.get('taskId')) - 1]
            except (TypeError, ValueError, IndexError):
                return
            if args.get('status'):
                item['status'] = args['status']
            if args.get('subject'):
                item['text'] = str(args['subject'])[:200]

    def _say(self, text):
        """Texto público do agente: atualiza a lista de tarefas e devolve o resto para o progresso."""
        todos, rest = checklist(text)
        if todos:
            self.todos = todos
        return rest[:4000]

    def _add_collab(self, key, kind, source, target, text):
        if key in self._collab_seen or not str(text or '').strip():
            return
        self._collab_seen.add(key)
        self.collab.append({
            'id': key,
            'ts': time.time(),
            'kind': kind,
            'source': source,
            'to': [target] if isinstance(target, dict) else list(target or []),
            'text': str(text).strip()[:600],
        })
        del self.collab[:-24]

    def _codex_collab(self, kind, item):
        self.started_tools = True
        tool = str(item.get('tool') or '')
        status = str(item.get('status') or '')
        call_id = str(item.get('id') or '')
        prompt = str(item.get('prompt') or item.get('message') or '').strip()
        task_name = str(item.get('task_name') or item.get('name') or '').strip()
        receivers = [str(r) for r in (item.get('receiver_thread_ids') or []) if r]
        states = item.get('agents_states') if isinstance(item.get('agents_states'), dict) else {}
        targets = receivers or list(states.keys()) or ([call_id] if call_id else [])
        now = time.time()
        names = []
        for idx, tid in enumerate(targets):
            existing = self.subagents.get(tid)
            label = (existing or {}).get('name') or task_name or (prompt.splitlines()[0][:36] if prompt else f'Subagente {len(self.subagents) + 1}')
            room = (existing or {}).get('room') or _subagent_room(f'{label} {prompt[:120]}')
            st = states.get(tid) if isinstance(states.get(tid), dict) else {}
            st_name = str(st.get('status') or '')
            sub_status = 'done' if st_name in ('completed', 'shutdown') or tool == 'close_agent' else 'failed' if st_name == 'errored' else 'running'
            self.subagents[tid] = {'id': tid, 'name': label[:40], 'room': room, 'status': sub_status,
                                   'step': (prompt or st.get('message') or label)[:120], 'ts': now}
            names.append(label[:32])
            if tool in ('spawn_agent', 'send_input', 'send_message', 'followup_task'):
                self._add_collab(f'{call_id}:{tid}:order', 'order', None,
                                 {'id': tid, 'name': label[:40], 'room': room},
                                 prompt or f'Subtarefa: {label}')
            elif tool in ('wait', 'wait_agent', 'close_agent') and sub_status != 'running':
                msg = str(st.get('message') or '').strip() or f'{label}: concluído.'
                self._add_collab(f'{call_id}:{tid}:result', 'result',
                                 {'id': tid, 'name': label[:40], 'room': room}, None, msg)
        who = ', '.join(names) or 'subagente'
        if tool == 'spawn_agent':
            return 'A delegar a ' + who
        if tool in ('send_input', 'send_message', 'followup_task'):
            return 'A comunicar com ' + who
        if tool in ('wait', 'wait_agent', 'close_agent'):
            return 'A aguardar resultado de ' + who if status == 'in_progress' else 'Resultado recebido de ' + who
        return 'Colaboração entre agentes: ' + tool

    def feed(self, line):
        self.progress_text = ''
        try:
            event = json.loads(line)
        except (ValueError, TypeError):
            self.plain.append(line)
            return None
        if not isinstance(event, dict):
            self.plain.append(line)
            return None
        kind = event.get('type')
        sid = event.get('thread_id') if self.provider == 'codex' else event.get('session_id')
        if sid:
            self.session_id = str(sid)
        if (self.provider == 'codex' and kind == 'turn.completed') or (self.provider != 'codex' and kind == 'result'):
            measured = E.usage(event.get('usage'), 'codex' if self.provider == 'codex' else 'claude')
            if measured:
                if self.usage is None:
                    self.usage = measured
                else:
                    self.usage = {k: self.usage[k] + measured[k] for k in measured}
        if self.provider == 'codex':
            item = event.get('item') or {}
            if kind in ('item.started', 'item.updated', 'item.completed'):
                typ = item.get('type')
                if typ == 'agent_message' and kind == 'item.completed':
                    self.answer = item.get('text', '')
                    self.progress_text = self._say(self.answer)
                elif typ == 'todo_list':
                    todos, current = [], False
                    for t in item.get('items') or []:
                        done = bool(t.get('completed'))
                        todos.append({'text': str(t.get('text') or '')[:200],
                                      'status': 'completed' if done else 'pending' if current else 'in_progress'})
                        current = current or not done
                    self.todos = todos
                elif typ == 'command_execution':
                    self.started_tools = True
                    state = 'Comando terminou' if kind == 'item.completed' else 'A executar comando'
                    return state + ': ' + str(item.get('command') or '')[:600]
                elif typ == 'file_change':
                    self.started_tools = True
                    return 'Alterações em ficheiros: ' + ', '.join(str(c.get('path', '')) for c in item.get('changes', []))[:600]
                elif typ == 'collab_tool_call':
                    return self._codex_collab(kind, item)
                elif typ == 'mcp_tool_call':
                    self.started_tools = True
                    state = 'Ferramenta terminou' if kind == 'item.completed' else 'A executar ferramenta'
                    hint = state + ': ' + str(item.get('server', '')) + ' · ' + str(item.get('tool', ''))
                    args = item.get('arguments') or {}
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except ValueError:
                            args = {}
                    if isinstance(args, dict):
                        # Only public command/path metadata, never arbitrary inputs or results.
                        target = args.get('cmd') or args.get('command') or args.get('file_path') or args.get('path')
                        if target:
                            hint += ': ' + str(target)[:600]
                    return hint
            if kind in ('error', 'turn.failed'):
                self.errors.append(str(event.get('message') or (event.get('error') or {}).get('message') or 'Erro do motor'))
        else:
            if kind == 'result':
                self.answer = event.get('result')
                self.errors.extend(str(e) for e in event.get('errors', []))
            if kind == 'assistant':
                hints = []
                for block in (event.get('message') or {}).get('content', []):
                    if block.get('type') == 'text':
                        self.answer = block.get('text', '')
                        self.progress_text += self._say(self.answer)
                    if block.get('type') != 'tool_use':
                        continue
                    self.started_tools = True
                    name, args = block.get('name', ''), block.get('input') or {}
                    if name in ('TodoWrite', 'TaskCreate', 'TaskUpdate'):
                        self._task(name, args)
                        continue
                    path = args.get('file_path') or args.get('path') or ''
                    if name in ('Bash', 'Shell'):
                        hints.append('A executar comando: ' + str(args.get('command') or '')[:600])
                    elif name in ('Read', 'Edit', 'Write', 'NotebookEdit'):
                        verb = {'Read': 'A ler', 'Edit': 'A editar', 'Write': 'A escrever', 'NotebookEdit': 'A editar'}[name]
                        hints.append(verb + ': ' + str(path)[:600])
                    elif name in ('Grep', 'Glob'):
                        hints.append('A pesquisar: ' + str(args.get('pattern', ''))[:300] + ' · ' + str(path)[:300])
                    elif name in ('Agent', 'Task', 'SendMessage'):
                        sub_id = str(block.get('id') or f'sub-{len(self.subagents) + 1}')
                        desc = str(args.get('description') or args.get('name') or args.get('subagent_type') or 'Subagente')[:40]
                        msg = str(args.get('prompt') or args.get('message') or desc)[:400]
                        room = _subagent_room(f"{desc} {args.get('subagent_type') or ''} {msg[:120]}")
                        self.subagents[sub_id] = {'id': sub_id, 'name': desc, 'room': room, 'status': 'running',
                                                  'step': msg[:120], 'ts': time.time()}
                        self._add_collab(f'{sub_id}:order', 'order', None,
                                         {'id': sub_id, 'name': desc, 'room': room}, msg)
                        hints.append('Subagente: ' + desc)
                    else:
                        hints.append('Ferramenta: ' + name)
                if hints:
                    return '\n'.join(hints)[-1200:]
            if kind == 'user':
                for block in (event.get('message') or {}).get('content', []):
                    if block.get('type') == 'tool_result':
                        tid = str(block.get('tool_use_id') or '')
                        if tid in self.subagents and self.subagents[tid]['status'] == 'running':
                            sub = self.subagents[tid]
                            sub['status'] = 'done'
                            raw = block.get('content')
                            txt = raw if isinstance(raw, str) else 'Concluído.'
                            self._add_collab(f'{tid}:result', 'result',
                                             {'id': tid, 'name': sub['name'], 'room': sub['room']}, None, txt[:300] or f"{sub['name']}: concluído.")
        return None

    def output(self):
        return self.answer if self.answer is not None else ''.join(self.plain) or '\n'.join(self.errors)
