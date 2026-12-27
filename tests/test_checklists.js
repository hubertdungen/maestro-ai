// node tests/test_checklists.js
const src = require('fs').readFileSync(__dirname + '/../ui/app.js', 'utf8');
const body = src.split('// CHECKLIST-START')[1].split('// CHECKLIST-END')[0];
const f = new Function(body + ';return dropOldChecklists;')();
const assert = require('assert');
const out = f(['- [>] A', '- [ ] B', 'texto', '- [x] A', '- [>] B', 'fim', '- [ ] outra', '- [ ] lista']);
assert.deepStrictEqual(out, ['texto', '- [x] A', '- [>] B', 'fim', '- [ ] outra', '- [ ] lista']);
console.log('ok');
