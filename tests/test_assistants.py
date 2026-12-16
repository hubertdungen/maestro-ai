"""Chatbots e memória locais: estado temporário, sem PC real."""
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import maestro_assistants as A  # noqa: E402
import maestro_local as L  # noqa: E402
from test_local import FakeWeb, LocalTests, isolate, ready  # noqa: E402

wait = LocalTests.wait
del LocalTests  # só se reutiliza o auxiliar; os testes dele correm no ficheiro próprio


class AssistantTests(unittest.TestCase):
    wait = wait

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        self.W = FakeWeb(root)
        isolate(self, root)
        for p in (mock.patch.object(A, 'PATH', root / 'a.json'), mock.patch.object(L, 'GAME_FLAG', root / 'jogo'),
                  mock.patch.object(L, 'status', lambda force=False: ready())):
            p.start()
            self.addCleanup(p.stop)
        self.W.save_chat({'id': 'c', 'messages': []})

    def bot(self, **kw):
        return A.save_assistant(dict({'name': 'Editor', 'system': 'Responde como editor.', 'examples': 'Curto e seco.',
                                      'model_id': 'local:qwen2.5-coder:7b', 'memory': True}, **kw))['assistants'][-1]

    def ask(self, text='olá', **kw):
        seen = []

        def stream(model, msgs, *rest):
            seen.append((model['name'], msgs))
            return 'ok', {}
        with mock.patch.object(L, 'stream_chat', stream):
            L.send(self.W, dict({'id': 'c', 'engine': 'local', 'text': text}, **kw))
            self.wait()
        return seen[0][0], seen[0][1][0]['content']

    def test_chatbot_leva_pretexto_exemplos_modelo_e_memoria(self):
        A.save_memory({'text': 'O gato chama-se Faísca.'})
        chat = A.configure_chat(self.W, {'id': 'c', 'assistant_id': self.bot()['id']})
        self.assertTrue(chat['local_memory'])
        model, system = self.ask(model_id='local:qwen3.5:9b')
        self.assertEqual(model, 'qwen2.5-coder:7b')
        for part in ('Responde como editor.', 'Curto e seco.', 'Faísca', L.SYSTEM):
            self.assertIn(part, system)

    def test_memoria_so_entra_quando_ligada_na_conversa(self):
        mem = A.save_memory({'text': 'O gato chama-se Faísca.'})['memories'][0]
        self.assertNotIn('Faísca', self.ask()[1])
        A.configure_chat(self.W, {'id': 'c', 'memory': True})
        self.assertIn('Faísca', self.ask()[1])
        A.save_memory(dict(mem, on=False))
        self.assertNotIn('Faísca', self.ask()[1])

    def test_conversa_cloud_nao_recebe_chatbot_nem_memoria(self):
        self.W.save_chat({'id': 'n', 'messages': [{'role': 'user', 'text': 'x'}]})
        with self.assertRaisesRegex(ValueError, 'cloud'):
            A.configure_chat(self.W, {'id': 'n', 'memory': True})
        for name in ('maestro.py', 'maestro_models.py', 'maestro_features.py'):
            self.assertNotIn('maestro_assistants', (pathlib.Path(A.__file__).parent / name).read_text(encoding='utf-8'))

    def test_modelo_cloud_e_textos_grandes_recusados(self):
        for bad in ({'model_id': 'claude-sonnet'}, {'system': 'x' * 4001}, {'name': ''}, {'id': 'nao-existe'}):
            with self.assertRaises(ValueError):
                self.bot(**bad)
        with self.assertRaises(ValueError):
            A.save_memory({'text': 'x' * 501})
        self.assertEqual(A.load()['assistants'], [])

    def test_limite_de_memoria_e_chatbot_apagado(self):
        for i in range(6):
            A.save_memory({'text': str(i) * 500})
        self.assertEqual(len(A.extra_system({'local_memory': True})[1]), 4)
        bot = self.bot()
        A.configure_chat(self.W, {'id': 'c', 'assistant_id': bot['id'], 'memory': False})
        A.delete('assistants', bot['id'])
        self.assertEqual(self.ask()[0], 'qwen3.5:9b')

    def test_ficheiro_privado(self):
        self.bot()
        self.assertEqual(A.PATH.stat().st_mode & 0o777, 0o600)

    def test_modelos_de_imagem(self):
        self.assertEqual(L.workflow('p', '1:1', 1, 'sdxl')['1']['class_type'], 'CheckpointLoaderSimple')
        self.assertEqual(L.workflow('p', '1:1', 1, 'zimage')['1']['class_type'], 'UNETLoader')
        with self.assertRaises(ValueError):
            L.generate_image('p', model='outro')


if __name__ == '__main__':
    unittest.main()
