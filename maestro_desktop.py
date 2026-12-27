"""PC fixo à distância: mantê-lo acordado, arrancar o ComfyUI sem janela e acordá-lo pela rede.

Um só processo auxiliar no PC, aberto pelo SSH que já existia. Recebe um sinal de vida a cada 20 s:
sem notícias durante 90 s (Maestro, rede ou NAS em baixo), termina e leva o ComfyUI consigo. Não instala nada,
não cria tarefas nem serviços no Windows e não abre portas: o ComfyUI escuta só em 127.0.0.1 do PC.
"""
import base64
import json
import os
import pathlib
import re
import socket
import subprocess
import threading
import time

WAKE_FILE = pathlib.Path.home() / '.local' / 'state' / 'maestro' / 'local-wake.json'
COMFY_PORT = 8189  # diferente da do Comfy Desktop (8188): os dois podem coexistir
PYTHON = r'%LOCALAPPDATA%\Comfy-Desktop\ComfyUI-Installs\ComfyUI\standalone-env\python.exe'
SCRIPT = r'''
import ctypes, glob, os, queue, subprocess, sys, threading
keep = ctypes.windll.kernel32.SetThreadExecutionState
keep(0x80000001)  # não suspender enquanto houver trabalho
root = os.path.join(os.environ['LOCALAPPDATA'], 'Comfy-Desktop', 'ComfyUI-Installs', 'ComfyUI')
work = os.path.join(os.environ['TEMP'], 'maestro-comfy')
lines, comfy = queue.Queue(), None
def say(w): print(w, flush=True)
def read():
    for l in sys.stdin: lines.put(l.strip())
    lines.put('sair')
def stop():
    global comfy
    if comfy and comfy.poll() is None:
        subprocess.run(['taskkill', '/T', '/F', '/PID', str(comfy.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    comfy = None
threading.Thread(target=read, daemon=True).start()
say('pronto')
try:
    while True:
        try: line = lines.get(timeout=90)
        except queue.Empty: break
        if line == 'sair': break
        if line == 'parar': stop(); say('parado')
        if line == 'comfy' and comfy and comfy.poll() is None: say('a-arrancar')
        elif line == 'comfy':
            py = os.path.join(root, 'ComfyUI', '.venv', 'Scripts', 'python.exe')
            paths = sorted(glob.glob(os.path.join(os.environ['APPDATA'], 'Comfy Desktop', 'instance-model-paths', '*.yaml')), key=os.path.getmtime)
            if not paths or not os.path.exists(py): say('sem-comfy'); continue
            for d in ('user', 'in', 'out'): os.makedirs(os.path.join(work, d), exist_ok=True)
            with open(os.path.join(work, 'comfy.log'), 'w') as log:
                comfy = subprocess.Popen([py, '-s', os.path.join('ComfyUI', 'main.py'), '--listen', '127.0.0.1', '--port', '__PORT__',
                    '--disable-auto-launch', '--disable-all-custom-nodes', '--disable-api-nodes', '--extra-model-paths-config', paths[-1],
                    '--user-directory', os.path.join(work, 'user'), '--input-directory', os.path.join(work, 'in'),
                    '--output-directory', os.path.join(work, 'out'), '--temp-directory', work],
                    cwd=root, stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=0x08000000)
            say('a-arrancar')
finally:
    stop()
    os._exit(0)
'''.replace('__PORT__', str(COMFY_PORT))

class Helper:
    """Auxiliar no PC. Os comandos são fixos: nada do que o utilizador escreve chega à linha de comandos."""

    def __init__(self, host):
        self.host, self.lock, self.proc, self.comfy = host, threading.Lock(), None, False

    def alive(self):
        return bool(self.proc and self.proc.poll() is None)

    def _say(self, word, timeout=25):
        self.proc.stdin.write(word + '\n')
        self.proc.stdin.flush()
        return self._read(timeout)

    def _read(self, timeout):
        box = []
        t = threading.Thread(target=lambda: box.append(self.proc.stdout.readline().strip()), daemon=True)
        t.start()
        t.join(timeout)
        return box[0] if box else ''

    def open(self):
        """Mantém o PC acordado enquanto estiver aberto."""
        with self.lock:
            if self.alive():
                return True
            self.comfy = False
            code = base64.b64encode(SCRIPT.encode()).decode()
            try:
                self.proc = subprocess.Popen(
                    ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10',
                     '-o', 'ServerAliveCountMax=2', self.host, 'cmd /c ' + PYTHON + ' -I -c "import base64;exec(base64.b64decode(\'' + code + '\').decode())"'],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors='replace')
            except OSError:
                self.proc = None
                return False
            if self._read(25) == 'pronto':
                threading.Thread(target=self._beat, args=(self.proc,), daemon=True, name='local-helper').start()
                return True
            self._kill()
            return False

    def _beat(self, proc):
        while proc.poll() is None:
            time.sleep(20)
            with self.lock:
                if proc is not self.proc:
                    return
                try:
                    proc.stdin.write('vivo\n')
                    proc.stdin.flush()
                except (OSError, ValueError):
                    return

    def start_comfy(self):
        if not self.open():
            return False
        with self.lock:
            try:
                self.comfy = self.comfy or self._say('comfy') == 'a-arrancar'
            except OSError:
                self.comfy = False
            return self.comfy

    def stop_comfy(self):
        with self.lock:
            if self.alive() and self.comfy:
                try:
                    self._say('parar')
                except OSError:
                    pass
            self.comfy = False

    def _kill(self):
        if self.proc:
            try:
                self.proc.stdin.write('sair\n')
                self.proc.stdin.close()
            except (OSError, ValueError):
                pass
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.terminate()
        self.proc, self.comfy = None, False

    def close(self):
        with self.lock:
            self._kill()


# ---------------------------------------------------------------- acordar pela rede
def _address(host):
    out = subprocess.run(['ssh', '-G', host], capture_output=True, text=True, timeout=5).stdout
    m = re.search(r'^hostname (\S+)$', out, re.M)
    return socket.gethostbyname(m.group(1)) if m else ''


def load_wake():
    try:
        d = json.loads(WAKE_FILE.read_text())
        return d if re.fullmatch(r'([0-9a-f]{2}:){5}[0-9a-f]{2}', d.get('mac', '')) else {}
    except (OSError, ValueError):
        return {}


def remember(host, models):
    """Com o PC ligado, aprende o endereço da placa e os modelos: servem para o acordar e aceitar o pedido."""
    try:
        ip = _address(host)
        m = re.search(r'lladdr (([0-9a-f]{2}:){5}[0-9a-f]{2})', subprocess.run(
            ['ip', 'neigh', 'show', ip], capture_output=True, text=True, timeout=5).stdout)
        new = {'ip': ip, 'mac': m.group(1) if m else load_wake().get('mac', ''), 'models': models}
        if new == load_wake():
            return
        WAKE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = WAKE_FILE.with_suffix('.tmp')
        tmp.touch(mode=0o600)
        tmp.write_text(json.dumps(new))
        os.replace(tmp, WAKE_FILE)
    except (OSError, subprocess.SubprocessError):
        pass


def magic_packet(mac):
    return b'\xff' * 6 + bytes.fromhex(mac.replace(':', '')) * 16


def send_wake():
    known = load_wake()
    if not known:
        return False
    packet = magic_packet(known['mac'])
    targets = {'255.255.255.255', known['ip'], known['ip'].rsplit('.', 1)[0] + '.255'}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for t in targets:
            try:
                s.sendto(packet, (t, 9))
            except OSError:
                pass
    return True


def wake(online, limit=60):
    """Insiste até o PC responder. `online()` diz se já há ligação."""
    end = time.time() + limit
    while True:
        if not send_wake():
            return False
        if online():
            return True
        if time.time() >= end:
            return False
        time.sleep(3)
