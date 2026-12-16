"""Chatbots (pré-texto, exemplos e modelo) e memória das conversas locais.

Só o motor local lê este ficheiro: nada daqui segue para um fornecedor cloud.
"""
import json
import os
import pathlib
import threading
import time
import uuid

PATH = pathlib.Path.home() / '.local' / 'state' / 'maestro' / 'local-assistants.json'
LIMITS = {'name': 40, 'system': 4000, 'examples': 3000}
MEMORY_TEXT = 500
MEMORY_CHARS = 2000   # total de memórias enviado em cada pedido
LOCK = threading.RLock()


def load():
    try:
        data = json.loads(PATH.read_text(encoding='utf-8'))
    except FileNotFoundError:
        data = {}
    return {'assistants': data.get('assistants') or [], 'memories': data.get('memories') or []}


def _save(data):
    PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = PATH.with_name(PATH.name + '.tmp')
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, PATH)
    return data


def _put(items, item):
    """Cria, ou altera um existente; um id desconhecido é erro e não um item novo."""
    if not item['id']:
        item['id'] = uuid.uuid4().hex[:12]
        items.append(item)
        return
    for i, old in enumerate(items):
        if old['id'] == item['id']:
            items[i] = item
            return
    raise ValueError('Já não existe. Atualiza a página.')


def save_assistant(body):
    item = {k: str(body.get(k) or '').strip() for k in LIMITS}
    for key, limit in LIMITS.items():
        if len(item[key]) > limit:
            raise ValueError(f'Texto demasiado longo em «{key}» ({len(item[key])} caracteres; máximo {limit}).')
    if not item['name'] or not item['system']:
        raise ValueError('Dá um nome ao chatbot e escreve as instruções.')
    model = str(body.get('model_id') or '')
    if model and not model.startswith('local:'):
        raise ValueError('Um chatbot local só pode usar modelos do PC fixo.')
    item.update(id=str(body.get('id') or ''), model_id=model, memory=bool(body.get('memory')))
    with LOCK:
        data = load()
        _put(data['assistants'], item)
        return _save(data)


def save_memory(body):
    text = ' '.join(str(body.get('text') or '').split())
    if not text or len(text) > MEMORY_TEXT:
        raise ValueError(f'Escreve uma memória até {MEMORY_TEXT} caracteres.')
    with LOCK:
        data = load()
        _put(data['memories'], {'id': str(body.get('id') or ''), 'text': text, 'on': body.get('on') is not False,
                                'ts': time.time()})
        return _save(data)


def delete(kind, item_id):
    if kind not in ('assistants', 'memories'):
        raise ValueError('Tipo desconhecido.')
    with LOCK:
        data = load()
        data[kind] = [x for x in data[kind] if x['id'] != item_id]
        return _save(data)


def of_chat(chat):
    wanted = (chat or {}).get('assistant_id')
    return next((a for a in load()['assistants'] if a['id'] == wanted), None) if wanted else None


def extra_system(chat):
    """Pré-texto e memórias a juntar às instruções base, e as memórias que seguiram mesmo."""
    parts, used = [], []
    bot = of_chat(chat)
    if bot:
        parts.append(f"És o chatbot «{bot['name']}». Instruções do utilizador:\n{bot['system']}")
        if bot['examples']:
            parts.append('Exemplos do tom e do formato pretendidos (imita o estilo, não copies o conteúdo):\n' + bot['examples'])
    if (chat or {}).get('local_memory'):
        size = 0
        for m in sorted((m for m in load()['memories'] if m['on']), key=lambda m: -m['ts']):
            if size + len(m['text']) > MEMORY_CHARS:
                continue
            size += len(m['text'])
            used.append(m['text'])
        if used:
            parts.append('Memória: factos que o utilizador guardou. Usa-os só quando forem úteis.\n- ' + '\n- '.join(used))
    return '\n\n'.join(parts), used


def configure_chat(W, body):
    """Chatbot e memória desta conversa. Só em conversas locais ou ainda vazias."""
    with W.CHAT_STORAGE_LOCK:
        chat = W.load_chat(str(body.get('id') or ''))
        if not chat:
            raise ValueError('Conversa não encontrada.')
        if chat.get('messages') and not chat.get('local_only'):
            raise ValueError('Esta conversa já usou modelos cloud. Abre uma conversa nova para usar chatbots locais.')
        if 'assistant_id' in body:
            chat['assistant_id'] = str(body['assistant_id'] or '')
            bot = of_chat(chat)
            if chat['assistant_id'] and not bot:
                raise ValueError('Esse chatbot já não existe.')
            if bot:
                chat['local_memory'] = bot['memory']
        if 'memory' in body:
            chat['local_memory'] = bool(body['memory'])
        chat['engine'] = 'local'
        W.save_chat(chat)
        return chat
