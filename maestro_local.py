"""Local · Fixo: conversa, visão e imagens no PC com GPU, sem fornecedores cloud.

O Ollama e o ComfyUI escutam apenas em 127.0.0.1 no PC. O NAS chega lá por um túnel SSH
(chave já existente, alias `desktop`) que termina em sockets Unix 0600 deste utilizador:
não há portas novas, nem no PC nem no NAS. Nada aqui recorre à cloud quando o PC falha.
Com o PC suspenso, o NAS tenta acordá-lo; sem o Comfy Desktop aberto, arranca o ComfyUI sem janela
(maestro_desktop).
"""
import atexit
import base64
import http.client
import json
import os
import pathlib
import random
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid

import maestro_assistants as A
import maestro_desktop as D

HOME = pathlib.Path.home()
SSH_HOST = os.environ.get('MAESTRO_LOCAL_SSH', 'desktop')
GAME_FLAG = HOME / '.local' / 'state' / 'maestro' / 'local-game-mode'
AUTO_FLAG = HOME / '.local' / 'state' / 'maestro' / 'local-auto'
KEEP = 300              # segundos sem uso até libertar a placa, fechar o ComfyUI e deixar o PC suspender
PREFERRED = 'qwen3.5:9b'
NUM_CTX = 8192          # medido na RTX 3080: o 9B continua 100% na GPU
HISTORY_CHARS = 14000   # deixa espaço para a resposta dentro de NUM_CTX
STATUS_TTL = 12
SYSTEM = ('És um assistente a correr localmente no PC do utilizador. Responde em português de Portugal, '
          'salvo pedido em contrário. Não tens ferramentas, internet nem acesso a ficheiros: não finjas tê-los. Se parte de uma imagem for ilegível, diz isso e não arrisques um palpite. '
          'Distingue factos de suposições e diz quando não tens a certeza.')

GPU = threading.Lock()  # uma tarefa GPU de cada vez (texto ou imagem)
_TUNNEL_LOCK = threading.Lock()
_STATUS_LOCK = threading.Lock()
_tunnel = None
_dir = None
_status = {'state': 'offline', 'reason': 'Ainda sem contacto com o PC.', 'models': [], 'images': False,
           'last_contact': None, 'checked_at': 0}
_refreshing = threading.Event()
_waking = threading.Event()
_remembered = None
HELPER = D.Helper(SSH_HOST)
_USE_LOCK = threading.Lock()
_use = {'at': 0, 'reaper': False, 'warm': None, 'no_comfy': False}  # warm: serviço com um modelo de imagem carregado
_caps = {}


class Unavailable(ValueError):
    """O PC ou um dos serviços locais não pode aceitar trabalho agora."""


# ---------------------------------------------------------------- túnel
def _sockets():
    global _dir
    if _dir is None:
        base = os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}'
        _dir = pathlib.Path(tempfile.mkdtemp(prefix='maestro-local-', dir=base if os.path.isdir(base) else None))
        atexit.register(close)
    return {k: str(_dir / (k + '.sock')) for k in ('ollama', 'comfy', 'headless')}


def close():
    global _tunnel, _dir
    if HELPER.alive():  # cortar a ligação basta: o auxiliar no PC arruma e sai
        HELPER.proc.terminate()
    if _tunnel and _tunnel.poll() is None:
        _tunnel.terminate()
    _tunnel = None
    if _dir:
        shutil.rmtree(_dir, ignore_errors=True)
        _dir = None


def _ensure_tunnel():
    global _tunnel
    with _TUNNEL_LOCK:
        socks = _sockets()
        if _tunnel and _tunnel.poll() is None:
            return socks
        for s in socks.values():
            pathlib.Path(s).unlink(missing_ok=True)
        _tunnel = subprocess.Popen(
            ['ssh', '-N', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ExitOnForwardFailure=yes',
             '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '-o', 'StreamLocalBindMask=0177',
             '-L', socks['ollama'] + ':127.0.0.1:11434', '-L', socks['comfy'] + ':127.0.0.1:8188',
             '-L', f"{socks['headless']}:127.0.0.1:{D.COMFY_PORT}", SSH_HOST],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        end = time.time() + 12
        while time.time() < end:
            if _tunnel.poll() is not None:
                break
            if all(os.path.exists(s) for s in socks.values()):
                return socks
            time.sleep(0.1)
        if _tunnel.poll() is None:
            _tunnel.terminate()
        _tunnel = None
        raise Unavailable('Sem ligação ao PC fixo (desligado, suspenso ou inacessível).')


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__('127.0.0.1', timeout=timeout)
        self._path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


def _open(service, method, route, body=None, timeout=10):
    conn = _UnixHTTP(_ensure_tunnel()[service], timeout)
    conn.request(method, route, json.dumps(body) if body is not None else None, {'Content-Type': 'application/json'})
    return conn, conn.getresponse()


def _json(service, method, route, body=None, timeout=10):
    conn, resp = _open(service, method, route, body, timeout)
    try:
        raw = resp.read()
        if resp.status >= 400:
            raise RuntimeError(f'{service} respondeu {resp.status}: ' + raw[:300].decode('utf-8', 'replace'))
        return json.loads(raw) if raw.strip() else {}
    finally:
        conn.close()


# ---------------------------------------------------------------- estado
def game_mode():
    return GAME_FLAG.exists()


def set_game_mode(on):
    """Não interrompe o que está a correr: diz que está a acabar e recusa trabalho novo."""
    if on:
        GAME_FLAG.parent.mkdir(parents=True, exist_ok=True)
        GAME_FLAG.touch()
        if GPU.acquire(blocking=False):
            try:
                _rest()
            finally:
                GPU.release()
    else:
        GAME_FLAG.unlink(missing_ok=True)
    return status(force=True)


def set_auto(on):
    """Permitir que o motor Auto use modelos locais em tarefas simples."""
    if on:
        AUTO_FLAG.parent.mkdir(parents=True, exist_ok=True)
        AUTO_FLAG.touch()
    else:
        AUTO_FLAG.unlink(missing_ok=True)
    return status()


def _rest():
    """Larga tudo no PC: modelos, ComfyUI sem janela e o pedido para não suspender."""
    free_gpu()
    HELPER.close()


def _reaper():
    while True:
        time.sleep(min(15, KEEP))
        with _USE_LOCK:
            if time.time() - _use['at'] < KEEP or not GPU.acquire(blocking=False):
                continue
            _use['reaper'] = False
        try:
            _rest()
        finally:
            GPU.release()
        return


def _used():
    """Marca uso agora; ao fim de KEEP segundos parado, liberta o PC."""
    with _USE_LOCK:
        _use['at'] = time.time()
        if not _use['reaper']:
            _use['reaper'] = True
            threading.Thread(target=_reaper, daemon=True, name='local-reaper').start()


def bring_online(limit=75):
    """Acorda o PC pela rede. Só funciona suspenso (ou desligado, com cabo e a BIOS preparada)."""
    def online():
        try:
            _ensure_tunnel()
            return True
        except (OSError, ValueError):
            return False
    _waking.set()
    try:
        return D.wake(online, limit)
    finally:
        _waking.clear()
        status(force=True)


def wake_in_background():
    if not _waking.is_set() and D.load_wake():
        _waking.set()
        threading.Thread(target=bring_online, daemon=True, name='local-wake').start()
    return status()


def free_gpu():
    """Descarrega modelos dos dois lados; falhar aqui nunca é fatal."""
    free_text()
    free_images()


def free_text():
    try:
        for m in _json('ollama', 'GET', '/api/ps').get('models', []):
            _json('ollama', 'POST', '/api/generate', {'model': m['name'], 'keep_alive': 0}, 20)
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        pass


def free_images():
    for service in ('comfy', 'headless'):
        try:
            _json(service, 'POST', '/free', {'unload_models': True, 'free_memory': True}, 20)
        except (OSError, ValueError, RuntimeError, http.client.HTTPException):
            pass
    _use['warm'] = None


def _comfy_up(service):
    try:
        _json(service, 'GET', '/system_stats', timeout=4)
        return True
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        return False


def comfy_service(step=lambda text: None):
    """O ComfyUI que já estiver aberto; senão arranca um sem janela no PC."""
    for service in ('headless', 'comfy'):
        if _comfy_up(service):
            return service
    step('A arrancar o ComfyUI no PC fixo…')
    if not HELPER.start_comfy():
        _use['no_comfy'] = HELPER.alive()
        raise Unavailable('Não consegui arrancar o ComfyUI no PC fixo. Abre o «Comfy Desktop» e tenta de novo.')
    end = time.time() + 120
    while time.time() < end:
        if _comfy_up('headless'):
            return 'headless'
        time.sleep(1)
    HELPER.stop_comfy()
    raise Unavailable('O ComfyUI demorou demasiado a arrancar no PC fixo. Tenta de novo.')


def _probe():
    global _remembered
    errors = (OSError, ValueError, RuntimeError, http.client.HTTPException)
    new = {'models': [], 'images': False, 'checked_at': time.time(), 'last_contact': _status['last_contact']}
    try:
        _ensure_tunnel()
    except errors as exc:
        return dict(new, state='offline', reason=str(exc))
    new['last_contact'] = time.time()
    try:
        for m in _json('ollama', 'GET', '/api/tags', timeout=6).get('models', []):
            key = m.get('digest') or m['name']
            if key not in _caps:
                _caps[key] = _json('ollama', 'POST', '/api/show', {'model': m['name']}, 10).get('capabilities') or []
            new['models'].append({'name': m['name'], 'size': m.get('size', 0), 'caps': _caps[key],
                                  'quant': (m.get('details') or {}).get('quantization_level', '')})
        reason = '' if new['models'] else 'O PC responde, mas não há modelos instalados no Ollama.'
        names = [m['name'] for m in new['models']]
        if names and names != _remembered:
            D.remember(SSH_HOST, new['models'])
            _remembered = names
    except errors:
        reason = 'O PC está ligado, mas o Ollama não responde. Abre o Ollama no PC fixo.'
    # Sem nenhum aberto, o Maestro arranca-o: só falta se já se viu que não está instalado.
    new['images'] = not _use['no_comfy'] or _comfy_up('comfy')
    if game_mode():
        reason = 'Modo Jogo ligado: ' + ('o trabalho em curso acaba e não começa mais nenhum.' if GPU.locked()
                                         else 'a placa gráfica está reservada para jogos.')
    return dict(new, state='unavailable' if reason else 'available', reason=reason)


def status(force=False):
    """Estado em cache; a atualização corre em fundo para nunca prender a interface."""
    def refresh():
        try:
            result = _probe()
            with _STATUS_LOCK:
                _status.update(result)
        finally:
            _refreshing.clear()
    if force:
        refresh()
    elif time.time() - _status['checked_at'] > STATUS_TTL and not _refreshing.is_set():
        _refreshing.set()
        t = threading.Thread(target=refresh, daemon=True, name='local-status')
        t.start()
        if not _status['checked_at']:
            t.join(4)
    with _STATUS_LOCK:
        return dict(_status, busy=GPU.locked(), game_mode=game_mode(), auto=AUTO_FLAG.exists(),
                    can_wake=bool(D.load_wake()), waking=_waking.is_set())


# ---------------------------------------------------------------- catálogo
def wants(body):
    return body.get('engine') == 'local' or str(body.get('model_id') or '').startswith('local:')


def label(name):
    pretty = {'qwen3.5:9b': 'Qwen 3.5 9B', 'qwen3.5:4b': 'Qwen 3.5 4B (rápido)', 'qwen2.5-coder:7b': 'Qwen 2.5 Coder 7B'}
    base = re.sub(r'-ablit\w+', '', name.split('/')[-1].lower())
    nice = pretty.get(base) or ('Qwen 4 35B (lento)' if base.startswith('qwen4') else name)
    return nice + (' · abliterated' if 'ablit' in name.lower() and nice != name else '') + ' · Fixo'


def entries():
    s = status()
    out = []
    for m in s['models']:
        think = 'thinking' in m['caps']
        note = ', '.join(filter(None, ['lê imagens' if 'vision' in m['caps'] else 'só texto', m['quant'],
                                       f"{m['size'] / 1e9:.1f} GB"]))
        out.append(dict(id='local:' + m['name'], engine='local', model=m['name'], label=label(m['name']),
                        efforts=['direto', 'raciocínio'] if think else [], default_effort='direto' if think else None,
                        source='Ollama no PC fixo', available=s['state'] == 'available', automatic_available=False,
                        vision='vision' in m['caps'], read_only_enforced=True,
                        note=('Sem cloud. ' + note + '.') if s['state'] == 'available' else s['reason']))
    return out


def pick(model_id, has_images):
    """Modelo pedido, ou «Local automático». Nunca troca um modelo escolhido à mão."""
    s = status(force=True)
    if s['state'] == 'offline' and not game_mode() and D.load_wake().get('models'):
        s = dict(s, state='available', models=D.load_wake()['models'])  # suspenso: o pedido acorda-o
    if s['state'] != 'available':
        raise Unavailable(s['reason'])
    models = {m['name']: m for m in s['models']}
    if model_id:
        m = models.get(model_id.split(':', 1)[1])
        if not m:
            raise Unavailable('Esse modelo não está instalado no PC fixo.')
        if has_images and 'vision' not in m['caps']:
            raise ValueError(label(m['name']) + ' não lê imagens. Escolhe um Qwen 3.5.')
        return m
    fit = [m for m in s['models'] if not has_images or 'vision' in m['caps']]
    if not fit:
        raise Unavailable('Nenhum modelo instalado no PC fixo lê imagens.')
    return models[PREFERRED] if PREFERRED in models else fit[0]


# ---------------------------------------------------------------- conversa
def _b64(path):
    return base64.b64encode(pathlib.Path(path).read_bytes()).decode()


def build_messages(history, text, images, extra=''):
    """Mensagens mais recentes que cabem no contexto; só as imagens do pedido atual seguem."""
    kept, used = [], len(text) + len(extra)
    for m in reversed(history):
        content = str(m.get('text') or '')
        if m.get('role') not in ('user', 'assistant') or not content or m.get('local_error'):
            continue
        if used + len(content) > HISTORY_CHARS:
            break
        used += len(content)
        kept.append({'role': m['role'], 'content': content})
    current = {'role': 'user', 'content': text}
    if images:
        current['images'] = [_b64(p) for p in images]
    return [{'role': 'system', 'content': SYSTEM + ('\n\n' + extra if extra else '')}] + kept[::-1] + [current]


def stream_chat(model, messages, think, on_text, stopped):
    """Devolve (texto, métricas). Fechar a ligação faz o Ollama parar de gerar."""
    body = {'model': model['name'], 'messages': messages, 'stream': True, 'keep_alive': '5m',
            'options': {'num_ctx': NUM_CTX}}
    if 'thinking' in model['caps']:
        body['think'] = think
    conn, resp = _open('ollama', 'POST', '/api/chat', body, timeout=600)
    text, final = '', {}
    try:
        if resp.status >= 400:
            raise RuntimeError('Ollama: ' + resp.read()[:300].decode('utf-8', 'replace'))
        for line in resp:
            if stopped():
                return text, {'stopped': True}
            d = json.loads(line)
            if d.get('error'):
                raise RuntimeError('Ollama: ' + str(d['error']))
            piece = (d.get('message') or {}).get('content') or ''
            if piece:
                text += piece
            on_text(text, bool((d.get('message') or {}).get('thinking')))
            if d.get('done'):
                final = d
        if not final:
            raise RuntimeError('A ligação ao PC fixo caiu a meio da resposta.')
        return text, final
    finally:
        conn.close()


def guard(chat, local):
    """Uma conversa é local ou cloud desde a primeira mensagem: o histórico nunca muda de lado em silêncio."""
    if not chat or not chat.get('messages'):
        return
    if chat.get('local_only') and not local:
        raise ValueError('Esta conversa é local e não sai do PC e do NAS. Para usar a cloud, abre uma conversa nova.')
    if local and not chat.get('local_only'):
        raise ValueError('Esta conversa já usou modelos cloud. Para falar só com o PC fixo, abre uma conversa nova.')


# Tarefas que um modelo pequeno, sem ferramentas nem internet, faz bem só com o texto do pedido.
SIMPLE = re.compile(r'^\W*(por favor,?\s+)?(podes\s+|consegues\s+)?(traduz\w*|corrig\w+|rev[êe]r?\b|reescrev\w+|resum\w+|encurta\w*|'
                    r'simplifica\w*|parafraseia\w*|sugere\w*|(d[áa]-me|escrev\w+|cria\w*)\s+(\w+\s+)?(\d+\s+)?(ideias|t[íi]tulos?|nomes|legendas?|'
                    r'mensage[mn]s?|e-?mails?|slogans?|poemas?|frases?)|translate|rewrite|summari[sz]e|proofread|shorten)\b', re.I)
# Sinais de que o pedido precisa de ficheiros, código, internet, data ou do resto do sistema.
NEEDS_TOOLS = re.compile(r'https?://|www\.|(^|\s)[~/][\w.-]+/|\b(ficheiros?|pastas?|reposit[óo]rio|repo|branch|commit|deploy|c[óo]digo|bugs?|script|'
                         r'fun[çc][ãa]o|servidor|nas|docker|site|p[áa]gina|app|aplica[çc][ãa]o|maestro|grim[óo]rio|linebreak|projeto|base de dados|'
                         r'logs?|instala\w*|pesquisa\w*|procura\w*|internet|not[íi]cias?|hoje|ontem|amanh[ãa]|agenda|calend[áa]rio|pre[çc]os?|'
                         r'envia\w*|manda\w*|publica\w*|apaga\w*|anex\w+|imagem|imagens|foto\w*|files?|code|server|today|news|search|send)\b', re.I)


def auto_wants(W, body):
    """O Auto só fica no PC se estiver autorizado, o PC livre e a tarefa for simples. Na dúvida, segue o caminho normal."""
    text = str(body.get('text') or '').strip()
    if (not AUTO_FLAG.exists() or (body.get('engine') or 'auto') != 'auto' or body.get('model_id') or body.get('no_local') or
            body.get('steer') or body.get('docs') or body.get('images') or (body.get('project') or 'nas') != 'nas' or
            not 8 <= len(text) <= 4000 or not SIMPLE.search(text) or NEEDS_TOOLS.search(text)):
        return False
    s = status()
    if s['state'] != 'available' or s['busy'] or s['game_mode']:
        return False
    chat = W.load_chat(str(body.get('id') or '')) or {}
    if chat.get('local_only') or chat.get('assistant_id') or chat.get('local_memory') or chat.get('archived'):
        return False
    if any(m.get('role') == 'assistant' and not m.get('local_auto') for m in chat.get('messages') or []):
        return False  # conversa já com trabalho na cloud: o contexto está lá
    if any(j.get('chat_id') == chat.get('id') and j.get('status') == 'running' for j in list(W.ACTIVE_JOBS.values())):
        return False
    return not (chat and W.TURN_QUEUE.pending(chat['id']))


def send(W, body, auto=False):
    """Pedido direto: sem plano, agentes, shell, ferramentas nem fila de agentes. W é o módulo maestro_web.

    `auto`: foi o motor Auto a escolher o PC. A conversa não fica presa ao local, porque ninguém o pediu.
    """
    text = str(body.get('text') or '').strip()
    images = [p for p in (body.get('images') or []) if _allowed_image(W, p)]
    docs = []
    for d in body.get('docs') or []:
        path = os.path.realpath(str((d or {}).get('path') or ''))
        if os.path.commonpath([path, str(W.DOCS_DIR)]) == str(W.DOCS_DIR) and os.path.isfile(path):
            docs.append({'path': path, 'name': str(d.get('name') or os.path.basename(path))[:80],
                         'chars': os.path.getsize(path)})
    prompt = (text or 'Descreve a imagem anexada.') + ''.join(
        f"\n\n--- {d['name']}\n" + pathlib.Path(d['path']).read_text(encoding='utf-8', errors='replace') for d in docs)
    target = W.load_chat(str(body.get('id') or ''))
    bot = A.of_chat(target)
    extra, memories = A.extra_system(target)
    room = HISTORY_CHARS - len(extra)
    if len(prompt) > room:
        raise ValueError(f'Texto demasiado longo para o modelo local ({len(prompt)} caracteres; máximo {room}).')
    # O modelo do chatbot manda; sem ele, vale a escolha feita à mão.
    model = pick((bot or {}).get('model_id') or str(body.get('model_id') or ''), bool(images))
    asleep = status()['state'] == 'offline'
    think = body.get('effort') == 'raciocínio'
    turn = str(body.get('request_id') or uuid.uuid4().hex)

    with W.CHAT_STORAGE_LOCK:
        chat = W.load_chat(str(body.get('id') or '')) or W.create_chat(body.get('project') or 'nas', 'auto' if auto else 'local')
        if chat.get('archived'):
            raise ValueError('Recupera a conversa do arquivo antes de enviar pedidos.')
        if not auto:
            guard(chat, True)
        cid = chat['id']
        if any(m.get('turn_id') == turn for m in chat.get('messages') or []):
            return dict(W.chat_activity_snapshot(cid), ok=True, **{'async': True})  # reenvio do mesmo pedido
        history = list(chat.get('messages') or [])
        if not history:
            W.prepare_chat_title(chat, text, docs)
            if not auto and chat.get('title_source') == 'provisional':
                chat['title_source'] = 'local_only'  # o gerador de títulos (cloud) ignora esta origem
        if not auto:
            chat.update(engine='local', local_only=True)
        chat.setdefault('messages', []).append({'turn_id': turn, 'role': 'user', 'text': text, 'images': images, 'docs': docs,
                                                'ts': time.time(), 'admission': {'engine': 'Local · Fixo', 'model_id': model['name'], 'reason': 'ready'}})
        W.save_chat(chat)
    if auto:
        W.schedule_chat_title(cid)
    if body.get('steer'):
        W.stop_chat_job(cid, reason='Nova orientação recebida')

    name = label(model['name'])
    origin = 'auto' if auto else 'user_choice'
    job = {'chat_id': cid, 'task_id': turn, 'project': '', 'status': 'running', 't0': time.time(), 'agent_label': name,
           'maestro_label': '', 'engine_origin': origin, 'steps': [], 'partial_text': '', 'last_line': '',
           'current_step': 'A aguardar a placa gráfica…' if GPU.locked() else 'A carregar o modelo no PC fixo…',
           'last_output_ts': time.time(), 'out_bytes': 0, 'proc': None, 'todos': [], 'local': True,
           'plan': {'domain': 'Chatbot ' + bot['name'] if bot else 'Conversa local', 'dimension': 'Direto', 'multi_agent': False, 'agents': [name], 'read_only': True,
                    'exec_engine': 'local', 'exec_engine_name': name, 'engine_origin': origin, 'write_paths': [],
                    'reason': 'Tarefa simples: o Auto usou um modelo do PC fixo, como autorizaste.' if auto else '',
                    'model_id': 'local:' + model['name'], 'effort': 'raciocínio' if think else 'direto'}}
    with W.JOBS_LOCK:
        W.ACTIVE_JOBS[turn] = job

    def stopped():
        return job.get('status') == 'stopped'

    def on_text(partial, thinking):
        job.update(partial_text=partial, last_output_ts=time.time(), out_bytes=len(partial),
                   current_step='A raciocinar…' if thinking and not partial else 'A responder…')

    def work():
        failed, reply, metrics = False, '', {}
        try:
            if asleep:
                job['current_step'] = 'A acordar o PC fixo…'
                if not bring_online():
                    raise Unavailable('Não consegui acordar o PC fixo. Se estiver desligado, tem de ser ligado à mão.')
            with GPU:
                if stopped():
                    return
                if game_mode():
                    raise Unavailable('O Modo Jogo foi ligado antes de este pedido começar.')
                job['current_step'] = 'A carregar o modelo no PC fixo…'
                _used()
                threading.Thread(target=HELPER.open, daemon=True).start()  # não deixa o PC suspender a meio
                if _use['warm']:
                    free_images()
                reply, metrics = stream_chat(model, build_messages(history, prompt, images, extra), think, on_text, stopped)
                if metrics.get('done_reason') == 'length':
                    reply += '\n\n_(Resposta cortada: chegou ao limite de contexto do modelo local.)_'
        except Exception as exc:
            failed = True
            reply = (job['partial_text'] + '\n\n' if job['partial_text'] else '') + '⚠ Resposta incompleta: ' + str(exc)
        finally:
            _after_work()
            was_stopped = stopped()
            if was_stopped:
                reply = (reply or job['partial_text']) + '\n\n_(Interrompido.)_'
            tokens, dur = metrics.get('eval_count'), metrics.get('eval_duration')
            message = {'role': 'assistant', 'text': reply.strip(), 'agent_used': name, 'elapsed_s': round(time.time() - job['t0'], 1),
                       'plan': job['plan'], 'tools': [], 'ts': time.time(), 'turn_id': turn,
                       'local_metrics': {'tokens': tokens, 'tokens_s': round(tokens / dur * 1e9, 1) if tokens and dur else None, 'memories': len(memories)}}
            if failed:
                message['local_error'] = True
            if auto:
                message.update(local_auto=True, cloud_retry=failed and not was_stopped)
            try:
                with W.CHAT_STORAGE_LOCK:
                    latest = W.load_chat(cid)
                    if latest:  # a conversa pode ter sido apagada entretanto
                        msgs = latest.setdefault('messages', [])
                        at = next((i + 1 for i, m in enumerate(msgs) if m.get('turn_id') == turn), len(msgs))
                        msgs.insert(at, message)
                        W.save_chat(latest)
            finally:
                with W.JOBS_LOCK:
                    if not was_stopped:
                        job['status'] = 'failed' if failed else 'done'
                    job['finished_at'] = time.time()

    threading.Thread(target=work, daemon=True, name='local-chat').start()
    return dict(W.chat_activity_snapshot(cid), ok=True, **{'async': True})


def _after_work():
    _used()
    if game_mode() and GPU.acquire(blocking=False):  # foi ligado a meio: larga a placa já
        try:
            _rest()
        finally:
            GPU.release()


def _allowed_image(W, path):
    real = os.path.realpath(str(path or ''))
    roots = [os.path.realpath(str(W.PASTES_DIR)), os.path.realpath(str(W.F.GALLERY_DIR))]
    return (os.path.isfile(real) and re.search(r'\.(png|jpe?g|webp)$', real, re.I) is not None and
            any(os.path.commonpath([real, r]) == r for r in roots))


# ---------------------------------------------------------------- imagens (ComfyUI)
SIZES = {'1:1': (1024, 1024), '16:9': (1344, 768), '9:16': (768, 1344)}


def _node(kind, **inputs):
    return {'class_type': kind, 'inputs': inputs}


IMAGE_MODELS = {'sdxl': 'SDXL Base 1.0', 'zimage': 'Z-Image-Turbo INT8'}


def workflow(prompt, aspect, seed, model='sdxl'):
    """Os dois workflows aprovados, só com nós de origem do ComfyUI."""
    w, h = SIZES.get(aspect, SIZES['1:1'])
    if model == 'zimage':
        return {
            '1': _node('UNETLoader', unet_name='z_image_turbo_int8_convrot.safetensors', weight_dtype='default'),
            '8': _node('CLIPLoader', clip_name='qwen_3_4b_fp8_mixed.safetensors', type='lumina2', device='default'),
            '9': _node('VAELoader', vae_name='ae.safetensors'),
            '10': _node('ModelSamplingAuraFlow', model=['1', 0], shift=3.0),
            '2': _node('CLIPTextEncode', text=prompt, clip=['8', 0]),
            '3': _node('ConditioningZeroOut', conditioning=['2', 0]),
            '4': _node('EmptySD3LatentImage', width=w, height=h, batch_size=1),
            '5': _node('KSampler', model=['10', 0], positive=['2', 0], negative=['3', 0], latent_image=['4', 0], seed=seed,
                       steps=8, cfg=1.0, sampler_name='res_multistep', scheduler='simple', denoise=1.0),
            '6': _node('VAEDecode', samples=['5', 0], vae=['9', 0]),
            '7': _node('PreviewImage', images=['6', 0]),
        }
    return {
        '1': _node('CheckpointLoaderSimple', ckpt_name='sd_xl_base_1.0.safetensors'),
        '2': _node('CLIPTextEncode', text=prompt, clip=['1', 1]),
        '3': _node('CLIPTextEncode', text='text, watermark, logo, blurry, deformed', clip=['1', 1]),
        '4': _node('EmptyLatentImage', width=w, height=h, batch_size=1),
        '5': _node('KSampler', model=['1', 0], positive=['2', 0], negative=['3', 0], latent_image=['4', 0], seed=seed,
                   steps=30, cfg=7.0, sampler_name='dpmpp_2m', scheduler='karras', denoise=1.0),
        '6': _node('VAEDecode', samples=['5', 0], vae=['1', 2]),
        '7': _node('PreviewImage', images=['6', 0]),
    }


IMAGE_JOBS = {}


def start_image(run):
    """Gera em fundo: arrancar o PC e o ComfyUI pode passar dos limites de tempo de um pedido HTTP."""
    jid = uuid.uuid4().hex
    job = IMAGE_JOBS[jid] = {'state': 'running', 'step': 'A preparar o PC fixo…', 'ts': time.time()}
    for old in sorted(IMAGE_JOBS, key=lambda k: IMAGE_JOBS[k]['ts'])[:-20]:
        IMAGE_JOBS.pop(old, None)

    def work():
        try:
            job.update(state='done', result=run(lambda text: job.update(step=text)))
        except Exception as exc:
            job.update(state='failed', error=str(exc))

    threading.Thread(target=work, daemon=True, name='local-image').start()
    return {'job': jid}


def generate_image(prompt, aspect='1:1', model='sdxl', limit=420, step=lambda text: None):
    """Devolve (bytes PNG, seed). Erro explícito se o PC não puder; nunca usa outro serviço."""
    if model not in IMAGE_MODELS:
        raise ValueError('Modelo de imagem desconhecido.')
    s = status(force=True)
    if game_mode():
        raise Unavailable(s['reason'] if s['state'] != 'offline' else 'Modo Jogo ligado.')
    if s['state'] == 'offline':
        step('A acordar o PC fixo…')
        if not bring_online():
            raise Unavailable('Sem ligação ao PC fixo, e não consegui acordá-lo. Se estiver desligado, tem de ser ligado à mão.')
        s = status()
    if not s['images']:
        raise Unavailable('O ComfyUI não está aberto no PC fixo. Abre o «Comfy Desktop» e tenta de novo.')
    if not GPU.acquire(timeout=20):
        raise Unavailable('A placa gráfica está ocupada com outro pedido. Tenta daqui a pouco.')
    try:
        _used()
        HELPER.open()  # não deixa o PC suspender a meio
        service = comfy_service(step)
        free_text()
        step('A gerar a imagem…' if _use['warm'] else 'A carregar o modelo de imagem…')
        seed = random.randrange(2 ** 32)
        pid = _json(service, 'POST', '/prompt', {'prompt': workflow(prompt, aspect, seed, model)}, 30)['prompt_id']
        end = time.time() + limit
        while time.time() < end:
            h = _json(service, 'GET', '/history/' + pid).get(pid)
            kind = ((h or {}).get('status') or {}).get('status_str')
            if kind == 'error':
                raise RuntimeError('O ComfyUI não conseguiu gerar a imagem.')
            if kind == 'success':
                img = h['outputs']['7']['images'][0]
                query = urllib.parse.urlencode({k: img[k] for k in ('filename', 'subfolder', 'type')})
                conn, resp = _open(service, 'GET', '/view?' + query, timeout=60)
                try:
                    data = resp.read()
                finally:
                    conn.close()
                if resp.status != 200 or not data.startswith(b'\x89PNG'):
                    raise RuntimeError('O ComfyUI não devolveu uma imagem válida.')
                _use['warm'] = service  # fica carregado até KEEP, ao Modo Jogo ou a um pedido de texto
                return data, seed
            time.sleep(1)
        _json(service, 'POST', '/interrupt', {})
        raise RuntimeError('A imagem demorou demasiado e foi cancelada.')
    finally:
        GPU.release()
        _after_work()
