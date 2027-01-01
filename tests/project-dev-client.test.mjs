import test from 'node:test';
import assert from 'node:assert/strict';

// The development client against a minimal page: the reload script, the
// preview status and one stylesheet link of the build's own. Status polls
// and timers are driven by hand, so a test decides when each answer arrives
// and when each stylesheet loads.
let loads = 0;
async function client(t) {
  class Element {
    constructor(tag, attributes = {}) { Object.assign(this, {tag, id: '', dataset: {}, listeners: {}, attached: true}, attributes); }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    fire(type) { const listeners = this.listeners[type] ?? []; this.listeners[type] = []; for (const listener of listeners) listener(); }
    getAttribute(name) { return this[name] ?? null; }
    removeAttribute(name) { delete this[name]; }
    remove() { this.attached = false; }
    after(node) { node.attached = true; nodes.push(node); }
  }
  const nodes = [
    new Element('script', {id: 'project-dev-reload', dataset: {build: 'a0000000-0000-4000-8000-000000000000'}}),
    new Element('p', {id: 'preview-status'}),
    new Element('link', {id: 'project-build-style-0', href: '/builds/a0000000-0000-4000-8000-000000000000/app.css'}),
  ];
  const created = [], timers = [], requests = [];
  const saved = {document: globalThis.document, fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, location: globalThis.location};
  t.after(() => Object.assign(globalThis, saved));
  Object.assign(globalThis, {
    document: {
      getElementById: id => nodes.find(node => node.attached && node.id === id) ?? null,
      querySelector: () => null,
      createElement: tag => { const node = new Element(tag, {attached: false}); created.push(node); return node; },
    },
    fetch: url => new Promise(resolve => requests.push({url: new URL(url, 'http://127.0.0.1'), answer: update => resolve({ok: true, json: async () => update})})),
    setTimeout: callback => { timers.push(callback); },
    location: {reload() { throw Error('The page should not reload'); }},
  });
  await import('../src/project-dev-client.mjs?case=' + (++loads));
  // Starts the next poll; it waits for its answer.
  const poll = () => { const run = timers.shift(); assert.ok(run, 'a poll is scheduled'); return run(); };
  return {created, requests, poll};
}

test('an answer to a poll sent before the page adopted a swap does not swap again', async t => {
  const page = await client(t), opened = 'a0000000-0000-4000-8000-000000000000', next = 'b0000000-0000-4000-8000-000000000000';
  const update = {reload: false, message: '', stylesheets: {build: next, segments: [{index: 0, href: '/builds/' + next + '/app.css', integrity: 'sha384-' + 'A'.repeat(64)}]}};
  const first = page.poll();
  assert.equal(page.requests[0].url.searchParams.get('build'), opened);
  page.requests[0].answer(update);await first;
  assert.equal(page.created.length, 1, 'the swap loads the new stylesheet');
  // The next poll leaves while that stylesheet is still loading.
  const second = page.poll();
  assert.equal(page.requests[1].url.searchParams.get('build'), opened);
  page.created[0].fire('load');
  // Its answer, the same swap, arrives after the page adopted it.
  page.requests[1].answer(update);await second;
  assert.equal(page.created.length, 1, 'the adopted swap is not loaded again');
  const third = page.poll();
  assert.equal(page.requests[2].url.searchParams.get('build'), next);
  page.requests[2].answer({reload: false, message: ''});await third;
});
