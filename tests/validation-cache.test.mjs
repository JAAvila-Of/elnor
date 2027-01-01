import test from 'node:test';
import assert from 'node:assert/strict';
import {createFingerprintCache} from '../src/validation-cache.mjs';

// A result kept by the answers it was given is used again while each answer
// is the same, and computed again once one differs.
test('an answered result is kept while its answers are the same', () => {
  const cache = createFingerprintCache(), answers = {a: 1};
  let runs = 0;
  const value = () => cache.answered('k', question => answers[question], ask => { runs++; return ask('a') * 10; });
  assert.equal(value(), 10);
  assert.equal(value(), 10);
  assert.equal(runs, 1);
  answers.a = 2;
  assert.equal(value(), 20);
  assert.equal(runs, 2);
  answers.a = 1;
  assert.equal(value(), 10);
  assert.equal(runs, 3);
});

// An answer that is never the same twice, as one that reads a file written
// again and again: the result is computed once more, in place, and returned,
// never recomputed without end.
test('an answer that differs on every check costs one computation, not a loop', () => {
  const cache = createFingerprintCache();
  let asked = 0, runs = 0;
  const answer = () => {
    if (++asked > 100) throw Error(`asked ${asked} times: the computation runs without end`);
    return asked;
  };
  const compute = ask => { runs++; return ask('q'); };
  assert.equal(cache.answered('k', answer, compute), 1);
  assert.equal(runs, 1);
  // The kept answer (1) is no longer the answer (2): computed again, once.
  cache.answered('k', answer, compute);
  assert.equal(runs, 2);
});
