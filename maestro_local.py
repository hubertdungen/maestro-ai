"""Local · Fixo: conversa, visão e imagens no PC com GPU, sem fornecedores cloud.

O Ollama e o ComfyUI escutam apenas em 127.0.0.1 no PC. O NAS chega lá por um túnel SSH
(chave já existente, alias `desktop`) que termina em sockets Unix 0600 deste utilizador:
não há portas novas, nem no PC nem no NAS. Nada aqui recorre à cloud quando o PC falha.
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

HOME = pathlib.Path.home()
SSH_HOST = os.environ.get('MAESTRO_LOCAL_SSH', 'desktop')
GAME_FLAG = HOME / '.local' / 'state' / 'maestro' / 'local-game-mode'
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
    return {'ollama': str(_dir / 'ollama.sock'), 'comfy': str(_dir / 'comfy.sock')}


def close():
    global _tunnel, _dir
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
             '-L', socks['ollama'] + ':127.0.0.1:11434', '-L', socks['comfy'] + ':127.0.0.1:8188', SSH_HOST],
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
                free_gpu()
            finally:
                GPU.release()
    else:
        GAME_FLAG.unlink(missing_ok=True)
    return status(force=True)


def free_gpu():
    """Descarrega modelos dos dois serviços; falhar aqui nunca é fatal."""
    try:
        for m in _json('ollama', 'GET', '/api/ps').get('models', []):
            _json('ollama', 'POST', '/api/generate', {'model': m['name'], 'keep_alive': 0}, 20)
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        pass
    try:
        _json('comfy', 'POST', '/free', {'unload_models': True, 'free_memory': True}, 20)
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        pass


def _probe():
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
    except errors:
        reason = 'O PC está ligado, mas o Ollama não responde. Abre o Ollama no PC fixo.'
    try:
        _json('comfy', 'GET', '/system_stats', timeout=4)
        new['images'] = True
    except errors:
        pass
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
        return dict(_status, busy=GPU.locked(), game_mode=game_mode())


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


def send(W, body):
    """Pedido direto: sem plano, agentes, shell, ferramentas nem fila de agentes. W é o módulo maestro_web."""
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
    think = body.get('effort') == 'raciocínio'
    turn = str(body.get('request_id') or uuid.uuid4().hex)

    with W.CHAT_STORAGE_LOCK:
        chat = W.load_chat(str(body.get('id') or '')) or W.create_chat(body.get('project') or 'nas', 'local')
        if chat.get('archived'):
            raise ValueError('Recupera a conversa do arquivo antes de enviar pedidos.')
        guard(chat, True)
        cid = chat['id']
        if any(m.get('turn_id') == turn for m in chat.get('messages') or []):
            return dict(W.chat_activity_snapshot(cid), ok=True, **{'async': True})  # reenvio do mesmo pedido
        history = list(chat.get('messages') or [])
        if not history:
            W.prepare_chat_title(chat, text, docs)
            if chat.get('title_source') == 'provisional':
                chat['title_source'] = 'local_only'  # o gerador de títulos (cloud) ignora esta origem
        chat.update(engine='local', local_only=True)
        chat.setdefault('messages', []).append({'turn_id': turn, 'role': 'user', 'text': text, 'images': images, 'docs': docs,
                                                'ts': time.time(), 'admission': {'engine': 'Local · Fixo', 'model_id': model['name'], 'reason': 'ready'}})
        W.save_chat(chat)
    if body.get('steer'):
        W.stop_chat_job(cid, reason='Nova orientação recebida')

    name = label(model['name'])
    job = {'chat_id': cid, 'task_id': turn, 'project': '', 'status': 'running', 't0': time.time(), 'agent_label': name,
           'maestro_label': '', 'engine_origin': 'user_choice', 'steps': [], 'partial_text': '', 'last_line': '',
           'current_step': 'A aguardar a placa gráfica…' if GPU.locked() else 'A carregar o modelo no PC fixo…',
           'last_output_ts': time.time(), 'out_bytes': 0, 'proc': None, 'todos': [], 'local': True,
           'plan': {'domain': 'Chatbot ' + bot['name'] if bot else 'Conversa local', 'dimension': 'Direto', 'multi_agent': False, 'agents': [name], 'read_only': True,
                    'exec_engine': 'local', 'exec_engine_name': name, 'engine_origin': 'user_choice', 'write_paths': [],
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
            with GPU:
                if stopped():
                    return
                if game_mode():
                    raise Unavailable('O Modo Jogo foi ligado antes de este pedido começar.')
                job['current_step'] = 'A carregar o modelo no PC fixo…'
                reply, metrics = stream_chat(model, build_messages(history, prompt, images, extra), think, on_text, stopped)
                if metrics.get('done_reason') == 'length':
                    reply += '\n\n_(Resposta cortada: chegou ao limite de contexto do modelo local.)_'
        except Exception as exc:
            failed = True
            reply = (job['partial_text'] + '\n\n' if job['partial_text'] else '') + '⚠ Resposta incompleta: ' + str(exc)
        finally:
            was_stopped = stopped()
            if was_stopped:
                reply = (reply or job['partial_text']) + '\n\n_(Interrompido.)_'
            tokens, dur = metrics.get('eval_count'), metrics.get('eval_duration')
            message = {'role': 'assistant', 'text': reply.strip(), 'agent_used': name, 'elapsed_s': round(time.time() - job['t0'], 1),
                       'plan': job['plan'], 'tools': [], 'ts': time.time(), 'turn_id': turn,
                       'local_metrics': {'tokens': tokens, 'tokens_s': round(tokens / dur * 1e9, 1) if tokens and dur else None, 'memories': len(memories)}}
            if failed:
                message['local_error'] = True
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


def generate_image(prompt, aspect='1:1', model='sdxl', limit=420):
    """Devolve (bytes PNG, seed). Erro explícito se o PC não puder; nunca usa outro serviço."""
    if model not in IMAGE_MODELS:
        raise ValueError('Modelo de imagem desconhecido.')
    s = status(force=True)
    if s['state'] == 'offline' or game_mode():
        raise Unavailable(s['reason'])
    if not s['images']:
        raise Unavailable('O ComfyUI não está aberto no PC fixo. Abre o «Comfy Desktop» e tenta de novo.')
    if not GPU.acquire(timeout=20):
        raise Unavailable('A placa gráfica está ocupada com outro pedido. Tenta daqui a pouco.')
    try:
        free_gpu()
        seed = random.randrange(2 ** 32)
        pid = _json('comfy', 'POST', '/prompt', {'prompt': workflow(prompt, aspect, seed, model)}, 30)['prompt_id']
        end = time.time() + limit
        while time.time() < end:
            h = _json('comfy', 'GET', '/history/' + pid).get(pid)
            kind = ((h or {}).get('status') or {}).get('status_str')
            if kind == 'error':
                raise RuntimeError('O ComfyUI não conseguiu gerar a imagem.')
            if kind == 'success':
                img = h['outputs']['7']['images'][0]
                query = urllib.parse.urlencode({k: img[k] for k in ('filename', 'subfolder', 'type')})
                conn, resp = _open('comfy', 'GET', '/view?' + query, timeout=60)
                try:
                    data = resp.read()
                finally:
                    conn.close()
                if resp.status != 200 or not data.startswith(b'\x89PNG'):
                    raise RuntimeError('O ComfyUI não devolveu uma imagem válida.')
                return data, seed
            time.sleep(1)
        _json('comfy', 'POST', '/interrupt', {})
        raise RuntimeError('A imagem demorou demasiado e foi cancelada.')
    finally:
        free_gpu()
        GPU.release()
