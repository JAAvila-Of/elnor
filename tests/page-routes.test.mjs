import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseSurface} from '../src/parser.mjs';
import {contractModule} from '../src/typescript-plugin.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {pathToFileURL} from 'node:url';
import {setupDOM, FakeNode} from './fake-dom.mjs';
import {compilePageRoutes} from '../src/page-routes.mjs';
import {getTs} from '../src/typescript.mjs';
import {linkBinding, scope} from '../src/runtime.mjs';

const catalog = `page catalog(branch: Branch)

import { book } from "./paths.js";

component Catalog(branch: string) {
  ui {
    a href=(book({branch, isbn: "00123"}, {format: "compact"})) "Book"
  }
}
`;
const book = `page book(isbn: Isbn) query(format: compact | full)

import { catalog } from "./paths.js";

component Book(branch: string) {
  ui {
    a href=(catalog(branch)) "Catalog"
  }
}
`;
const sources = new Map([['catalog/index.eln', catalog], ['catalog/books/index.eln', book]]);
const segments = {Branch: ['central', 'park'], Isbn: 'digits'};

test('page headers preserve original offsets in Surface and TypeScript', () => {
  const source = catalog.replaceAll('\n', '\r\n');
  const ir = parseSurface(source, 'catalog/index.eln');
  assert.equal(ir.page.name, 'catalog');
  assert.equal(ir.imports[0].pathSpan.start, source.indexOf('./paths.js'));
  const contract = contractModule(source, 'catalog/index.eln');
  assert.equal(contract.text.indexOf('import'), source.indexOf('import'));
  assert.doesNotMatch(contract.text, /page catalog/);
  assert.throws(() => parseSurface(catalog.replace('branch: Branch', 'branch: Branch, branch: Branch')),
    {code:'ELN-PAGE'});
});

test('links and matching share inherited segment rules and reject ambiguous queries', async () => {
  const router = compilePageRoutes(sources, segments);
  const ts = getTs();
  const js = ts.transpileModule(router.modules.get('paths.ts'), {compilerOptions:{
    module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022
  }}).outputText;
  const links = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const params = {branch:'central', isbn:'00123'};
  const query = {format:'compact'};
  assert.equal(links.catalog('park').href, '/catalog/park');
  const url = new URL(links.book(params, query).href, 'https://example.test');
  assert.equal(url.pathname, '/catalog/central/books/00123');
  assert.deepEqual(router.match(url.pathname, url.search), {name:'book', file:'catalog/books/index.eln', params, query});
  for (const isbn of [123, '', '../', '1/2', '1%2f2', '1#x']) {
    assert.throws(() => links.book({...params, isbn}), TypeError);
  }
  for (const suffix of ['?format=full&%66ormat=compact', '?branch=park', '?format=tiny']) {
    assert.equal(router.match(url.pathname, suffix), undefined);
  }
  assert.throws(() => links.book(params, {format:'tiny'}), TypeError);
  assert.throws(() => links.book(params, {branch:'park'}), TypeError);
  assert.equal(router.match('/catalog/unknown'), undefined);
  assert.equal(router.match('/catalog/central/books/01%2f23'), undefined);
  assert.throws(() => compilePageRoutes(new Map([...sources, ['other/index.eln', catalog]]), segments), /duplicate/);
  assert.throws(() => compilePageRoutes(new Map([['catalog/books/index.eln', book]]), segments), /Missing parent/);
  assert.throws(() => compilePageRoutes(new Map([...sources, ['catalog/books/index.eln',
    book.replace('isbn: Isbn', 'branch: Branch')]]), segments), /inherited field/);
});

test('page declarations reject names unavailable through the generated paths module', () => {
  const file = 'catalog/index.eln';
  for (const name of ['default', 'then', 'constructor']) {
    const pages = new Map([[file, catalog.replace('page catalog', 'page ' + name)]]);
    assert.throws(() => compilePageRoutes(pages, segments), {
      code: 'ELN-PAGE', file, message: /choose another page name/
    });
  }
});

function setupPageDOM() {
  setupDOM();
  document.location = new URL('https://example.test/');
  document.baseURI = document.location.href;
}

test('local links clear stale hrefs and reject destinations outside this document origin', () => {
  setupPageDOM();
  const link = document.createElement('a');
  for (const href of ['//example.net', '/\\example.net', 'https://example.net', 'javascript:void(0)', '/x/../y']) {
    const owner = scope();
    link.setAttribute('href', '/old');
    assert.throws(() => linkBinding(link, () => ({href}), owner), /local page/);
    assert.equal(link.getAttribute('href'), null);
    owner.dispose();
  }
  document.baseURI = 'https://example.net/';
  const owner = scope();
  assert.throws(() => linkBinding(link, () => ({href:'/catalog/park'}), owner), /local page/);
  assert.equal(link.getAttribute('href'), null);
  owner.dispose();
});

test('project build and editor use the same destinations from the original page files', async t => {
  const work = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-pages-'));
  t.after(() => fs.rmSync(work, {recursive:true, force:true}));
  const root = path.join(work, 'app');
  const pages = {directory:root, segments};
  for (const [file, source] of sources) {
    const folder = path.join(root, path.dirname(file));
    fs.mkdirSync(folder, {recursive:true});
    fs.writeFileSync(path.join(root, file), source);
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const entry = path.join(root, 'catalog/index.eln');
  const service = createSurfaceLanguageService({root, pages});
  t.after(() => service.dispose());
  service.open(entry, catalog);
  assert.deepEqual(service.diagnostics(entry), []);
  const prefix = catalog.replace(/a href=.*/, 'a hr');
  service.open(entry, prefix);
  assert.ok(service.completions(entry, prefix.indexOf('a hr') + 4).some(item => item.name === 'href'));
  service.open(entry, catalog.replace(/href=\(.*\) "Book"/, 'href=("/catalog") "Book"'));
  assert.ok(service.diagnostics(entry).some(error => error.line === 7 && error.code === 'TS2345'));
  service.open(entry, catalog.replace(/href=\(.*\) "Book"/, 'href=({href: "/catalog"}) "Book"'));
  assert.ok(service.diagnostics(entry).some(error => error.line === 7 && error.code === 'TS2322'));
  const invalid = catalog.replace('"compact"', '"tiny"');
  service.open(entry, invalid);
  const errors = service.diagnostics(entry);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 7);
  assert.match(errors[0].message, /tiny/);
  service.open(entry, catalog);
  const child = path.join(root, 'catalog/books/index.eln');
  fs.writeFileSync(child, book.replace('isbn: Isbn', 'isbn: Unknown'));
  const checked = checkSurfaceProject(entry, {pages, outputDir:path.join(work, 'check')});
  assert.equal(checked.diagnostics[0].file, child);
  assert.equal(checked.diagnostics[0].code, 'ELN-PAGE');
  fs.writeFileSync(child, book);
  service.open(child, book.replace('page book(', 'page book'));
  assert.ok(service.diagnostics(child).some(error => error.code === 'ELN-PAGE'));
  assert.deepEqual(service.diagnostics(entry), []);
  service.open(child, book.replace('isbn: Isbn', 'isbn: Unknown'));
  assert.ok(service.diagnostics(child).some(error => error.code === 'ELN-PAGE' && /Unknown/.test(error.message)));
  service.open(child, book.replace('compact | full', 'small | full'));
  assert.match(service.diagnostics(entry)[0].message, /compact/);
  service.close(child);
  assert.deepEqual(service.diagnostics(entry), []);
  fs.writeFileSync(child, book.replace('compact | full', 'small | full'));
  service.invalidateDisk(child);
  assert.match(service.diagnostics(entry)[0].message, /compact/);
  fs.writeFileSync(child, book);
  service.invalidateDisk(child);
  assert.deepEqual(service.diagnostics(entry), []);
  const result = buildSurfaceProject(entry, {
    pages, outputDir:path.join(work, 'build'), checkOutputDir:path.join(work, 'check')
  });
  for (const dir of ['', 'catalog', 'catalog/books']) {
    assert.equal(fs.existsSync(path.join(root, dir, 'paths.ts')), false);
  }
  const {mount} = await import(pathToFileURL(path.join(work, 'build', result.entryOutput)).href);
  assert.deepEqual(result.matchPage('/catalog/central/books/00123', '?format=compact'), {
    name:'book', file:'catalog/books/index.eln', params:{branch:'central', isbn:'00123'}, query:{format:'compact'}
  });
  assert.equal(result.matchPage('/catalog/central/books/00123', '?format=compact&format=full'), undefined);
  setupPageDOM();
  const target = new FakeNode('root');
  const dispose = mount(target, {branch:'central'});
  assert.equal(target.descendants('a')[0].getAttribute('href'), '/catalog/central/books/00123?format=compact');
  dispose();
  assert.equal(result.pageEntries, undefined);
  assert.equal(result.navigationOutput, undefined);
  const all = {pages:{...pages, buildAll:true}, outputDir:path.join(work, 'site'),
    checkOutputDir:path.join(work, 'site-check')};
  const site = buildSurfaceProject(entry, all);
  assert.deepEqual([...site.pageEntries.keys()].sort(), ['book', 'catalog']);
  assert.equal(site.pageEntries.get('catalog'), site.entryOutput);
  const published = JSON.parse(fs.readFileSync(site.manifest, 'utf8'));
  assert.ok(published.files.some(row => row.file === site.navigationOutput && row.integrity));
  assert.equal(published.files.filter(row => row.file.endsWith('/runtime.mjs')).length, 1);
  for (const file of site.pageEntries.values()) {
    assert.ok(published.files.some(row => row.file === file && row.integrity));
  }
  const detail = await import(pathToFileURL(path.join(site.output, site.pageEntries.get('book'))).href);
  const back = new FakeNode('root');
  const release = detail.mount(back, {branch:'park'});
  assert.equal(back.descendants('a')[0].getAttribute('href'), '/catalog/park');
  release();
  fs.writeFileSync(child, book.replace('catalog(branch)', 'catalog(42)'));
  assert.throws(() => buildSurfaceProject(entry, all),
    error => error.diagnostics?.some(issue => issue.file === child && issue.code === 'TS2345'));
  assert.equal(JSON.parse(fs.readFileSync(site.manifest, 'utf8')).buildId, site.buildId);
  fs.writeFileSync(child, book);
  const nested = path.join(path.dirname(child), 'package.json');
  fs.writeFileSync(nested, '{"type":"module"}');
  assert.throws(() => buildSurfaceProject(entry, all),
    error => error.diagnostics?.some(issue => issue.file === child && issue.code === 'ELN-PAGE'));
  fs.unlinkSync(nested);
  const extra = path.join(root, 'announcements');
  fs.mkdirSync(extra);
  fs.writeFileSync(path.join(extra, 'index.eln'), 'page news()\n\ncomponent News() {\n  ui {\n    h1 "News"\n  }\n}\n');
  const expanded = buildSurfaceProject(entry, all);
  assert.ok(expanded.pageEntries.has('news'));
  assert.equal(expanded.matchPage('/announcements').name, 'news');
  assert.equal(site.matchPage('/announcements'), undefined);
  assert.equal(site.pageEntries.has('news'), false);
  fs.writeFileSync(child, book.replace('compact | full', 'small | full'));
  assert.throws(() => buildSurfaceProject(entry, {
    pages, outputDir:path.join(work, 'build'), checkOutputDir:path.join(work, 'check')
  }), error => error.diagnostics?.some(issue => issue.message.includes('compact')));
  assert.equal(result.matchPage('/catalog/central/books/00123', '?format=compact').name, 'book');
  assert.equal(JSON.parse(fs.readFileSync(result.manifest, 'utf8')).buildId, result.buildId);
  fs.writeFileSync(child, book);
  const conflict = path.join(root, 'catalog', 'paths.ts');
  fs.writeFileSync(conflict, 'export const mine = true;');
  assert.throws(() => buildSurfaceProject(entry, {
    pages, outputDir:path.join(work, 'build'), checkOutputDir:path.join(work, 'check')
  }), /conflict/);
  assert.equal(fs.readFileSync(conflict, 'utf8'), 'export const mine = true;');
});
