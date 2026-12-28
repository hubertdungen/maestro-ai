'use strict';
// Maestro Station: a estação é uma projeção do estado real do Maestro, do NAS e da casa.
// Toda a arte é desenhada aqui por código (própria do Maestro, sem ficheiros de terceiros).
const $ = id => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const small = () => innerWidth <= 900;

const ROOMS = {
  command: { name: 'Comando', color: '#58d3dd', about: 'Onde o Maestro planeia cada missão e a distribui pelas outras salas.' },
  research: { name: 'Investigação', color: '#6fb8ea', about: 'Passos de pesquisa e análise das missões.' },
  engineering: { name: 'Engenharia', color: '#f3a83b', about: 'Passos que escrevem código, criam ficheiros ou fazem alterações.' },
  security: { name: 'Segurança', color: '#ff7b6b', about: 'Passos que reveem e testam o trabalho antes de ser entregue.' },
  laboratory: { name: 'Laboratório', color: '#b69cff', about: 'Modelos de IA que correm no teu PC fixo, através do Ollama.' },
  archive: { name: 'Arquivo', color: '#7fd9a8', about: 'Passos que juntam os resultados e escrevem a resposta final.' },
  home: { name: 'Casa', color: '#ffd27a', about: 'Impressoras, tomadas e luzes do Home Assistant.' },
  nas: { name: 'Pavilion-NAS', color: '#6be0a0', about: 'Contentores, discos e memória do servidor.' },
  media: { name: 'Media', color: '#ec8fbd', about: 'Downloads do Sonarr e do Radarr.' },
};
const PROJECT = { home: 'casa', nas: 'nas', media: 'media' };

// ───────────────────────── Estado ─────────────────────────
let snapshot = null, local = null, profiles = [], schedules = [], chats = [], inventory = {}, inventoryBusy = {};
let live = {}; // por conversa a correr: tarefas, última nota do agente e início
let selected = '', panel = '', submission = null, loading = false, online = null;

function node(tag, text, className) { const n = document.createElement(tag); if (text != null) n.textContent = text; if (className) n.className = className; return n; }
let noticeTimer;
function notice(text, { bad = false, label = '', run = null, keep = false } = {}) {
  $('noticeText').textContent = text; $('notice').dataset.bad = String(bad); $('notice').hidden = false;
  const b = $('noticeAction'); b.hidden = !run; b.textContent = label; b.onclick = run;
  clearTimeout(noticeTimer); if (!keep) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, run || bad ? 12000 : 5000);
}
const fail = e => notice(e.name === 'TimeoutError' ? 'O NAS não respondeu a tempo. Tenta outra vez.' : e.message, { bad: true });
function button(text, fn, className) {
  const b = node('button', text, className); b.type = 'button';
  b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { fail(e); } finally { b.disabled = false; } };
  return b;
}
function ask(text, yes, input) {
  const d = $('ask'); $('askInput').hidden = !input; $('askInput').value = ''; $('askText').textContent = text; $('askYes').textContent = yes; d.returnValue = ''; d.showModal();
  return new Promise(done => { d.onclose = () => done(d.returnValue === 'yes'); $('askYes').onclick = () => d.close('yes'); $('askNo').onclick = () => d.close(''); });
}
async function steer(w) { // orientar: a um agente do plano, ou à missão inteira quando só há um
  if (!await ask('O que queres dizer a «' + (w.turn_id && w.title ? w.title : missionName(w.chat_id)) + '»?', 'Enviar', true)) return;
  const text = $('askInput').value.trim(); if (!text) return notice('Escreve primeiro a orientação.', { bad: true });
  const key = Date.now() + '-' + Math.random();
  if (w.turn_id) { await api('/api/chat/subchat/guide', { id: w.chat_id, turn_id: w.turn_id, node_id: w.id, text, request_id: key }); notice('Orientação entregue. O agente lê-a no próximo passo.'); }
  else { const { chat } = await api('/api/chat/job?id=' + encodeURIComponent(w.chat_id)); await api('/api/chat/send', { id: w.chat_id, project: chat.execution_project || chat.project, engine: chat.engine || 'auto', text, images: [], docs: [], request_id: key, steer: true, async: true }); notice('Orientação enviada. A missão continua com ela.'); }
  await refresh();
}
async function api(path, body, wait = 20000) {
  const opts = { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(wait) };
  if (body !== undefined) Object.assign(opts, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Maestro-Action': '1' }, body: JSON.stringify(body) });
  const r = await fetch(path, opts); let d;
  try { d = await r.json(); } catch { throw Error('O NAS respondeu com um erro (HTTP ' + r.status + ').'); }
  if (!r.ok || d.ok === false) throw Error(d.error || 'O NAS respondeu com um erro (HTTP ' + r.status + ').');
  return d;
}
function openChat(id) {
  try { sessionStorage.setItem('maestro_resume_state', JSON.stringify({ chatId: id, mod: 'chat' })); localStorage.setItem('maestro_last_chat', id); } catch { /* armazenamento bloqueado */ }
  location.href = '/';
}
const STATUS = { running: 'Em execução', queued: 'Em fila', interrupted: 'Interrompida', blocked: 'Bloqueada', done: 'Concluída', failed: 'Falhou', stopped: 'Parada', cancelled: 'Cancelada', pending: 'À espera', on: 'Ligado', off: 'Desligado', unavailable: 'Indisponível', unknown: 'Desconhecido' };
const REASON = { evaluating: 'À espera de vez', capacity: 'À espera de um motor livre', dependency: 'À espera de outra tarefa', interrupted: 'O trabalho foi interrompido a meio' };
const status = s => STATUS[s] || s || 'À espera';
const isPlug = e => e.controllable;
const lights = () => ((inventory.home || {}).entities || []).filter(isPlug);
const containers = () => (inventory.nas || {}).containers || [];
const sick = c => /unhealthy|restarting|dead/i.test(c.status + ' ' + c.state);
const crewIn = id => ((snapshot || {}).workers || []).filter(w => w.room === id && w.status === 'running');
const pcOn = () => !!local && local.state === 'available';
const deviceOn = name => lights().some(e => e.name === name && e.state === 'on');

const missionName = id => (chats.find(c => c.id === id) || ((snapshot || {}).queue || []).find(q => q.chat_id === id && q.status === 'running') || {}).title || 'Missão';
const current = w => ((live[w.chat_id] || {}).todos || []).filter(t => t.status === 'in_progress').map(t => t.text)[0];
const clock = s => s < 60 ? Math.round(s) + ' s' : s < 3600 ? Math.floor(s / 60) + ' min' : Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min';
function taskList(todos) { const l = node('ul', null, 'tasks'); l.append(...todos.map(t => node('li', t.text, t.status))); return l; }
function roomLine(id) {
  const n = crewIn(id).length, task = n === 1 && current(crewIn(id)[0]);
  if (task) return task;
  if (n) return n === 1 ? '1 a trabalhar' : n + ' a trabalhar';
  if (id === 'home' && lights().length) return lights().filter(e => e.state === 'on').length + ' de ' + lights().length + ' ligados';
  if (id === 'nas' && containers().length) { const bad = containers().filter(sick).length; return bad ? bad + ' com problemas' : containers().filter(c => c.state === 'running').length + ' de ' + containers().length + ' a correr'; }
  if (id === 'laboratory' && local) return local.game_mode ? 'PC em modo jogo' : pcOn() ? 'PC ligado' : 'PC desligado';
  if (id === 'media' && inventory.media && !inventory.media.error) { const q = (inventory.media.queue || []).length; return q ? q + ' a descarregar' : 'Sem downloads'; }
  return 'Livre';
}

// ───────────────────────── Mundo ─────────────────────────
const WALL = 34, HULL = 18, CUT = 13;
const WIDE = { w: 1010, h: 610, rooms: {
  research: [62, 58, 236, 126], command: [352, 30, 306, 168], engineering: [712, 58, 236, 126],
  security: [40, 254, 218, 122], laboratory: [376, 262, 258, 116], archive: [752, 254, 218, 122],
  home: [82, 442, 252, 122], nas: [388, 442, 234, 122], media: [676, 442, 252, 122] },
  halls: [['research', 'command'], ['command', 'engineering'], ['research', 'security'], ['command', 'laboratory'], ['engineering', 'archive'], ['security', 'laboratory'], ['laboratory', 'archive'], ['security', 'home'], ['laboratory', 'nas'], ['archive', 'media'], ['home', 'nas'], ['nas', 'media']] };
const TALL = { w: 540, h: 960, rooms: {
  command: [117, 26, 306, 160],
  research: [18, 240, 236, 120], engineering: [286, 240, 236, 120],
  laboratory: [18, 420, 236, 116], security: [286, 420, 236, 116],
  nas: [18, 596, 236, 122], archive: [286, 596, 236, 122],
  home: [18, 778, 236, 122], media: [286, 778, 236, 122] },
  halls: [['command', 'research'], ['command', 'engineering'], ['research', 'engineering'], ['research', 'laboratory'], ['engineering', 'security'], ['laboratory', 'security'], ['laboratory', 'nas'], ['security', 'archive'], ['nas', 'archive'], ['nas', 'home'], ['archive', 'media'], ['home', 'media']] };

let world, base, frame, light, crew = {}, animated = [], glows = [], tick = 0;
const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const painter = c => (x, y, w, h, f) => { c.fillStyle = f; c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); };
function octagon(c, x, y, w, h, k) { c.beginPath(); c.moveTo(x + k, y); c.lineTo(x + w - k, y); c.lineTo(x + w, y + k); c.lineTo(x + w, y + h - k); c.lineTo(x + w - k, y + h); c.lineTo(x + k, y + h); c.lineTo(x, y + h - k); c.lineTo(x, y + k); c.closePath(); }
const glow = (x, y, r, color, on = () => 1) => glows.push({ x, y, r, color, on });

function build() {
  world = innerWidth / innerHeight < .85 ? TALL : WIDE;
  base = canvasOf(world.w, world.h); frame = canvasOf(world.w, world.h); light = canvasOf(world.w >> 2, world.h >> 2);
  animated = []; glows = []; things = []; seed = 7;
  const c = base.getContext('2d'), R = painter(c);
  exterior(c, R);
  for (const id in ROOMS) shell(c, R, id, ...world.rooms[id]);
  for (const [a, b] of world.halls) hall(c, R, world.rooms[a], world.rooms[b]);
  for (const id in ROOMS) { const [x, y, w, h] = world.rooms[id]; FURNISH[id](c, R, x, y + WALL, w, h - WALL, ROOMS[id].color); }
}

function shell(c, R, id, x, y, w, h) {
  // Casco da frente: a espessura da estação vista de cima
  c.save(); c.translate(0, HULL); octagon(c, x, y, w, h, CUT); c.fillStyle = '#0c0907'; c.fill(); c.clip();
  R(x, y + h - HULL - 2, w, HULL + 2, '#241d16');
  for (let i = x + 6; i < x + w - 6; i += 17) {
    R(i, y + h - HULL, 3, HULL, '#3d3226'); R(i, y + h - HULL, 1, HULL, '#57493a'); R(i + 5, y + h - 12, 9, 6, '#15100c');
    if (rnd() > .45) R(i + 6, y + h - 11, 2 + rnd() * 5, 2, rnd() > .25 ? '#c97f2c' : '#3f8f98');
  }
  R(x, y + h - 4, w, 4, '#120e0a'); R(x, y + h - 14, w, 1, '#0c0907'); c.restore();
  // Aro
  for (const [inset, color] of [[0, '#0a0806'], [1, '#8d7e69'], [2, '#6a5c4a'], [4, '#3a3026'], [6, '#15110d']]) { octagon(c, x + inset, y + inset, w - inset * 2, h - inset * 2, CUT - inset / 3); c.fillStyle = color; c.fill(); }
  c.save(); octagon(c, x + 7, y + 7, w - 14, h - 14, CUT - 2); c.clip();
  // Chão de chapa
  R(x, y, w, h, '#312b25');
  const top = y + WALL;
  for (let j = 0, fy = top; fy < y + h; fy += 22, j++) for (let i = 0, fx = x + 7; fx < x + w; fx += 26, i++) {
    R(fx, fy, 26, 22, ['#332d26', '#2f2923', '#36302a', '#2d2822'][rnd() * 4 | 0]);
    R(fx, fy, 26, 1, '#443b31'); R(fx, fy, 1, 22, '#3e362d'); R(fx, fy + 21, 26, 1, '#1b1713'); R(fx + 25, fy, 1, 22, '#1b1713');
    R(fx + 2, fy + 2, 1, 1, '#6b5d4b'); R(fx + 23, fy + 19, 1, 1, '#6b5d4b');
    if (rnd() < .1) { R(fx + 6, fy + 5, 14, 12, '#17130f'); for (let g = 0; g < 4; g++) R(fx + 7, fy + 6 + g * 3, 12, 1, '#4c4236'); }
  }
  for (let i = 0; i < w * h / 26; i++) R(x + rnd() * w, top + rnd() * h, 1 + rnd() * 2, 1, rnd() > .55 ? '#00000030' : '#ffe0b010');
  // Parede do fundo
  R(x, y, w, WALL, '#231c16'); R(x, y + 7, w, 3, '#4d4032'); R(x, y + 7, w, 1, '#75654f');
  for (let i = x + 9; i < x + w - 20; i += 28) {
    R(i, y + 11, 25, 18, '#372d23'); R(i, y + 11, 25, 1, '#564736'); R(i, y + 28, 25, 1, '#130f0b'); R(i + 24, y + 11, 1, 18, '#1a1510');
    R(i + 2, y + 24, 6 + rnd() * 10, 1, '#231c16'); if (rnd() > .5) for (let v = 0; v < 3; v++) R(i + 15, y + 14 + v * 3, 7, 1, '#1a1510');
    R(i - 3, y + 9, 3, 22, '#54462f'); R(i - 3, y + 9, 1, 22, '#7a6748'); R(i - 3, y + 15, 3, 2, '#b8752c');
  }
  R(x, y + WALL - 4, w, 2, '#6b5a43'); R(x, y + WALL - 2, w, 2, '#100c09');
  for (let i = 0; i < 9; i++) R(x, top + i, w, 1, 'rgba(0,0,0,' + (.42 - i * .045) + ')');
  R(x + 7, top, 4, h, '#1f1914'); R(x + 11, top, 1, h, '#4a3e30'); R(x + w - 11, top, 4, h, '#1f1914'); R(x + w - 12, top, 1, h, '#4a3e30');
  c.restore();
  // Candeeiros de parede: mais fortes quando a sala trabalha
  const on = () => crewIn(id).length ? 1 : .5;
  for (const f of [.2, .5, .8]) { const lx = x + w * f; R(lx - 7, y + 8, 14, 3, '#ffdb9a'); R(lx - 8, y + 7, 16, 1, '#8d7e69'); glow(lx, y + WALL + 14, w * .3, '#ffb765', on); }
}

function hall(c, R, a, b) {
  const [ax, ay, aw, ah] = a, [bx, by, bw, bh] = b, down = by >= ay + ah;
  if (!down) {
    const x0 = ax + aw - 9, x1 = bx + 9, y = Math.round(Math.min(ay + ah, by + bh) - 48), w = x1 - x0;
    R(x0 + 9, y + 26, w - 18, 14, '#17120d'); for (let i = x0 + 13; i < x1 - 12; i += 12) { R(i, y + 28, 2, 11, '#3d3226'); R(i + 5, y + 32, 4, 2, '#b8752c'); }
    R(x0, y - 10, w, 38, '#0a0806'); R(x0, y - 9, w, 2, '#8d7e69'); R(x0, y - 7, w, 7, '#2b231b');
    for (let i = x0 + 4; i < x1 - 4; i += 9) { R(i, y - 6, 6, 5, '#3d3226'); }
    R(x0, y, w, 24, '#312b25'); for (let i = x0; i < x1; i += 12) R(i, y, 1, 24, '#1b1713'); R(x0, y, w, 2, '#0007'); R(x0, y + 11, w, 2, '#4c4032');
    R(x0, y + 24, w, 2, '#6a5c4a'); R(x0, y + 26, w, 1, '#8d7e69');
    for (const x of [x0 + 1, x1 - 5]) { R(x, y - 6, 4, 30, '#5b4c39'); for (let i = 0; i < 24; i += 6) R(x, y + i, 4, 3, '#c9892f'); }
    glow((x0 + x1) / 2, y + 10, 34, '#ffa64d', () => .7);
  } else {
    const cx = Math.round((Math.max(ax, bx) + Math.min(ax + aw, bx + bw)) / 2), x = cx - 15, y0 = ay + ah - 8, y1 = by + WALL;
    R(x - 5, y0, 40, by + 9 - y0, '#0a0806'); R(x - 4, y0 + 7, 1, by - y0, '#8d7e69'); R(x + 33, y0 + 7, 1, by - y0, '#8d7e69'); R(x - 3, y0, 3, by + 8 - y0, '#4a3e30'); R(x + 30, y0, 3, by + 8 - y0, '#4a3e30');
    R(x, y0, 30, y1 - y0, '#312b25'); for (let j = y0; j < y1; j += 11) { R(x, j, 30, 1, '#1b1713'); R(x + 12, j + 3, 6, 5, '#26201a'); }
    R(x - 4, by + 8, 4, WALL - 8, '#5b4c39'); R(x + 30, by + 8, 4, WALL - 8, '#5b4c39'); R(x - 4, by + 6, 38, 3, '#8d7e69');
    R(x, by + 9, 30, 8, '#0009'); R(x + 11, by + 6, 8, 2, '#ffb14d');
    for (const y of [y0 + 1, y1 - 4]) for (let i = 0; i < 30; i += 6) { R(x + i, y, 3, 3, '#c9892f'); R(x + i + 3, y, 3, 3, '#15100c'); }
    glow(cx, (y0 + y1) / 2, 36, '#ffa64d', () => .7);
  }
}

function exterior(c, R) {
  const panel = (x, y, cols, rows) => { R(x - 2, y + rows * 12, cols * 17 + 4, 3, '#0a0806'); for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) { const px = x + i * 17, py = y + j * 12; R(px, py, 16, 11, '#7a6a52'); R(px + 1, py + 1, 14, 9, '#14223f'); R(px + 1, py + 1, 14, 1, '#3a5a94'); R(px + 5, py + 1, 1, 9, '#294472'); R(px + 10, py + 1, 1, 9, '#294472'); R(px + 1, py + 5, 14, 1, '#294472'); } };
  const mast = (x, y, h) => { R(x, y - h, 2, h, '#75654f'); R(x + 1, y - h, 1, h, '#3a3026'); for (let i = 6; i < h; i += 8) R(x - 3, y - i, 8, 1, '#57493a'); animated.push((D, t) => { if (t % 12 < 6) D(x, y - h - 2, 2, 2, '#ff6b4a'); }); };
  const dish = (x, y) => { R(x + 8, y + 10, 3, 14, '#57493a'); for (let i = 0; i < 9; i++) { const w = Math.round(Math.sqrt(1 - (i / 9) ** 2) * 11); R(x + 10 - w, y + i, w * 2, 1, i < 1 ? '#c9b797' : i < 4 ? '#8d7e69' : '#54483a'); } R(x + 12, y - 6, 1, 8, '#a8967b'); R(x + 11, y - 7, 3, 2, '#ffb14d'); };
  const boom = (x, y, w) => { R(x, y, w, 5, '#2b231b'); R(x, y, w, 1, '#75654f'); for (let i = 0; i < w; i += 7) R(x + i, y + 1, 2, 4, '#4a3e30'); };
  if (world === WIDE) {
    boom(300, 48, 60); boom(650, 48, 60); mast(328, 50, 34); mast(684, 50, 42); mast(120, 60, 30); mast(890, 60, 26);
    dish(200, 36); dish(796, 36);
    boom(0, 214, 90); panel(4, 188, 3, 2); boom(930, 214, 80); panel(954, 188, 3, 2);
    boom(10, 420, 80); panel(4, 426, 4, 5); boom(925, 420, 80); panel(938, 426, 4, 5); panel(270, 210, 4, 2); panel(672, 210, 4, 2);
  } else { mast(60, 240, 40); mast(478, 240, 46); dish(40, 120); dish(470, 130); boom(20, 206, 100); boom(420, 206, 100); panel(24, 168, 4, 3); panel(446, 168, 4, 3); }
}

// ── Peças ──
const shade = (R, x, y, w) => { R(x - 2, y, w + 4, 3, '#0006'); R(x, y + 3, w, 2, '#0003'); };
function box(R, x, y, w, d, h, top = '#5b4d3c', front = '#372d23') { shade(R, x, y + d + h - 1, w); R(x, y, w, d, top); R(x, y, w, 1, '#8d7a5e'); R(x, y + d, w, h, front); R(x, y + d, w, 1, '#1a1510'); R(x, y + d + h - 1, w, 1, '#120e0a'); R(x + w - 1, y, 1, d + h, '#1f1914'); }
function display(R, x, y, w, h, color, on, kind = 'lines') {
  R(x - 2, y - 2, w + 4, h + 4, '#0d0a08'); R(x - 2, y - 2, w + 4, 1, '#75654f'); R(x, y, w, h, '#0b2226');
  glow(x + w / 2, y + h / 2 + 6, w * 1.5 + 12, color, on);
  const s = (x * 13 + y * 7) % 29;
  animated.push((D, t, C) => {
    const v = on(); if (!v) { D(x, y, w, h, '#14110e'); D(x + 1, y + 1, 3, 1, '#2a241c'); return; }
    const m = v > .8 ? t : t >> 3; C.globalAlpha = .28; D(x, y, w, h, color); C.globalAlpha = .55 + v * .45;
    if (kind === 'radar') { const cx = x + w / 2, cy = y + h / 2; C.strokeStyle = color; C.lineWidth = 1; for (const r of [h * .2, h * .42]) { C.beginPath(); C.arc(cx, cy, r, 0, 7); C.stroke(); } C.beginPath(); C.moveTo(cx, cy); C.lineTo(cx + Math.cos(m / 5 + s) * h * .42, cy + Math.sin(m / 5 + s) * h * .42); C.stroke(); D(x + w * .7, y + h * .3, 1, 1, '#fff'); }
    else if (kind === 'wave') for (let i = 0; i < w - 2; i++) D(x + 1 + i, y + h / 2 + Math.sin((i + m + s) / 3) * h * .28, 1, 1, color);
    else for (let i = 1; i < h - 1; i += 2) D(x + 1, y + i, 2 + (i * 7 + s + (m >> 1)) % (w - 4), 1, color);
    C.globalAlpha = 1;
  });
}
const working = id => () => crewIn(id).length ? 1 : .45;
function desk(R, x, y, color, on, kind) {
  box(R, x, y + 9, 38, 9, 9); R(x + 3, y + 21, 10, 5, '#241c15'); R(x + 25, y + 21, 10, 5, '#241c15'); R(x + 6, y + 23, 4, 1, '#b8752c'); R(x + 28, y + 23, 4, 1, '#b8752c');
  R(x + 16, y + 11, 6, 3, '#2a221a'); display(R, x + 8, y - 2, 22, 12, color, on, kind); R(x + 10, y + 14, 18, 3, '#1a1510'); for (let i = 0; i < 6; i++) R(x + 11 + i * 3, y + 15, 2, 1, '#8d7a5e'); R(x + 32, y + 12, 3, 3, '#c9892f');
}
function shelf(R, x, y, colors) {
  shade(R, x, y + 34, 26); R(x, y, 26, 35, '#54422d'); R(x, y, 26, 1, '#8d7a5e'); R(x + 25, y, 1, 35, '#241c15');
  for (let r = 0; r < 4; r++) { R(x + 2, y + 2 + r * 8, 22, 7, '#17110c'); for (let i = 0; i < 10; i++) if (rnd() > .12) { const h = 4 + rnd() * 2.9 | 0; R(x + 2 + i * 2.2, y + 9 + r * 8 - h, 2, h, colors[rnd() * colors.length | 0]); } }
}
const crate = (R, x, y, k = '#5f4a2e') => { box(R, x, y, 15, 6, 10, '#7d6340', k); R(x + 2, y + 8, 11, 1, '#8d7a5e'); R(x + 5, y + 10, 5, 3, '#c9892f'); };
function plant(R, x, y) { shade(R, x + 1, y + 16, 9); R(x + 1, y + 10, 9, 7, '#6b4a33'); R(x + 1, y + 10, 9, 1, '#9a7050'); for (const [a, b, w, h, k] of [[2, 1, 7, 6, '#3f7a45'], [-1, 4, 6, 5, '#2f6138'], [6, 4, 6, 5, '#4c8c50'], [4, -2, 3, 4, '#66a95f'], [0, 5, 3, 2, '#66a95f']]) R(x + a, y + b, w, h, k); }
function stripes(R, x, y, w, h) { for (const [a, b, n, v] of [[x, y, w, 0], [x, y + h, w, 0], [x, y, h, 1], [x + w, y, h, 1]]) for (let i = 0; i < n; i += 8) v ? R(a, b + i, 2, 5, '#a8702a') : R(a + i, b, 5, 2, '#a8702a'); }
function wallConsole(R, x, y, color, on) { R(x, y, 54, 26, '#2a221a'); R(x, y, 54, 1, '#8d7a5e'); R(x, y + 19, 54, 9, '#54462f'); R(x, y + 19, 54, 1, '#8d7a5e'); R(x, y + 27, 54, 2, '#17120d'); display(R, x + 16, y + 3, 22, 13, color, on, 'radar'); display(R, x + 3, y + 3, 9, 6, color, on); display(R, x + 42, y + 3, 9, 6, color, on, 'wave'); R(x + 3, y + 13, 9, 3, '#17120d'); for (let i = 0; i < 16; i++) R(x + 3 + i * 3, y + 22 + i % 2 * 2, 2, 1, ['#f3a83b', '#58d3dd', '#8d7a5e', '#c5573e'][rnd() * 4 | 0]); }

function printer(R, x, y, names) {
  things.push({ x, y, w: 22, h: 28, names });
  const on = () => names.some(deviceOn);
  shade(R, x, y + 27, 22); R(x, y, 22, 28, '#4a4036'); R(x, y, 22, 1, '#a8967b'); R(x + 21, y, 1, 28, '#1f1914'); R(x + 3, y + 4, 16, 16, '#0f0c0a'); R(x + 3, y + 17, 16, 2, '#75654f'); R(x + 3, y + 23, 8, 2, '#17120d');
  glow(x + 11, y + 14, 30, '#ffd27a', () => on() ? 1 : 0);
  animated.push((D, t) => { const o = on(); D(x + 16, y + 23, 2, 2, o ? '#6be0a0' : '#5a3a30'); D(x + 3, y + 8, 16, 1, '#57493a'); const p = o ? Math.abs((t >> 1) % 20 - 10) : 1; if (o) { D(x + 3, y + 4, 16, 13, '#3d3016'); D(x + 7, y + 13, 8, 4, '#f3a83b'); D(x + 3, y + 8, 16, 1, '#a8967b'); } D(x + 4 + p, y + 7, 4, 4, '#a8967b'); D(x + 5 + p, y + 11, 1, 1, o ? '#fff' : '#75654f'); });
}

const FURNISH = {
  command(c, R, x, y, w, h, k) {
    const on = working('command'); for (const f of [16, 75, 177, 236]) wallConsole(R, x + f, y - 27, k, on);
    const cx = x + w / 2, cy = y + 58; stripes(R, cx - 62, cy - 32, 124, 66);
    shade(R, cx - 34, cy + 24, 68); for (const [i, col] of [[0, '#17120d'], [1, '#8d7a5e'], [2, '#54462f'], [7, '#1a1510'], [8, '#0b2226']]) { octagon(c, cx - 40 + i, cy - 21 + i, 80 - i * 2, 44 - i * 2, 13 - i / 2); c.fillStyle = col; c.fill(); }
    glow(cx, cy, 82, k, () => .55 + on() * .45);
    animated.push((D, t, C) => { C.strokeStyle = k; C.lineWidth = 1; const m = on() > .8 ? t : t / 4; for (let i = 0; i < 3; i++) { C.globalAlpha = .75 - i * .18; C.beginPath(); C.ellipse(cx, cy + 1, 9 + i * 8, 4 + i * 3.6, 0, m / 9 + i, m / 9 + i + 4.6); C.stroke(); } C.globalAlpha = .3; D(cx - 7, cy - 15, 14, 16, k); C.globalAlpha = .9; D(cx - 3, cy - 12 + Math.sin(t / 7) * 2, 6, 6, '#e8ffff'); C.globalAlpha = 1; });
    desk(R, x + 26, y + 20, k, on); desk(R, x + w - 64, y + 20, k, on, 'wave'); desk(R, x + 26, y + 74, k, on, 'wave'); desk(R, x + w - 64, y + 74, k, on);
  },
  research(c, R, x, y, w, h, k) { const on = working('research'); display(R, x + 42, y - 23, 40, 15, k, on, 'radar'); shelf(R, x + 162, y - 10, ['#b9643f', '#6fb8ea', '#d6ae6e', '#7fd9a8']); shelf(R, x + 192, y - 10, ['#b69cff', '#d6ae6e', '#c5573e', '#e0d3b8']); desk(R, x + 24, y + 14, k, on); desk(R, x + 74, y + 14, k, on, 'wave'); desk(R, x + 120, y + 14, k, on); plant(R, x + 16, y + 58); crate(R, x + 206, y + 60); },
  engineering(c, R, x, y, w, h, k) {
    const on = working('engineering'); display(R, x + 156, y - 23, 40, 15, k, on, 'wave');
    for (let i = 0; i < 7; i++) { R(x + 28 + i * 9, y - 22, 2, 9, '#a8967b'); R(x + 27 + i * 9, y - 22, 4, 3, ['#c5573e', '#c9892f', '#58d3dd'][i % 3]); }
    box(R, x + 22, y + 14, 82, 14, 12, '#7d6340', '#54422d'); R(x + 28, y + 18, 12, 5, '#a8967b'); R(x + 44, y + 17, 5, 7, '#c5573e'); R(x + 90, y + 17, 9, 6, '#3f8f98');
    animated.push((D, t) => { const m = on() > .8 ? t : 0, a = Math.round(Math.sin(m / 5) * 8), bx = x + 70; D(bx - 4, y + 11, 8, 6, '#c9892f'); D(bx - 1, y - 4, 3, 16, '#f3a83b'); D(Math.min(bx, bx + a), y - 6, Math.abs(a) + 4, 3, '#f3a83b'); D(bx + a, y - 4, 3, 13, '#a8967b'); if (on() > .8 && t % 4 < 2) { D(bx + a, y + 10, 3, 3, '#fff3c0'); D(bx + a - 4, y + 8, 1, 1, '#ffd27a'); D(bx + a + 6, y + 12, 1, 1, '#ffd27a'); } });
    desk(R, x + 122, y + 14, k, on); desk(R, x + 174, y + 14, k, on, 'wave'); crate(R, x + 14, y + 58); crate(R, x + 31, y + 62, '#4a3a27');
  },
  security(c, R, x, y, w, h, k) {
    const on = working('security'); for (let i = 0; i < 5; i++) display(R, x + 22 + i * 36, y - 23, 28, 15, k, on, ['radar', 'lines', 'wave', 'lines', 'radar'][i]);
    desk(R, x + 40, y + 14, k, on); desk(R, x + 138, y + 14, k, on, 'wave'); box(R, x + 92, y + 16, 30, 8, 14, '#4a4a4c', '#2a2a2d'); R(x + 104, y + 28, 6, 6, '#c9892f');
    crate(R, x + 188, y + 60, '#3a3a3d');
    animated.push((D, t) => { const o = on() > .8 && t % 8 < 4; D(x + 106, y + 13, 3, 3, o ? '#ff8b6b' : '#6a2f28'); });
  },
  laboratory(c, R, x, y, w, h, k) {
    const cx = x + w / 2, on = () => pcOn() ? (crewIn('laboratory').length ? 1 : .7) : 0;
    display(R, x + 28, y - 23, 44, 15, k, on, 'wave'); display(R, x + w - 72, y - 23, 44, 15, k, on);
    shade(R, cx - 25, y + 46, 50); R(cx - 25, y - 14, 50, 61, '#2a2433'); R(cx - 25, y - 14, 50, 2, '#8d7a9e'); R(cx - 20, y - 8, 40, 46, '#0d0a14'); R(cx - 25, y + 40, 50, 7, '#3d3548');
    glow(cx, y + 18, 84, k, on);
    animated.push((D, t, C) => { const o = on(); for (let i = 0; i < 3; i++) { D(cx - 17 + i * 13, y - 5, 8, 40, o ? '#4b3a80' : '#1c1826'); if (o) { for (let j = 0; j < 4; j++) D(cx - 16 + i * 13, y - 4 + (j * 10 + (o === 1 ? t : t >> 1) + i * 4) % 38, 6, 2, j % 2 ? k : '#f0eaff'); } } D(cx - 2, y + 42, 4, 3, o ? '#6be0a0' : '#5a3a30'); });
    desk(R, x + 28, y + 14, k, on); desk(R, x + w - 66, y + 14, k, on, 'wave');
  },
  archive(c, R, x, y, w, h, k) { const on = working('archive'), b = ['#b9643f', '#d6ae6e', '#7fd9a8', '#6fb8ea', '#e0d3b8', '#8d5a9e']; for (let i = 0; i < 4; i++) shelf(R, x + 18 + i * 29, y - 12, b); display(R, x + 152, y - 23, 40, 15, k, on); desk(R, x + 150, y + 14, k, on, 'wave'); box(R, x + 60, y + 36, 40, 8, 7, '#7d6340', '#54422d'); R(x + 65, y + 38, 9, 5, '#e0d3b8'); R(x + 78, y + 37, 9, 5, '#e0d3b8'); plant(R, x + 14, y + 58); plant(R, x + 194, y + 58); },
  home(c, R, x, y, w, h, k) {
    [['Qidi Plus 4', 'Qidi Plus 4 (protegida)'], ['Centauri Carbon 2', 'Centauri Carbon 2 (protegida)'], ['Ender 3 V2'], ['Anycubic Photon 4K · 1'], ['Anycubic Photon 4K · 2']].forEach((n, i) => printer(R, x + 16 + i * 25, y + 1, n));
    R(x + 18, y - 23, 128, 12, '#17120d'); R(x + 18, y - 23, 128, 1, '#75654f');
    animated.push(D => lights().slice(0, 40).forEach((e, i) => D(x + 21 + i % 20 * 6, y - 20 + (i / 20 | 0) * 5, 4, 3, e.state === 'on' ? '#ffd27a' : '#3a3026')));
    const q = x + w - 90; // sala de estar encostada à direita
    R(q, y + 26, 76, 40, '#5a3328'); R(q + 2, y + 28, 72, 36, '#7a4a38'); R(q + 6, y + 32, 64, 28, '#5a3328');
    shade(R, q + 12, y + 30, 50); R(q + 12, y + 6, 50, 12, '#a0604a'); R(q + 12, y + 6, 50, 1, '#c98a70'); R(q + 16, y + 17, 42, 8, '#b87058'); R(q + 37, y + 17, 1, 8, '#7a4a38'); R(q + 8, y + 11, 7, 18, '#8a503c'); R(q + 59, y + 11, 7, 18, '#8a503c'); R(q + 12, y + 25, 50, 5, '#5a3328');
    R(q + 69, y - 2, 9, 7, '#ffdf9a'); R(q + 73, y + 5, 1, 20, '#a8967b'); R(q + 70, y + 25, 7, 2, '#57493a'); glow(q + 72, y + 8, 60, '#ffc46b', () => .9); if (w > 245) plant(R, x + w - 104, y);
  },
  nas(c, R, x, y, w, h, k) {
    for (let r = 0; r < 5; r++) { const rx = x + 18 + r * 32; shade(R, rx, y + 34, 27); R(rx, y - 20, 27, 55, '#3a3530'); R(rx, y - 20, 27, 1, '#a8967b'); R(rx + 26, y - 20, 1, 55, '#17120d'); R(rx + 2, y - 17, 23, 49, '#0b0908'); }
    animated.push((D, t) => containers().slice(0, 60).forEach((q, i) => { const a = x + 21 + (i / 12 | 0) * 32, b = y - 16 + i % 12 * 4; D(a, b, 21, 3, '#2a2622'); const bad = sick(q), run = q.state === 'running'; D(a + 1, b + 1, 2, 1, bad ? (t % 8 < 4 ? '#ff6b5a' : '#5a2a24') : run ? '#6be0a0' : '#57493a'); if (run) D(a + 5 + (t * 3 + i * 7) % 13, b + 1, 1 + (t + i) % 3, 1, '#c9892f'); }));
    glow(x + 98, y + 24, 92, k, () => containers().length ? .8 : .2);
    ((inventory.nas || {}).storage || [{}, {}, {}, {}]).slice(0, 4).forEach((_, i) => { const dx = x + 180 + i * 11; R(dx, y - 20, 9, 55, '#17120d'); R(dx, y - 20, 9, 1, '#a8967b'); animated.push(D => { const d = ((inventory.nas || {}).storage || [])[i]; if (!d) return; const f = 1 - d.available / d.total, u = Math.round(f * 49); D(dx + 2, y + 32 - u, 5, u, f > .85 ? '#f3a83b' : '#3f8f98'); D(dx + 2, y + 32 - u, 5, 1, '#fff'); }); });
    crate(R, x + 206, y + 56, '#3a3a3d');
  },
  media(c, R, x, y, w, h, k) {
    const on = () => crewIn('media').length || ((inventory.media || {}).queue || []).length ? 1 : .55;
    display(R, x + 58, y - 25, w - 116, 26, k, on, 'wave'); R(x + 40, y - 24, 12, 26, '#5a2438'); R(x + w - 52, y - 24, 12, 26, '#5a2438'); for (let i = 0; i < 3; i++) { R(x + 42 + i * 4, y - 24, 1, 26, '#8a3a56'); R(x + w - 50 + i * 4, y - 24, 1, 26, '#8a3a56'); }
    for (let r = 0; r < 2; r++) for (let i = 0; i < 8; i++) { const sx = x + 46 + i * 20 + (i > 3 ? 6 : 0), sy = y + 16 + r * 18; R(sx, sy + 11, 16, 2, '#0006'); R(sx, sy, 16, 11, '#7a3048'); R(sx + 2, sy, 12, 7, '#a8486a'); R(sx + 2, sy, 12, 1, '#d47a98'); R(sx, sy + 7, 16, 4, '#5a2438'); }
    R(x + 18, y - 6, 16, 32, '#2a221a'); R(x + 18, y - 6, 16, 1, '#8d7a5e'); R(x + 21, y - 1, 10, 10, '#0d0a08'); R(x + 23, y + 1, 6, 6, '#54462f'); R(x + 21, y + 13, 10, 10, '#0d0a08'); R(x + 23, y + 15, 6, 6, '#54462f');
    R(x + w - 34, y - 6, 16, 32, '#2a221a'); R(x + w - 34, y - 6, 16, 1, '#8d7a5e'); R(x + w - 31, y - 1, 10, 10, '#0d0a08'); R(x + w - 29, y + 1, 6, 6, '#54462f'); R(x + w - 31, y + 13, 10, 10, '#0d0a08'); R(x + w - 29, y + 15, 6, 6, '#54462f');
  },
};

// ── Tripulação: um residente por sala; cada passo em execução é um tripulante ao posto ──
const SPOTS = {
  command: [[45, 42], [259, 42], [45, 96], [259, 96], [104, 24], [202, 24]],
  research: [[43, 36], [93, 36], [139, 36], [175, 44], [205, 44]],
  engineering: [[50, 40], [141, 36], [193, 36], [86, 40], [168, 56]],
  security: [[59, 36], [157, 36], [107, 48], [32, 56], [182, 56]],
  laboratory: [[47, 36], [209, 36], [92, 52], [166, 52]],
  archive: [[169, 36], [42, 34], [100, 34], [132, 56]],
  home: [[40, 38], [94, 38], [67, 38], [120, 38], [190, 54]],
  nas: [[62, 46], [126, 46], [160, 46], [32, 46], [94, 46]],
  media: [[126, 14], [80, 58], [170, 58], [46, 58]],
};
const SUITS = [
  { a: '#f6efe2', b: '#cfc5b4', c: '#8a7f70' },
  { a: '#9ad8ff', b: '#528cc4', c: '#2f5680' },
  { a: '#ffd394', b: '#cf8238', c: '#804c1c' },
  { a: '#a4f0c4', b: '#4aa374', c: '#2a6144' },
  { a: '#d4b8ff', b: '#8661bd', c: '#4d3678' },
  { a: '#ffb3a7', b: '#c95c50', c: '#7a3129' },
  { a: '#f7b2d9', b: '#b85c91', c: '#6e3256' },
  { a: '#b8d0dc', b: '#627c8c', c: '#3a4a54' },
];
const HAIRS = ['#3b2416', '#9e4728', '#d9a441', '#cfd8e3', '#1c1b22', '#6b4226', '#4a7a96'];
const SKINS = ['#f2c9a5', '#e3b088', '#c68a5e', '#8d5b3c'];
const HEADS_F = [
  ['..aaaaaa..', '.abbbbbba.', '.akkkkkka.', '.akvvvvka.', '.akvvvvka.', '.abbbbbba.'],
  ['.h.hhhh.h.', '.hhhhhhhh.', '.hssssssh.', '.hskssksh.', '.hssssssh.', '..hssssh..'],
  ['..hhhhhh..', '.hhhhhhhh.', '.hhsssshh.', '.hhkvvkhh.', '.hhsssshh.', '.h.ssss.h.'],
  ['..vvvvvv..', '.vvvvvvvv.', '.kkkkkkkk.', '.hssssssh.', '.hskssksh.', '..ssssss..'],
  ['..hhhhh...', '.hhhhhhhh.', '.hssssssh.', '.hkvvvksh.', '.hssssssh.', '..ssssss..'],
  ['.hhhhhhhh.', 'hhhhhhhhhh', '.hssssssh.', '.hskssksh.', '.hhsssshh.', '..hhhhhh..'],
  ['...vvvv...', '..vvvvvv..', '.vkkkkkkv.', '.vksssskv.', '.vksvvskv.', '..vvvvvv..'],
];
const HEADS_B = [
  ['..aaaaaa..', '.abbbbbba.', '.abbbbbba.', '.abbbbbba.', '.abbbbbba.', '.abbbbbba.'],
  ['.h.hhhh.h.', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhvh.', '..cccccc..'],
  ['..hhhhhh..', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhhh.', '.h.hhhh.h.'],
  ['..vvvvvv..', '.vvvvvvvv.', '.vvvvvvvv.', '.hhhhhhhh.', '.hhhhhhhh.', '..cccccc..'],
  ['..hhhhh...', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhvh.', '..cccccc..'],
  ['.hhhhhhhh.', 'hhhhhhhhhh', '.hhhhhhhh.', '.hhhhhhhh.', '.hhhhhhhh.', '..hhhhhh..'],
  ['...vvvv...', '..vvvvvv..', '.vvvvvvvv.', '.vvvvvvvv.', '.vvvvvvvv.', '..vvvvvv..'],
];
const BODY_F = ['..cccccc..', '.bbbbbbbb.', 'bbbvvbbbab', 'b.bbbbbb.b', 'b.bbbbbb.b', '..cccccc..'];
const BODY_B = ['..cccccc..', '.bccccccb.', 'bbcvccvcbb', 'b.cccccc.b', 'b.cccccc.b', '..cccccc..'];
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; }
function personLook(job, roomId, idx = 0) {
  const name = job ? agentName(job) + ' ' + (job.model || '') : '';
  const key = job ? `${job.id || ''}:${agentName(job)}:${roomId}` : `res:${roomId}:${idx}`;
  const h = hashStr(key);
  let suitIdx = h % SUITS.length;
  if (/codex/i.test(name)) suitIdx = (1 + (h % 2) * 6) % SUITS.length;
  else if (/sonnet|claude/i.test(name)) suitIdx = /opus/i.test(name) ? 4 : /haiku/i.test(name) ? 3 : 2;
  else if (/deepseek/i.test(name)) suitIdx = 7;
  else if (/antigravity|gemini/i.test(name)) suitIdx = 0;
  const suit = SUITS[(suitIdx + (idx > 0 ? idx % 3 : 0)) % SUITS.length];
  const style = (h >>> 3) % HEADS_F.length;
  return { ...suit, k: '#1b1713', v: (ROOMS[roomId] || ROOMS.command).color, h: HAIRS[(h >>> 6) % HAIRS.length], s: SKINS[(h >>> 9) % SKINS.length], style };
}
function person(D, x, y, look, pose, t) {
  const l = typeof look === 'string' ? { a: '#f6efe2', b: '#cfc5b4', c: '#8a7f70', k: '#1b1713', v: look, h: '#3b2416', s: '#f2c9a5', style: 0 } : look;
  const back = pose === 'work', art = [...(back ? HEADS_B[l.style || 0] : HEADS_F[l.style || 0]), ...(back ? BODY_B : BODY_F)];
  x = Math.round(x) - 5; y = Math.round(y) - 17; D(x, y + 16, 10, 2, '#0007');
  const bob = pose === 'walk' && t % 4 < 2 ? 1 : 0;
  art.forEach((row, j) => { for (let i = 0; i < 10; i++) if (l[row[i]]) D(x + i, y + j - bob, 1, 1, l[row[i]]); });
  const step = pose === 'walk' ? (t % 4 < 2 ? 1 : -1) : 0;
  D(x + 2, y + 12 - bob, 2, 4 - (step > 0), l.c); D(x + 6, y + 12 - bob, 2, 4 - (step < 0), l.c);
  if (pose === 'work') D(x + (t % 4 < 2 ? 0 : 9), y + 6, 1, 3, l.a);
  if (pose === 'talk') { D(x + (t % 6 < 3 ? -1 : 10), y + 7, 1, 3, l.s); D(x + 4, y + 4, 2, 1, t % 6 < 3 ? l.v : l.k); }
}
function crewStep(id, t) {
  const [rx, ry, rw, rh] = world.rooms[id], prev = crew[id] || [], jobs = crewIn(id), want = Math.max(id === 'command' ? 0 : 1, Math.min(jobs.length, 8)); // no Comando, quem lá está sempre é o Maestro
  const aisle = rh - 14, spots = SPOTS[id], now = Date.now();
  const list = [];
  for (let i = 0; i < want; i++) {
    const job = jobs[i], kept = job && prev.find(p => p.job && p.job.id === job.id);
    const p = kept || prev[i] || { x: rw / 2 + i * 14 - 20, y: aisle, wait: 0, tx: rw / 2 };
    p.slot = i; p.job = job; p.look = personLook(job, id, i);
    list.push(p);
  }
  crew[id] = list;
  list.forEach((p, i) => {
    const busy = i < jobs.length, spot = busy && (spots[i] || [28 + ((i * 29) % Math.max(40, rw - 56)), 48]); let tx, ty;
    const talkKey = p.job ? `${id}:${p.job.id}` : `${id}:res:${i}`;
    const talking = interacting[talkKey] && interacting[talkKey].until > now;
    if (talking) { p.pose = 'talk'; p.busy = busy; return; }
    if (spot) { tx = Math.min(spot[0], rw - 20); ty = spot[1] + WALL + 8; }
    else { if (--p.wait <= 0 && Math.abs(p.x - p.tx) < 2) { p.wait = busy ? 8 : 40 + Math.random() * 90; p.tx = 24 + Math.random() * (rw - 48); } tx = p.wait > 0 && !busy ? p.x : p.tx; ty = aisle; }
    // Anda pelo corredor da frente e só depois sobe ao posto, para não atravessar os móveis
    const far = Math.abs(p.x - tx) > 1.5; let pose = 'stand';
    if (far && p.y < aisle - 1) { p.y += 1.5; pose = 'walk'; } else if (far) { p.x += Math.sign(tx - p.x) * 1.5; pose = 'walk'; } else if (Math.abs(p.y - ty) > 1.5) { p.y += Math.sign(ty - p.y) * 1.5; pose = 'walk'; } else if (spot) pose = 'work';
    p.pose = pose; p.busy = busy;
  });
}
// ───────────────────────── O que os agentes fazem ─────────────────────────
// Cada ação vem do registo público do próprio agente; aqui só ganha um desenho e um nome curto.
const ICONS = {
  read: ['.#####.', '.#...#.', '.#.#.#.', '.#...#.', '.#.#.#.', '.#...#.', '.#####.'],
  edit: ['.....##', '....###', '...###.', '..###..', '.###...', '.##....', '#......'],
  search: ['.###...', '#...#..', '#...#..', '#...#..', '.###...', '....##.', '.....##'],
  cmd: ['#......', '.#.....', '..#....', '.#.....', '#......', '.......', '...####'],
  test: ['.......', '......#', '.....##', '#...##.', '##.##..', '.###...', '..#....'],
  git: ['...#...', '..###..', '.#####.', '...#...', '...#...', '.#...#.', '.#####.'],
  tool: ['.##.##.', '.#...#.', '.##.##.', '..###..', '...#...', '...#...', '..###..'],
  mail: ['.......', '#######', '##...##', '#.#.#.#', '#..#..#', '#######', '.......'],
};
const base_ = p => String(p || '').trim().split(/[\\/]/).pop().slice(0, 40);
const DOING = [ // o que um comando quer dizer, para quem não lê shell
  [/occ upgrade/, 'tool', 'A atualizar o Nextcloud'], [/\bpg_dump\b/, 'git', 'A copiar a base de dados'], [/\bpg_restore\b/, 'git', 'A repor a base de dados'],
  [/docker (?:compose )?pull/, 'git', 'A descarregar uma imagem'], [/docker (?:restart|start) ([\w.-]+)/, 'tool', 'A arrancar $1'], [/docker stop ([\w.-]+)/, 'tool', 'A parar $1'], [/docker compose .*\bup\b/, 'tool', 'A arrancar contentores'],
  [/docker logs (?:-\S+ (?:\d\S* )?)*([\w.-]+)/, 'read', 'A ler os registos de $1'], [/journalctl/, 'read', 'A ler os registos do sistema'], [/docker (?:ps|inspect|stats)/, 'search', 'A ver o estado dos contentores'],
  [/systemctl (?:--user )?(?:re)?start ([\w.@-]+)/, 'tool', 'A arrancar $1'], [/systemctl/, 'search', 'A ver o estado dos serviços'], [/\b(?:npm|pip3?|apt(?:-get)?) (?:ci|install)/, 'git', 'A instalar dependências'], [/\b(?:npm run|vite|tsc|make)\b.*\bbuild\b/, 'tool', 'A compilar'],
];
function act(e) {
  const t = String((e || {}).text || '').split(/\n(?=(?:A (?:ler|editar|escrever|pesquisar|executar)|Alterações|Comando terminou|Ferramenta))/).pop(), i = t.indexOf(': '), head = i < 0 ? t : t.slice(0, i), rest = i < 0 ? '' : t.slice(i + 2);
  if (/^A ler/.test(head)) return { icon: 'read', text: 'A ler ' + base_(rest) };
  if (/^A (editar|escrever)/.test(head)) return { icon: 'edit', text: head + ' ' + base_(rest) };
  if (/^Alterações/.test(head)) return { icon: 'edit', text: 'A editar ' + rest.split(', ').map(base_).slice(0, 2).join(' e ') };
  if (/^A pesquisar/.test(head)) return { icon: 'search', text: 'A pesquisar ' + rest.split(' · ')[0].slice(0, 40) };
  if (/omando/.test(head)) {
    const c = rest.replace(/^\S*(?:ba)?sh -l?c\s+/, '').replace(/^["']|["']$/g, '').replace(/^cd \S+\s*(?:&&|;)\s*/, '').replace(/^timeout (?:-k \S+ )?\S+ /, '').replace(/\s+/g, ' ').trim().replace(/^(?:(?:set -\S+(?: pipefail)?|umask \d+|[A-Z_]+=(?:"[^"]*"|\S*?))\s*(?:;|&&|(?<=\S) )\s*)+/, '');
    for (const [re, name, text] of DOING) { const m = re.exec(c); if (m) return { icon: name, text: text.replace('$1', (m[1] || '').slice(0, 30)) }; }
    if (/\b(unittest|pytest|vitest|playwright|node --check|npm (run )?test|selfcheck)\b/.test(c)) return { icon: 'test', text: 'A correr testes' };
    if (/\bgit (commit|push|merge|add)\b|\bgh pr\b/.test(c)) return { icon: 'git', text: 'A guardar no git' };
    if (/^(cat|sed -n|head|tail|less|wc|ls)\b/.test(c)) return { icon: 'read', text: 'A ler: ' + c.slice(0, 60) };
    if (/^(rg|grep|find)\b/.test(c)) return { icon: 'search', text: 'A pesquisar: ' + c.slice(0, 60) };
    return { icon: 'cmd', text: 'A correr: ' + c.slice(0, 60) };
  }
  return { icon: 'tool', text: rest ? 'A usar ' + rest.slice(0, 50) : t.replace(/^Ferramenta: ?/, 'A usar ').slice(0, 60) };
}
const actsOf = w => { if (!w) return []; if ((w.acts || []).length) return w.acts; const same = ((snapshot || {}).workers || []).filter(o => o.chat_id === w.chat_id && o.status === 'running'); return same.length === 1 ? (live[w.chat_id] || {}).acts || [] : []; };
const noteOf = w => { const n = actsOf(w).filter(e => e.kind === 'update').pop(), same = ((snapshot || {}).workers || []).filter(o => o.chat_id === w.chat_id && o.status === 'running'); return plain(n ? n.text : same.length === 1 ? (live[w.chat_id] || {}).note : ''); };
const taskOf = w => { const l = (live[w.chat_id] || {}).todos || [], i = l.findIndex(t => t.status === 'in_progress'); return i < 0 ? '' : 'Tarefa ' + (i + 1) + ' de ' + l.length + ': ' + plain(l[i].text); };
const lastAct = w => { const a = actsOf(w).filter(e => e.kind === 'action').pop(); return a && act(a); };
const agentName = w => (w.agent || w.model || 'Agente').replace(/^Motor · /, '');
function icon(D, name, x, y, color) { ICONS[name].forEach((row, j) => { for (let i = 0; i < 7; i++) if (row[i] === '#') D(x + i, y + j, 1, 1, color); }); }

// ── Entregas: quem passa trabalho a outro vai mesmo lá, pelos corredores e até ao posto do colega ──
let couriers = [], got = {}, interacting = {};
function route(from, to) {
  if (from === to) return [];
  const prev = { [from]: '' }, todo = [from];
  for (const r of todo) for (const [a, b] of world.halls) { const n = a === r ? b : b === r ? a : ''; if (n && !(n in prev)) { prev[n] = r; todo.push(n); } }
  if (!(to in prev)) return [];
  const rooms = []; for (let r = to; r; r = prev[r]) rooms.unshift(r);
  const pts = [], aisle = id => world.rooms[id][1] + world.rooms[id][3] - 14;
  for (let i = 0; i + 1 < rooms.length; i++) {
    const A = rooms[i], B = rooms[i + 1], [ax, ay, aw, ah] = world.rooms[A], [bx, by, bw, bh] = world.rooms[B], up = ay >= by + bh, down = by >= ay + ah;
    if (!up && !down) { const y = Math.min(ay + ah, by + bh) - 32, right = bx > ax, x0 = right ? ax + aw - 18 : ax + 18, x1 = right ? bx + 18 : bx + bw - 18; pts.push([x0, aisle(A)], [x0, y], [x1, y], [x1, aisle(B)]); continue; }
    const cx = Math.round((Math.max(ax, bx) + Math.min(ax + aw, bx + bw)) / 2), side = id => id === 'laboratory' ? cx - 44 : cx, low = down ? B : A, top = world.rooms[low][1] + WALL + 6;
    const inside = [[cx, top], [side(low), top], [side(low), aisle(low)]], other = [cx, aisle(down ? A : B)];
    pts.push(...(down ? [other, ...inside] : [...inside.reverse(), other]));
  }
  return pts;
}
function targetSpot(t) {
  if (t.name === 'Maestro') return [boss.x - 16, boss.y];
  const r = world.rooms[t.room], list = crew[t.room] || [];
  const p = (t.node && list.find(c => c.job && c.job.id === t.node)) || list[0];
  if (p) {
    const side = p.x > r[2] / 2 ? -13 : 13;
    return [Math.max(r[0] + 18, Math.min(r[0] + r[2] - 18, r[0] + p.x + side)), Math.min(r[1] + r[3] - 12, r[1] + p.y + 4)];
  }
  return [r[0] + r[2] / 2, r[1] + r[3] - 14];
}
function send(msg, targets) {
  const from = spot(msg.source, msg.id), isBoss = msg.source.name === 'Maestro' || msg.source.name === 'Hubert';
  const candidate = isBoss ? null : member(msg.source);
  const who = candidate && !couriers.some(c => c.who === candidate) ? candidate : null;
  const look = (who && who.look) || personLook({ id: msg.source.node || msg.source.name, agent: msg.source.name }, msg.source.room, 0);
  const legs = []; let curRoom = msg.source.room; const fullTrail = [[from.x, from.y]];
  for (const t of targets) {
    const seg = route(curRoom, t.room), dest = targetSpot(t);
    const path = [...seg, dest];
    legs.push({ path, target: t });
    fullTrail.push(...path);
    curRoom = t.room;
  }
  if (!legs.length) return;
  const first = legs.shift();
  const home = [...route(curRoom, msg.source.room), [from.x, from.y]];
  couriers.push({ x: from.x, y: from.y, path: first.path, target: first.target, legs, room: first.target.room, who, look, msg, color: ROOMS[msg.source.room].color, boss: isBoss, home, wait: 0 });
}
function courierStep(p) {
  if (p.wait > 0) {
    p.pose = p.back ? 'stand' : 'talk';
    if (!p.back && p.wait === 12 && p.target && p.target.name !== p.msg.source.name && !small()) {
      const ack = p.msg.kind === 'order' ? 'Recebido, vou tratar disto.' : p.msg.kind === 'guide' ? 'Orientação recebida.' : 'Obrigado, recebido.';
      speak(p.target, p.msg.source.name, ack, p.msg.id + ':ack:' + p.target.room + ':' + (p.target.node || ''));
    }
    if (--p.wait === 0) {
      if (p.back) p.gone = true;
      else if (p.legs && p.legs.length) { const nxt = p.legs.shift(); p.path = nxt.path; p.target = nxt.target; p.room = nxt.target.room; }
      else if (p.boss) p.gone = true;
      else { p.back = true; p.path = p.home; }
    }
    return;
  }
  let step = p.boss ? 7 : p.back ? 7 : 5; p.pose = 'walk';
  while (step > 0 && p.path.length) { const [tx, ty] = p.path[0], h = Math.hypot(tx - p.x, ty - p.y), m = Math.min(step, h); if (h > m) { p.x += (tx - p.x) / h * m; p.y += (ty - p.y) / h * m; } else { p.x = tx; p.y = ty; p.path.shift(); } step -= m || .5; }
  if (!p.path.length) {
    if (p.back) { p.wait = 1; return; }
    p.wait = p.boss ? 16 : 24;
    got[p.room] = 36;
    if (p.target) {
      if (p.target.node) got[p.room + ':' + p.target.node] = 36;
      const talkKey = p.target.node ? `${p.room}:${p.target.node}` : `${p.room}:res:0`;
      interacting[talkKey] = { until: Date.now() + 2400 };
    }
  }
}
function drawCourier(D, p, t) {
  const x = Math.round(p.x), y = Math.round(p.y);
  if (p.boss) { const b = Math.round(Math.sin(t / 2)); D(x - 5, y, 10, 2, '#0006'); D(x - 6, y - 15 + b, 12, 7, '#7a5a1e'); D(x - 5, y - 16 + b, 10, 7, '#f5c451'); D(x - 3, y - 14 + b, 6, 3, '#1b1713'); D(x - 2 + (t >> 2) % 4, y - 13 + b, 1, 1, '#fff3c0'); D(x - 9, y - 17 + b, 5, 1, t % 2 ? '#fff' : '#a8967b'); D(x + 4, y - 17 + b, 5, 1, t % 2 ? '#a8967b' : '#fff'); D(x - 4, y - 8 + b, 8, 5, '#eadfce'); D(x - 1, y - 7 + b, 2, 2, '#c5573e'); return; }
  person(D, x, y, p.look || p.color, p.pose, t); if (!p.back) { D(x - 4, y - 9, 9, 7, '#eadfce'); D(x - 4, y - 9, 9, 1, '#fff'); D(x - 2, y - 7, 5, 1, p.color); D(x - 2, y - 5, 4, 1, '#8a7f70'); }
}

// ── O Maestro: rege a estação em frente à mesa do Comando ──
const BOSS = ['...y.yy.y...', '...gggggg...', '..gyyyyyyg..', '..gkkkkkkg..', '..gkvkkvkg..', '..gkkkkkkg..', '...gggggg...', '.rrdywwydrr.', '.rRddwwddRr.', '.rRddyyddRr.', '.rRddddddRr.', '.rRddyyddRr.', '.rRddddddRr.', '.rR.dd.ddRr.', '..R.dd.ddR..', '...ggg.ggg..'];
const INK = { g: '#d99a2b', y: '#ffdf8a', k: '#120d10', v: '#7ff0ff', r: '#8c2450', R: '#d1477c', d: '#3b2f5c', w: '#f6efe2' };
const boss = { dx: 0, tx: 0, wait: 40, order: 0, x: 0, y: 0, busy: false };
function bossStep() {
  const [x, y, w] = world.rooms.command; boss.busy = ((snapshot || {}).workers || []).some(k => k.status === 'running') || !!playing;
  if (boss.order > 0) boss.order--; else if (Math.abs(boss.tx - boss.dx) > 1) boss.dx += Math.sign(boss.tx - boss.dx); else if (--boss.wait <= 0) { boss.wait = 60 + Math.random() * 120; boss.tx = Math.round((Math.random() - .5) * 96); }
  boss.x = x + w / 2 + boss.dx; boss.y = y + WALL + 97;
}
function drawBoss(D, t, c) {
  const x = Math.round(boss.x) - 6, walk = !boss.order && Math.abs(boss.tx - boss.dx) > 1, y = Math.round(boss.y) - 16 - (walk && t % 4 < 2 ? 1 : 0), live_ = boss.busy || boss.order;
  // Foco de luz que só ele tem
  const lit = c.createRadialGradient(boss.x, boss.y - 6, 2, boss.x, boss.y - 6, 30); lit.addColorStop(0, live_ ? '#ffd98a70' : '#ffd98a40'); lit.addColorStop(1, '#ffd98a00'); c.fillStyle = lit; c.fillRect(boss.x - 30, boss.y - 36, 60, 60);
  c.strokeStyle = live_ && t % 8 < 4 ? '#ffe9b0' : '#d99a2b'; c.lineWidth = 1; c.beginPath(); c.ellipse(Math.round(boss.x) + .5, Math.round(boss.y) + 1.5, 13, 4, 0, 0, 7); c.stroke();
  D(x, y + 16, 12, 2, '#0008'); BOSS.forEach((row, j) => { for (let i = 0; i < 12; i++) if (INK[row[i]]) D(x + i, y + j, 1, 1, INK[row[i]]); });
  const beat = live_ ? Math.round(Math.sin(t / 2.2) * 3) : 3, ly = y + 7 + beat, ry = y + 7 - beat; // braços; a batuta vai na mão direita
  D(x - 1, Math.min(y + 8, ly), 2, Math.abs(ly - y - 8) + 2, INK.d); D(x - 2, ly - 1, 2, 2, INK.w); D(x + 11, Math.min(y + 8, ry), 2, Math.abs(ry - y - 8) + 2, INK.d); D(x + 12, ry - 1, 2, 2, INK.w);
  for (let i = 1; i < 7; i++) D(x + 13 + i, ry - 1 - i, 1, 1, '#fff3c0');
  if (live_) { D(x + 19, ry - 9, 3, 3, t % 4 < 2 ? '#fff' : '#ffdf8a'); for (let i = 0; i < 3; i++) { const a = (t + i * 13) % 40, nx = x + 6 + Math.round(Math.sin((t + i * 30) / 9) * 14), ny = y - 4 - (a >> 1); if (a < 34) { D(nx, ny, 2, 2, '#ffdf8a'); D(nx + 1, ny - 4, 1, 4, '#ffdf8a'); D(nx + 2, ny - 4, 1, 1, '#ffdf8a'); } } }
}

// ── Balões e etiquetas, por cima do desenho ──
let balloons = [], tags = {};
const plain = s => String(s || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`#>|]+/g, '').replace(/^\s*[-•]\s+/gm, '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const gist = (s, n = 130) => { const t = plain(s).replace(/\n/g, ' · '); if (t.length <= n) return t; return t.slice(0, n).replace(/\s+\S*$/, '') + '…'; };
function member(who) {
  const list = crew[who.room] || [];
  if (who.node) {
    const exact = list.find(p => p.job && p.job.id === who.node);
    if (exact) return exact;
  }
  return list.find(p => !p.busy) || null;
}
function spot(who, id) { // onde está quem fala
  if (who.name === 'Maestro') return boss; const r = world.rooms[who.room]; if (who.name === 'Hubert') return { x: r[0] + r[2] / 2, y: r[1] + WALL + 48 };
  const p = member(who), away = couriers.find(c => (id && c.msg && c.msg.id === id) || (p && c.who === p)); if (away) return away; return p ? { x: r[0] + p.x, y: r[1] + p.y } : { x: r[0] + r[2] / 2, y: r[1] + r[3] - 20 };
}
function speak(who, to, text, id) {
  balloons = balloons.filter(b => b.key !== who.name + who.room + (who.node || '') || b.el.remove()); while (balloons.length >= (small() ? 1 : 3)) balloons.shift().el.remove();
  const el = node('div', null, 'balloon'), head = node('b', who.name + (to ? ' para ' + to : '')); head.style.color = who.name === 'Maestro' ? '#f5c451' : who.name === 'Hubert' ? '#fff' : ROOMS[who.room].color; const short = gist(text, small() ? 80 : 130); el.append(head, node('span', short)); $('talk').append(el);
  balloons.push({ el, who, id, key: who.name + who.room + (who.node || ''), until: Date.now() + 4500 + short.length * 45 }); paint();
}
function placeTalk() {
  const at = (el, x, y, dy) => { const w = el.offsetWidth / 2 + 6, h = el.offsetHeight; el.style.transform = `translate(${Math.round(Math.max(w, Math.min(innerWidth - w, cam.x + x * cam.s)))}px,${Math.round(Math.max(h + 54, cam.y + (y + dy) * cam.s))}px) translate(-50%,-100%)`; };
  for (const b of balloons) { const p = spot(b.who, b.id); at(b.el, p.x, p.y, -30); }
  const m = $('maestro'); m.style.transform = `translate(${Math.round(cam.x + boss.x * cam.s)}px,${Math.round(cam.y + (boss.y + 4) * cam.s)}px) translateX(-50%)`;
  m.hidden = cam.s < 1; const seen = {};
  if (cam.s >= 2.2) for (const id of selected ? [selected] : Object.keys(ROOMS)) crewIn(id).slice(0, 8).forEach((w, i) => { const p = (crew[id] || [])[i], a = lastAct(w), note = gist(noteOf(w), 90); if (!p) return; const k = w.chat_id + w.id; seen[k] = 1; const el = tags[k] || (tags[k] = $('talk').appendChild(node('div', null, 'tag'))), text = [agentName(w), a ? a.text : 'A pensar', note].join('|'); if (el.dataset.text !== text) { el.dataset.text = text; el.replaceChildren(node('b', agentName(w)), node('span', a ? a.text : 'A pensar')); if (note) el.append(node('small', note)); } el.hidden = hovered === p || balloons.some(b => b.who.node && b.who.node === w.id); at(el, world.rooms[id][0] + p.x, world.rooms[id][1] + p.y, -30); });
  drawTip(); for (const k in tags) if (!seen[k]) { tags[k].remove(); delete tags[k]; }
}

// ── Quem é e o que está a fazer: ao passar o rato, ou ao tocar com a sala aberta ──
let pointer = null, things = [], hovered = null;
function personAt(px, py) {
  const x = (px - cam.x) / cam.s, y = (py - cam.y) / cam.s, pad = Math.max(2, 6 / cam.s), hit = (p, w = 7, h = 19) => Math.abs(x - p.x) < w + pad && y > p.y - h - pad && y < p.y + 3 + pad;
  if (hit(boss, 8)) return { boss: true, x: boss.x, y: boss.y };
  for (const c of couriers) if (hit(c)) return { courier: c, x: c.x, y: c.y };
  for (const id in ROOMS) { const r = world.rooms[id]; for (const p of crew[id] || []) if (!couriers.some(c => c.who === p) && hit({ x: r[0] + p.x, y: r[1] + p.y })) return { id, p, x: r[0] + p.x, y: r[1] + p.y }; }
  for (const t of things) if (x > t.x && x < t.x + t.w && y > t.y && y < t.y + t.h) return { thing: t, x: t.x + t.w / 2, y: t.y + 24 };
  return null;
}
function about(h) { // [nome, estado, linhas]
  if (h.boss) { const n = ((snapshot || {}).workers || []).filter(w => w.status === 'running'), last = (mind.thoughts || [])[0]; return ['Maestro', 'Orquestrador', [n.length ? 'A coordenar ' + n.map(agentName).join(', ') + '.' : 'À espera de uma missão.', last && 'Última decisão, às ' + hour(last.ts) + ': ' + last.text + '.', 'Clica para ver missões decorridas, resoluções e reportes.']]; }
  if (h.courier) { const m = h.courier.msg, to = [...new Set((m.to || []).map(t => t.name))].join(' e '), verb = h.courier.boss ? 'Leva uma tarefa a ' : m.kind === 'order' ? 'A delegar tarefa a ' : m.kind === 'update' ? 'A partilhar progresso com ' : 'Leva o resultado a '; return [h.courier.boss ? 'Drone do Maestro' : m.source.name, h.courier.back ? 'De volta ao posto' : verb + to, [gist(m.text, 160)]]; }
  if (h.thing) { const on = h.thing.names.some(deviceOn); return [h.thing.names[0], on ? 'Ligada' : 'Desligada', []]; }
  const w = h.p.job; if (w) { const a = lastAct(w), l = live[w.chat_id] || {}, note = noteOf(w); return [agentName(w), a ? a.text : 'A pensar', [note && '«' + gist(note, 170) + '»', taskOf(w), 'Missão: ' + (w.turn_id && w.title ? w.title : missionName(w.chat_id)), l.since && 'Há ' + clock((Date.now() - l.since) / 1000)]]; }
  const past = missions.flatMap(m => m.messages.filter(x => x.kind === 'result' && x.source.room === h.id)).sort((a, b) => b.ts - a.ts)[0];
  return ['Tripulante · ' + ROOMS[h.id].name, 'Livre', [ROOMS[h.id].about, past && 'Último trabalho aqui: ' + past.source.name + ', ' + new Date(past.ts * 1000).toLocaleDateString('pt-PT', { day: 'numeric', month: 'short' }) + '.']];
}
function drawTip() {
  const tip = $('tip'), h = pointer && !fingers.size && personAt(...pointer); hovered = h && h.p; tip.hidden = !h; if (!h) return; const [name, state, lines] = about(h), key = JSON.stringify([name, state, lines]);
  if (tip.dataset.key !== key) { tip.dataset.key = key; tip.replaceChildren(node('b', name), node('span', state), ...lines.filter(Boolean).map(l => node('p', l))); }
  const w = tip.offsetWidth, H = tip.offsetHeight, x = cam.x + h.x * cam.s, y = cam.y + h.y * cam.s, right = x + 16 * cam.s + w < innerWidth - 8; // ao lado, para não tapar quem se está a ver
  const left = small() ? (innerWidth - w) / 2 : right ? x + 14 * cam.s : x - 14 * cam.s - w; tip.style.transform = `translate(${Math.round(Math.max(8, Math.min(innerWidth - w - 8, left)))}px,${Math.round(Math.max(60, Math.min(innerHeight - H - 90, y - H / 2 - 8 * cam.s)))}px)`;
}

// ── Conversas, missões decorridas e reportes ──
let missions = [], completedMissions = [], reports = [], mind = { now: '', thoughts: [] }, said = null, script = [], playing = null, replay = '', talkTab = 'all';
const openTalks = {}, openResolutions = {};
const key_ = (a, b) => a + ':' + b;
function play(m) {
  playing = { until: Date.now() + (calm ? 5000 : 3200), started: Date.now(), m }; const to = [...new Set((m.to || []).map(x => x.name))];
  speak(m.source, to.join(' e '), m.kind === 'order' ? m.text.split('\n')[0] : m.text, m.id); if (m.source.name === 'Maestro') boss.order = 30;
  if (!calm && m.source.room && world.rooms[m.source.room]) {
    const targets = (m.to || []).filter(t => t && t.room && world.rooms[t.room] && (t.room !== m.source.room || (t.node && t.node !== m.source.node) || (t.name && t.name !== m.source.name)));
    const unique = []; for (const t of targets) if (!unique.some(u => u.room === t.room && (u.node || u.name) === (t.node || t.name))) unique.push(t);
    if (unique.length) send(m, unique.slice(0, 3));
  }
}
function stage() { // uma fala de cada vez: a seguinte espera que a entrega chegue
  const now = Date.now(); for (const b of balloons.filter(b => b.until < now)) { b.el.remove(); balloons.splice(balloons.indexOf(b), 1); }
  if (playing) for (const b of balloons) if (b.id === playing.m.id) b.until = Math.max(b.until, now + 1500);
  if (playing && now > playing.until && (!couriers.some(c => !c.back && (c.path.length || c.wait > 0)) || now > playing.started + 12000)) playing = null;
  if (!playing && script.length) play(script.shift()); else if (!playing && replay) { replay = ''; notice('Fim da repetição.'); }
}
function rewatch(m) { closePanel(); script = [...m.messages]; replay = m.id; playing = null; couriers = []; look(''); notice('A rever uma missão já feita.', { label: 'Parar', keep: true, run: () => { script = []; replay = ''; playing = null; couriers = []; $('notice').hidden = true; } }); }
async function refreshTalk() {
  const [t, th] = await Promise.all([api('/api/station/talk').catch(() => null), api('/api/orchestrator/thoughts').catch(() => null)]);
  if (t) { missions = t.missions || []; completedMissions = t.completed || []; reports = t.reports || []; } if (th) mind = th;
  const lines = [...missions.flatMap(m => m.messages.map(x => ({ ...x, running: m.running }))),
    ...(mind.thoughts || []).map(x => ({ id: key_('t', x.ts), ts: x.ts, source: { name: 'Maestro', room: 'command' }, to: [], kind: 'thought', text: '«' + x.req + '»: ' + x.text })),
    ...((snapshot || {}).workers || []).flatMap(w => (w.acts || []).filter(a => a.kind === 'update').map(a => ({ id: key_(w.chat_id + w.id, a.ts), ts: a.ts, source: { name: agentName(w), room: w.room, node: w.id }, to: w.room === 'command' ? [] : [{ name: 'Maestro', room: 'command' }], kind: 'update', text: a.text, running: true })))].sort((a, b) => a.ts - b.ts);
  const first = !said, recent = Date.now() / 1000 - 300;
  const fresh = lines.filter(l => !first && !said.has(l.id) && (l.running || l.ts > recent));
  said = new Set(lines.map(l => l.id));
  if (!replay) script.push(...(first ? lines.filter(l => l.running || l.ts > recent).slice(-5) : fresh));
  script.splice(0, replay ? 0 : Math.max(0, script.length - 10));
  render();
}
const KIND = { ask: 'Pedido', plan: 'Plano', order: 'Tarefa', result: 'Resultado', error: 'Falhou', guide: 'Orientação', update: 'Progresso' };
const hour = ts => new Date(ts * 1000).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
function line(m) {
  const e = node('button', null, 'msg'), head = node('span', null, 'msg-head'), who = node('b', m.source.name); e.type = 'button'; e.dataset.kind = m.kind; who.style.color = m.source.name === 'Maestro' ? '#f5c451' : m.source.name === 'Hubert' ? '#fff' : ROOMS[m.source.room].color;
  const to = [...new Set((m.to || []).map(x => x.name + (x.node ? ' (' + ROOMS[x.room].name + ')' : '')))]; head.append(who, node('span', 'para ' + to.join(', '))); e.append(head, node('span', plain(m.text), 'msg-text'), node('small', (KIND[m.kind] || 'Nota') + ' · ' + hour(m.ts)));
  e.setAttribute('aria-expanded', 'false'); e.onclick = () => e.setAttribute('aria-expanded', String(e.getAttribute('aria-expanded') !== 'true')); return e;
}
const dateHour = ts => ts ? new Date(ts * 1000).toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
function resolutionCard(item_, kind) {
  const card = node('article', null, 'mission-card'), st = kind === 'pulse' ? 'pulse' : item_.status;
  card.dataset.status = st;
  const meta = node('div', null, 'mission-meta');
  const badgeLabel = kind === 'pulse' ? (item_.status === 'done' ? 'Pulso semanal' : 'Pulso à espera') : kind === 'routine' ? 'Rotina' : status(item_.status);
  const badge = node('span', badgeLabel, 'badge'); badge.dataset.status = st;
  meta.append(badge);
  const details = [item_.ts ? dateHour(item_.ts) : item_.when, item_.elapsed_s ? clock(item_.elapsed_s) : '', item_.agent].filter(Boolean);
  if (details.length) meta.append(node('span', details.join(' · ')));
  card.append(meta, node('strong', item_.title || 'Missão'));
  if (item_.objective && plain(item_.objective).toLowerCase() !== plain(item_.title).toLowerCase()) {
    card.append(node('p', 'Pedido: ' + plain(item_.objective), 'mission-obj'));
  }
  const fullRaw = kind === 'mission' ? item_.resolution : item_.text;
  const fullClean = plain(fullRaw || item_.summary || '');
  const shortClean = plain(item_.summary || fullClean);
  const long = fullClean.length > shortClean.length + 25;
  const key = (kind === 'mission' ? 'm:' : 'r:') + item_.id;
  const box = node('div', null, 'resolution-box');
  const lbl = node('span', kind === 'mission' ? (item_.status === 'failed' ? 'Motivo / resultado' : 'Resolução') : 'Reporte', 'resolution-label');
  const txt = node('p', openResolutions[key] || !long ? fullClean : shortClean, 'resolution-text');
  box.append(lbl, txt);
  card.append(box);
  const row = actions();
  if (long) {
    const toggle = button(openResolutions[key] ? 'Recolher' : 'Ler tudo', () => {
      openResolutions[key] = !openResolutions[key];
      txt.textContent = openResolutions[key] ? fullClean : shortClean;
      toggle.textContent = openResolutions[key] ? 'Recolher' : 'Ler tudo';
    });
    row.append(toggle);
  }
  if (item_.chat_id) row.append(button('Ver conversa', () => openChat(item_.chat_id)));
  const dlg = kind === 'mission' && missions.find(m => m.id === item_.id && m.messages && m.messages.length);
  if (dlg) row.append(button('Rever na estação', () => rewatch(dlg), 'primary'));
  if (row.children.length) card.append(row);
  return card;
}
function drawTalk() {
  if (panel !== 'talk') return;
  for (const b of $('talkTabs').children) b.setAttribute('aria-selected', String(b.dataset.tab === talkTab));
  $('talkCompletedWrap').hidden = !['all', 'completed'].includes(talkTab);
  $('talkReportsWrap').hidden = !['all', 'reports'].includes(talkTab);
  $('talkAgentsWrap').hidden = !['all', 'agents'].includes(talkTab);
  fill('completedMissions', completedMissions, c => resolutionCard(c, 'mission'), 'Ainda não há missões decorridas registadas.');
  fill('reportsList', reports, r => resolutionCard(r, r.kind === 'pulse' ? 'pulse' : 'routine'), 'Ainda não há reportes do Pulso nem de rotinas.');
  $('mindNow').textContent = mind.now ? mind.now[0].toUpperCase() + mind.now.slice(1) + '.' : 'A consultar…';
  fill('mind', (mind.thoughts || []).slice(0, 4), x => item(x.text[0].toUpperCase() + x.text.slice(1), ['«' + x.req + '» · ' + hour(x.ts)]), 'Sem decisões desde que o Maestro arrancou.');
  fill('dialogues', missions.map(({ ts, ...m }) => m), m => {
    const d = node('details'), s = node('summary'), when = m.messages.length ? new Date(m.messages[0].ts * 1000).toLocaleDateString('pt-PT', { day: 'numeric', month: 'short' }) : ''; d.open = m.running || !!(openTalks[m.id]); d.ontoggle = () => { openTalks[m.id] = d.open; };
    s.append(node('strong', gist(m.title, 90)), node('small', (m.running ? 'A decorrer' : when) + ' · ' + new Set(m.messages.filter(x => x.kind === 'order' && x.to && x.to[0]).map(x => x.to[0].node || x.to[0].name)).size + ' tarefas')); d.append(s);
    const row = actions(); if (m.messages.length) row.append(button('Rever na estação', () => rewatch(m), 'primary')); if (m.chat_id) row.append(button('Ver conversa', () => openChat(m.chat_id))); d.append(row, ...m.messages.map(line)); return d;
  }, 'Ainda não houve missões com vários agentes.');
}

function drawCrew(D, t) {
  for (const p of couriers) if (!p.boss) drawCourier(D, p, t);
  const away = new Set(couriers.map(p => p.who)); // quem foi entregar trabalho deixou o posto
  for (const id in ROOMS) { const [rx, ry] = world.rooms[id]; for (const p of (crew[id] || []).filter(p => !away.has(p)).sort((a, b) => a.y - b.y)) { const x = rx + p.x, y = ry + p.y; person(D, x, y, p.look || ROOMS[id].color, p.pose, t); const mail = (p.job && got[id + ':' + p.job.id] > 0) || (got[id] > 0 && p === crew[id][0]); if (p.busy || mail) { const bx = Math.round(x) + 5, by = Math.round(y) - 30, a = mail ? { icon: 'mail' } : lastAct(p.job); D(bx, by, 13, 12, '#0d0a08'); D(bx + 1, by + 1, 11, 10, (p.look && p.look.a) || ROOMS[id].color); D(bx, by + 12, 3, 2, '#0d0a08'); if (a) icon(D, a.icon, bx + 3, by + 2 + (t % 12 < 6 ? 0 : 1), '#0d0a08'); else for (let i = 0; i < 3; i++) D(bx + 3 + i * 3, by + (((t >> 2) % 3) === i ? 4 : 5), 2, 2, '#0d0a08'); } } }
}

function lifeStep() { bossStep(); for (const id in got) if (got[id] > 0) got[id]--; couriers.forEach(courierStep); couriers = couriers.filter(p => !p.gone); }

function drawWorld(t) {
  const c = frame.getContext('2d'), D = painter(c);
  c.globalCompositeOperation = 'copy'; c.drawImage(base, 0, 0); c.globalCompositeOperation = 'source-over';
  for (const a of animated) a(D, t, c);
  drawCrew(D, t);
  const l = light.getContext('2d'); l.globalCompositeOperation = 'source-over'; l.fillStyle = '#a39a98'; l.fillRect(0, 0, light.width, light.height); l.globalCompositeOperation = 'lighter';
  for (const g of glows) { const v = g.on(); if (!v) continue; const x = g.x / 4, y = g.y / 4, r = g.r / 4, a = l.createRadialGradient(x, y, 0, x, y, r); l.globalAlpha = .6 * v; a.addColorStop(0, g.color); a.addColorStop(1, '#0000'); l.fillStyle = a; l.fillRect(x - r, y - r, r * 2, r * 2); }
  l.globalAlpha = 1;
  c.globalCompositeOperation = 'multiply'; c.imageSmoothingEnabled = true; c.drawImage(light, 0, 0, world.w, world.h); c.globalCompositeOperation = 'source-over';
  drawBoss(D, t, c); for (const p of couriers) if (p.boss) drawCourier(D, p, t); // têm luz própria
  c.globalCompositeOperation = 'destination-in'; c.drawImage(base, 0, 0); c.globalCompositeOperation = 'source-over';
}

// ── Espaço, câmara e gestos ──
const screen = $('space'), S = screen.getContext('2d'); let sky, cam = { x: 0, y: 0, s: 1 }, goal = null, free = false;
function drawSky() {
  const w = Math.ceil(innerWidth / 2), h = Math.ceil(innerHeight / 2); sky = canvasOf(w, h); const c = sky.getContext('2d'), R = painter(c); seed = 99; R(0, 0, w, h, '#050406');
  const blob = (x, y, r, k) => { const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, k); g.addColorStop(1, '#0000'); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); };
  for (let i = 0; i < 16; i++) blob(w * (i % 2 ? .82 : .1) + (rnd() - .5) * w * .3, rnd() * h, 30 + rnd() * w * .13, ['#5a1f6a38', '#1f3f6a35', '#6a2f1f2c', '#1f5a4a22'][i % 4]);
  for (let i = 0; i < w * h / 520; i++) { const b = rnd(); R(rnd() * w, rnd() * h, 1, 1, b > .93 ? '#fff' : b > .7 ? '#a9b8d0' : '#4d5262'); }
  const px = w * .02, py = h * 1.02, r = h * .3; c.save(); c.beginPath(); c.arc(px, py, r, 0, 7); c.clip(); const g = c.createRadialGradient(px + r * .5, py - r * .6, r * .1, px, py, r); g.addColorStop(0, '#4f7ea6'); g.addColorStop(.5, '#1d3d59'); g.addColorStop(1, '#0a1420'); c.fillStyle = g; c.fillRect(px - r, py - r, r * 2, r * 2); c.lineCap = 'round'; for (let i = 0; i < 46; i++) { const a = -2.6 + rnd() * 2.2, q = r * (.35 + rnd() * .62); c.strokeStyle = ['#dcecf512', '#dcecf51c', '#0a203018'][i % 3]; c.lineWidth = 1 + rnd() * r * .035; c.beginPath(); c.ellipse(px, py + r * .15, q, q * .93, 0, a, a + .12 + rnd() * .5); c.stroke(); } blob(px - r * .5, py + r * .1, r * 1.2, '#02060ccc'); c.restore(); blob(px + r * .1, py - r * .2, r * 1.35, '#4a90c820');
}
function area() { // zona livre entre o topo, a doca e o painel aberto
  const open = !$('drawer').hidden, m = small(), top = m ? 84 : 62, bottom = m ? (open ? innerHeight * .68 : 74) : 80;
  const left = innerWidth > 1200 && !open && !$('missions').hidden ? 290 : 0;
  return { x: 10 + left, y: top, w: innerWidth - 20 - left - (open && !m ? 418 : 0), h: innerHeight - top - bottom };
}
function view(id) {
  const a = area(), r = id ? world.rooms[id] : [0, 0, world.w, world.h], pad = id ? 26 : 0, label = 26;
  const s = Math.min(a.w / (r[2] + pad * 2), (a.h - label) / (r[3] + pad * 2 + (id ? HULL : 0)), id ? 4 : 3);
  return { s, x: a.x + a.w / 2 - (r[0] + r[2] / 2) * s, y: a.y + (a.h - label) / 2 - (r[1] + r[3] / 2) * s };
}
function look(id, now) { free = false; goal = view(id); if (now || calm) { cam = { ...goal }; goal = null; } paint(); }
function zoom(k, x = innerWidth / 2, y = innerHeight / 2) { const from = goal || cam, s = Math.max(view('').s * .7, Math.min(6, from.s * k)), f = s / from.s; free = true; goal = { s, x: x - (x - from.x) * f, y: y - (y - from.y) * f }; if (calm) { cam = goal; goal = null; } paint(); }
function paint() {
  const d = Math.min(devicePixelRatio || 1, 2), W = Math.round(innerWidth * d), H = Math.round(innerHeight * d); if (screen.width !== W || screen.height !== H) { screen.width = W; screen.height = H; }
  S.setTransform(d, 0, 0, d, 0, 0); S.imageSmoothingEnabled = false; S.drawImage(sky, 0, 0, innerWidth, innerHeight); S.drawImage(frame, cam.x, cam.y, world.w * cam.s, world.h * cam.s);
  if (selected) { const [x, y, w, h] = world.rooms[selected]; S.save(); S.translate(cam.x, cam.y); S.scale(cam.s, cam.s); octagon(S, x - 1, y - 1, w + 2, h + 2, CUT); S.strokeStyle = ROOMS[selected].color; S.lineWidth = 1; S.stroke(); S.restore(); }
  for (const b of $('labels').children) { const [x, y, w, h] = world.rooms[b.dataset.room]; b.style.transform = `translate(${Math.round(cam.x + (x + w / 2) * cam.s)}px,${Math.round(cam.y + (y + h + 3) * cam.s)}px) translateX(-50%)`; }
  placeTalk();
}
const roomAt = (px, py) => { const x = (px - cam.x) / cam.s, y = (py - cam.y) / cam.s; return Object.keys(ROOMS).find(id => { const r = world.rooms[id]; return x > r[0] && x < r[0] + r[2] && y > r[1] && y < r[1] + r[3] + HULL; }); };
const fingers = new Map(); let moved = 0, gap = 0;
screen.onpointerdown = e => { screen.setPointerCapture(e.pointerId); fingers.set(e.pointerId, e); if (fingers.size === 1) moved = 0; gap = 0; };
screen.onpointerleave = () => { pointer = null; drawTip(); };
screen.onpointermove = e => {
  if (e.pointerType === 'mouse') { pointer = [e.clientX, e.clientY]; drawTip(); }
  const last = fingers.get(e.pointerId); if (!last) { screen.classList.toggle('over', !!roomAt(e.clientX, e.clientY)); return; }
  fingers.set(e.pointerId, e); const dx = e.clientX - last.clientX, dy = e.clientY - last.clientY; moved += Math.abs(dx) + Math.abs(dy); if (moved < 6) return;
  goal = null; free = true; screen.classList.add('drag');
  if (fingers.size === 2) { const [a, b] = [...fingers.values()], g = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); if (gap) { zoom(g / gap, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2); cam = goal || cam; goal = null; } gap = g; } else { cam.x += dx; cam.y += dy; }
  paint();
};
screen.onpointerup = screen.onpointercancel = e => { const click = e.type === 'pointerup' && fingers.size === 1 && moved < 6; fingers.delete(e.pointerId); gap = 0; screen.classList.remove('drag'); if (click) { const h = personAt(e.clientX, e.clientY), id = roomAt(e.clientX, e.clientY); if (e.pointerType !== 'mouse') pointer = h && cam.s >= 2 ? [e.clientX, e.clientY] : null; if (h && h.boss) openPanel('talk'); else if (pointer && e.pointerType !== 'mouse') drawTip(); else if (id) openRoom(id); else if (panel) closePanel(); } };
screen.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * .0015), e.clientX, e.clientY); }, { passive: false });
$('zoomIn').onclick = () => zoom(1.35); $('zoomOut').onclick = () => zoom(1 / 1.35);
$('all').onclick = () => { closePanel(); look(''); };
let shape = ''; addEventListener('resize', () => { drawSky(); const was = world; if ((innerWidth / innerHeight < .85 ? TALL : WIDE) !== was) { crew = {}; couriers = []; build(); drawWorld(tick); } const now = innerWidth + 'x' + innerHeight; if (now !== shape) { shape = now; look(selected, true); } });

// Só pinta quando há movimento: 12 quadros/s, parado com o separador escondido
let lastStep = 0;
function loop(now) {
  requestAnimationFrame(loop); if (document.hidden) return; let dirty = false;
  if (goal) { const k = .2; for (const p of ['x', 'y', 's']) cam[p] += (goal[p] - cam[p]) * k; if (Math.abs(goal.s - cam.s) < .002 && Math.abs(goal.x - cam.x) + Math.abs(goal.y - cam.y) < .6) { cam = goal; goal = null; } dirty = true; }
  if (now - lastStep > (calm ? 1000 : 83)) { lastStep = now; if (!calm) tick++; for (const id in ROOMS) for (let i = 0; i < (calm ? 400 : 1); i++) crewStep(id, tick); lifeStep(); stage(); drawWorld(tick); dirty = true; }
  if (dirty) paint();
}

// ───────────────────────── Painel lateral ─────────────────────────
const TITLES = { mission: 'Nova missão', queue: 'Fila de trabalho', routines: 'Rotinas', crew: 'Chat local', talk: 'Histórico e reportes' };
let opener = null;
function openPanel(name, { focus = true } = {}) {
  if (!panel) opener = document.activeElement; panel = name; $('drawer').hidden = false;
  for (const s of document.querySelectorAll('[data-panel]')) s.hidden = s.dataset.panel !== name;
  for (const b of document.querySelectorAll('[data-open]')) b.setAttribute('aria-expanded', String(b.dataset.open === name));
  if (name !== 'room') selected = '';
  $('drawerTitle').textContent = name === 'room' ? ROOMS[selected].name : TITLES[name]; $('drawer').scrollTop = 0;
  render(true); if (focus) $('drawerTitle').focus({ preventScroll: true });
  if (name === 'routines') loadRoutines(); if (name === 'talk') refreshTalk(); if (name === 'crew') { loadProfiles(); loadLocal(); }
  if (name !== 'room' && !free) look('');
}
function closePanel() { if (!panel) return; panel = ''; selected = ''; $('drawer').hidden = true; for (const b of document.querySelectorAll('[data-open]')) b.setAttribute('aria-expanded', 'false'); if (opener && opener.isConnected) opener.focus({ preventScroll: true }); render(); look(''); }
function openRoom(id) {
  selected = id; openPanel('room'); look(id);
  $('roomAbout').textContent = ROOMS[id].about; const show = !!ROUTES[id]; $('inventory').hidden = !show;
  if (show) { $('inventoryTitle').textContent = { home: 'Aparelhos', nas: 'Servidor', media: 'Downloads' }[id]; $('homeFilters').hidden = id !== 'home'; $('deviceFilter').value = ''; $('devices').replaceChildren(); $('inventoryStatus').textContent = 'A consultar…'; if (inventory[id]) renderInventory(); loadInventory(id); }
  if (id === 'command') loadChats(); if (id === 'laboratory') loadLocal();
}
// ── Anexos da nova missão: escolher, colar ou arrastar ──
let attached = [];
const dataUrl = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(Error('Não consegui ler o ficheiro.')); r.readAsDataURL(blob); });
async function readable(file) { // o Maestro guarda PNG, JPEG e WebP; o resto, e as fotos muito grandes, passa a JPEG
  if (/^image\/(png|jpeg|webp)$/.test(file.type) && file.size < 5e6) return dataUrl(file);
  let bmp; try { bmp = await createImageBitmap(file); } catch { throw Error('O browser não consegue abrir «' + file.name + '». Usa PNG, JPEG ou WebP.'); }
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height)), c = canvasOf(Math.round(bmp.width * k), Math.round(bmp.height * k)), g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', .9);
}
async function attach(files) {
  for (const file of files) {
    if (attached.length >= 10) { notice('São no máximo 10 anexos por missão.', { bad: true }); break; }
    const image = /^image\//.test(file.type) || /\.hei[cf]$/i.test(file.name), a = { name: file.name || 'imagem', image, preview: image ? URL.createObjectURL(file) : '', path: '' }; attached.push(a); drawAttached();
    a.done = (async () => { try {
      if (image) a.path = (await api('/api/upload', { name: a.name, data_url: await readable(file) }, 120000)).path;
      else { const text = await file.text(); if (file.size > 2e6 || text.includes('\0')) throw Error('«' + a.name + '» não é um ficheiro de texto até 2 MB.'); Object.assign(a, await api('/api/paste-file', { name: a.name, text }, 120000), { name: a.name }); }
    } catch (e) { detach(a); fail(e); } drawAttached(); })();
  }
}
function detach(a) { attached = attached.filter(x => x !== a); if (a.preview) URL.revokeObjectURL(a.preview); drawAttached(); }
function drawAttached() {
  $('attached').replaceChildren(...attached.map(a => { const e = node('div', a.image ? null : a.name, 'file'), x = node('button', '✕'); e.dataset.busy = String(!a.path); e.title = a.name; if (a.image) { const i = node('img'); i.src = a.preview; i.alt = a.name; e.append(i); } x.type = 'button'; x.setAttribute('aria-label', 'Tirar ' + a.name); x.onclick = () => detach(a); e.append(x); return e; }));
}
$('attach').onclick = () => $('files').click(); $('files').onchange = () => { attach([...$('files').files]); $('files').value = ''; };
addEventListener('paste', e => { const files = [...((e.clipboardData || {}).files || [])]; if (panel !== 'mission' || !files.length) return; e.preventDefault(); attach(files); });
addEventListener('dragover', e => { if (![...e.dataTransfer.types].includes('Files')) return; e.preventDefault(); $('mission').classList.toggle('drop', panel === 'mission'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('mission').classList.remove('drop'); });
addEventListener('drop', e => { if (!e.dataTransfer.files.length) return; e.preventDefault(); $('mission').classList.remove('drop'); if (panel !== 'mission') newMission(); attach([...e.dataTransfer.files]); });

function newMission(project) { if (project && [...$('project').options].some(o => o.value === project)) $('project').value = project; openPanel('mission', { focus: false }); $('objective').focus(); }
$('close').onclick = closePanel;
addEventListener('keydown', e => { if (e.key === 'Escape' && panel && !$('ask').open) closePanel(); });
for (const b of document.querySelectorAll('[data-open]')) b.onclick = () => panel === b.dataset.open ? closePanel() : b.dataset.open === 'mission' ? newMission() : openPanel(b.dataset.open);
$('gActive').onclick = $('gWaiting').onclick = () => openPanel('queue'); $('maestro').onclick = () => openPanel('talk'); $('gLocal').onclick = () => openRoom('laboratory');
$('openHistoryFromQueue').onclick = () => openPanel('talk');
for (const b of $('talkTabs').children) b.onclick = () => { talkTab = b.dataset.tab; $('drawer').scrollTop = 0; drawTalk(); };

for (const id in ROOMS) { const b = node('button'); b.type = 'button'; b.dataset.room = id; b.append(node('strong', ROOMS[id].name), node('span', '…')); b.onclick = () => openRoom(id); $('labels').append(b); }

const drawn = {};
function fill(id, data, make, blank) { // só refaz a lista quando os dados mudam, para não perder o foco nem cliques a meio
  const key = JSON.stringify(data); if (drawn[id] === key) return; drawn[id] = key;
  const items = data.map(make); $(id).replaceChildren(...(items.length ? items : [node('p', blank, 'muted')]));
}
function item(title, lines = [], state) { const e = node('div', null, 'item'); e.append(node('strong', title)); if (state) { const s = node('span', status(state), 'state'); s.dataset.state = state; e.append(s); } for (const l of lines) if (l) e.append(node('small', l)); return e; }
function actions(...buttons) { const r = node('div', null, 'actions'); r.append(...buttons); return r; }

function render(force) {
  if (force) for (const k in drawn) delete drawn[k];
  const all = (snapshot || {}).workers || [], queue = (snapshot || {}).queue || [];
  for (const b of $('labels').children) { const id = b.dataset.room; b.lastChild.textContent = snapshot ? roomLine(id) : '…'; b.setAttribute('aria-pressed', String(selected === id)); b.dataset.active = String(crewIn(id).length > 0); b.dataset.bad = String(id === 'nas' && containers().some(sick)); }
  if (!snapshot) return;
  const waiting = queue.filter(q => q.status === 'queued').length, stuck = queue.filter(q => q.status !== 'running').length;
  drawMissions(all); drawTalk();
  $('active').textContent = all.filter(w => w.status === 'running').length; $('waiting').textContent = waiting; $('queueBadge').hidden = !stuck; $('queueBadge').textContent = stuck;
  $('queueState').textContent = snapshot.paused ? 'Em pausa. As missões novas ficam à espera.' : 'Ativa. As missões arrancam sozinhas.'; $('pause').textContent = snapshot.paused ? 'Retomar fila' : 'Pausar fila';
  if (panel === 'queue') fill('queue', queue, q => {
    const e = item(q.title || 'Missão', [q.status === 'running' ? '' : REASON[q.reason] || (/ /.test(q.reason) ? q.reason : '')], q.status), row = actions(); if (q.chat_id) row.append(button('Ver conversa', () => openChat(q.chat_id)));
    if (['interrupted', 'stopped'].includes(q.status)) row.append(button('Retomar', async () => { await api('/api/chat/queue/retry', { task_id: q.id }); notice('Missão de volta à fila.'); await refresh(); }));
    if (['queued', 'interrupted'].includes(q.status)) row.append(button('Cancelar', async () => { if (await ask('Cancelar «' + q.title + '»?', 'Cancelar missão')) { await api('/api/chat/queue/cancel', { task_id: q.id }); notice('Missão cancelada.'); await refresh(); } }));
    if (q.status === 'queued') row.append(button('Avançar já', async () => { if (await ask('Correr «' + q.title + '» já, à frente das outras?', 'Avançar já')) { await api('/api/chat/queue/force', { task_id: q.id }); notice('Missão a avançar.'); await refresh(); } }));
    if (q.status === 'running') row.append(button('Orientar', () => steer(q)), button('Parar', async () => { if (await ask('Parar «' + q.title + '»? O trabalho feito até agora fica na conversa.', 'Parar missão')) { await api('/api/chat/stop', { id: q.chat_id }); notice('Missão parada.'); await refresh(); } }));
    e.append(row); return e;
  }, 'Não há missões à espera nem a correr.');
  if (panel !== 'room') return;
  fill('workers', all.filter(w => w.room === selected).map(w => ({ ...w, live: w.status === 'running' ? live[w.chat_id] : null })), w => {
    const deps = (w.depends_on || []).map(d => (all.find(o => o.id === d && o.chat_id === w.chat_id) || {}).title || d);
    const l = w.live, named = w.title && w.title !== w.model;
    const e = item(named ? w.title : missionName(w.chat_id), [w.model.replace(/^Motor · /, ''), (l && l.note) || actsOf(w).length ? '' : w.status === 'running' ? w.step : '', deps.length ? 'Começa depois de: ' + deps.join(', ') : ''], w.status); if (l && l.note) e.append(node('p', plain(l.note), 'now')); if (l && l.todos.length) e.append(taskList(l.todos)); 
    const did = actsOf(w).filter(a => a.kind === 'action').map(a => ({ ...act(a), ts: a.ts })).filter((a, i, all_) => !i || a.text !== all_[i - 1].text).slice(-6).reverse();
    if (did.length) { const l_ = node('ul', null, 'did'); for (const a of did) { const li = node('li', a.text); li.prepend(node('time', hour(a.ts))); l_.append(li); } e.append(l_); }
    if (w.chat_id) { const row = actions(button('Ver conversa', () => openChat(w.chat_id))); if (['running', 'pending'].includes(w.status)) row.append(button('Orientar', () => steer(w))); if (w.status === 'running') row.append(button('Parar missão', async () => { if (await ask('Parar «' + missionName(w.chat_id) + '»? O trabalho feito até agora fica na conversa.', 'Parar missão')) { await api('/api/chat/stop', { id: w.chat_id }); notice('Missão parada.'); await refresh(); } })); e.append(row); } return e;
  }, 'Ninguém está a trabalhar nesta sala.');
  const extra = [{ id: selected, chats: selected === 'command' ? chats : [], local: selected === 'laboratory' ? local : null }];
  fill('roomExtra', extra, () => {
    const box = node('div'); box.append(actions(button('Nova missão', () => newMission(PROJECT[selected]), 'primary'), ...(selected === 'command' ? [button('Histórico e reportes', () => openPanel('talk'))] : []), ...(selected === 'laboratory' ? [button('Chat local', () => openPanel('crew'))] : [])));
    if (selected === 'command' && chats.length) { box.append(node('h2', 'Últimas conversas')); for (const c of chats) { const e = item(c.title, [new Date(c.updated_at * 1000).toLocaleString('pt-PT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })]); e.append(actions(button('Abrir', () => openChat(c.id)))); box.append(e); } }
    if (selected === 'laboratory' && local) { box.append(node('h2', 'PC fixo'), node('p', localText(), 'muted')); if ((local.models || []).length) box.append(node('h2', 'Modelos instalados')); for (const m of local.models || []) box.append(item(m.name, [bytes(m.size)])); }
    return box;
  }, '');
}

// ───────────────────────── Dados ─────────────────────────
async function refresh() {
  if (loading) return; loading = true;
  try { snapshot = await api('/api/station'); if (online !== true) { $('connection').textContent = 'NAS ligado'; $('connection').dataset.bad = 'false'; } online = true; $('pause').disabled = false; render(); }
  catch (e) { if (online !== false) { $('connection').textContent = 'Sem ligação ao NAS'; $('connection').dataset.bad = 'true'; fail(e); } online = false; $('pause').disabled = true; }
  finally { loading = false; }
}
function drawMissions(all) { // cartões à esquerda: uma missão por conversa a correr
  const ids = [...new Set(all.filter(w => w.status === 'running').map(w => w.chat_id))].slice(0, 3), was = $('missions').hidden;
  $('missions').hidden = !ids.length || !!panel;
  fill('missions', ids.map(id => { const w = all.find(x => x.chat_id === id && x.status === 'running'), l = live[id] || {}; return { id, room: w.room, name: missionName(id), model: agentName(w), doing: (lastAct(w) || {}).text, note: l.note, todos: l.todos || [], time: l.since ? clock((Date.now() - l.since) / 1000) : '' }; }), m => {
    const b = node('button', null, 'card'); b.type = 'button'; b.append(node('strong', m.name)); if (m.todos.length) b.append(taskList(m.todos.slice(0, 6))); else if (m.note) b.append(node('span', m.note));
    if (m.doing) b.append(node('span', m.doing, 'doing'));
    b.append(node('small', [m.model, m.time].filter(Boolean).join(' · '))); b.onclick = () => openRoom(m.room); return b;
  }, '');
  if (was !== $('missions').hidden && !panel && !free) look('');
}
async function refreshLive() { // o mesmo estado ao vivo que a conversa mostra
  const ids = [...new Set(((snapshot || {}).workers || []).filter(w => w.status === 'running' && w.chat_id).map(w => w.chat_id))].slice(0, 3), next = {};
  await Promise.all(ids.map(async id => { try {
    const j = (await api('/api/chat/job?id=' + encodeURIComponent(id))).job; if (!j || j.status !== 'running') return;
    const note = [...(j.progress_events || [])].reverse().find(e => e.kind === 'update');
    const since = Date.now() - j.elapsed_s * 1000, old = (live[id] || {}).since;
    next[id] = { acts: (j.progress_events || []).slice(-12).map(({ kind, text, ts }) => ({ kind, text: text.slice(0, 600), ts })), todos: (j.todos || []).map(({ text, status }) => ({ text, status })), note: note ? note.text.slice(0, 280) : '', since: old && Math.abs(old - since) < 5000 ? old : since };
  } catch { if (live[id]) next[id] = live[id]; } }));
  live = next; if (ids.some(id => !chats.some(c => c.id === id))) await loadChats(); render();
}
$('pause').onclick = async () => { const b = $('pause'); b.disabled = true; try { const paused = !snapshot.paused; await api('/api/queue/policy', { paused }); notice(paused ? 'Fila em pausa.' : 'Fila retomada.'); snapshot.paused = paused; render(); } catch (e) { fail(e); } finally { b.disabled = online === false; } };
async function loadChats() { try { chats = ((await api('/api/chats')).chats || []).filter(c => !c.archived).sort((a, b) => b.updated_at - a.updated_at).slice(0, 6).map(({ id, title, updated_at }) => ({ id, title, updated_at })); render(); } catch (e) { fail(e); } }

const localText = () => !local ? 'A consultar o PC fixo…' : local.game_mode ? 'Em modo jogo: os modelos locais estão em pausa.' : pcOn() ? 'Ligado, com o Ollama pronto.' + (local.busy ? ' A placa gráfica está ocupada.' : '') : local.reason || 'Desligado ou sem o Ollama a correr.';
async function loadLocal() {
  try {
    local = await api('/api/local/status'); $('local').textContent = local.game_mode ? 'em jogo' : pcOn() ? 'ligado' : 'desligado'; $('localDetail').textContent = localText();
    const el = $('profileModel'), v = el.value, names = (local.models || []).map(m => m.name).join('|');
    if (el.dataset.names !== names) { el.dataset.names = names; el.replaceChildren(new Option('Escolher automaticamente', '')); for (const m of local.models || []) el.add(new Option(m.name, 'local:' + m.name)); setModel(v); } render();
  } catch { $('local').textContent = '?'; $('localDetail').textContent = 'Não consegui saber o estado do PC fixo.'; }
}
function setModel(v) { const el = $('profileModel'); if (v && ![...el.options].some(o => o.value === v)) el.add(new Option(v.replace(/^local:/, ''), v)); el.value = v || ''; }

function showForm(form, opener_, show) { form.hidden = !show; opener_.hidden = show; if (show) { form.scrollIntoView({ block: 'nearest' }); form.querySelector('input:not([type=hidden])').focus(); } }
async function loadProfiles() {
  try { profiles = (await api('/api/local/assistants')).assistants || []; } catch (e) { return fail(e); }
  delete drawn.assistants; fill('assistants', profiles, a => {
    const e = item(a.name, [a.model_id ? a.model_id.replace(/^local:/, '') : 'Modelo escolhido automaticamente']);
    e.append(actions(button('Conversar', async () => { const c = (await api('/api/chat/new', { project: 'nas', engine: 'local' })).chat; await api('/api/local/chat', { id: c.id, assistant_id: a.id }); openChat(c.id); }, 'primary'), button('Editar', () => editProfile(a)),
      button('Apagar', async () => { if (await ask('Apagar «' + a.name + '»? Não dá para recuperar.', 'Apagar personagem')) { await api('/api/local/assistants/delete', { kind: 'assistants', id: a.id }); notice('Personagem apagada.'); await loadProfiles(); } }))); return e;
  }, 'Ainda não criaste nenhuma personagem.');
}
function editProfile(a) { $('profile').reset(); $('profileFormTitle').textContent = a ? 'Editar ' + a.name : 'Nova personagem'; $('profileId').value = a ? a.id : ''; if (a) { $('profileName').value = a.name; $('profileSystem').value = a.system; $('profileExamples').value = a.examples || ''; $('profileMemory').checked = !!a.memory; } setModel(a ? a.model_id : ''); showForm($('profile'), $('newProfile'), true); }
$('newProfile').onclick = () => editProfile(null); $('clearProfile').onclick = () => showForm($('profile'), $('newProfile'), false);

const DAYS = ['seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom'], LONG = ['segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo'];
DAYS.forEach((d, i) => { const l = node('label'), c = node('input'); c.type = 'checkbox'; c.value = i; c.checked = true; c.setAttribute('aria-label', LONG[i]); l.append(c, node('span', d)); $('routineDays').append(l); });
const dayBoxes = () => [...$('routineDays').querySelectorAll('input')];
function when(s) { const d = (s.days || []).join(''), names = (s.days || []).map(i => LONG[i]); return (!d ? 'todos os dias' : d === '01234' ? 'nos dias úteis' : d === '56' ? 'ao fim de semana' : names.length === 1 ? (s.days[0] > 4 ? 'ao ' : 'à ') + names[0] : 'à ' + names.slice(0, -1).join(', ') + ' e ' + names.at(-1)).replace(/^à (?=sábado|domingo)/, 'ao ') + ' às ' + s.time_hhmm; }
async function loadRoutines() {
  try { schedules = (await api('/api/schedules')).schedules || []; } catch (e) { return fail(e); }
  delete drawn.routines; fill('routines', schedules, s => {
    const mission = s.kind === 'maestro_prompt', known = mission || ['ha_toggle', 'docker_restart'].includes(s.kind), armed = known && s.enabled && (!mission || s.execute_real);
    const chat = s.execute_real && (/chat-[\w-]+/.exec(s.last_result || '') || [])[0];
    const e = item(s.name, [s.target, !known ? 'Rotina antiga, de um tipo que já não corre. Podes apagá-la.' : armed ? 'Corre ' + when(s) + '.' : mission && !s.execute_real ? 'Por ativar: ainda não corre sozinha.' : 'Em pausa.', known && (s.execute_real || !mission) && s.last_run ? 'Última vez: ' + s.last_run : '']), row = actions();
    if (mission && !s.execute_real) row.append(button('Ativar', async () => { if (await ask('Correr «' + s.name + '» ' + when(s) + '? Pode usar modelos externos, dentro das quotas.', 'Ativar rotina')) { await api('/api/schedules/save', { ...s, execute_real: true, enabled: true, last_run: null, last_result: 'Agendado' }); notice('Rotina ativa, ' + when(s) + '.'); await loadRoutines(); } }, 'primary'));
    else if (known) row.append(button(s.enabled ? 'Pausar' : 'Retomar', async () => { await api('/api/schedules/toggle', { id: s.id }); notice(s.enabled ? 'Rotina em pausa.' : 'Rotina retomada.'); await loadRoutines(); }));
    if (known) row.append(button('Correr agora', async () => { if (!await ask('Correr «' + s.name + '» agora?', 'Correr agora')) return; const d = await api('/api/schedules/run', { id: s.id }), id = (/chat-[\w-]+/.exec(d.result || '') || [])[0]; notice(mission ? 'Rotina enviada para a fila.' : d.result, id ? { label: 'Ver conversa', run: () => openChat(id) } : {}); await Promise.all([loadRoutines(), refresh()]); }));
    if (chat) row.append(button('Ver última conversa', () => openChat(chat))); if (mission) row.append(button('Editar', () => editRoutine(s)));
    row.append(button('Apagar', async () => { if (await ask('Apagar a rotina «' + s.name + '»? Não dá para recuperar.', 'Apagar rotina')) { await api('/api/schedules/toggle', { id: s.id, delete: true }); notice('Rotina apagada.'); await loadRoutines(); } })); e.append(row); return e;
  }, 'Ainda não há rotinas.');
}
function editRoutine(s) { $('routine').reset(); $('routineFormTitle').textContent = s ? 'Editar rotina' : 'Nova rotina'; $('routineId').value = s ? s.id : ''; for (const c of dayBoxes()) c.checked = !s || !(s.days || []).length || s.days.includes(+c.value); if (s) { $('routineName').value = s.name; $('routineTime').value = s.time_hhmm; $('routineText').value = s.target; $('approveRoutine').checked = !!s.execute_real; } showForm($('routine'), $('newRoutine'), true); }
$('newRoutine').onclick = () => editRoutine(null); $('cancelRoutine').onclick = () => showForm($('routine'), $('newRoutine'), false);

function submit(form, fn) { form.onsubmit = async e => { e.preventDefault(); const b = form.querySelector('button.primary'); if (b.disabled) return; b.disabled = true; try { await fn(); } catch (err) { fail(err); } finally { b.disabled = false; } }; }
submit($('mission'), async () => {
  const goal = $('objective').value.trim(), project = $('project').value; if (!goal) return notice('Escreve primeiro o objetivo.', { bad: true });
  const chosen = attached.length; await Promise.all(attached.map(a => a.done)); // espera pelos ficheiros que ainda estão a subir
  if (attached.length < chosen) return; // um anexo falhou: o aviso já o diz, e a missão não segue incompleta
  const images = attached.filter(a => a.image).map(a => a.path), docs = attached.filter(a => !a.image).map(({ path, name, chars }) => ({ path, name, chars })), files = JSON.stringify([images, docs]);
  // A mesma tentativa reutiliza conversa e chave, para um reenvio após falha não duplicar a missão
  if (!submission || submission.goal !== goal || submission.project !== project || submission.files !== files) { const c = (await api('/api/chat/new', { project, engine: 'auto' })).chat; submission = { id: c.id, project, goal, files, key: Date.now() + '-' + Math.random() }; }
  const id = submission.id; await api('/api/chat/send', { id, project, engine: 'auto', text: goal, images, docs, request_id: submission.key });
  submission = null; $('objective').value = ''; [...attached].forEach(detach); notice(snapshot && snapshot.paused ? 'Missão guardada. A fila está em pausa.' : 'Missão enviada.', { label: 'Ver conversa', run: () => openChat(id) }); openPanel('queue'); await refresh();
});
submit($('profile'), async () => { await api('/api/local/assistant/save', { id: $('profileId').value, name: $('profileName').value, system: $('profileSystem').value, examples: $('profileExamples').value, model_id: $('profileModel').value, memory: $('profileMemory').checked }); notice('Personagem guardada.'); showForm($('profile'), $('newProfile'), false); await loadProfiles(); });
submit($('routine'), async () => {
  const days = dayBoxes().filter(c => c.checked).map(c => +c.value); if (!days.length) return notice('Escolhe pelo menos um dia.', { bad: true });
  const id = $('routineId').value, old = schedules.find(s => s.id === id) || {}; await api('/api/schedules/save', { ...old, name: $('routineName').value, time_hhmm: $('routineTime').value, days: days.length === 7 ? [] : days, target: $('routineText').value, kind: 'maestro_prompt', execute_real: true, enabled: old.execute_real ? old.enabled : true, ...(old.execute_real ? {} : { last_run: null, last_result: 'Agendado' }) });
  notice('Rotina guardada.'); showForm($('routine'), $('newRoutine'), false); await loadRoutines();
});

// ── Casa, NAS e Media ──
const ROUTES = { home: '/api/station/home', nas: '/api/station/nas', media: '/api/media/queue' };
function bytes(n) { if (n == null) return 'desconhecido'; const gb = n / 1e9; return gb >= 1000 ? (gb / 1000).toFixed(1).replace('.', ',') + ' TB' : gb.toFixed(1).replace('.', ',') + ' GB'; }
function metric(title, detail, pct) { const e = item(title, [detail]); if (Number.isFinite(pct)) { const m = node('div', null, 'meter'), i = node('i'); i.style.width = Math.max(0, Math.min(100, pct)) + '%'; i.dataset.high = String(pct > 85); m.append(i); e.append(m); } return e; }
const EXTRA = /LED$|Atualização automática|Desligar automático|por inatividade|protegida/i; // opções dos aparelhos: vão depois dos aparelhos
function renderInventory() {
  const room = selected, d = inventory[room]; if (!d || !ROUTES[room]) return; const out = [];
  $('inventoryStatus').textContent = d.error || 'Visto às ' + new Date((d.checked_at || d.updated_at || Date.now() / 1000) * 1000).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  if (d.error) { delete drawn.devices; return $('devices').replaceChildren(); }
  const q = $('deviceFilter').value.toLowerCase().trim(), key = JSON.stringify([room, q, $('showSensors').checked, d.entities || d.containers || d.queue, d.storage, d.host && Math.round(d.host.memory_available / 1e8), d.recent]); if (drawn.devices === key) return; drawn.devices = key;
  if (room === 'home') {
    for (const x of (d.entities || []).filter(x => (x.controllable || $('showSensors').checked) && (!q || x.name.toLowerCase().includes(q))).sort((a, b) => b.controllable - a.controllable || EXTRA.test(a.name) - EXTRA.test(b.name) || (b.state === 'on') - (a.state === 'on') || a.name.localeCompare(b.name, 'pt'))) {
      const e = item(x.name, x.controllable && ['on', 'off'].includes(x.state) ? [] : [x.unit ? x.state + ' ' + x.unit : status(x.state)]);
      if (x.controllable && ['on', 'off'].includes(x.state)) { e.classList.add('switch'); const on = x.state === 'on', b = button(on ? 'Ligado' : 'Desligado', async () => {
        if (!await ask((on ? 'Desligar «' : 'Ligar «') + x.name + '»?', on ? 'Desligar' : 'Ligar')) return;
        try { await api('/api/station/home/action', { entity_id: x.entity_id, action: on ? 'turn_off' : 'turn_on', expected_state: x.state }); notice((on ? 'Ordem para desligar «' : 'Ordem para ligar «') + x.name + '» aceite.'); } finally { setTimeout(() => loadInventory('home'), 900); }
      }); b.dataset.on = String(on); b.setAttribute('aria-label', x.name + ': ' + status(x.state) + '. ' + (on ? 'Desligar' : 'Ligar')); e.append(b); }
      out.push(e);
    }
  } else if (room === 'nas') {
    const h = d.host || {}; if (h.memory_total) out.push(metric('Memória', bytes(h.memory_available) + ' livres de ' + bytes(h.memory_total), 100 * (1 - h.memory_available / h.memory_total)));
    for (const s of d.storage || []) out.push(metric(s.mount === '/' ? 'Disco do sistema' : s.mount.replace(/^\/srv\//, ''), bytes(s.available) + ' livres de ' + bytes(s.total), 100 * (1 - s.available / s.total)));
    out.push(node('h2', 'Contentores')); const rank = c => sick(c) ? 0 : c.state === 'running' ? 2 : 1;
    for (const c of [...(d.containers || [])].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))) {
      const up = c.state === 'running', e = item(c.name, [sick(c) ? 'Com problemas: ' + c.status : up ? 'A correr' : 'Parado (' + c.status + ')']), log = node('pre'); log.hidden = true;
      e.append(actions(button(up ? 'Reiniciar' : 'Arrancar', async () => { if (!await ask((up ? 'Reiniciar «' : 'Arrancar «') + c.name + '»?', up ? 'Reiniciar' : 'Arrancar')) return; await api('/api/container/action', { name: c.name, action: 'restart' }); notice('«' + c.name + '» a arrancar.'); setTimeout(() => loadInventory('nas'), 3000); }),
        button('Registos', async () => { if (log.hidden) log.textContent = (await api('/api/container/action', { name: c.name, action: 'logs' })).output; log.hidden = !log.hidden; })), log); out.push(e);
    }
    for (const v of Object.values(d.errors || {})) out.push(node('p', v, 'muted'));
  } else {
    for (const x of d.queue || []) out.push(metric(x.title || 'Sem título', [x.status_label || x.status, x.timeleft].filter(Boolean).join(' · '), Number(x.progress || 0)));
    if (!(d.queue || []).length) out.push(node('p', 'Nada a descarregar agora.', 'muted'));
    if ((d.recent || []).length) out.push(node('h2', 'Adicionados há pouco')); for (const x of d.recent || []) out.push(item(x.title + (x.year ? ' (' + x.year + ')' : ''), [x.status_label]));
    for (const v of d.errors || []) out.push(node('p', v, 'muted'));
  }
  $('devices').replaceChildren(...(out.length ? out : [node('p', 'Nada encontrado com esse nome.', 'muted')]));
}
async function loadInventory(room) {
  if (inventoryBusy[room]) return; inventoryBusy[room] = true;
  try { inventory[room] = await api(ROUTES[room]); } catch (e) { inventory[room] = { error: e.message }; } finally { inventoryBusy[room] = false; }
  render(); if (selected === room) renderInventory();
}
$('deviceFilter').oninput = $('showSensors').onchange = renderInventory;
$('refreshInventory').onclick = async () => { const b = $('refreshInventory'); b.disabled = true; $('inventoryStatus').textContent = 'A atualizar…'; await loadInventory(selected); b.disabled = false; };

// ───────────────────────── Arranque ─────────────────────────
drawSky(); build(); drawWorld(0); shape = innerWidth + 'x' + innerHeight; look('', true); requestAnimationFrame(loop);
refresh().then(() => { refreshLive(); refreshTalk(); }); loadLocal(); loadInventory('home'); loadInventory('nas'); loadInventory('media');
api('/api/folders').then(d => { for (const f of d.folders || []) if (f.id === 'nas') $('project').options[0].textContent = f.name; else if (f.id) $('project').add(new Option(f.name, f.id)); }).catch(() => {});
const every = (ms, fn) => setInterval(() => { if (!document.hidden) fn(); }, ms);
every(4000, refresh); every(6000, refreshLive); every(5000, refreshTalk); every(15000, loadLocal); every(15000, () => loadInventory('home')); every(60000, () => loadInventory('nas')); every(300000, () => loadInventory('media'));
