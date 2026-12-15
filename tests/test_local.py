"""Local · Fixo: estado temporário e Ollama/ComfyUI falsos. Nunca toca no PC real nem na 8109."""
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


class LocalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.W = FakeWeb(root)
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

    def test_tunel_sem_ssh_da_sem_ligacao(self):
        with mock.patch.object(L, 'SSH_HOST', 'anfitriao-que-nao-existe.invalid'), \
                mock.patch.dict(os.environ, {'XDG_RUNTIME_DIR': self.tmp.name}):
            L.close()
            self.addCleanup(L.close)
            self.assertEqual(L._probe()['state'], 'offline')


if __name__ == '__main__':
    unittest.main()
