// All APIs are intercepted BEFORE navigation. Zero live chat writes.
// NODE_PATH=/home/hubert/Despensa/node_modules node tests/test_live_typewriter.cjs
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BASE = 'http://127.0.0.1:8109/';
const ROOT = path.resolve(__dirname, '..');

function localAsset(name) {
  return execFileSync('python3', [
    '-c',
    'import sys; sys.path.insert(0, sys.argv[1]); import maestro_web; print(maestro_web.ui_file(sys.argv[2]))',
    ROOT,
    name,
  ], { maxBuffer: 12 * 1024 * 1024 }).toString();
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || os.homedir() + '/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const appJs = localAsset('app.js');
  const appCss = localAsset('app.css');

  try {
    // 1. Test live typewriter progression + visual snapshots across desktop (code style) and mobile
    for (const cfg of [
      { name: 'desktop-code', mobile: false, style: 'code', world: '' },
      { name: 'desktop-scifi', mobile: false, style: 'prose', world: 'scifi' },
      { name: 'mobile-code', mobile: true, style: 'code', world: '' },
    ]) {
      const context = await browser.newContext({
        viewport: cfg.mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        reducedMotion: 'no-preference',
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.stack || e.message));

      const chat = {
        id: 'chat-tw-1',
        title: 'Typewriter Test',
        project: 'nas',
        engine: 'auto',
        archived: false,
        messages: [
          { role: 'user', text: 'Investiga o erro de áudio no BlogArtifex e explica passo a passo.', ts: 1000, turn_id: 'turn-1' }
        ]
      };

      const jobState = {
        task_id: 'turn-1',
        chat_id: 'chat-tw-1',
        status: 'running',
        elapsed_s: 42,
        idle_s: 1,
        cpu_s: 3.4,
        agent_label: 'Motor · Antigravity (gemini-4-hydrogen-high)',
        maestro_label: 'Antigravity',
        current_step: '💭 A inspecionar logs do serviço BlogArtifex…',
        plan: {
          domain: 'Web & Design (DungenLabs / Portfólio)',
          dimension: 'Média (Execução Cirúrgica)',
          agents: ['Antigravity (Gemini)'],
          reason: 'Leitura direta de logs e correção cirúrgica com custo zero de quota externa.'
        },
        steps: [
          '🚀 A iniciar orquestração Maestro…',
          '⚙️ A executar: "Check Lectoria chunks.js"',
          '💭 Vou verificar a fila de pré-carregamento em ReadAloud.js antes de editar.'
        ],
        progress_events: [
          { kind: 'update', text: 'A analisar `ReadAloud.js` e o lock em `voiceService.js`…', ts: 1001 },
          { kind: 'action', text: 'A ler ficheiro: ReadAloud.js', ts: 1002 }
        ],
        partial_text:
          'Encontrei duas causas a interagir no erro `The reader is busy`:\n\n' +
          '1. **Condição de corrida no prefetch**: em `src/components/ReadAloud.js`, `passage(index)` inicia o prefetch antes do pedido principal.\n\n' +
          'Estou agora a validar a ordem de arranque do worker 🧭 para confirmar que o primeiro bloco nunca perde o lock para o seguinte.'
      };

      await context.route('**/sw.js', r => r.fulfill({ contentType: 'application/javascript', body: '// test' }));
      await context.route('**/ui/app.js*', r => r.fulfill({ contentType: 'application/javascript; charset=utf-8', body: appJs }));
      await context.route('**/ui/app.css*', r => r.fulfill({ contentType: 'text/css; charset=utf-8', body: appCss }));
      await context.route('**/api/**', async route => {
        const u = new URL(route.request().url());
        if (u.pathname === '/api/chats') return route.fulfill({ json: { chats: [{ id: chat.id, title: chat.title, project: 'nas', engine: 'auto', archived: false, msg_count: 1, updated_at: 9e9, activity: { state: 'running' } }], archived_chats: [], folders: [] } });
        if (u.pathname === '/api/chat') return route.fulfill({ json: { chat } });
        if (u.pathname === '/api/chat/job') return route.fulfill({ json: { chat_same: true, job: jobState, queue: [] } });
        if (u.pathname === '/api/version') return route.fulfill({ json: { hash: 'fixture' } });
        if (u.pathname === '/api/orchestrator/thoughts') return route.fulfill({ json: { thoughts: [], now: 'OK' } });
        if (u.pathname === '/api/status') return route.fulfill({ json: { fleet: [], fleet_summary: { fleet: [] } } });
        if (u.pathname === '/api/models') return route.fulfill({ json: { models: [] } });
        if (route.request().method() !== 'GET') throw new Error('Unexpected write: ' + u.pathname);
        return route.fulfill({ json: {} });
      });

      await page.addInitScript(({ style, world }) => {
        if (window !== window.top) return;
        localStorage.setItem('maestro_chat_style', JSON.stringify({ 'chat-tw-1': style }));
        if (world) {
          const prefs = JSON.parse(localStorage.getItem('maestro_prefs') || '{}');
          prefs.world = world;
          localStorage.setItem('maestro_prefs', JSON.stringify(prefs));
        }
      }, cfg);

      await page.goto(BASE);
      await page.waitForSelector('.live-work-bubble');

      // Immediately after first paint, typewriter should be mid-stream (not snapped instantaneously)
      const early = await page.evaluate(() => {
        const lp = document.querySelector('.live-partial');
        const tl = document.querySelector('.live-partial .lp-tail');
        const prog = document.querySelector('.live-progress-current');
        return {
          lpTyping: lp?.getAttribute('data-typing'),
          tailLen: (tl?.textContent || '').length,
          stableCount: document.querySelectorAll('.live-partial .lp-stable > *').length,
          progTyping: prog?.getAttribute('data-typing'),
          bubbleTyping: document.querySelector('.live-work-bubble')?.classList.contains('is-typing')
        };
      });
      console.log(cfg.name, 'early:', early);

      // Wait briefly (~220ms) and verify mid-stream progression + capture visual screenshot while typing
      await page.waitForTimeout(220);
      const mid = await page.evaluate(() => {
        const tl = document.querySelector('.live-partial .lp-tail');
        const st = document.querySelector('.live-partial .lp-stable');
        return {
          len: (st?.textContent || '').length + (tl?.textContent || '').length,
          hasReplacementChar: ((st?.textContent || '') + (tl?.textContent || '')).includes('\uFFFD'),
          lpTyping: document.querySelector('.live-partial')?.getAttribute('data-typing')
        };
      });
      assert.equal(mid.hasReplacementChar, false, 'Must never split surrogate pairs / emojis');

      if (cfg.name === 'desktop-code') {
        await page.screenshot({ path: '/tmp/maestro-tw-mid-desktop.png' });
      }

      // Wait for typewriter to finish the chunk cleanly
      await page.waitForFunction(() => {
        const lp = document.querySelector('.live-partial');
        const prog = document.querySelector('.live-progress-current');
        return lp && lp.getAttribute('data-typing') !== 'true' &&
               prog && prog.getAttribute('data-typing') !== 'true' &&
               (document.querySelector('.live-partial .lp-tail')?.textContent || '').includes('para o seguinte.');
      }, { timeout: 6000 });

      const settled = await page.evaluate(() => {
        const prog = document.querySelector('.live-progress-current');
        const lp = document.querySelector('.live-partial');
        const tail = document.querySelector('.live-partial .lp-tail');
        const stable = document.querySelector('.live-partial .lp-stable');
        const tailStyle = tail ? getComputedStyle(tail) : null;
        const stableP = stable ? stable.querySelector('.rich-p') : null;
        const stableStyle = stableP ? getComputedStyle(stableP) : null;
        return {
          progHasCodeTag: !!prog?.querySelector('code.inline-code'),
          stableHtmlLen: stable?.innerHTML.length || 0,
          tailText: tail?.textContent || '',
          tailFontSize: tailStyle?.fontSize,
          stableFontSize: stableStyle?.fontSize,
          latestStep: document.querySelector('.live-steps-feed .step-row.latest span:last-child')?.textContent
        };
      });
      console.log(cfg.name, 'settled:', settled);
      assert.equal(settled.progHasCodeTag, true, 'Progress update should render inline markdown code after typing completes');
      assert.equal(settled.tailFontSize, settled.stableFontSize, 'Tail font size must match stable paragraph font size seamlessly');
      assert.ok(settled.latestStep.includes('ReadAloud.js'), 'Latest step should settle completely');

      // Simulate arriving poll chunk appended to partial_text + new progress update + new step
      await page.evaluate(() => {
        // Check that incremental extension keeps already-rendered stable nodes untouched
        window.__firstStableNode = document.querySelector('.live-partial .lp-stable > *');
      });
      jobState.steps.push('✍️ A redigir resposta final…');
      jobState.progress_events.push({ kind: 'update', text: 'Correção aplicada e validada em `ReadAloud.js`.', ts: 1005 });
      jobState.partial_text += '\n\nConfirmado: a fila agora aguarda o bloco ativo antes de iniciar o prefetch.';

      await page.waitForFunction(() => {
        const lp = document.querySelector('.live-partial');
        return lp && lp.getAttribute('data-typing') === 'true';
      }, { timeout: 3000 });

      await page.waitForFunction(() => {
        const lp = document.querySelector('.live-partial');
        return lp && lp.getAttribute('data-typing') !== 'true' &&
          (document.querySelector('.live-partial .lp-tail')?.textContent || '').includes('prefetch.');
      }, { timeout: 5000 });

      const sameFirstNode = await page.evaluate(() => {
        return document.querySelector('.live-partial .lp-stable > *') === window.__firstStableNode;
      });
      assert.equal(sameFirstNode, true, 'Existing stable markdown blocks must not be recreated on new chunks');

      await page.screenshot({ path: '/tmp/maestro-tw-' + cfg.name + '.png' });
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. Test prefers-reduced-motion: reduce (immediate reveal, no typing loop)
    {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.stack || e.message));
      const chat = { id: 'chat-rm', title: 'RM', project: 'nas', engine: 'auto', archived: false, messages: [{ role: 'user', text: 'hi', ts: 1, turn_id: 't-rm' }] };
      const job = {
        task_id: 't-rm', chat_id: 'chat-rm', status: 'running', elapsed_s: 3, idle_s: 0,
        agent_label: 'Motor · Antigravity', current_step: 'A testar…',
        steps: ['A testar…'], progress_events: [{ kind: 'update', text: 'Estado `ok` imediato.', ts: 2 }],
        partial_text: 'Texto imediato em modo movimento reduzido.'
      };
      await context.route('**/sw.js', r => r.fulfill({ contentType: 'application/javascript', body: '// test' }));
      await context.route('**/ui/app.js*', r => r.fulfill({ contentType: 'application/javascript; charset=utf-8', body: appJs }));
      await context.route('**/ui/app.css*', r => r.fulfill({ contentType: 'text/css; charset=utf-8', body: appCss }));
      await context.route('**/api/**', async route => {
        const u = new URL(route.request().url());
        if (u.pathname === '/api/chats') return route.fulfill({ json: { chats: [{ id: chat.id, title: chat.title, project: 'nas', engine: 'auto', archived: false, msg_count: 1, updated_at: 9e9, activity: { state: 'running' } }], archived_chats: [], folders: [] } });
        if (u.pathname === '/api/chat') return route.fulfill({ json: { chat } });
        if (u.pathname === '/api/chat/job') return route.fulfill({ json: { chat_same: true, job, queue: [] } });
        if (u.pathname === '/api/version') return route.fulfill({ json: { hash: 'fixture' } });
        if (u.pathname === '/api/orchestrator/thoughts') return route.fulfill({ json: { thoughts: [], now: 'OK' } });
        if (u.pathname === '/api/status') return route.fulfill({ json: { fleet: [], fleet_summary: { fleet: [] } } });
        if (u.pathname === '/api/models') return route.fulfill({ json: { models: [] } });
        return route.fulfill({ json: {} });
      });
      await page.goto(BASE);
      await page.waitForSelector('.live-partial .lp-tail');
      const rm = await page.evaluate(() => ({
        typing: document.querySelector('.live-partial')?.getAttribute('data-typing'),
        tail: document.querySelector('.live-partial .lp-tail')?.textContent,
        progCode: !!document.querySelector('.live-progress-current code.inline-code')
      }));
      console.log('reduced-motion:', rm);
      assert.equal(rm.typing, null);
      assert.equal(rm.tail, 'Texto imediato em modo movimento reduzido.');
      assert.equal(rm.progCode, true);
      assert.deepEqual(errors, []);
      await context.close();
    }

    console.log('ALL LIVE TYPEWRITER TESTS PASSED');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
