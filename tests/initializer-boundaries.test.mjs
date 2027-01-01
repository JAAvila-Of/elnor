import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSurface} from '../src/parser.mjs';

function component(declarations) {
  return ['component Sample() {', '  ' + declarations, '  ui {', '    p value', '  }', '}'].join('\r\n');
}

test('state and calc preserve internal semicolons and UTF-16 ranges in both parser modes', () => {
  const first = '"💡;a\\";b"';
  const second = "`prefix;${value.replace(/;/g, '; ')}`";
  const source = component(`state value: string = ${first}  ; calc label = ${second};`);
  for (const tolerant of [false, true]) {
    const {states, calcs} = parseSurface(source, 'Sample.eln', {tolerant});
    for (const [item, expr] of [[states[0], first], [calcs[0], second]]) {
      assert.equal(item.expr, expr);
      assert.deepEqual(item.exprSpan, {start: source.indexOf(expr), length: expr.length});
    }
  }
});

test('a callback body and a comment do not terminate a declaration', () => {
  const expr = '(() => { const text = "a;b"; return text /* ; */; })()';
  assert.equal(parseSurface(component(`state value = ${expr};`)).states[0].expr, expr);
});

test('a quoted semicolon cannot replace the required terminator', () => {
  assert.throws(() => parseSurface(component('state value = "a;b"')));
});
