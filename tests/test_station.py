import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
import maestro_station as station
import maestro_features as features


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

if __name__=='__main__':
    unittest.main()
