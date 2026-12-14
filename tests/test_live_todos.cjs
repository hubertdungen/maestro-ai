// Lista de tarefas ao vivo e na resposta final. Todas as APIs são simuladas ANTES de navegar: zero escritas.
// NODE_PATH=/home/hubert/Lectoria/node_modules CHROME_PATH=… node tests/test_live_todos.cjs [pasta-das-capturas]
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BASE = 'http://127.0.0.1:8109/';
const ROOT = path.resolve(__dirname, '..');
const asset = name => execFileSync('python3', ['-c',
  'import sys; sys.path.insert(0, sys.argv[1]); import maestro_web; print(maestro_web.ui_file(sys.argv[2]))', ROOT, name],
  { maxBuffer: 12 * 1024 * 1024 }).toString();

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const appJs = asset('app.js'), appCss = asset('app.css');
  const todos = [
    { text: 'Ler o motor de regras', status: 'completed' },
    { text: 'Ligar os efeitos das cartas <b>reais</b>', status: 'in_progress' },
    { text: 'Partida completa contra a IA em PC, tablet e telemóvel, com um nome comprido para obrigar a quebrar a linha', status: 'pending' },
  ];
  const chat = { id: 'chat-todos-1', title: 'Lista de tarefas', project: 'nas', engine: 'auto', updated_at: 1, messages: [
    { role: 'user', text: 'Pedido antigo', ts: 1, turn_id: 't0' },
    { role: 'assistant', text: 'Feito e verificado.', ts: 2, turn_id: 't0', agent_used: 'Motor · Claude Sonnet', elapsed_s: 90,
      todos: todos.map(t => ({ text: t.text, status: 'completed' })) },
    { role: 'user', text: 'Liga as regras', ts: 3, turn_id: 't1' }] };
  const job = { chat_id: chat.id, task_id: 't1', status: 'running', elapsed_s: 754, idle_s: 1, cpu_s: 2, agent_label: 'Motor · Claude Sonnet',
    current_step: '🎭 A executar com Claude Sonnet…', plan: {}, steps: ['🚀 A iniciar'], progress_events: [], partial_text: '',
    todos, typical_s: [1980, 3600], resumed: true };
  try {
    for (const [w, h, name] of [[1440, 900, 'pc'], [820, 1180, 'tablet'], [390, 844, 'tel']]) {
      const context = await browser.newContext({ viewport: { width: w, height: h } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await context.route('**/sw.js', r => r.fulfill({ contentType: 'application/javascript', body: '// test' }));
      await context.route('**/ui/app.js*', r => r.fulfill({ contentType: 'application/javascript; charset=utf-8', body: appJs }));
      await context.route('**/ui/app.css*', r => r.fulfill({ contentType: 'text/css; charset=utf-8', body: appCss }));
      await context.route('**/api/**', route => {
        const u = new URL(route.request().url());
        if (u.pathname === '/api/chats') return route.fulfill({ json: { chats: [{ id: chat.id, title: chat.title, project: 'nas', engine: 'auto', archived: false, msg_count: 3, updated_at: 9e9, activity: { state: 'running' } }], archived_chats: [], folders: [] } });
        if (u.pathname === '/api/chat') return route.fulfill({ json: { chat } });
        if (u.pathname === '/api/chat/job') return route.fulfill({ json: { chat_same: true, job, queue: [] } });
        if (u.pathname === '/api/version') return route.fulfill({ json: { hash: 'fixture' } });
        if (u.pathname === '/api/orchestrator/thoughts') return route.fulfill({ json: { thoughts: [], now: 'OK' } });
        if (u.pathname === '/api/status') return route.fulfill({ json: { fleet: [], fleet_summary: { fleet: [] } } });
        if (u.pathname === '/api/models') return route.fulfill({ json: { models: [] } });
        if (route.request().method() !== 'GET') throw new Error('Escrita inesperada: ' + u.pathname);
        return route.fulfill({ json: {} });
      });
      await page.goto(BASE);
      await page.waitForSelector('.live-work-bubble .live-todos li');
      const live = page.locator('.live-work-bubble .live-todos');
      assert.equal(await live.locator('summary').innerText(), 'Tarefas 1/3');
      assert.deepEqual(await live.locator('li').evaluateAll(xs => xs.map(x => x.dataset.st)), ['done', 'now', 'todo']);
      assert.equal(await live.locator('li b').count(), 0, 'o texto das tarefas é escapado');
      assert.match(await page.locator('.live-work-timer').innerText(), /12m34s$/);
      assert.match(await page.locator('.live-work-bubble .step-sub').innerText(), /nesta pasta costuma levar 33–60 min/);
      const head = await page.locator('.live-work-head').boundingBox(), timer = await page.locator('.live-work-timer').boundingBox();
      assert.ok(timer.x >= head.x && timer.x + timer.width <= head.x + head.width + 1, name + ': o relógio sai do cabeçalho');
      assert.match(await page.locator('.live-turn .turn-foot, .turn-foot').last().innerText(), /mesma sessão, retomada/);
      assert.equal(await page.locator('.msg-todos summary').innerText(), 'Tarefas 3/3');
      // Nada sai da coluna: a tarefa comprida quebra a linha em vez de alargar o ecrã.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, name + ': overflow horizontal de ' + overflow + 'px');
      const box = await live.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= w + 1, name + ': lista fora do ecrã');
      assert.deepEqual(errors, []);
      if (process.argv[2]) await page.screenshot({ path: path.join(process.argv[2], 'todos-' + name + '.png') });
      console.log('ok', name);
      await context.close();
    }
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
