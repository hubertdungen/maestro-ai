import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
import maestro_station as station
import maestro_features as features
import maestro_station_integrations as integrations
import maestro_service_secrets as service_secrets


class StationTests(unittest.TestCase):
    def test_projection_is_based_on_real_nodes(self):
        jobs = [{'status':'running','chat_id':'a','workflow':{'nodes':[
            {'id':'scout','title':'Pesquisa','role':'scout','read_only':True,'status':'running','engine':'codex'},
            {'id':'maker','title':'Código','role':'implementation','status':'pending','depends_on':['scout']}]}}]
        out = station.snapshot([{'id':'q','status':'queued','chat_id':'b','text':'Missão'}], jobs, True)
        self.assertEqual(out['schema_version'], 1)
        self.assertEqual([x['room'] for x in out['workers']], ['research','engineering'])
        self.assertEqual(out['workers'][1]['depends_on'], ['scout'])
        self.assertTrue(out['workers'][0]['read_only'])
        self.assertTrue(out['paused'])
        self.assertEqual(len([w for w in out['workers'] if w['status']=='running']),1)
    
    def test_talk_follows_the_executed_plan(self):
        plan = {'objective': 'Corrigir o erro', 'reason': 'Pesquisar e depois corrigir', 'created_at': 10.0, 'status': 'done', 'nodes': [
            {'id': 'a', 'title': 'Procurar', 'instruction': 'Só leitura', 'role': 'scout', 'status': 'done', 'depends_on': [],
             'actual_agent': 'Motor · DeepSeek (x · só leitura API)', 'started_at': 11.0, 'finished_at': 12.0, 'result': {'text': 'Está no ficheiro x'},
             'guidance': [{'id': 'g', 'text': 'Vê também o y', 'ts': 11.5}]},
            {'id': 'b', 'title': 'Corrigir', 'role': 'implementation', 'engine': 'codex', 'status': 'failed', 'depends_on': ['a'],
             'started_at': 13.0, 'finished_at': 14.0, 'error': 'Sem quota'}]}
        said = station.dialogue('t', plan)
        self.assertEqual([(m['source']['name'], [x['name'] for x in m['to']], m['kind']) for m in said], [
            ('Hubert', ['Maestro'], 'ask'), ('Maestro', ['Hubert'], 'plan'), ('Maestro', ['DeepSeek'], 'order'), ('Hubert', ['DeepSeek'], 'guide'),
            ('DeepSeek', ['Codex'], 'result'), ('Maestro', ['Codex'], 'order'), ('Codex', ['Maestro'], 'error')])
        self.assertEqual(said[4]['to'][0]['room'], 'engineering')
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            (folder / 't.json').write_text(station.json.dumps(plan))
            (folder / 'partido.json').write_text('{')
            out = station.talk(folder, [{'id': 't', 'chat_id': 'c'}], [{'task_id': 'viva', 'chat_id': 'd', 'workflow': plan}])['missions']
        self.assertEqual([(m['id'], m['chat_id'], m['running']) for m in out], [('viva', 'd', True), ('t', 'c', False)])

    def test_each_agent_shows_its_own_actions(self):
        jobs = [{'status': 'running', 'chat_id': 'a', 'task_id': 't', 'children': [{'node_id': 'x', 'progress_events': [{'kind': 'action', 'text': 'A ler: a.py', 'ts': 1}]}],
                 'workflow': {'nodes': [{'id': i, 'role': 'scout', 'status': 'running', 'engine': 'codex'} for i in 'xy']}}]
        self.assertEqual([[a['text'] for a in w['acts']] for w in station.snapshot([], jobs, False)['workers']], [['A ler: a.py'], []])

    def test_single_job_subagents_project_workers_and_talk(self):
        from maestro_activity import ActivityStream
        s = ActivityStream('codex')
        s.feed('{"type":"item.started","item":{"id":"c1","type":"collab_tool_call","tool":"spawn_agent","status":"in_progress","task_name":"wayback","prompt":"Pesquisar Wayback Machine","receiver_thread_ids":["th1"]}}')
        s.feed('{"type":"item.completed","item":{"id":"c2","type":"collab_tool_call","tool":"wait","status":"completed","receiver_thread_ids":["th1"],"agents_states":{"th1":{"status":"completed","message":"Encontrados 3 registos"}}}}')
        jobs = [{'status': 'running', 'chat_id': 'c1', 'task_id': 't1', 'project': 'nas', 'agent_label': 'Motor · Codex (gpt-6.1-sol)',
                 'current_step': 'A pesquisar', 't0': 100.0, 'subagents': list(s.subagents.values()), 'collab': list(s.collab)}]
        snap = station.snapshot([], jobs, False)
        self.assertEqual([(w['agent'], w['room'], w['status']) for w in snap['workers']],
                         [('Codex', 'nas', 'running'), ('wayback', 'research', 'done')])
        with tempfile.TemporaryDirectory() as folder:
            talk = station.talk(Path(folder), [{'id': 't1', 'chat_id': 'c1', 'text': 'Investigar'}], jobs)
        self.assertEqual(len(talk['missions']), 1)
        kinds = [m['kind'] for m in talk['missions'][0]['messages']]
        self.assertEqual(kinds, ['ask', 'order', 'order', 'result'])
        self.assertEqual(talk['missions'][0]['messages'][2]['to'][0]['room'], 'research')
        self.assertEqual(talk['missions'][0]['messages'][3]['source']['name'], 'wayback')

    def test_talk_includes_completed_missions_and_reports(self):
        chats = {
            'c1': {
                'id': 'c1',
                'title': 'Auditoria do Pulso',
                'project': 'nas',
                'messages': [
                    {'turn_id': 't1', 'role': 'user', 'text': 'Verifica o Pulso'},
                    {'turn_id': 't1', 'role': 'assistant', 'agent_used': 'Motor · Antigravity (gemini)', 'elapsed_s': 75.0, 'ts': 200.0,
                     'todos': [{'text': 'Ver estado', 'status': 'completed'}],
                     'text': 'Vou verificar.\n\n- [x] Ver estado\n\n**Feito e verificado**\nO Pulso está operacional sem alertas ativos.'},
                ],
            },
        }
        tasks = [
            {'id': 't1', 'chat_id': 'c1', 'project': 'nas', 'status': 'done', 'ts': 100.0, 'started_at': 110.0, 'text': 'Verifica o Pulso'},
            {'id': 't2', 'chat_id': 'c1', 'project': 'nas', 'status': 'stopped', 'reason': 'steer', 'ts': 120.0, 'started_at': 121.0, 'text': 'Orientação'},
            {'id': 't3', 'chat_id': 'c2', 'project': 'casa', 'status': 'interrupted', 'ts': 130.0, 'started_at': 131.0, 'text': 'Ligar luz', 'error': 'Sem ligação'},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            wf_dir = tmp_path / 'workflows'
            wf_dir.mkdir()
            pulse_file = tmp_path / 'pulse-weekly.json'
            pulse_file.write_text(station.json.dumps({'runs': {
                '2026-12-26': {'completed_at': 300.0, 'model_id': 'codex:gpt-6.3-astra', 'chat_id': 'chat-pw',
                               'summary': '**Corrigido** — Gluetun normalizado e sem novos erros.'},
            }}))
            schedules = [{'id': 's1', 'name': 'Checkup Matinal', 'enabled': True, 'last_run': '28/12 09:00', 'last_result': 'Tudo operacional', 'target': 'Ver discos'}]
            out = station.talk(wf_dir, tasks, [], load_chat=chats.get, pulse_state_path=pulse_file, schedules=schedules)
        self.assertEqual([c['id'] for c in out['completed']], ['t3', 't1'])
        done_item = next(c for c in out['completed'] if c['id'] == 't1')
        self.assertEqual(done_item['status'], 'done')
        self.assertEqual(done_item['agent'], 'Antigravity')
        self.assertNotIn('- [x]', done_item['resolution'])
        self.assertIn('Pulso está operacional', done_item['summary'])
        fail_item = next(c for c in out['completed'] if c['id'] == 't3')
        self.assertEqual(fail_item['status'], 'failed')
        self.assertIn('Sem ligação', fail_item['resolution'])
        self.assertEqual([r['kind'] for r in out['reports']], ['pulse', 'routine'])
        self.assertIn('Gluetun normalizado', out['reports'][0]['summary'])

    def test_routine_runs_only_on_chosen_weekdays(self):
        monday, saturday = features.dt.datetime(2026, 12, 28, 9, 0), features.dt.datetime(2027, 1, 2, 9, 0)
        base = {'enabled': True, 'time_hhmm': '09:00'}
        self.assertEqual([features.schedule_due(dict(base, **x), d) for x in ({}, {'days': [0, 2]}, {'enabled': False}) for d in (monday, saturday)],
                         [True, True, True, False, False, False])
        self.assertFalse(features.schedule_due(base, monday.replace(minute=1)))
        with tempfile.TemporaryDirectory() as folder, patch.object(features, 'SCHEDULES_FILE', Path(folder) / 's.json'):
            features.save_schedule({'id': 'r', 'days': [4, 0, 4]})
            saved = lambda: next(i for i in features.get_schedules() if i['id'] == 'r')['days']
            self.assertEqual(saved(), [0, 4])
            features.save_schedule({'id': 'r', 'name': 'Outro ecrã, sem dias'})
            self.assertEqual(saved(), [0, 4])
            features.save_schedule({'id': 'r', 'days': list(range(7))})
            self.assertEqual(saved(), [])
            with self.assertRaises(ValueError):
                features.save_schedule({'id': 'r', 'days': [7]})

    def test_old_and_steered_stops_are_not_pending_work(self):
        now = station.time.time()
        rows = [dict(id=i, status='stopped', reason=r, ts=t) for i, r, t in
                (('velha', 'interrupted', now - 9e5), ('orientada', 'steer', now), ('recente', 'interrupted', now))]
        self.assertEqual([x['id'] for x in station.snapshot(rows, [], False)['queue']], ['recente'])

    def test_routine_replay_uses_existing_queue_and_chat(self):
        chats, tasks = {}, []
        def save(c):
            chats[c['id']] = c
            return c
        def enqueue(b):
            tasks.append(dict(id='task-'+str(len(tasks)), status='queued', chat_id=b['id'], request_id=b['request_id']))
        W=SimpleNamespace(TURN_QUEUE=SimpleNamespace(lock=threading.RLock(),tasks=tasks),
            CHAT_STORAGE_LOCK=threading.RLock(),load_chat=chats.get,save_chat=save,enqueue_turn=enqueue)
        sched={'id':'daily','name':'Report','target':'Verificar projecto'}
        a=station.dispatch_routine(W,sched,'2026-12-27T09:00')
        b=station.dispatch_routine(W,sched,'2026-12-27T09:00')
        c=station.dispatch_routine(W,sched,'2026-12-28T09:00')
        self.assertEqual(a,b)
        self.assertNotEqual(a,c)
        self.assertEqual(len(tasks),2)
        self.assertEqual(len(chats),2)

    def test_legacy_schedule_requires_explicit_opt_in(self):
        sched=[{'id':'legacy','name':'Report','kind':'maestro_prompt','target':'Check','enabled':True}]
        with tempfile.TemporaryDirectory() as tmp, patch.object(features,'get_schedules',return_value=sched), patch.object(features,'SCHEDULES_FILE',Path(tmp)/'sched.json'), patch.object(features,'MAESTRO_DISPATCH',return_value={'status':'queued','chat_id':'test'}) as send:
            r=features.run_schedule_now('legacy','2026-12-27T09:00')
            self.assertFalse(r['ok'])
            send.assert_not_called()
            sched[0]['execute_real']=True
            r=features.run_schedule_now('legacy','2026-12-27T09:00')
            self.assertTrue(r['ok'])
            self.assertIn('queued',r['result'])
            send.assert_called_once()
            self.assertNotIn('Executado pelo Maestro',r['result'])

class IntegrationTests(unittest.TestCase):
    def test_dynamic_entities_add_rename_remove(self):
        st = {'switch.a': {'state':'on','attributes':{'friendly_name':'A'}},
              'light.b': {'state':'unavailable','attributes':{'friendly_name':'B'}},
              'lock.c': {'state':'locked'},'person.d': {'state':'home'}}
        rows=integrations.entities_from_states(st)
        self.assertEqual(len(rows),3)
        self.assertTrue(next(x for x in rows if x['entity_id']=='switch.a')['controllable'])
        self.assertFalse(next(x for x in rows if x['entity_id']=='light.b')['controllable'])
        st.pop('switch.a');st['switch.new']={'state':'off','attributes':{'friendly_name':'Novo'}}
        self.assertNotIn('switch.a',[x['entity_id'] for x in integrations.entities_from_states(st)])
        self.assertIn('Novo',[x['name'] for x in integrations.entities_from_states(st)])

    def test_home_action_revalidates_no_stale_or_arbitrary_services(self):
        with patch.object(integrations,'ha_states',return_value={'switch.a':{'state':'off'}}), patch.object(integrations,'_ha_request',return_value=[]) as request:
            with self.assertRaises(ValueError):
                integrations.home_action('lock.a','turn_on','off')
            with self.assertRaises(ValueError):
                integrations.home_action('switch.a','turn_on','on')
            request.assert_not_called()
            self.assertTrue(integrations.home_action('switch.a','turn_on','off')['ok'])
            request.assert_called_once_with('/api/services/switch/turn_on',{'entity_id':'switch.a'})

    def test_secret_config_must_be_private(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict('os.environ',{},clear=True):
            path=Path(tmp)/'services.json'
            path.write_text('{"MAESTRO_HA_TOKEN":"test-only"}')
            with patch.object(service_secrets,'PATH',path):
                path.chmod(0o644)
                self.assertEqual(service_secrets.secret('MAESTRO_HA_TOKEN'),'')
                path.chmod(0o600)
                self.assertEqual(service_secrets.secret('MAESTRO_HA_TOKEN'),'test-only')

    def test_media_rotation_reads_private_key_on_each_request(self):
        from unittest.mock import MagicMock
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b'{}'
        with patch.object(features, 'secret', side_effect=['first-test-key', 'second-test-key']), patch.object(features.urllib.request, 'urlopen', return_value=response) as request:
            features._arr_request('http://127.0.0.1:7878', 'stale-test-key', 'system/status')
            features._arr_request('http://127.0.0.1:7878', 'stale-test-key', 'system/status')
        self.assertEqual([call.args[0].get_header('X-api-key') for call in request.call_args_list], ['first-test-key', 'second-test-key'])

    def test_http_home_control_rejects_foreign_origin_and_sensor(self):
        import json
        import urllib.request
        import urllib.error
        import maestro_web as web
        server = web.ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = 'http://127.0.0.1:' + str(server.server_port)
        try:
            for headers, expected in (({}, 403), ({'X-Maestro-Action':'1', 'Origin':'http://outside.invalid'}, 403), ({'X-Maestro-Action':'1'}, 400)):
                request = urllib.request.Request(base + '/api/station/home/action', data=json.dumps({'entity_id':'sensor.qa_read_only','action':'turn_on','expected_state':'off'}).encode(), headers=dict({'Content-Type':'application/json'}, **headers))
                with self.assertRaises(urllib.error.HTTPError) as raised:
                    urllib.request.urlopen(request, timeout=5)
                self.assertEqual(raised.exception.code, expected)
        finally:
            server.shutdown()
            server.server_close()
            worker.join(timeout=3)

    def test_nas_cache_and_partial_failure(self):
        cache={'at':0.0,'data':None}
        with patch.object(integrations,'NAS_CACHE',cache), patch.object(integrations,'_docker',side_effect=OSError), patch.object(integrations,'_storage',return_value=[{'mount':'/srv/media'}]) as storage, patch.object(integrations,'_host',return_value={'hostname':'test'}):
            a=integrations.nas_snapshot();b=integrations.nas_snapshot()
            self.assertEqual(a,b);storage.assert_called_once()
            self.assertIn('containers',a['errors'])
            self.assertEqual(a['storage'][0]['mount'],'/srv/media')

if __name__=='__main__':
    unittest.main()
