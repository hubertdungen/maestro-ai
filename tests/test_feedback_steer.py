"""Lista de tarefas ao vivo, sessão retomada ao orientar e tempo típico; processos falsos, sem inferência."""
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import maestro_web as W
from maestro_activity import ActivityStream
from test_provider_execution import FakeProcess, ProviderExecutionTests


def tool(name, **args):
    return json.dumps({'type': 'assistant', 'session_id': 'sess-1',
                       'message': {'content': [{'type': 'tool_use', 'name': name, 'input': args}]}})


class ActivityTests(unittest.TestCase):
    def test_claude_todowrite_and_session(self):
        s = ActivityStream('claude')
        s.feed(tool('TodoWrite', todos=[{'content': 'Ler', 'status': 'completed'}, {'content': 'Escrever', 'status': 'in_progress'}]))
        self.assertEqual(s.session_id, 'sess-1')
        self.assertEqual(s.todos, [{'text': 'Ler', 'status': 'completed'}, {'text': 'Escrever', 'status': 'in_progress'}])

    def test_claude_task_tools(self):
        s = ActivityStream('claude')
        s.feed(tool('TaskCreate', subject='Ler'))
        s.feed(tool('TaskCreate', subject='Escrever'))
        s.feed(tool('TaskUpdate', taskId='1', status='completed'))
        s.feed(tool('TaskUpdate', taskId='9', status='completed'))  # id desconhecido: ignora
        self.assertEqual([t['status'] for t in s.todos], ['completed', 'pending'])

    def test_codex_todo_list_and_thread(self):
        s = ActivityStream('codex')
        s.feed(json.dumps({'type': 'thread.started', 'thread_id': 'th-9'}))
        s.feed(json.dumps({'type': 'item.updated', 'item': {'type': 'todo_list', 'items': [
            {'text': 'a', 'completed': True}, {'text': 'b', 'completed': False}, {'text': 'c', 'completed': False}]}}))
        self.assertEqual(s.session_id, 'th-9')
        self.assertEqual([t['status'] for t in s.todos], ['completed', 'in_progress', 'pending'])


class ChecklistTests(unittest.TestCase):
    def test_text_checklist_is_the_common_protocol(self):
        s = ActivityStream('claude')
        s.feed(json.dumps({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text':
            'Plano:\n- [x] Ler o código\n- [>] Escrever\n- [ ] Testar\nVou escrever agora.'}]}}))
        self.assertEqual([t['status'] for t in s.todos], ['completed', 'in_progress', 'pending'])
        self.assertEqual(s.progress_text, 'Plano:\nVou escrever agora.')
        self.assertIn('- [x] Ler', s.answer)  # a resposta fica intacta

    def test_first_pending_is_current_and_single_box_is_not_a_list(self):
        from maestro_activity import checklist
        todos, _ = checklist('- [x] a\n- [ ] b\n- [ ] c')
        self.assertEqual([t['status'] for t in todos], ['completed', 'in_progress', 'pending'])
        self.assertEqual(checklist('Marca [x] na caixa\n- [ ] sozinho')[0], None)
        self.assertEqual(checklist('- [ ] a\n- [ ] b\ntexto\n- [x] a\n- [x] b')[0][0]['status'], 'completed')  # vale o último bloco


class TypicalTests(unittest.TestCase):
    def test_quartiles_of_same_folder_successes(self):
        rows = [{'cwd': '/p', 'rc': 0, 'elapsed_s': 600 * i} for i in range(1, 9)]
        rows += [{'cwd': '/p', 'rc': 1, 'elapsed_s': 99999}, {'cwd': '/p', 'rc': 0, 'elapsed_s': 5}, {'cwd': '/x', 'rc': 0, 'elapsed_s': 7}]
        with tempfile.NamedTemporaryFile('w', suffix='.jsonl') as fh:
            fh.write('\n'.join(json.dumps(r) for r in rows) + '\nlixo\n'); fh.flush()
            self.assertEqual(W.typical_duration('/p', fh.name), [1800, 4200])
            self.assertIsNone(W.typical_duration('/x', fh.name))


class ResumeTests(ProviderExecutionTests):
    def resume(self, engine, output, rc=0):
        session = {'engine': engine, 'id': 'sess-1', 'cwd': '/tmp', 'prompt': 'ORIENTA', 'todos': [{'text': 'a', 'status': 'pending'}]}
        job = {'chat_id': 'c', 'status': 'running', 'steps': []}
        res = self.invoke(engine, output=output, rc=rc, job=job, resume_session=session)
        return res, job

    def test_claude_resumes_same_session_with_only_the_guidance(self):
        res, job = self.resume('sonnet', json.dumps({'type': 'result', 'result': 'ok'}))
        cmd = self.commands[0]
        self.assertEqual(cmd[cmd.index('--resume') + 1], 'sess-1')
        self.assertEqual(cmd[cmd.index('-p') + 1], 'ORIENTA')
        self.assertEqual(len(self.commands), 1)
        self.assertTrue(job['resumed'])
        self.assertEqual(res['text'], 'ok')

    def test_codex_resume_command(self):
        self.resume('codex', json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'ok'}}))
        cmd = self.commands[0]
        self.assertEqual(cmd[1:3], ['exec', 'resume'])
        self.assertEqual(cmd[-2:], ['sess-1', 'ORIENTA'])
        self.assertNotIn('-C', cmd)

    def test_agy_resume_keeps_prompt_right_after_p(self):
        self.resume('agy', json.dumps({'event': 'result', 'result': {'response': 'ok'}}))
        cmd = self.commands[0]
        self.assertEqual(cmd[cmd.index('--conversation') + 1], 'sess-1')
        self.assertEqual(cmd[cmd.index('-p') + 1], 'ORIENTA')

    def test_failed_resume_falls_back_to_full_prompt(self):
        res, job = self.resume('sonnet', 'No conversation found', rc=1)
        self.assertEqual(len(self.commands), 2)
        self.assertNotIn('--resume', self.commands[1])
        self.assertIn('Test task', self.commands[1][self.commands[1].index('-p') + 1])
        self.assertFalse(job['resumed'])

    def test_other_engine_ignores_the_session(self):
        session = {'engine': 'codex', 'id': 'sess-1', 'cwd': '/tmp', 'prompt': 'ORIENTA'}
        self.invoke('sonnet', output=json.dumps({'type': 'result', 'result': 'ok'}), resume_session=session)
        self.assertNotIn('--resume', self.commands[0])


del ProviderExecutionTests  # só a base; os testes dela correm no ficheiro próprio

if __name__ == '__main__':
    unittest.main()
