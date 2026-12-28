// Clica em todos os botões da estação. As APIs são todas intercetadas: nada chega ao Maestro real.
// NODE_PATH=/pasta/node_modules CHROME_PATH=/caminho/chrome node tests/test_station_browser.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const ui = f => fs.readFileSync(path.join(__dirname, '..', 'ui', f), 'utf8');

const now = Date.now() / 1000;
const DATA = {
  '/api/station': { schema_version: 1, paused: false, checked_at: now,
    queue: [{ id: 'q1', chat_id: 'c1', status: 'queued', reason: 'evaluating', title: 'Em fila' }, { id: 'q2', chat_id: 'c2', status: 'interrupted', reason: 'interrupted', title: 'Interrompida' }, { id: 'q3', chat_id: 'c3', status: 'running', reason: '', title: 'A correr' }],
    workers: [{ chat_id: 'c3', id: 'w', title: 'Escrever código', status: 'running', model: 'codex', room: 'engineering', agent: 'Codex', turn_id: 't3', acts: [{ kind: 'action', ts: now, text: "A executar comando: /bin/bash -lc 'python3 -m unittest'" }], step: '', depends_on: [] }] },
  '/api/chat/job': { job: { status: 'running', elapsed_s: 65, todos: [{ text: 'Ler o código', status: 'completed' }, { text: 'Corrigir o erro', status: 'in_progress' }], progress_events: [{ kind: 'update', text: 'Encontrei a causa.' }] } },
  '/api/station/talk': {
    missions: [{ id: 'm1', chat_id: 'c8', title: 'Corrigir o turno', running: false, ts: now, messages: [
      { id: 'm1:1', ts: now - 900, source: { name: 'Maestro', room: 'command' }, to: [{ name: 'DeepSeek', room: 'research', node: 'a' }], kind: 'order', text: 'Procurar a causa\nSó leitura' },
      { id: 'm1:2', ts: now - 800, source: { name: 'DeepSeek', room: 'research', node: 'a' }, to: [{ name: 'Codex', room: 'engineering', node: 'b' }], kind: 'result', text: '**Está** no turno.' }] }],
    completed: [{ id: 'd1', chat_id: 'c9', title: 'Auditoria do Pulso', objective: 'Verifica o Pulso e serviços', status: 'done', agent: 'Antigravity', ts: now - 300, elapsed_s: 95,
      summary: 'O Pulso está saudável e sem alertas abertos.',
      resolution: 'O Pulso está saudável e sem alertas abertos.\n\nDetalhes adicionais verificados: contentores todos ativos e discos com margem suficiente para a semana inteira.' }],
    reports: [{ id: 'pulse:2026-12-26', kind: 'pulse', title: 'Revisão semanal do Pulso · 2026-12-26', status: 'done', ts: now - 1200, agent: 'Codex', chat_id: 'c8',
      summary: 'Gluetun estabilizado e sem falhas novas.', text: 'Gluetun estabilizado e sem falhas novas.' }],
  },
  '/api/orchestrator/thoughts': { now: '1 a correr', thoughts: [{ ts: now - 900, req: 'Corrigir', text: 'escolhi Codex: livre' }] },
  '/api/schedules': { schedules: [{ id: 's1', name: 'Legado', kind: 'maestro_prompt', time_hhmm: '09:00', target: 'Ver discos', enabled: true, last_result: 'Executado pelo Maestro' }, { id: 's2', name: 'Real', kind: 'maestro_prompt', time_hhmm: '10:00', target: 'Resumo', enabled: true, execute_real: true, last_result: 'Missão queued · chat-abc' }, { id: 's3', name: 'Antiga', kind: 'ha_check', time_hhmm: '02:00', target: 'x', enabled: true }] },
  '/api/local/status': { state: 'available', reason: '', models: [{ name: 'qwen:4b', size: 3e9 }], busy: false, game_mode: false },
  '/api/local/assistants': { assistants: [{ id: 'a1', name: 'Ajudante', system: 'Ajuda', model_id: 'local:qwen:4b', memory: true }] },
  '/api/folders': { folders: [{ id: 'nas', name: 'NAS' }, { id: 'casa', name: 'Casa' }] },
  '/api/chats': { chats: [{ id: 'c9', title: 'Conversa', updated_at: now, archived: false }] },
  '/api/station/home': { ok: true, checked_at: now, entities: [{ entity_id: 'switch.q', name: 'Qidi Plus 4', state: 'off', controllable: true }, { entity_id: 'sensor.t', name: 'Temperatura', state: '21', unit: '°C', controllable: false }] },
  '/api/station/nas': { checked_at: now, errors: {}, host: { memory_total: 12e9, memory_available: 6e9 }, storage: [{ mount: '/', total: 1e11, available: 1e10, used: 9e10 }], containers: [{ name: 'caddy', state: 'running', status: 'Up' }, { name: 'mau', state: 'running', status: 'Up (unhealthy)' }] },
  '/api/media/queue': { queue: [], recent: [{ title: 'Filme', year: 2026, status_label: 'Disponível' }], errors: [], updated_at: now },
};

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const mobile of process.argv[2] ? [process.argv[2] === 'movel'] : [false, true]) {
      const page = await (await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } })).newPage();
      page.setDefaultTimeout(5000);
      const errors = []; let posts = [], down = false; page.on('pageerror', e => errors.push(e.stack));
      await page.route('**/*', route => {
        const u = new URL(route.request().url()), p = u.pathname;
        if (p === '/station') return route.fulfill({ contentType: 'text/html', body: ui('station.html') });
        if (p === '/ui/station.js') return route.fulfill({ contentType: 'text/javascript', body: ui('station.js') });
        if (p === '/ui/station.css') return route.fulfill({ contentType: 'text/css', body: ui('station.css') });
        if (route.request().method() === 'POST') {
          posts.push([p, route.request().postDataJSON()]);
          return route.fulfill({ json: p === '/api/chat/new' ? { chat: { id: 'novo' } } : p === '/api/upload' ? { path: '/pastes/foto.png' } : p === '/api/paste-file' ? { path: '/docs/notas.md', chars: 4 } : p === '/api/schedules/run' ? { ok: true, result: 'Missão queued · chat-xyz' } : { ok: true } });
        }
        if (down) return route.fulfill({ status: 500, json: { error: 'Avaria de teste' } });
        return DATA[p] ? route.fulfill({ json: DATA[p] }) : route.fulfill({ contentType: 'text/html', body: '<p>outra página</p>' });
      });
      const open = async () => { await page.goto('http://station.test/station'); await page.waitForFunction(() => document.querySelector('#active').textContent === '1'); };
      const btn = (n, where = '#drawer') => page.locator(where).getByRole('button', { name: n, exact: true }).first();
      const sent = async (route, check = () => true) => { for (let i = 0; i < 40 && !posts.some(p => p[0] === route); i++) await page.waitForTimeout(50); const hit = posts.find(p => p[0] === route); assert.ok(hit && check(hit[1]), route + ' ' + JSON.stringify(posts)); posts = []; };
      const yes = () => page.locator('#askYes').click(), said = t => page.waitForFunction(x => !document.querySelector('#notice').hidden && document.querySelector('#noticeText').textContent.includes(x), t);
      const dock = n => page.locator(`.dock [data-open=${n}]`).click(), shut = async () => { await page.locator('#close').click(); assert.ok(await page.locator('#drawer').isHidden()); };
      await open();

      // A missão a correr mostra a tarefa atual na sala, no cartão e no painel
      await page.waitForFunction(() => document.querySelector('#labels [data-room=engineering] span').textContent === 'Corrigir o erro');
      if (!mobile) { await page.locator('#missions .card').click(); assert.equal(await page.locator('#drawerTitle').innerText(), 'Engenharia'); }
      else await page.locator('#labels [data-room=engineering]').click();
      assert.match(await page.locator('#workers').innerText(), /Encontrei a causa[\s\S]*Ler o código[\s\S]*Corrigir o erro/); await shut();

      // Passar o rato (ou tocar, no telemóvel) diz quem é e o que faz
      await page.locator('#labels [data-room=engineering]').click(); await page.waitForTimeout(2200);
      const where = await page.evaluate(() => { const p = crew.engineering[0], r = world.rooms.engineering; return [cam.x + (r[0] + p.x) * cam.s, cam.y + (r[1] + p.y - 8) * cam.s]; });
      await page.mouse.move(...where); await page.locator('#tip', { hasText: 'Codex' }).waitFor(); assert.match(await page.locator('#tip').innerText(), /A correr testes[\s\S]*Encontrei a causa[\s\S]*Tarefa 2 de 2: Corrigir o erro/);
      assert.deepEqual(await page.evaluate(() => ['docker logs --tail 5 kavita 2>&1', 'docker restart nextcloud; occ upgrade', 'docker restart kavita', 'set -euo pipefail; umask 077\nB=/srv/x/antes; mkdir -p $B'].map(t => act({ text: 'A executar comando: ' + t }).text)), ['A ler os registos de kavita', 'A atualizar o Nextcloud', 'A arrancar kavita', 'A correr: mkdir -p $B']);
      await page.mouse.move(2, 300); assert.ok(await page.locator('#tip').isHidden()); await shut();

      // Orientar um agente do plano, e ver as ações dele
      await page.locator('#labels [data-room=engineering]').click(); assert.match(await page.locator('#workers .did').innerText(), /A correr testes/);
      await btn('Orientar').click(); await page.fill('#askInput', 'Vê o y'); await yes(); await sent('/api/chat/subchat/guide', b => b.turn_id === 't3' && b.node_id === 'w' && b.text === 'Vê o y'); await said('entregue'); await shut();

      // Dois trabalhadores na mesma sala têm aspeto individual diferente
      const distinctLooks = await page.evaluate(() => {
        const a = personLook({ id: 'w1', agent: 'Codex', model: 'codex:gpt-6.1-sol' }, 'engineering', 0);
        const b = personLook({ id: 'w2', agent: 'Claude Sonnet', model: 'sonnet' }, 'engineering', 1);
        const c = personLook({ id: 'w3', agent: 'Codex', model: 'codex:gpt-6.1-sol' }, 'engineering', 2);
        return JSON.stringify(a) !== JSON.stringify(b) && JSON.stringify(a) !== JSON.stringify(c);
      });
      assert.ok(distinctLooks, 'individuos na mesma sala devem ser visualmente distintos');

      // Histórico e reportes: missões decorridas, resoluções, reportes e diálogo entre agentes
      await dock('talk');
      await page.getByText('Auditoria do Pulso').waitFor();
      await page.getByText('Revisão semanal do Pulso · 2026-12-26').waitFor();
      await btn('Ler tudo').click();
      await page.getByText(/Detalhes adicionais verificados/).waitFor();
      await page.locator('#talkTabs [data-tab=reports]').click();
      assert.ok(await page.locator('#talkCompletedWrap').isHidden());
      await page.locator('#talkTabs [data-tab=all]').click();
      await page.getByText('Escolhi Codex: livre').waitFor(); await page.locator('details summary').click();
      const msg = page.locator('.msg').nth(1); assert.match(await msg.innerText(), /DeepSeek[\s\S]*Codex \(Engenharia\)[\s\S]*Está no turno/); await msg.click(); assert.equal(await msg.getAttribute('aria-expanded'), 'true');
      await btn('Rever na estação').click(); assert.ok(await page.locator('#drawer').isHidden());
      await page.locator('.balloon', { hasText: 'Maestro para DeepSeek' }).waitFor();
      await page.locator('.balloon', { hasText: 'DeepSeek para Codex' }).waitFor({ timeout: 20000 });
      await page.waitForFunction(() => couriers.some(c => !c.boss && c.room === 'engineering'));
      await page.locator('#noticeAction').click(); assert.ok(await page.locator('#notice').isHidden());

      // Todas as salas abrem, com título e explicação
      for (const id of ['command', 'research', 'engineering', 'security', 'laboratory', 'archive', 'home', 'nas', 'media']) {
        await page.locator(`#labels [data-room=${id}]`).click(); assert.ok((await page.locator('#roomAbout').innerText()).length > 20, id);
        assert.equal(await page.locator('#drawerTitle').innerText(), await page.locator(`#labels [data-room=${id}] strong`).textContent()); await shut();
      }
      // «Ver tudo» repõe sempre a vista
      const at = () => page.locator('#labels [data-room=command]').evaluate(e => e.style.transform); await page.waitForTimeout(2200); const home = await at();
      await page.mouse.move(mobile ? 195 : 700, 420); await page.mouse.wheel(0, -600); await page.waitForTimeout(1200); assert.notEqual(await at(), home);
      await page.locator('#all').click(); await page.waitForTimeout(2200); assert.equal(await at(), home);
      if (!mobile) { await page.locator('#zoomIn').click(); await page.waitForTimeout(700); assert.notEqual(await at(), home); await page.locator('#zoomOut').click(); await page.locator('#all').click(); await page.waitForTimeout(1500); }

      // Fila
      await dock('queue');
      await btn('Retomar').click(); await sent('/api/chat/queue/retry', b => b.task_id === 'q2'); await said('volta à fila');
      await btn('Cancelar').click(); await page.locator('#askNo').click(); await page.waitForTimeout(150); assert.equal(posts.length, 0);
      await btn('Cancelar').click(); await yes(); await sent('/api/chat/queue/cancel', b => b.task_id === 'q1');
      await btn('Avançar já').click(); await yes(); await sent('/api/chat/queue/force', b => b.task_id === 'q1');
      await btn('Parar').click(); await yes(); await sent('/api/chat/stop', b => b.id === 'c3');
      await btn('Pausar fila').click(); await sent('/api/queue/policy', b => b.paused === true); await said('pausa');
      await btn('Ver missões decorridas e reportes').click(); assert.equal(await page.locator('#drawerTitle').innerText(), 'Histórico e reportes'); await shut();

      // Rotinas
      await dock('routines');
      await btn('Ativar').click(); await yes(); await sent('/api/schedules/save', b => b.id === 's1' && b.execute_real && b.enabled); await said('Rotina ativa');
      await btn('Correr agora').click(); await yes(); await sent('/api/schedules/run', b => b.id === 's1'); await said('enviada para a fila'); assert.ok(await page.locator('#noticeAction').isVisible());
      await btn('Pausar').click(); await sent('/api/schedules/toggle', b => b.id === 's2' && !b.delete);
      await btn('Apagar').click(); await yes(); await sent('/api/schedules/toggle', b => b.delete === true);
      await btn('Editar').click(); assert.equal(await page.locator('#routineName').inputValue(), 'Legado'); await btn('Cancelar').click();
      await btn('Criar rotina').click(); await page.fill('#routineName', 'Nova'); await page.fill('#routineText', 'Faz'); for (const d of ['ter', 'qui', 'sáb', 'dom']) await page.locator('#routineDays').getByText(d).click(); await page.check('#approveRoutine'); await btn('Guardar rotina').click(); await sent('/api/schedules/save', b => b.name === 'Nova' && !b.id && b.days.join() === '0,2,4'); await shut();

      // Chat local
      await dock('crew');
      await btn('Editar').click(); assert.equal(await page.locator('#profileModel').inputValue(), 'local:qwen:4b'); await btn('Guardar personagem').click(); await sent('/api/local/assistant/save', b => b.id === 'a1'); await said('guardada');
      await btn('Apagar').click(); await yes(); await sent('/api/local/assistants/delete', b => b.kind === 'assistants' && b.id === 'a1'); await shut();

      // Casa: só envia depois de confirmar, e com o estado esperado
      await page.locator('#labels [data-room=home]').click(); await page.locator('#devices .switch button').click(); await yes(); await sent('/api/station/home/action', b => b.action === 'turn_on' && b.expected_state === 'off'); await said('aceite');
      await page.check('#showSensors'); await page.getByText('Temperatura').waitFor(); await btn('Atualizar').click();
      await btn('Nova missão').click(); assert.equal(await page.locator('#project').inputValue(), 'casa');

      // Contentores: reiniciar pede confirmação
      await shut(); await page.locator('#labels [data-room=nas]').click(); await btn('Reiniciar').click(); await yes(); await sent('/api/container/action', b => b.action === 'restart');
      await btn('Registos').click(); await sent('/api/container/action', b => b.action === 'logs'); await btn('Nova missão').click();

      // Missão: vai para a fila e mostra o caminho para a conversa
      await page.fill('#objective', 'Teste');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      await page.setInputFiles('#files', [{ name: 'foto.png', mimeType: 'image/png', buffer: png }, { name: 'a.gif', mimeType: 'image/gif', buffer: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') }, { name: 'notas.md', mimeType: 'text/markdown', buffer: Buffer.from('olá') }]);
      await page.waitForFunction(() => document.querySelectorAll('.file[data-busy=false]').length === 3); assert.deepEqual(posts.filter(p => p[0] === '/api/upload').map(p => p[1].data_url.slice(0, 15)).sort(), ['data:image/jpeg', 'data:image/png;']);
      await page.getByRole('button', { name: 'Tirar a.gif' }).click(); posts = [];
      await page.evaluate(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'colada.png', { type: 'image/png' })); dispatchEvent(new ClipboardEvent('paste', { clipboardData: d })); }); await sent('/api/upload');
      await btn('Enviar missão').click(); await sent('/api/chat/send', b => posts.some(p => p[0] === '/api/chat/new') && b.images.length === 2 && b.docs[0].path === '/docs/notas.md');
      await said('Missão enviada'); assert.equal(await page.locator('#drawerTitle').innerText(), 'Fila de trabalho');
      await page.keyboard.press('Escape'); assert.ok(await page.locator('#drawer').isHidden());

      // Falha de ligação fica à vista
      down = true; await page.waitForFunction(() => document.querySelector('#connection').dataset.bad === 'true', null, { timeout: 9000 }); await said('Avaria de teste');
      down = false; await page.waitForFunction(() => document.querySelector('#connection').dataset.bad === 'false', null, { timeout: 9000 });

      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'transborda');
      await dock('queue'); await btn('Ver conversa').click(); await page.waitForURL('http://station.test/'); assert.match(await page.evaluate(() => sessionStorage.getItem('maestro_resume_state')), /c1/);
      assert.deepEqual(errors, []); console.log(mobile ? 'telemóvel ok' : 'computador ok');
    }
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
