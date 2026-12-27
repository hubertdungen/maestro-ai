"""Isolated HTTP handler only; no scheduler, organizer, hot reload or inference."""
import os, sys, pathlib, tempfile, shutil, json, urllib.request
root = pathlib.Path(sys.argv[1]).resolve()
real_home = pathlib.Path.home()
tmp = pathlib.Path(tempfile.mkdtemp(prefix='station-qa-state-'))
os.chmod(tmp, 0o700)
os.environ['HOME'] = str(tmp)
os.environ['MAESTRO_APP_DIR'] = str(root)
sys.path.insert(0, str(root))
import maestro_web as W
import maestro_service_secrets as S
S.PATH = real_home / '.config/maestro/services.json'
state = tmp / '.local/state/maestro'
state.mkdir(parents=True, exist_ok=True)
live = real_home / '.local/state/maestro'
for name in ('folders.json','schedules.json','local-assistants.json','turn-queue.json','queue-policy.json'):
    if (live/name).is_file(): shutil.copyfile(live/name, state/name)
W.TURN_QUEUE = W.Q.TurnQueue(state/'turn-queue.json')
# The production local status is read only; never create another SSH tunnel.
def get_json(path):
    with urllib.request.urlopen('http://127.0.0.1:8109'+path, timeout=15) as r: return json.load(r)
W.LOCAL.status = lambda *a, **k: get_json('/api/local/status')
W.LOCAL.auto_wants = lambda *a, **k: False
W.LOCAL.wants = lambda *a, **k: False
def deny_control(*a, **k):
    raise ValueError('QA: physical controls and inference disabled')
W.LOCAL.send = deny_control
W.F.container_action = deny_control
W.F.trigger_ha_action = deny_control
W.STATION_INTEGRATIONS.home_action = deny_control
W.schedule_chat_title = lambda *a, **k: None
W.F.MAESTRO_DISPATCH = lambda sched, occurrence=None: W.STATION.dispatch_routine(W, sched, occurrence)
for task in W.TURN_QUEUE.tasks:
    cid = task.get('chat_id','')
    if not cid or task.get('status') not in ('running','queued','interrupted'): continue
    if (live/'chats'/f'{cid}.json').is_file():
        W.CHATS_DIR.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(live/'chats'/f'{cid}.json',W.CHATS_DIR/f'{cid}.json')
    if task.get('status') == 'running':
        try:
            job = get_json('/api/chat/job?id='+cid).get('job')
            if job: W.ACTIVE_JOBS[cid] = job
        except Exception: pass
allowed = {'/api/chat/new','/api/chat/send','/api/queue/policy','/api/chat/queue/cancel',
           '/api/chat/queue/retry','/api/schedules/save','/api/schedules/toggle','/api/schedules/run',
           '/api/local/assistant/save'}
class Handler(W.Handler):
    def do_POST(self):
        if W.urlparse(self.path).path not in allowed:
            return self._reply(403, {'error':'QA: physical controls and inference disabled'})
        return super().do_POST()
print(json.dumps({'port':int(sys.argv[2]),'state':str(state),'code':str(root),'scheduler':False}),flush=True)
try:
    W.ThreadingHTTPServer(('127.0.0.1',int(sys.argv[2])),Handler).serve_forever()
finally:
    shutil.rmtree(tmp)
