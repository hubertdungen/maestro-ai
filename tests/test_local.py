"""Local · Fixo: estado temporário e Ollama/ComfyUI falsos. Nunca toca no PC real nem na 8109."""
import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import maestro_local as L  # noqa: E402

VISION = {'name': 'qwen3.5:9b', 'size': 6.6e9, 'caps': ['completion', 'vision', 'thinking'], 'quant': 'Q4_K_M'}
CODER = {'name': 'qwen2.5-coder:7b', 'size': 4.7e9, 'caps': ['completion'], 'quant': 'Q4_K_M'}


def ready(**kw):
    return dict({'state': 'available', 'reason': '', 'models': [CODER, VISION], 'images': True, 'last_contact': 1,
                 'checked_at': 1, 'busy': False, 'game_mode': False}, **kw)


class FakeWeb(types.SimpleNamespace):
    """Só o que maestro_local usa do maestro_web, com conversas em memória."""

    def __init__(self, tmp):
        super().__init__(CHAT_STORAGE_LOCK=threading.RLock(), JOBS_LOCK=threading.RLock(), ACTIVE_JOBS={}, chats={},
                         schedule_chat_title=lambda cid: None, TURN_QUEUE=types.SimpleNamespace(pending=lambda cid: []),
                         PASTES_DIR=tmp / 'pastes', DOCS_DIR=tmp / 'docs', F=types.SimpleNamespace(GALLERY_DIR=tmp / 'gal'))
        for d in (self.PASTES_DIR, self.DOCS_DIR, self.F.GALLERY_DIR):
            d.mkdir()

    def load_chat(self, cid):
        return self.chats.get(cid)

    def create_chat(self, project, engine):
        return self.save_chat({'id': 'novo', 'title': 'Nova conversa', 'messages': []})

    def save_chat(self, chat):
        self.chats[chat['id']] = chat
        return chat

    def prepare_chat_title(self, chat, text, docs):
        chat.update(title=text[:20], title_source='provisional')

    def chat_activity_snapshot(self, cid):
        return {'chat': self.chats[cid]}

    def stop_chat_job(self, cid, reason=''):
        for j in self.ACTIVE_JOBS.values():
            j['status'] = 'stopped'


class FakeHelper:
    """Auxiliar do PC falso: nenhum teste abre ligações."""

    def __init__(self):
        self.calls, self.up = [], True

    def alive(self):
        return False

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return lambda *a: self.calls.append(name) or self.up


def isolate(test, root):
    test.helper = FakeHelper()
    for p in (mock.patch.object(L, 'HELPER', test.helper), mock.patch.object(L.D, 'WAKE_FILE', root / 'wake.json'),
              mock.patch.object(L, 'AUTO_FLAG', root / 'auto'), mock.patch.object(L, 'free_gpu', lambda: None),
              mock.patch.dict(L._use, {'at': 0, 'reaper': True, 'warm': None, 'no_comfy': False})):
        p.start()
        test.addCleanup(p.stop)


class LocalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.W = FakeWeb(root)
        isolate(self, root)
        for p in (mock.patch.object(L, 'GAME_FLAG', root / 'jogo'), mock.patch.object(L, 'status', lambda force=False: ready())):
            p.start()
            self.addCleanup(p.stop)

    def wait(self):
        end = time.time() + 5
        while any(j['status'] == 'running' or not j.get('finished_at') for j in self.W.ACTIVE_JOBS.values()) and time.time() < end:
            time.sleep(0.01)

    def send(self, stream=None, **body):
        stream = stream or (lambda model, msgs, think, on_text, stopped: ('resposta', {'eval_count': 10, 'eval_duration': 1e9}))
        with mock.patch.object(L, 'stream_chat', stream):
            out = L.send(self.W, dict({'id': 'novo', 'engine': 'local', 'text': 'olá'}, **body))
            self.wait()
        return out

    def test_resposta_direta_marca_conversa_local_e_evita_titulo_cloud(self):
        self.send()
        chat = self.W.chats['novo']
        self.assertTrue(chat['local_only'])
        self.assertNotIn(chat['title_source'], ('provisional', 'generated', 'local'))
        self.assertEqual([m['role'] for m in chat['messages']], ['user', 'assistant'])
        self.assertEqual(chat['messages'][1]['agent_used'], 'Qwen 3.5 9B · Fixo')
        self.assertEqual(chat['messages'][1]['local_metrics']['tokens_s'], 10.0)

    def test_conversa_nunca_muda_de_lado(self):
        msgs = [{'role': 'user', 'text': 'x'}]
        with self.assertRaisesRegex(ValueError, 'local'):
            L.guard({'local_only': True, 'messages': msgs}, False)
        with self.assertRaisesRegex(ValueError, 'cloud'):
            L.guard({'messages': msgs}, True)
        L.guard({'local_only': True, 'messages': msgs}, True)
        L.guard({'messages': []}, True)

    def test_reenvio_do_mesmo_pedido_nao_duplica(self):
        self.send(request_id='r1')
        self.send(request_id='r1')
        self.assertEqual(len(self.W.chats['novo']['messages']), 2)

    def test_pc_indisponivel_recusa_sem_guardar(self):
        for state in ('offline', 'unavailable'):
            with mock.patch.object(L, 'status', lambda force=False: ready(state=state, reason='motivo')):
                with self.assertRaisesRegex(L.Unavailable, 'motivo'):
                    L.send(self.W, {'id': 'novo', 'engine': 'local', 'text': 'olá'})
        self.assertEqual(self.W.chats, {})

    def test_escolha_de_modelo(self):
        self.assertEqual(L.pick('', False)['name'], 'qwen3.5:9b')
        self.assertEqual(L.pick('local:qwen2.5-coder:7b', False)['name'], 'qwen2.5-coder:7b')
        with self.assertRaisesRegex(ValueError, 'não lê imagens'):
            L.pick('local:qwen2.5-coder:7b', True)
        with self.assertRaises(L.Unavailable):
            L.pick('local:nao-existe', False)

    def test_falha_a_meio_guarda_parcial_e_nao_finge_sucesso(self):
        def broken(model, msgs, think, on_text, stopped):
            on_text('metade', False)
            raise RuntimeError('caiu')
        self.send(broken)
        reply = self.W.chats['novo']['messages'][1]
        self.assertTrue(reply['local_error'])
        self.assertIn('metade', reply['text'])
        self.assertIn('caiu', reply['text'])
        self.assertEqual(next(iter(self.W.ACTIVE_JOBS.values()))['status'], 'failed')

    def test_uma_tarefa_gpu_de_cada_vez(self):
        active, peak = [0], [0]

        def slow(model, msgs, think, on_text, stopped):
            active[0] += 1
            peak[0] = max(peak[0], active[0])
            time.sleep(0.05)
            active[0] -= 1
            return 'ok', {}
        with mock.patch.object(L, 'stream_chat', slow):
            for i in range(4):
                self.W.save_chat({'id': f'c{i}', 'messages': []})
                L.send(self.W, {'id': f'c{i}', 'engine': 'local', 'text': 'olá'})
            self.wait()
        self.assertEqual(peak[0], 1)
        self.assertFalse(L.GPU.locked())

    def test_ficheiros_fora_das_pastas_autorizadas_sao_ignorados(self):
        secret = pathlib.Path(self.tmp.name) / 'segredo.png'
        secret.write_bytes(b'x')
        good = self.W.PASTES_DIR / 'ok.png'
        good.write_bytes(b'x')
        self.assertFalse(L._allowed_image(self.W, str(secret)))
        self.assertFalse(L._allowed_image(self.W, str(self.W.PASTES_DIR / '..' / 'segredo.png')))
        self.assertTrue(L._allowed_image(self.W, str(good)))
        seen = []
        doc = pathlib.Path(self.tmp.name) / 'privado.txt'
        doc.write_text('CHAVE')
        self.send(lambda model, msgs, *a: (seen.append(msgs) or 'ok', {}), docs=[{'path': str(doc)}])
        self.assertNotIn('CHAVE', str(seen))

    def test_historico_cabe_no_contexto_e_ignora_erros(self):
        hist = [{'role': 'user', 'text': 'a' * 9000}, {'role': 'assistant', 'text': 'b' * 9000},
                {'role': 'assistant', 'text': 'erro', 'local_error': True}]
        msgs = L.build_messages(hist, 'agora', [])
        self.assertEqual([m['role'] for m in msgs], ['system', 'assistant', 'user'])
        self.assertEqual(msgs[-1]['content'], 'agora')

    def test_texto_grande_demais_e_recusado(self):
        with self.assertRaisesRegex(ValueError, 'demasiado longo'):
            L.send(self.W, {'id': 'novo', 'engine': 'local', 'text': 'x' * (L.HISTORY_CHARS + 1)})

    def test_imagem_sem_comfyui_da_erro_e_nao_usa_outro_servico(self):
        with mock.patch.object(L, 'status', lambda force=False: ready(images=False)):
            with self.assertRaisesRegex(L.Unavailable, 'ComfyUI'):
                L.generate_image('um carro')
        L.GAME_FLAG.touch()
        with mock.patch.object(L, 'status', lambda force=False: ready(reason='Modo Jogo')):
            with self.assertRaisesRegex(L.Unavailable, 'Modo Jogo'):
                L.generate_image('um carro')

    def test_modelos_locais_nunca_sao_automaticos(self):
        self.assertTrue(all(not e['automatic_available'] for e in L.entries()))
        self.assertNotIn('maestro_local', (pathlib.Path(L.__file__).parent / 'maestro_models.py').read_text())

    def wake_file(self, models=(VISION,)):
        L.D.WAKE_FILE.write_text(json.dumps({'ip': '192.0.2.7', 'mac': '02:00:00:00:00:01', 'models': list(models)}))

    def test_auto_so_fica_no_pc_com_autorizacao_e_tarefa_simples(self):
        ask = lambda text, **kw: L.auto_wants(self.W, dict({'id': '', 'engine': 'auto', 'text': text}, **kw))
        self.assertFalse(ask('Traduz para inglês: bom dia a todos'))  # desligado por omissão
        L.AUTO_FLAG.touch()
        for text in ('Traduz para inglês: bom dia a todos', 'Corrige este texto: nós vamos ao cinema', 'Sugere 5 nomes para um gato',
                     'Por favor, resume isto: era uma vez um rei', 'Escreve uma mensagem a agradecer o convite'):
            self.assertTrue(ask(text), text)
        for text in ('Corrige o bug do login', 'Traduz o ficheiro notas.txt', 'Resume as notícias de hoje', 'Corrige /home/x/a.py',
                     'Porque é que o servidor está lento?', 'Escreve uma mensagem e envia à Ana', 'Resume https://exemplo.pt', 'ok'):
            self.assertFalse(ask(text), text)
        text = 'Traduz para inglês: bom dia a todos'
        for kw in ({'no_local': True}, {'engine': 'codex'}, {'model_id': 'x'}, {'docs': [1]}, {'images': ['a']}, {'project': 'blog'}, {'steer': True}):
            self.assertFalse(ask(text, **kw), kw)
        for kw in ({'state': 'offline'}, {'state': 'unavailable'}, {'busy': True}, {'game_mode': True}):
            with mock.patch.object(L, 'status', lambda force=False: ready(**kw)):
                self.assertFalse(ask(text), kw)
        self.W.chats['c'] = {'id': 'c', 'messages': [{'role': 'assistant', 'text': 'cloud'}]}
        self.assertFalse(ask(text, id='c'))
        self.W.chats['c'] = {'id': 'c', 'messages': [], 'local_memory': True}
        self.assertFalse(ask(text, id='c'))

    def auto(self, stream):
        with mock.patch.object(L, 'stream_chat', stream):
            L.send(self.W, {'id': 'novo', 'engine': 'auto', 'text': 'Traduz: olá'}, auto=True)
            self.wait()
        return self.W.chats['novo']

    def test_auto_nao_prende_a_conversa_ao_local(self):
        chat = self.auto(lambda *a: ('hello', {}))
        self.assertFalse(chat.get('local_only'))
        self.assertTrue(chat['messages'][1]['local_auto'])
        self.assertFalse(chat['messages'][1]['cloud_retry'])
        L.guard(chat, False)

    def test_auto_que_falha_a_meio_para_e_oferece_a_cloud(self):
        def falha(model, msgs, think, on_text, stopped):
            on_text('metade', False)
            raise RuntimeError('caiu')
        with mock.patch.object(L.D, 'send_wake', side_effect=AssertionError):
            msg = self.auto(falha)['messages'][1]
        self.assertTrue(msg['cloud_retry'])
        self.assertTrue(msg['local_error'])
        self.assertIn('metade', msg['text'])

    def test_pc_suspenso_aceita_o_pedido_e_acorda(self):
        self.wake_file()
        woke = []
        with mock.patch.object(L, 'status', lambda force=False: ready(state='offline', models=[], reason='x')), \
                mock.patch.object(L, 'bring_online', lambda: woke.append(1) or True):
            self.send()
        self.assertEqual(woke, [1])
        self.assertEqual(self.W.chats['novo']['messages'][1]['text'], 'resposta')
        with mock.patch.object(L, 'status', lambda force=False: ready(state='offline', models=[], reason='x')), \
                mock.patch.object(L, 'bring_online', lambda: False):
            self.send(request_id='r2')
        self.assertIn('ligado à mão', self.W.chats['novo']['messages'][-1]['text'])

    def test_modo_jogo_nunca_acorda_o_pc(self):
        self.wake_file()
        L.GAME_FLAG.touch()
        with mock.patch.object(L, 'status', lambda force=False: ready(state='offline', models=[], reason='x')), \
                mock.patch.object(L, 'bring_online', side_effect=AssertionError):
            with self.assertRaises(L.Unavailable):
                L.pick('', False)
            with self.assertRaisesRegex(L.Unavailable, 'Modo Jogo'):
                L.generate_image('um carro')

    def test_pacote_para_acordar(self):
        self.assertFalse(L.D.send_wake())
        p = L.D.magic_packet('02:00:00:00:00:01')
        self.assertEqual((len(p), p[:6], p[6:12]), (102, b'\xff' * 6, b'\x02\x00\x00\x00\x00\x01'))

    def test_comfyui_aberto_e_aproveitado_senao_arranca(self):
        with mock.patch.object(L, '_comfy_up', lambda s: s == 'comfy'):
            self.assertEqual(L.comfy_service(), 'comfy')
        self.assertEqual(self.helper.calls, [])
        with mock.patch.object(L, '_comfy_up', lambda s: s == 'headless' and 'start_comfy' in self.helper.calls):
            self.assertEqual(L.comfy_service(), 'headless')
        self.helper.calls, self.helper.up = [], False
        with mock.patch.object(L, '_comfy_up', lambda s: False), self.assertRaisesRegex(L.Unavailable, 'Comfy Desktop'):
            L.comfy_service()

    def fake_comfy(self, log):
        def call(service, method, route, body=None, timeout=10):
            log.append(route.split('/')[1])
            if route == '/prompt':
                return {'prompt_id': 'p'}
            return {'p': {'status': {'status_str': 'success'}, 'outputs': {'7': {'images': [{'filename': 'a', 'subfolder': '', 'type': 'temp'}]}}}}
        resp = types.SimpleNamespace(read=lambda: b'\x89PNG', status=200)
        return (mock.patch.object(L, '_json', call), mock.patch.object(L, 'comfy_service', lambda step=None: 'headless'),
                mock.patch.object(L, '_open', lambda *a, **k: (types.SimpleNamespace(close=lambda: None), resp)),
                mock.patch.object(L, 'free_text', lambda: log.append('free_text')), mock.patch.object(L, 'free_images', lambda: log.append('free_images')))

    def test_imagem_fica_carregada_ate_o_texto_precisar_da_placa(self):
        log = []
        patches = self.fake_comfy(log)
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        L.generate_image('um carro')
        self.assertEqual(L._use['warm'], 'headless')
        self.assertNotIn('free_images', log)
        self.assertFalse(L.GPU.locked())
        self.send()
        self.assertIn('free_images', log)

    def test_liberta_ao_fim_do_prazo_ou_com_o_modo_jogo(self):
        rested = []
        with mock.patch.object(L, '_rest', lambda: rested.append(1)), mock.patch.object(L, 'KEEP', 0.05):
            L._use['reaper'] = False
            L._used()
            time.sleep(0.4)
            self.assertEqual(rested, [1])
            self.assertFalse(L._use['reaper'])
            L.set_game_mode(True)
            self.assertEqual(rested, [1, 1])
            L._use['reaper'] = True
            L._after_work()
            self.assertEqual(rested, [1, 1, 1])

    def test_imagem_em_fundo_devolve_resultado_ou_erro(self):
        def end(jid):
            limit = time.time() + 3
            while L.IMAGE_JOBS[jid]['state'] == 'running' and time.time() < limit:
                time.sleep(0.01)
            return L.IMAGE_JOBS[jid]
        self.assertEqual(end(L.start_image(lambda step: step('x') or {'name': 'a.png'})['job'])['result'], {'name': 'a.png'})
        self.assertIn('divis', end(L.start_image(lambda step: 1 / 0)['job'])['error'])

    def test_comandos_do_auxiliar_sao_fixos(self):
        src = pathlib.Path(L.D.__file__).read_text()
        self.assertEqual(sorted(set(__import__('re').findall(r"_say\('(\w+)'", src))), ['comfy', 'parar'])
        compile(L.D.SCRIPT, 'auxiliar', 'exec')
        self.assertIn("'--listen', '127.0.0.1'", L.D.SCRIPT)

    def test_tunel_sem_ssh_da_sem_ligacao(self):
        with mock.patch.object(L, 'SSH_HOST', 'anfitriao-que-nao-existe.invalid'), \
                mock.patch.dict(os.environ, {'XDG_RUNTIME_DIR': self.tmp.name}):
            L.close()
            self.addCleanup(L.close)
            self.assertEqual(L._probe()['state'], 'offline')


if __name__ == '__main__':
    unittest.main()
