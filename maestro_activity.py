"""Read public CLI events for activity hints without exposing reasoning or tool output."""
import json
import re
import maestro_efficiency as E

_BOX = re.compile(r'^\s*(?:[-*]\s*)?\[([ xX>~-])\]\s+(\S.*)$')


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
                    else:
                        hints.append('Ferramenta: ' + name)
                if hints:
                    return '\n'.join(hints)[-1200:]
        return None

    def output(self):
        return self.answer if self.answer is not None else ''.join(self.plain) or '\n'.join(self.errors)
