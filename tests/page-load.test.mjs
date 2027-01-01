import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';

const loader = `import { page } from "./page.js";

export const load = page.load(async ({params, query, signal}) => {
  if (params.id === "0") return null;
  const row = {label: params.id, privateField: "internal-only"};
  const props = {rows: [row], small: query.size === "small", extra: "internal-only"};
  return page.view({title: params.id, description: signal.aborted ? "aborted" : "ready", props});
});
`;

function fixture(t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'elnor-load-'));
  t.after(() => fs.rmSync(work, {recursive:true, force:true}));
  const directory = path.join(work, 'app');
  const folder = path.join(directory, 'items');
  fs.mkdirSync(folder, {recursive:true});
  fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
  const entry = path.join(folder, 'index.eln');
  const server = path.join(folder, 'index.server.ts');
  fs.writeFileSync(entry, `page items(id: Id) query(size: small | large)

component Items(rows: {label: string}[], small: boolean) {
  ui {
    h1 "Items"
  }
}
`);
  fs.writeFileSync(server, loader);
  const pages = {directory, segments:{Id:'digits'}, buildAll:true};
  const build = () => buildSurfaceProject(entry, {
    pages,
    outputDir:path.join(work, 'site'), checkOutputDir:path.join(work, 'check')
  });
  return {entry, server, build, pages};
}

test('loader contracts and diagnostics preserve the opened pages directory', t => {
  const {pages, server} = fixture(t);
  const directory = path.join(path.dirname(pages.directory), 'workspace');
  fs.symlinkSync(pages.directory, directory, process.platform === 'win32' ? 'junction' : 'dir');
  const entry = path.join(directory, 'items/index.eln');
  const opened = path.join(directory, 'items/index.server.ts');
  const config = {...pages, directory};
  const service = createSurfaceLanguageService({root:directory, pages:config});
  try {
    service.open(opened, loader);
    assert.deepEqual(service.diagnostics(opened), []);
    service.open(entry, fs.readFileSync(entry, 'utf8').replace('id: Id', 'number: Id'));
    assert.ok(service.diagnostics(opened).some(d => d.file === opened && d.code === 'TS2339'));
    service.close(entry);
    assert.deepEqual(service.diagnostics(opened), []);
    fs.writeFileSync(server, loader.replace('params.id', 'params.missing'));
    assert.throws(() => buildSurfaceProject(entry, {
      pages:config, outputDir:path.join(directory, '../out'), checkOutputDir:path.join(directory, '../check')
    }), error => error.diagnostics?.some(d => d.file === opened && d.code === 'TS2339'));
  } finally {
    service.dispose();
    fs.unlinkSync(directory);
  }
});

test('loader editor uses current page contracts without saving or executing code', t => {
  const {entry, server, pages} = fixture(t);
  const service = createSurfaceLanguageService({root:pages.directory, pages});
  t.after(() => service.dispose());
  const original = fs.readFileSync(entry, 'utf8');
  const names = prefix => service.completions(server, loader.indexOf(prefix) + prefix.length).map(item => item.name);
  service.open(server, loader);
  assert.deepEqual(service.diagnostics(server), []);
  assert.deepEqual(names('params.'), ['id']);
  assert.deepEqual(names('query.'), ['size']);
  const partial = loader.replace('params.id', 'params.');
  service.open(server, partial);
  assert.deepEqual(names('params.'), ['id']);
  const view = loader.replace(', props});', ', props: {}});');
  service.open(server, view);
  const keys = service.completions(server, view.indexOf('props: {') + 8).map(item => item.name).sort();
  assert.deepEqual(keys, ['rows', 'small']);
  service.open(server, loader);
  assert.match(service.hover(server, loader.indexOf('query.size') + 7).text, /small/);
  service.open(entry, original.replace('items(id:', 'items(code:').replace('size:', 'format:'));
  assert.deepEqual(names('params.'), ['code']);
  assert.deepEqual(names('query.'), ['format']);
  assert.ok(service.diagnostics(server).some(d => d.file === server && d.line === 4 && d.code === 'TS2339'));
  service.open(entry, original.replace('small: boolean', 'small: number'));
  assert.ok(service.diagnostics(server).some(d => /boolean/.test(d.message)));
  service.close(entry);
  assert.deepEqual(service.diagnostics(server), []);
  const bad = loader.replace('rows: [row]', 'rows: [42]').replaceAll('\n', '\r\n');
  service.open(server, bad);
  const [issue] = service.diagnostics(server);
  assert.equal(issue.line, 7);
  assert.equal(bad.slice(issue.start, issue.start + issue.length), 'props');
  service.open(server, loader + '\nthrow Error("do not execute");');
  assert.deepEqual(service.diagnostics(server), []);
  assert.equal(fs.existsSync(path.join(path.dirname(entry), 'page.d.ts')), false);
});

test('sibling contracts remain separate across disk and buffer edits', t => {
  const {entry, server, pages} = fixture(t);
  const folder = path.join(path.dirname(entry), 'detail');
  fs.mkdirSync(folder);
  const child = path.join(folder, 'index.eln');
  const detail = path.join(folder, 'index.server.ts');
  const source = 'page detail(code: Id)\n\ncomponent Detail(label: string) {\n  ui {\n    p label\n  }\n}\n';
  fs.writeFileSync(child, source);
  const service = createSurfaceLanguageService({root:pages.directory, pages});
  t.after(() => service.dispose());
  const text = `import { page } from "./page.js";
export const load = page.load(({params}) => {
  return page.view({title: params.code, description: params.id, props: {label: params.code}});
});`;
  service.open(server, loader);
  service.open(detail, text);
  const names = () => service.completions(detail, text.indexOf('params.') + 7).map(item => item.name).sort();
  assert.deepEqual(names(), ['code', 'id']);
  assert.deepEqual(service.diagnostics(detail), []);
  assert.deepEqual(service.diagnostics(server), []);
  fs.writeFileSync(child, source.replace('label: string', 'label: number'));
  service.invalidateDisk(child);
  assert.ok(service.diagnostics(detail).some(d => d.code === 'TS2322'));
  assert.deepEqual(service.diagnostics(server), []);
  service.open(child, source);
  assert.deepEqual(service.diagnostics(detail), []);
  service.open(child, source.replace('code: Id', 'code: Unknown'));
  assert.deepEqual(names(), ['code', 'id']);
  service.open(child, source.replace('code: Id', 'isbn: Id'));
  assert.deepEqual(names(), ['id', 'isbn']);
  service.close(detail);
  assert.equal(service.text(detail), undefined);
  assert.deepEqual(service.diagnostics(server), []);
});

test('page loaders project nested records and authorize around the load', async t => {
  const {build, server} = fixture(t);
  const site = build();
  const manifest = JSON.parse(fs.readFileSync(site.manifest, 'utf8'));
  for (const {file} of manifest.files) {
    assert.doesNotMatch(fs.readFileSync(path.join(site.output, file), 'utf8'), /internal-only|index\.server/);
  }
  fs.writeFileSync(server, 'throw Error("changed after build");');
  const read = (authorize, signal) => site.loadPage('/items/001', '?size=small', {authorize, signal});
  let calls = 0;
  const view = await read(target => {
    assert.equal(target.params.id, '001');
    calls++;
    return true;
  });
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(view)), {name:'items', title:'001', description:'ready',
    props:{rows:[{label:'001'}], small:true}});
  calls = 0;
  assert.equal(await read(() => ++calls === 1), undefined);
  assert.equal(calls, 2);
  assert.equal(await read(() => false), undefined);
  assert.equal(await read(undefined), undefined);
  assert.equal(await read(() => true, AbortSignal.abort()), undefined);
  assert.equal(await site.loadPage('/items/0', '', {authorize:() => true}), undefined);
  assert.equal(await site.loadPage('/items/1', '?size=other', {authorize:() => true}), undefined);
});

test('an aborted load cannot publish a result or failure', async t => {
  const {build, server} = fixture(t);
  fs.writeFileSync(server, loader.replace('if (params.id === "0") return null;', `
    await new Promise<void>(resolve => {
      signal.dispatchEvent(new Event('started'));
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), {once:true});
    });
    if (params.id === "0") throw Error("late failure");
  `));
  const site = build();
  for (const id of ['0', '1']) {
    const controller = new AbortController();
    const {signal} = controller;
    let calls = 0;
    signal.addEventListener('started', () => controller.abort());
    const data = await site.loadPage('/items/' + id, '', {signal, authorize:() => { calls++; return true; }});
    assert.equal(signal.aborted, true);
    assert.equal(data, undefined);
    assert.equal(calls, 1);
  }
});

test('runtime projection rejects getters and malformed values without invoking accessors', async t => {
  const {build, server} = fixture(t);
  fs.writeFileSync(server, loader.replace('const row = {label: params.id, privateField: "internal-only"};',
    `const row = params.id === "1" ? {get label(): string { throw Error("invoked"); }} :
      {label: 42 as unknown as string};`));
  const site = build();
  const read = id => site.loadPage('/items/' + id, '', {authorize:() => true});
  await assert.rejects(read(1), /Expected a data property/);
  await assert.rejects(read(2), /Invalid page text/);
});

test('loader errors point to the server source and stop publication', t => {
  const {build, server, entry} = fixture(t);
  for (const bad of [loader.replace('params.id', 'params.missing'), loader.replace('query.size', 'query.missing'),
    loader.replace('rows: [row]', 'rows: [42]')]) {
    fs.writeFileSync(server, bad);
    assert.throws(build, error => error.diagnostics?.some(d => d.file === server && d.line >= 4 && /^TS/.test(d.code)));
  }
  fs.writeFileSync(server, loader);
  const folder = path.dirname(entry);
  fs.writeFileSync(path.join(folder, 'data.server.ts'), 'export const secret = "internal-only";');
  fs.writeFileSync(path.join(folder, 'helper.ts'), 'import "./data.server.js";');
  fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace('component Items', 'import "./helper.js";\n\ncomponent Items'));
  assert.throws(build, error => error.diagnostics?.some(issue => issue.code === 'ELN-PAGE-SERVER'));
});
