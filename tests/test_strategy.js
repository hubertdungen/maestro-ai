// node tests/test_strategy.js — exercise the real strategy model with stored and live turns.
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(__dirname + '/../ui/app.js', 'utf8');
const roleEnd = src.indexOf('// Share detection between inline replies');
const mtagStart = src.indexOf('  // Etiqueta minimalista do modelo');
const mtagEnd = src.indexOf('\n  function makeChatRow', mtagStart);
const start = src.indexOf('/* ---- ESTRATÉGIA:');
const end = src.indexOf('/* Pensamentos do orquestrador:', start);
const state = {currentChat:{id:'chat', messages:[]}};
const context = {window:{__maestroState:state, addEventListener(){}}, document:{readyState:'loading', addEventListener(){}}};
vm.createContext(context);
vm.runInContext(
  src.slice(0, roleEnd) + '\n' +
  src.slice(mtagStart, mtagEnd).replace(/window\.mtag/g, 'mtag') + '\n' +
  src.slice(start, end).replace('  function build(){', '  S.inspect = current;\n  function build(){'),
  context
);
const S = context.window.maestroStrategy;
const mtag = context.mtag;
context.window.mtag = mtag;
// Verify exact model badges across Gemini 4, Codex, Claude, and DeepSeek.
assert(mtag('agy', 'agy:gemini-4-hydrogen-high').includes('>gemini-4-hydrogen-high<'));
assert(mtag('agy', 'agy:gemini-4-neon-xhigh').includes('>gemini-4-neon-xhigh<'));
assert(mtag('agy', 'agy:gemini-4-carbon-medium').includes('>gemini-4-carbon-medium<'));
assert(mtag('agy', 'agy:gemini-pro-orchestrator-neon').includes('>orchestrator-neon<'));
assert(mtag('agy', 'agy:gemini-pro-orchestrator').includes('>orchestrator-carbon<'));
assert(mtag('Motor · Antigravity (gemini-4-hydrogen-high)', '').includes('>gemini-4-hydrogen-high<'));
assert(mtag('agy', '').includes('>gemini<'));
assert(mtag('codex', 'codex:gpt-6.2-sol').includes('>gpt-6.2-sol<'));
assert(mtag('codex', 'codex:gpt-6.2-astra').includes('>gpt-6.2-astra<'));
assert(mtag('agy', 'agy:claude-opus-5-5-high').includes('>opus-5-5-high<'));
assert(mtag('deepseek', 'deepseek-api:deepseek-v4-pro').includes('>deepseek-v4-pro<'));
const plan = {exec_engine:'codex', exec_engine_name:'Codex', model_id:'gpt-6.1-sol'};
state.currentChat.messages = [{role:'user', turn_id:'old', text:'Original', plan:{...plan,status:'interrupted'}}];
assert.equal(S.inspect().nodes[0].status, 'interrupted');
state.currentChat.messages.push({role:'user',turn_id:'new',text:'Orientação'});
state.activeJob = {chat_id:'chat',task_id:'new',status:'running',plan:{exec_engine:'agy',exec_engine_name:'Antigravity (gemini-4-hydrogen-high)',model_id:'agy:gemini-4-hydrogen-high',agents:['Antigravity (Gemini)']}};
assert.equal(S.inspect().nodes[0].status, 'running');
assert.equal(S.inspect().turn, 'new');
assert.equal(S.inspect().total, 2);
assert.equal(S.inspect().label, 'Orientação');
assert(S.treeHTML(S.inspect()).includes('>gemini-4-hydrogen-high<'));
state.activeJob.workflow = {turn_id:'new', nodes:[{id:'a',status:'done'},{id:'b',status:'running',depends_on:['a']}]};
assert.equal(S.inspect().nodes.length, 2);
assert.equal(S.inspect().total, 2);
state.activeJob.chat_id = 'other';
assert.equal(S.inspect().turn, 'old');
state.currentChat.messages = [];
assert.equal(S.inspect(), null);
console.log('Strategy: interrupted history, single live turn, workflow replacement, chat isolation: OK');
