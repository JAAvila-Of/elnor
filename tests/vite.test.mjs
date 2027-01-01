import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {build, createServer} from 'vite';
import {elnor} from '../src/vite.mjs';
import {installLibraryApp, layouts} from './browser/component-library.browser.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-vite-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (file, value) => fs.writeFileSync(path.join(root, file), value);
  const read = file => fs.readFileSync(path.join(root, 'dist', file), 'utf8');
  write('package.json', '{"type":"module"}');
  write('index.html', '<!doctype html><html><HEAD lang="en"><title>Host</title></HEAD>' +
    '<body><script type="module" src="./main.js"></script></body></html>');
  write('main.js', 'import {mount} from "./Widget.eln"; mount(document.body, {});');
  write('Widget.eln', 'component Widget() {\n  ui {\n    p "Ready"\n  }\n}');
  const config = () => ({
    root, base: '/nested/', logLevel: 'silent', configFile: false,
    plugins: [elnor({entry: 'Widget.eln'})]
  });
  return {root, read, write, config};
}

test('Vite emits only the current generation with an intact host map and matching CSP', async t => {
  const {config, read, write} = fixture(t);
  await build(config());
  const html = read('index.html');
  const host = JSON.parse(read('elnor/host.json'));
  assert.ok(html.includes(host.importMap.text));
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('type="module"'));
  assert.equal(host.entry, '/nested/elnor/entry.mjs');
  assert.ok(host.contentSecurityPolicy.includes(host.importMap.sha256));
  const {imports, integrity} = JSON.parse(host.importMap.text);
  assert.ok(integrity[imports[host.entry]]);
  for (const [url, sri] of Object.entries(integrity)) {
    assert.ok(url.startsWith('/nested/elnor/builds/'));
    assert.equal(sri, 'sha384-' + createHash('sha384').update(read(url.slice('/nested/'.length))).digest('base64'));
  }
  write('Widget.eln', 'component Widget() {\n  ui {\n    p missingLabel\n  }\n}');
  await assert.rejects(build(config()), /TS2304.*Widget\.eln.*missingLabel/s);
});

test('an existing import map is diagnosed instead of silently changing host resolution', async t => {
  const {config, write} = fixture(t);
  write('index.html', '<head><script type="importmap">{"imports":{}}</script></head>' +
    '<body><script type="module" src="./main.js"></script></body>');
  await assert.rejects(build(config()), /ELN-VITE.*import map/i);
});

test('Vite cannot substitute a different Surface entry or use an external base', async t => {
  const {config, write} = fixture(t);
  await assert.rejects(build({...config(), base: 'https://cdn.example/'}), /ELN-VITE.*base/i);
  write('Other.eln', 'component Other() {\n  ui {\n    p "Other"\n  }\n}');
  write('main.js', 'import {mount} from "./Other.eln"; mount(document.body, {});');
  await assert.rejects(build(config()), /ELN-VITE.*Other\.eln/i);
});

test('Vite refuses an ambiguous public directory and conflicting policy headers', async t => {
  const {root, config} = fixture(t);
  await assert.rejects(createServer({...config(), server: {headers: {'Content-Security-Policy': "default-src 'self'"}}}),
    /ELN-VITE.*Content-Security-Policy/);
  fs.mkdirSync(path.join(root, 'public/elnor'), {recursive: true});
  await assert.rejects(build(config()), /ELN-VITE.*reserved/);
});

test('the adapter rejects an output transform that changes a protected module', async t => {
  const setup = fixture(t).config();
  setup.plugins.push({
    name: 'rewrite-output',
    generateBundle(_options, bundle) {
      const file = Object.keys(bundle).find(name => name.startsWith('elnor/builds/') && name.endsWith('.mjs'));
      bundle[file].source = 'export const changed = true;';
    }
  });
  await assert.rejects(build(setup), /ELN-VITE.*changed/);
});

for (const layout of layouts) {
  test('Vite compiles a ' + layout + ' component library through the project compiler', async t => {
    const {app, remove} = installLibraryApp(layout);
    t.after(remove);
    fs.writeFileSync(path.join(app, 'index.html'),
      '<head></head><body><script type="module" src="./main.js"></script></body>');
    fs.writeFileSync(path.join(app, 'main.js'), 'import {mount} from "./App.eln"; mount(document.body, {});');
    await build({root: app, configFile: false, logLevel: 'silent', plugins: [elnor()]});
    const host = JSON.parse(fs.readFileSync(path.join(app, 'dist/elnor/host.json'), 'utf8'));
    const modules = Object.keys(JSON.parse(host.importMap.text).integrity);
    assert.ok(modules.filter(file => file.includes('/.elnor-components/')).length >= 3);
    assert.ok(modules.every(file => !file.includes('node_modules')));
  });
}

test('the dev server recovers from an invalid initial entry and keeps private files out of its asset route', async t => {
  const {config, write} = fixture(t);
  write('Widget.eln', 'component Widget() {\n  ui {\n    p absent\n  }\n}');
  const server = await createServer({...config(), server: {host: '127.0.0.1', port: 0}});
  try {
    await server.listen();
    const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/nested/';
    const initial = await fetch(url);
    assert.equal(initial.status, 503);
    assert.match(await initial.text(), /TS2304/);
    for (const file of ['host.json', 'Widget.eln', 'manifest.json', 'builds/unknown.mjs']) {
      assert.equal((await fetch(url + 'elnor/' + file)).status, 404);
    }
    write('Widget.eln', 'component Widget() {\n  ui {\n    p "Ready"\n  }\n}');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const response = await fetch(url);
      const text = await response.text();
      if (response.ok) {
        assert.match(text, /type="importmap"/);
        assert.match(response.headers.get('content-security-policy'), /sha256-/);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The dev server did not recover');
  } finally {
    await server.close();
  }
});

test('a second edit during compilation wins and the previous generation stays readable', async t => {
  const {root, config, write} = fixture(t);
  const server = await createServer({...config(), server: {host: '127.0.0.1', port: 0, watch: null}});
  try {
    await server.listen();
    const base = 'http://127.0.0.1:' + server.httpServer.address().port;
    async function entryUrl() {
      const response = await fetch(base + '/nested/');
      const html = await response.text();
      const text = html.match(/<script type="importmap">(.+?)<\/script>/)[1];
      const hash = createHash('sha256').update(text).digest('base64');
      assert.ok(response.headers.get('content-security-policy').includes(hash));
      return base + JSON.parse(text).imports['/nested/elnor/entry.mjs'];
    }
    const first = await entryUrl();
    const edit = label => {
      write('Widget.eln', 'component Widget() {\n  ui {\n    p "' + label + '"\n  }\n}');
      server.watcher.emit('all', 'change', path.join(root, 'Widget.eln'));
    };
    edit('Intermediate');
    edit('Newest');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const next = await entryUrl();
      if (next !== first) {
        assert.match(await (await fetch(next)).text(), /Newest/);
        assert.match(await (await fetch(first)).text(), /Ready/);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('No replacement generation was published');
  } finally {
    await server.close();
  }
});
