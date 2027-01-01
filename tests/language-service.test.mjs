import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {temporaryDirectory,removeTemporaryDirectories} from './file-system-fixture.mjs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {parseSurface} from '../src/parser.mjs';
import {SourceMap} from '../src/language-projection.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {sourcePath} from '../src/source-identity.mjs';
import {surfaceWalkCount,classificationCount} from '../src/component-library.mjs';
import {kitProject} from './package-fixtures.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import ignoredFolders from '../editors/vscode/ignored-folders.cjs';

const root = path.resolve('tests', 'virtual workspace');
const child = path.join(root, 'Badge.eln');
const parent = path.join(root, 'Screen.eln');
const badge = 'component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n';
const screen = 'import Badge from "./Badge.eln";\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n';
function workspace(t, childSource = badge, parentSource = screen) {
  const service = createSurfaceLanguageService({root});
  t.after(() => service.dispose());
  service.open(child, childSource);
  service.open(parent, parentSource);
  return service;
}

test('resolves nested buffer-only directories as the last file opens and closes', t => {
  const service = createSurfaceLanguageService({root});
  t.after(() => service.dispose());
  const module = 'draft/nested/title.ts';
  service.open(parent, 'import {title} from "./draft/nested/title.ts";\ncomponent Screen() {\n  ui {\n    span title\n  }\n}\n');
  const codes = () => service.diagnostics(parent).map(d => d.code);
  const missing = ['ELN-MODULE-RESOLVE', 'TS2307'];
  assert.deepEqual(codes(), missing);
  service.open(module, 'export const title = "Ready";');
  assert.deepEqual(codes(), []);
  service.close(module);
  assert.deepEqual(codes(), missing);
});

test('maps a TypeScript prop error to the exact Surface range', t => {
  const source = screen.replace('label="Ready"', 'missing="Ready"');
  const service = workspace(t, badge, source);
  const diagnostic = service.diagnostics(parent).find(d => d.code === 'TS2353');
  assert.ok(diagnostic);
  assert.equal(diagnostic.file, parent);
  assert.equal(source.slice(diagnostic.start, diagnostic.start + diagnostic.length), 'missing');
  assert.equal(diagnostic.line, 4);
  assert.equal(diagnostic.column, 11);
});

test('navigates from component use and prop use to their original declarations', t => {
  const service = workspace(t);
  const component = service.definitions(parent, screen.indexOf('Badge label') + 2);
  assert.ok(component.some(d => d.file === child && badge.slice(d.start, d.start + d.length) === 'Badge'));
  const prop = service.definitions(parent, screen.indexOf('label="') + 2);
  assert.ok(prop.some(d => d.file === child && badge.slice(d.start, d.start + d.length) === 'label'));
});

test('completes a partial Surface prop and a TypeScript member expression', t => {
  const partial = screen.replace('label="Ready"', 'la');
  const service = workspace(t, badge, partial);
  const completion = service.completions(parent, partial.indexOf('Badge la') + 'Badge la'.length);
  const label = completion.find(c => c.name === 'label');
  assert.ok(label);
  assert.equal(partial.slice(label.replacementSpan.start, label.replacementSpan.start + label.replacementSpan.length), 'la');
  const completed = partial.slice(0, label.replacementSpan.start) + 'label="Ready"' + partial.slice(label.replacementSpan.start + label.replacementSpan.length);
  assert.equal(completed, screen);
  service.open(parent, completed);
  assert.deepEqual(service.diagnostics(parent), []);
  const source = 'component Badge(user: { name: string }) {\n  ui {\n    span user.\n  }\n}';
  service.open(child, source);
  assert.ok(service.completions(child, source.indexOf('user.') + 5).some(c => c.name === 'name'));
});

test('renames a prop across declaration, local references and multiple Surface consumers', t => {
  const service = workspace(t);
  const other = path.join(root, 'Other.eln');
  service.open(other, screen.replaceAll('Screen', 'Other'));
  const plan = service.rename(parent, screen.indexOf('label="') + 2, 'caption');
  assert.deepEqual(new Set(plan.edits.map(e => e.file)), new Set([child, parent, other]));
  service.applyRename(plan);
  assert.equal(service.text(child), badge.replaceAll('label', 'caption'));
  assert.equal(service.text(parent), screen.replace('label=', 'caption='));
  assert.deepEqual(service.diagnostics(parent), []);
  assert.deepEqual(service.diagnostics(child), []);
});

test('updates unsaved dependent documents and rejects stale rename edits atomically', t => {
  const service = workspace(t);
  const plan = service.rename(child, badge.indexOf('label'), 'caption');
  assert.equal(service.isCurrent(plan), true);
  service.open(child, badge.replace('label: string', 'label: number'));
  assert.equal(service.isCurrent(plan), false);
  assert.ok(service.diagnostics(parent).some(d => d.code === 'TS2322'));
  assert.throws(() => service.applyRename(plan), /stale/i);
  assert.equal(service.text(parent), screen);
  service.open(child, badge);
  assert.deepEqual(service.diagnostics(parent), []);
});

test('preserves offsets with CRLF, tabs, accents and astral characters', t => {
  const source = screen.replace('Badge label="Ready"', 'Badge missing="Ready"')
    .replace('  ui {', '  // café 😀\n  ui {').replaceAll('    Badge', '\tBadge').replaceAll('\n', '\r\n');
  const service = workspace(t, badge, source);
  const diagnostic = service.diagnostics(parent).find(d => d.code === 'TS2353');
  assert.ok(diagnostic);
  assert.equal(diagnostic.start, source.indexOf('missing'));
  assert.equal(diagnostic.length, 7);
  const plan = service.rename(child, badge.indexOf('label'), 'caption');
  assert.ok(plan.edits.every(e => e.start >= 0));
});

test('does not confuse same-named local variables, comments or strings during rename', t => {
  const source = badge.replace('  ui {', '  action inspect() {\n    const label = "label";\n    console.log(label); // label\n  }\n  ui {');
  const service = workspace(t, source);
  const plan = service.rename(child, source.indexOf('label: string'), 'caption');
  service.applyRename(plan);
  assert.equal(service.text(child), source.replace('label: string', 'caption: string').replace('span label', 'span caption'));
});

test('reports incomplete input, recovers a missing final brace and clears obsolete errors', t => {
  const service = workspace(t);
  service.open(child, badge.slice(0, badge.lastIndexOf('}')));
  assert.ok(service.diagnostics(child).some(d => d.code.startsWith('ELN-')));
  assert.ok(service.definitions(parent, screen.indexOf('Badge label') + 2).some(d => d.file === child));
  assert.throws(() => service.rename(parent, screen.indexOf('label="'), 'caption'), /incomplete|invalid/i);
  service.open(child, badge);
  assert.deepEqual(service.diagnostics(child), []);
  assert.deepEqual(service.diagnostics(parent), []);
});

test('accepts multiline TypeScript action bodies without shifting mapped ranges', t => {
  const source = badge.replace('  ui {', '  action show() {\n    const greeting = `😀 ${label}`;\n    console.log(greeting);\n  }\n  ui {');
  const service = workspace(t, source);
  const plan = service.rename(child, source.indexOf('label: string'), 'caption');
  service.applyRename(plan);
  assert.equal(service.text(child), source.replaceAll('label', 'caption'));
});

test('completes props immediately after the component name and does not suggest globals', t => {
  const source = screen.replace('label="Ready"', '   ');
  const service = workspace(t, badge, source);
  const completions = service.completions(parent, source.indexOf('Badge    ') + 'Badge    '.length);
  assert.deepEqual(completions.map(c => c.name), ['label']);
});

test('rename preserves Unicode, CRLF, tabs and unrelated text exactly', t => {
  const source = badge.replace('  ui {', '  // café 😀 label\n  ui {').replace('    span', '\tspan').replaceAll('\n', '\r\n');
  const service = workspace(t, source);
  const plan = service.rename(child, source.indexOf('span label') + 6, 'caption');
  service.applyRename(plan);
  assert.equal(service.text(child), source.replace('label: string', 'caption: string').replace('span label', 'span caption'));
});

test('rename rejects binding collisions, reserved words and non-symbol positions', t => {
  const source = badge.replace('  ui {', '  state caption = "Taken";\n  ui {');
  const service = workspace(t, source);
  assert.throws(() => service.rename(child, source.indexOf('label'), 'caption'), /invalid|duplicate/i);
  assert.throws(() => service.rename(child, source.indexOf('label'), 'return'), /identifier/i);
  assert.throws(() => service.rename(child, source.indexOf('ui {'), 'other'), /renamable/i);
  assert.equal(service.text(child), source);
});

test('generated scaffolding has no fabricated source range', () => {
  const map = new SourceMap('café 😀');
  map.generated('const generated = ');
  map.copy({start: 0, length: 7});
  map.generated(';');
  assert.equal(map.toOriginal(0, 5), null);
  assert.equal(map.toOriginal(18, 8), null);
  assert.deepEqual(map.toOriginal(18, 7), {start: 0, length: 7});
});

test('editor recovery does not expand the compiler grammar', t => {
  const partial = screen.replace('label="Ready"', 'la');
  assert.throws(() => parseSurface(partial), /ELN-UI-ATTR/);
  const service = workspace(t, badge, partial);
  assert.ok(service.diagnostics(parent).some(d => d.code === 'ELN-UI-ATTR'));
  assert.ok(service.completions(parent, partial.indexOf('Badge la') + 8).some(c => c.name === 'label'));
});

test('resolves equal component names in separate directories without collisions', t => {
  const service = workspace(t);
  const other = path.join(root, 'nested', 'Badge.eln');
  const consumer = path.join(root, 'nested', 'Consumer.eln');
  service.open(other, badge.replaceAll('label', 'value'));
  const source = screen.replaceAll('Screen', 'Consumer').replace('label=', 'value=');
  service.open(consumer, source);
  assert.ok(service.definitions(consumer, source.indexOf('Badge value')).some(d => d.file === other));
  const plan = service.rename(child, badge.indexOf('label'), 'caption');
  assert.ok(plan.edits.every(e => e.file !== other && e.file !== consumer));
});

test('preserves TypeScript object shorthand keys when renaming a local binding', t => {
  const source = badge.replace('  ui {', '  action inspect() {\n    const item = "Ready";\n    const data = { item };\n    console.log(item, data.item);\n  }\n  ui {');
  const service = workspace(t, source);
  const plan = service.rename(child, source.indexOf('const item') + 7, 'entry');
  service.applyRename(plan);
  assert.equal(service.text(child), source.replace('const item', 'const entry').replace('{ item }', '{ item: entry }').replace('log(item,', 'log(entry,'));
});

test('checks the real Spike 003 sources and navigates into an ordinary TypeScript file', t => {
  const examples = fileURLToPath(new URL('../examples/components/', import.meta.url));
  const service = createSurfaceLanguageService({root: examples});
  t.after(() => service.dispose());
  const entry = path.join(examples, 'UserEditor.eln');
  const source = fs.readFileSync(entry, 'utf8');
  service.open(entry, source);
  for (const name of ['UserEditor', 'UserList', 'Panel', 'ConfirmDialog']) {
    assert.deepEqual(service.diagnostics(path.join(examples, name + '.eln')), [], name);
  }
  const userType = source.indexOf('User[]');
  assert.ok(service.definitions(entry, userType + 1).some(d => d.file === path.resolve(examples, '../types.ts')));
  const childFile = path.join(examples, 'UserList.eln');
  const childSource = fs.readFileSync(childFile, 'utf8');
  const plan = service.rename(childFile, childSource.indexOf('users: User[]'), 'rows');
  service.applyRename(plan);
  assert.match(service.text(entry), /UserList rows=visible/);
  assert.deepEqual(service.diagnostics(entry), []);
  assert.equal(fs.readFileSync(entry, 'utf8'), source, 'no source was written to disk');
});

test('keeps default import aliases local when renaming a component reference', t => {
  const source = screen.replaceAll('Badge', 'Tag').replace('./Tag.eln', './Badge.eln');
  const service = workspace(t, badge, source);
  const plan = service.rename(parent, source.indexOf('Tag label') + 1, 'Chip');
  service.applyRename(plan);
  assert.equal(service.text(parent), source.replace('import Tag', 'import Chip').replace('Tag label', 'Chip label'));
  assert.equal(service.text(child), badge);
  assert.deepEqual(service.diagnostics(parent), []);
});

test('reports an unrecoverable file without crashing or keeping obsolete definitions', t => {
  const service = workspace(t);
  service.open(child, 'component Badge(label: string) {\n  ui {\n    /* unterminated\n');
  assert.ok(service.diagnostics(child).length > 0);
  // TS may fall back to the local import; it must not retain the old export.
  assert.ok(service.definitions(parent, screen.indexOf('Badge label') + 2).every(d => d.file !== child));
  assert.throws(() => service.rename(parent, screen.indexOf('Badge label') + 2, 'Other'), /incomplete|invalid/i);
  service.open(child, badge);
  assert.ok(service.definitions(parent, screen.indexOf('Badge label') + 2).some(d => d.file === child));
});

// Components imported by name through an index module. The index is a
// TypeScript document of the store; TypeScript resolves each name.
const index = path.join(root, 'index.ts');
const indexSource = 'export {default as Badge} from "./Badge.eln";\nexport const Label = "Ready";\n';
const named = 'import {Badge, Label} from "./index.ts";\ncomponent Screen() {\n  ui {\n    Badge label=Label\n  }\n}\n';
function indexed(t, consumer = named, indexText = indexSource) {
  const service = createSurfaceLanguageService({root});
  t.after(() => service.dispose());
  service.open(child, badge);
  service.open(index, indexText);
  service.open(parent, consumer);
  return service;
}

test('a component imported by name through an index checks without diagnostics', t => {
  const service = indexed(t);
  assert.deepEqual(service.diagnostics(parent), []);
});

test('hover over a tag imported by name shows the component contract', t => {
  const service = indexed(t);
  const hover = service.hover(parent, named.indexOf('Badge label') + 2);
  assert.ok(hover, 'hover');
  assert.match(hover.text, /readonly label: string/);
  assert.equal(named.slice(hover.start, hover.start + hover.length), 'Badge');
  assert.equal(hover.file, parent);
});

test('go-to-definition on a named tag and on its import name reaches the .eln file', t => {
  const service = indexed(t);
  for (const offset of [named.indexOf('Badge label') + 2, named.indexOf('Badge,') + 1]) {
    const found = service.definitions(parent, offset);
    assert.ok(found.some(d => d.file === child && badge.slice(d.start, d.start + d.length) === 'Badge'), JSON.stringify(found));
  }
});

test('a wrong prop on a named component is a diagnostic at the tag', t => {
  const source = named.replace('label=', 'missing=');
  const service = indexed(t, source);
  const diagnostic = service.diagnostics(parent).find(d => d.code === 'TS2353');
  assert.ok(diagnostic, JSON.stringify(service.diagnostics(parent)));
  assert.equal(source.slice(diagnostic.start, diagnostic.start + diagnostic.length), 'missing');
});

test('a value imported by name and used as a tag is ELN-COMPONENT-IMPORT, live', t => {
  const source = named.replace('    Badge label', '    Label\n    Badge label');
  const service = indexed(t, source);
  const errors = service.diagnostics(parent).filter(d => d.code === 'ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d => [source.slice(d.start, d.start + d.length), d.message, d.line]),
    [['Label', `'Label' from './index.ts' is a value, not a component`, 4]]);
});

// A named child that does not parse or is missing stops check:project before
// anything is type checked, so no tag that names it has an error of its own:
// the parse error is in that file, the missing file where the index names it.
// The editor follows the same rule.
test('a named child that does not parse or is missing behind an index is reported where reading finds it', t => {
  const app = 'import {Broken, Gone} from "./ui/index.ts";\ncomponent Screen() {\n  ui {\n    Broken\n    Gone\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/Broken.eln': 'component (\n',
    'ui/index.ts': 'export {default as Broken} from "./Broken.eln";\nexport {default as Gone} from "./Gone.eln";\n'});
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln');
  service.open(screenFile, app);
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-check-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const summary = list => list.map(d => [path.relative(dir, d.file), d.line, d.code, d.message]).sort((a, b) => `${a}`.localeCompare(`${b}`));
  const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
  assert.deepEqual(checked.map(d => d.code).sort(), ['ELN-IMPORT', 'ELN-PARSE-COMPONENT']);
  assert.deepEqual(service.diagnostics(screenFile), []);
  assert.deepEqual(summary(service.javascriptDiagnostics()), summary(checked));
});

// check:project reports a Surface file that does not parse in that file,
// however the graph reaches it. So does the service, with the errors that
// belong to no Surface document the editor shows, while a Surface document
// reaches it: TypeScript's tools cannot report in a Surface file.
test('an unparseable Surface file the graph reaches is reported where check:project reports it', t => {
  const uses = 'import {Badge} from "./ui/index.ts";';
  const reexport = 'export {default as Badge} from "./Badge.eln";\n';
  for (const [name, header, files] of [
    ['a Surface import', 'import Badge from "./ui/Badge.eln";\nimport Broken from "./ui/Broken.eln";', {}],
    ['a re-export', uses, {'ui/index.ts': reexport + 'export {default as Broken} from "./Broken.eln";\n'}],
    ['a JavaScript re-export', 'import {Badge} from "./ui/index.js";', {'ui/index.js': reexport + 'export {default as Broken} from "./Broken.eln";\n'}],
    ['an import type', uses, {'ui/index.ts': reexport + 'export type T = typeof import("./Broken.eln");\n'}],
    ['an import() call', uses, {'ui/index.ts': reexport + 'export const load = () => import("./Broken.eln");\n'}],
    ['a declaration file', uses, {'ui/index.ts': reexport + 'export type {} from "./types.d.ts";\n', 'ui/types.d.ts': 'export {default as Broken} from "./Broken.eln";\n'}]]) {
    const app = `${header}\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n`;
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/Badge.eln': badge, 'ui/Broken.eln': 'component (\n', ...files});
    const screenFile = path.join(dir, 'Screen.eln');
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-unparsed-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const parse = list => list.filter(d => d.code.startsWith('ELN-PARSE')).map(d => [d.file, d.line, d.start, d.length, d.code, d.message]);
    const checked = parse(checkSurfaceProject(screenFile, {outputDir}).diagnostics);
    assert.deepEqual(checked.map(d => d.slice(0, 5)), [[path.join(dir, 'ui', 'Broken.eln'), 1, 0, 1, 'ELN-PARSE-COMPONENT']], name);
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    const found = service.javascriptDiagnostics().filter(d => d.code.startsWith('ELN-PARSE'));
    assert.deepEqual(parse([...service.diagnostics(screenFile), ...found]), checked, name);
    assert.deepEqual(found.map(d => [d.column, d.endLine, d.endColumn]), [[1, 1, 2]], name);
    // Opened explicitly, as an editor opens it, it is still reported here:
    // which Surface files are shown is the caller's to know.
    service.open(path.join(dir, 'ui', 'Broken.eln'), 'component (\n');
    assert.deepEqual(parse(service.javascriptDiagnostics()), checked, name);
    // Reached no more, it is no longer reported.
    service.open(screenFile, app.replace(header, 'import Badge from "./ui/Badge.eln";'));
    assert.deepEqual(parse(service.javascriptDiagnostics()), [], name);
  }
});

test('editing the index in the document store re-resolves without a restart', t => {
  const service = indexed(t);
  service.open(index, 'export {default as Badge} from "./Other.eln";\nexport const Label = "Ready";\n');
  const other = path.join(root, 'Other.eln');
  service.open(other, badge.replaceAll('Badge', 'Other').replaceAll('label', 'caption'));
  assert.ok(service.diagnostics(parent).some(d => d.code === 'TS2353'));
  assert.ok(service.definitions(parent, named.indexOf('Badge label') + 2).some(d => d.file === other));
  service.open(index, 'export const Badge = 1;\nexport const Label = "Ready";\n');
  assert.ok(service.diagnostics(parent).some(d => d.code === 'ELN-COMPONENT-IMPORT' && /is a value, not a component/.test(d.message)));
  service.open(index, indexSource);
  assert.deepEqual(service.diagnostics(parent), []);
});

const diskProject = files => {
  const dir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-index-'));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  }
  return fs.realpathSync.native(dir);
};

test('a component reached through an index on disk is loaded and reports in its own file', t => {
  const broken = badge.replace('span label', 'span missingName');
  const app = named.replace('./index.ts', './ui/index.ts');
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app,
    'ui/index.ts': 'export * from "./more.ts";\n', 'ui/more.ts': indexSource, 'ui/Badge.eln': broken});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln'), badgeFile = path.join(dir, 'ui', 'Badge.eln');
  service.open(screenFile, app);
  assert.deepEqual(service.diagnostics(screenFile), []);
  assert.ok(service.definitions(screenFile, app.indexOf('Badge label') + 2).some(d => d.file === badgeFile));
  const error = service.diagnostics(badgeFile).find(d => d.code === 'TS2304');
  assert.ok(error);
  assert.equal(broken.slice(error.start, error.start + error.length), 'missingName');
});

// An ordinary package that leads to a Surface file is ELN-PACKAGE-SURFACE at
// the import, in check:project and in the editor alike, even where the
// package's Surface file is open in the editor (as after going to a
// definition in node_modules): its binding is any, so nothing else follows.
test('an ordinary package that leads to a Surface file is ELN-PACKAGE-SURFACE in both tools', t => {
  const app = 'import {Badge} from "plain-kit";\ncomponent Screen() {\n  state n: number = Badge;\n  ui {\n    span (String(n))\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app,
    'node_modules/plain-kit/package.json': JSON.stringify({name: 'plain-kit', version: '1.0.0', type: 'module', exports: {'.': './src/index.ts'}}),
    'node_modules/plain-kit/src/index.ts': 'export {default as Badge} from "./Badge.eln";\n', 'node_modules/plain-kit/src/Badge.eln': badge});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln');
  service.open(screenFile, app);
  service.open(path.join(dir, 'node_modules', 'plain-kit', 'src', 'Badge.eln'), badge);
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-package-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const summary = list => list.map(d => `${d.code}:${d.line}:${d.start}:${d.length}`);
  const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
  assert.deepEqual(summary(checked), [`ELN-PACKAGE-SURFACE:1:${app.indexOf('plain-kit')}:9`]);
  assert.deepEqual(summary(service.diagnostics(screenFile)), summary(checked));
});

// The walk that finds an ordinary package's Surface file is made once a
// package directory: once a run of check:project, and in the editor once
// for a state of the files it read, so that neither typing nor saving
// another file walks anything again.
test('an ordinary package is walked for Surface files once a run, and once for a state of its files', t => {
  const app = 'import {Badge} from "plain-kit";\nimport {n} from "./deep/use.ts";\ncomponent Screen() {\n  ui {\n    span (String(n))\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'deep/use.ts': 'import {Badge} from "plain-kit";\nexport const n = 1;\nexport {Badge};\n',
    'node_modules/plain-kit/package.json': JSON.stringify({name: 'plain-kit', version: '1.0.0', type: 'module', exports: {'.': './src/index.ts'}}),
    'node_modules/plain-kit/src/index.ts': 'export {default as Badge} from "./Badge.eln";\n', 'node_modules/plain-kit/src/Badge.eln': badge});
  const screenFile = path.join(dir, 'Screen.eln');
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-walk-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  let before = surfaceWalkCount();
  checkSurfaceProject(screenFile, {outputDir});
  assert.equal(surfaceWalkCount() - before, 1, 'one walk a run');
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  service.open(screenFile, app);
  service.diagnostics(screenFile);
  before = surfaceWalkCount();
  service.open(screenFile, app.replace('String(n)', 'String(n + 1)'));
  service.diagnostics(screenFile);
  assert.equal(surfaceWalkCount(), before, 'typing walks nothing again');
  service.invalidateDisk(path.join(dir, 'deep', 'use.ts'));
  service.diagnostics(screenFile);
  assert.equal(surfaceWalkCount(), before, 'saving a file no walk read walks nothing again');
  // A module the walk read changes on disk, with an event or with none.
  const index = path.join(dir, 'node_modules', 'plain-kit', 'src', 'index.ts');
  fs.writeFileSync(index, 'export {default as Badge} from "./Badge.eln";\nexport const more = 1;\n');
  service.invalidateDisk(index);
  service.diagnostics(screenFile);
  assert.equal(surfaceWalkCount() - before, 1, 'a file the walk read changed: walked again, once');
  fs.writeFileSync(index, 'export {default as Badge} from "./Badge.eln";\n');
  service.open(screenFile, app);
  service.diagnostics(screenFile);
  assert.equal(surfaceWalkCount() - before, 2, 'changed again with no event: found at the next revision');
});

// The workspace's Surface files are those outside the folders of
// dependencies and generated output, one list for the language service and
// the extension (ignored-folders.cjs): a Surface file left in generated
// output is no entry of the workspace, in any of them.
test('the workspace scan skips every folder the extension skips', t => {
  const stale = 'import {n} from "./stale.ts";\ncomponent Stale() {\n  ui {\n    span (String(n))\n  }\n}\n';
  const files = {'package.json': '{"type":"module"}', 'Screen.eln': 'import {n} from "./own.ts";\ncomponent Screen() {\n  ui {\n    span (String(n))\n  }\n}\n', 'own.ts': 'export const n = 1;\n'};
  for (const folder of ignoredFolders) Object.assign(files, {[`${folder}/Stale.eln`]: stale, [`${folder}/stale.ts`]: 'export const n = 1;\n'});
  const dir = diskProject(files);
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  service.open(path.join(dir, 'Screen.eln'), files['Screen.eln']);
  assert.deepEqual(service.projectRoots().map(([file]) => path.relative(dir, file).split(path.sep).join('/')), ['own.ts']);
});

// What a bare import classifies as is a fact of the disk: an edit to a
// buffer decides none again, in a project that imports ordinary packages
// from a Surface header and from the modules its Surface files reach. A
// manifest that changes is found at the next edit all the same, with no
// event: the paths a classification read are compared once a revision.
test('typing classifies no package import again, and a manifest that changed is read at the next edit', t => {
  const packages = Object.fromEntries([0, 1, 2].flatMap(i => [
    [`node_modules/pkg${i}/package.json`, JSON.stringify({name: `pkg${i}`, version: '1.0.0', type: 'module', exports: {'.': {types: './index.d.ts', default: './index.js'}}})],
    [`node_modules/pkg${i}/index.js`, `export const f${i} = () => ${i};\n`],
    [`node_modules/pkg${i}/index.d.ts`, `export declare function f${i}(): number;\n`]]));
  const app = 'import {total} from "./lib/total.ts";\nimport {f2} from "pkg2";\nimport Part from "./Part.eln";\ncomponent Screen() {\n  state n: number = total() + f2();\n  ui {\n    Part label="x"\n    span (String(n))\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, ...packages,
    'Part.eln': 'import {total} from "./lib/total.ts";\ncomponent Part(label: string) {\n  state n: number = total();\n  ui {\n    span label\n    span (String(n))\n  }\n}\n',
    'lib/total.ts': 'import {f0} from "pkg0";\nimport {f1} from "pkg1";\nexport const total = (): number => f0() + f1();\n'});
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln');
  service.open(screenFile, app);
  assert.deepEqual(service.diagnostics(screenFile), []);
  const before = classificationCount();
  for (let i = 1; i <= 3; i++) {
    service.open(screenFile, app.replace('String(n)', `String(n + ${i})`));
    assert.deepEqual(service.diagnostics(screenFile), []);
  }
  assert.equal(classificationCount(), before, 'typing classifies nothing again');
  // Nor does a saved file that no classification read.
  service.invalidateDisk(path.join(dir, 'lib', 'total.ts'));
  assert.deepEqual(service.diagnostics(screenFile), []);
  assert.equal(classificationCount(), before, 'saving a module classifies nothing again');
  // The package now names a runtime file that is not there.
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg2', 'package.json'), JSON.stringify({name: 'pkg2', version: '1.0.0', type: 'module', exports: {'.': {types: './index.d.ts', default: './gone.js'}}}));
  service.open(screenFile, app.replace('String(n)', 'String(n + 4)'));
  assert.deepEqual(service.diagnostics(screenFile).map(d => `${d.code}:${d.line}`), ['ELN-PACKAGE-RESOLVE:2']);
  assert.ok(classificationCount() > before, 'a changed manifest classifies again');
});

test('the language service and check:project report the same diagnostics through an index', t => {
  const app = named.replace('./index.ts', './ui/index.ts').replace('label=', 'missing=').replace('    Badge', '    Label\n    Badge');
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.ts': indexSource, 'ui/Badge.eln': badge});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln');
  service.open(screenFile, app);
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-index-check-'));
  const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
  const summary = list => list.map(d => `${d.code}:${d.line}`).sort();
  assert.deepEqual(summary(service.diagnostics(screenFile)), summary(checked));
  assert.ok(checked.some(d => d.code === 'ELN-COMPONENT-IMPORT'));
  assert.ok(checked.some(d => d.code === 'TS2353'));
});

test('a saved index that re-exports another Surface file is followed after invalidateDisk', t => {
  const app = named.replace('./index.ts', './ui/index.ts');
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.ts': indexSource,
    'ui/Badge.eln': badge, 'ui/Other.eln': badge.replaceAll('Badge', 'Other')});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln'), indexFile = path.join(dir, 'ui', 'index.ts');
  service.open(screenFile, app);
  fs.writeFileSync(indexFile, indexSource.replace('./Badge.eln', './Other.eln'));
  service.invalidateDisk(indexFile);
  assert.ok(service.definitions(screenFile, app.indexOf('Badge label') + 2).some(d => d.file === path.join(dir, 'ui', 'Other.eln')));
  assert.deepEqual(service.diagnostics(screenFile), []);
});

test('an unreadable local module neither breaks opening nor the rediscovery of other documents', t => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (String(file).endsWith('locked.ts')) throw Object.assign(Error(`EACCES: permission denied, open '${file}'`), {code: 'EACCES'});
    return read.call(this, file, ...rest);
  });
  const locked = named.replace('./index.ts', './ui/locked.ts'), app = named.replace('./index.ts', './ui/index.ts');
  const dir = diskProject({'package.json': '{"type":"module"}', 'Locked.eln': locked.replace('Screen', 'Locked'), 'Screen.eln': app,
    'ui/locked.ts': indexSource, 'ui/index.ts': indexSource, 'ui/Badge.eln': badge, 'ui/Other.eln': badge.replaceAll('Badge', 'Other')});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const lockedFile = path.join(dir, 'Locked.eln'), screenFile = path.join(dir, 'Screen.eln'), indexFile = path.join(dir, 'ui', 'index.ts');
  service.open(lockedFile, locked.replace('Screen', 'Locked'));
  service.open(screenFile, app);
  // Reported at the import, as check:project reports it.
  const error = service.diagnostics(lockedFile).find(d => d.code === 'ELN-MODULE-RESOLVE');
  assert.ok(error);
  assert.equal(locked.slice(error.start, error.start + error.length), './ui/locked.ts');
  fs.writeFileSync(indexFile, indexSource.replace('./Badge.eln', './Other.eln'));
  service.invalidateDisk(indexFile);
  assert.ok(service.definitions(screenFile, app.indexOf('Badge label') + 2).some(d => d.file === path.join(dir, 'ui', 'Other.eln')));
});

// check:project stops at a local module it cannot read and reports only that,
// where the module is named: at the Surface import, or in the module that
// re-exports it. The editor reports the same, and nothing that follows from
// the module being unreadable.
test('an unreadable local module is reported as check:project reports it, directly and through an index', t => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (/locked\.[jt]s$/.test(String(file))) throw Object.assign(Error(`EACCES: permission denied, open '${file}'`), {code: 'EACCES'});
    return read.call(this, file, ...rest);
  });
  const reexport = 'export {default as Badge} from "./Badge.eln";\n', index = locked => `export const x = 1;\nexport * from "${locked}";\n`;
  const summary = list => list.map(d => [d.file, d.line, d.code, d.message]).sort((a, b) => `${a}`.localeCompare(`${b}`));
  // Through a JavaScript index too, whose linking errors the service reports.
  for (const [via, files] of [['./ui/locked.ts', {}], ['./ui/index.ts', {'ui/index.ts': index('./locked.ts')}],
    ['./ui/index.js', {'ui/index.js': index('./locked.js'), 'ui/locked.js': reexport}]]) {
    const app = named.replace('{Badge, Label} from "./index.ts"', `{Badge} from "${via}"`).replace('label=Label', 'label="Ready"');
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/locked.ts': reexport, 'ui/Badge.eln': badge, ...files});
    const screenFile = path.join(dir, 'Screen.eln');
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-unreadable-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
    assert.equal(checked.length, 1);
    assert.equal(checked[0].code, 'ELN-MODULE-RESOLVE');
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    const found = [...service.diagnostics(screenFile), ...service.javascriptDiagnostics()];
    assert.deepEqual(summary(found), summary(checked), via);
    // Located where check:project locates it, in the file that names the module.
    const [error] = found, text = read(error.file, 'utf8');
    assert.equal(text.slice(error.start, error.start + error.length), via === './ui/locked.ts' ? via : via.replace('./ui/index', './locked'));
  }
});

// check:project reports what reading the graph found, missing Surface files
// included, and nothing else: so does the editor, where each is written.
test('beside an unreadable local module, missing Surface files are reported as check:project reports them', t => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (/locked\.[jt]s$/.test(String(file))) throw Object.assign(Error(`EACCES: permission denied, open '${file}'`), {code: 'EACCES'});
    return read.call(this, file, ...rest);
  });
  const reexport = 'export {default as Badge} from "./Badge.eln";\n';
  const index = extension => `export * from "./locked.${extension}";\nexport {default as Gone} from "./Gone.eln";\n`;
  const summary = list => list.map(d => [d.file, d.line, d.code, d.message]).sort((a, b) => `${a}`.localeCompare(`${b}`));
  for (const [header, files] of [
    // In the Surface file itself.
    ['import {Badge} from "./ui/locked.ts";\nimport Gone from "./Gone.eln";', {}],
    // In the index that names them, TypeScript or JavaScript.
    ['import {Badge} from "./ui/index.ts";', {'ui/index.ts': index('ts')}],
    ['import {Badge} from "./ui/index.js";', {'ui/index.js': index('js'), 'ui/locked.js': reexport}]]) {
    const app = `${header}\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n`;
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/locked.ts': reexport, 'ui/Badge.eln': badge, ...files});
    const screenFile = path.join(dir, 'Screen.eln');
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-unreadable-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
    assert.deepEqual(checked.map(d => d.code).sort(), ['ELN-IMPORT', 'ELN-MODULE-RESOLVE'], header);
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    // In a TypeScript module, VS Code's TypeScript reports the missing Surface
    // file too, with Elnor's plugin, at the same place: the editor shows it once.
    assert.deepEqual(summary([...service.diagnostics(screenFile), ...service.javascriptDiagnostics()]), summary(checked), header);
  }
});

// Without an unreadable module, a missing Surface file named by a JavaScript
// module is what check:project reports, ELN-IMPORT at its specifier, not the
// TypeScript linking error the checker's program gives there.
test('a missing Surface file named by a JavaScript index is ELN-IMPORT, as check:project reports it', t => {
  const index = 'export {default as Badge} from "./Badge.eln";\nexport {default as Gone} from "./Gone.eln";\n';
  const app = 'import {Badge} from "./ui/index.js";\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.js': index, 'ui/Badge.eln': badge});
  const screenFile = path.join(dir, 'Screen.eln');
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-missing-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
  assert.deepEqual(checked.map(d => [d.code, d.line, d.message]), [['ELN-IMPORT', 2, 'missing component import ./Gone.eln']]);
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  service.open(screenFile, app);
  const found = service.javascriptDiagnostics();
  assert.deepEqual(found.map(d => [d.file, d.line, d.code, d.message]), checked.map(d => [path.join(dir, 'ui', 'index.js'), d.line, d.code, d.message]));
  assert.equal(index.slice(found[0].start, found[0].start + found[0].length), './Gone.eln');
  const column = index.indexOf('./Gone.eln') - index.indexOf('\n');
  assert.deepEqual([found[0].column, found[0].endLine, found[0].endColumn], [column, 2, column + './Gone.eln'.length]);
});

// Every module or Surface file that names a missing Surface file has its own
// error to fix, so each is reported, by check:project and by the editor alike,
// whether an unreadable module is there too or not. In a TypeScript module,
// VS Code's TypeScript also reports it with Elnor's plugin, at the same place.
test('a missing .eln named by two modules is reported at both, in check and editor', t => {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (/locked\.ts$/.test(String(file))) throw Object.assign(Error(`EACCES: permission denied, open '${file}'`), {code: 'EACCES'});
    return read.call(this, file, ...rest);
  });
  const reexport = name => `export {default as ${name}} from "./Gone.eln";\n`;
  const summary = list => list.map(d => [d.file, d.line, d.start, d.length, d.code, d.message]).sort((a, b) => `${a}`.localeCompare(`${b}`));
  for (const blocked of [false, true]) for (const [header, files] of [
    ['import {A} from "./ui/a.js";\nimport {B} from "./ui/b.js";', {'ui/a.js': reexport('A'), 'ui/b.js': reexport('B')}],
    ['import {A} from "./ui/a.ts";\nimport B from "./ui/Gone.eln";', {'ui/a.ts': reexport('A')}]]) {
    const lock = blocked ? '\nimport {Badge} from "./ui/locked.ts";' : '';
    const app = `${header}${lock}\ncomponent Screen() {\n  ui {\n    A\n    B\n  }\n}\n`;
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/locked.ts': 'export {default as Badge} from "./Badge.eln";\n', 'ui/Badge.eln': badge, ...files});
    const screenFile = path.join(dir, 'Screen.eln');
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-missing-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
    const missing = checked.filter(d => d.code === 'ELN-IMPORT');
    assert.equal(missing.length, 2, `${header} ${blocked}: ${JSON.stringify(checked)}`);
    assert.deepEqual(missing.map(d => read(d.file, 'utf8').slice(d.start, d.start + d.length)), header.includes('a.js') ? ['./Gone.eln', './Gone.eln'] : ['./Gone.eln', './ui/Gone.eln']);
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    // A missing Surface file stops the check, as an unreadable module does:
    // nothing else is reported, by check:project or by the editor.
    const found = [...service.diagnostics(screenFile), ...service.javascriptDiagnostics()];
    assert.deepEqual(summary(found), summary(checked), `${header} ${blocked}`);
  }
});

// Discovery follows import() and import types, so check:project reports a
// missing Surface file named there as ELN-IMPORT; so does the editor.
test('a missing Surface file named by import() or an import type in a JavaScript module is ELN-IMPORT', t => {
  const index = 'export const x = 1;\nexport const load = () => import("./Gone.eln");\n/** @type {import("./Lost.eln").default | null} */\nexport const p = null;\n';
  const app = 'import {x} from "./ui/index.js";\ncomponent Screen() {\n  ui {\n    span (String(x))\n  }\n}\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.js': index});
  const screenFile = path.join(dir, 'Screen.eln');
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-missing-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const summary = list => list.map(d => [path.basename(d.file), d.line, d.start, d.length, d.code, d.message]).sort((a, b) => a[1] - b[1]);
  const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
  assert.deepEqual(checked.map(d => [d.code, d.line]), [['ELN-IMPORT', 2], ['ELN-IMPORT', 3]]);
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  service.open(screenFile, app);
  // The dynamic import itself is a later phase's error, which check:project
  // reports once the Surface files exist, and so does the editor.
  assert.deepEqual(service.diagnostics(screenFile).map(d => d.code), []);
  assert.deepEqual(summary(service.javascriptDiagnostics()), summary(checked));
});

// A Surface file named by import() or an import type is discovered as
// check:project discovers it, so its contract types what the module exports.
test('a Surface file named by import() or an import type in an index is discovered', t => {
  for (const index of ['export const load = () => import("./Badge.eln").then(m => m.default);\n',
    'export type Loaded = typeof import("./Badge.eln").default;\nexport const load = null as unknown as Loaded;\n']) {
    const app = 'import {load} from "./ui/index.ts";\ncomponent Screen() {\n  ui {\n    span (String(load))\n  }\n}\n';
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.ts': index, 'ui/Badge.eln': badge});
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    const screenFile = path.join(dir, 'Screen.eln');
    service.open(screenFile, app);
    assert.match(service.hover(screenFile, app.lastIndexOf('load')).text, /readonly label: string/, index);
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-dynamic-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const summary = list => list.map(d => `${d.code}:${d.line}:${d.message}`).sort();
    const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
    assert.ok(checked.some(d => d.code === 'ELN-COMPONENT-USE'), JSON.stringify(checked));
    assert.deepEqual(summary(service.diagnostics(screenFile)), summary(checked.filter(d => sourcePath(d.file) === sourcePath(screenFile))));
  }
});

// A JavaScript index is a local module as well: saved and unsaved edits to it
// re-resolve, as check:project resolves it.
test('a JavaScript index re-resolves after a saved edit and an unsaved one, as check:project does', t => {
  const app = named.replace('./index.ts', './ui/index.mjs');
  const jsIndex = 'export {default as Badge} from "./Badge.eln";\nexport const Label = "Ready";\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.mjs': jsIndex,
    'ui/Badge.eln': badge, 'ui/Other.eln': badge.replaceAll('Badge', 'Other').replaceAll('label', 'caption')});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const screenFile = path.join(dir, 'Screen.eln'), indexFile = path.join(dir, 'ui', 'index.mjs');
  const check = () => checkSurfaceProject(screenFile, {outputDir: temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-js-index-'))}).diagnostics;
  const summary = list => list.map(d => `${d.code}:${d.line}`).sort();
  service.open(screenFile, app);
  assert.deepEqual(service.diagnostics(screenFile), []);
  assert.deepEqual(check(), []);
  fs.writeFileSync(indexFile, jsIndex.replace('./Badge.eln', './Other.eln'));
  service.invalidateDisk(indexFile);
  const saved = service.diagnostics(screenFile);
  assert.ok(saved.some(d => d.code === 'TS2353'), JSON.stringify(saved));
  assert.deepEqual(summary(saved), summary(check()));
  // An unsaved buffer of the index is authoritative over its disk text.
  service.open(indexFile, jsIndex);
  assert.deepEqual(service.diagnostics(screenFile), []);
  assert.ok(service.definitions(screenFile, app.indexOf('Badge label') + 2).some(d => d.file === path.join(dir, 'ui', 'Badge.eln')));
  service.open(indexFile, 'export const Badge = 1;\nexport const Label = "Ready";\n');
  assert.ok(service.diagnostics(screenFile).some(d => d.code === 'ELN-COMPONENT-IMPORT' && /is a value, not a component/.test(d.message)));
});

test('completes the props of a component imported by name', t => {
  const source = named.replace('label=Label', '   ');
  const service = indexed(t, source);
  assert.deepEqual(service.completions(parent, source.indexOf('Badge    ') + 'Badge    '.length).map(c => c.name), ['label']);
});

test('an aliased named import is a component for hover, definition and diagnostics', t => {
  const aliased = named.replace('{Badge, Label}', '{Badge as B, Label}').replace('Badge label', 'B label');
  const service = indexed(t, aliased);
  assert.deepEqual(service.diagnostics(parent), []);
  const tag = aliased.indexOf('B label');
  assert.match(service.hover(parent, tag).text, /readonly label: string/);
  assert.ok(service.definitions(parent, tag).some(d => d.file === child && badge.slice(d.start, d.start + d.length) === 'Badge'));
  const wrong = aliased.replace('B label', 'B missing');
  service.open(parent, wrong);
  const error = service.diagnostics(parent).find(d => d.code === 'TS2353');
  assert.ok(error);
  assert.equal(wrong.slice(error.start, error.start + error.length), 'missing');
});

// TypeScript does not check JavaScript without checkJs, so the linking errors
// check:project reports in JavaScript local modules (a missing module or
// member, an ambiguous star export) come from the Surface language service,
// for the modules its Surface documents reach.
const helped = (name, helper) => `import {shout} from "${helper}";\n\ncomponent ${name}(label: string) {\n  ui {\n    span (shout(label))\n  }\n}\n`;
const brokenHelpers = 'export {nope} from "./a.js";\nexport * from "./nowhere.js";\nexport const shout = (text) => text + "!";\n';
const linkingProject = () => diskProject({'package.json': '{"type":"module"}',
  // A page nothing imports, with a broken helper in its header.
  'site/App.eln': helped('App', '../ui/helpers.js'), 'ui/a.js': 'export const yes = 1;\n', 'ui/helpers.js': brokenHelpers,
  // A component reached only through another Surface file's header.
  'site/Page.eln': 'import Panel from "../ui/Panel.eln";\n\ncomponent Page() {\n  ui {\n    Panel {\n    }\n  }\n}\n',
  'ui/Panel.eln': 'import {loud} from "./panel-helpers.js";\n\ncomponent Panel() {\n  ui {\n    span (loud())\n  }\n}\n',
  'ui/panel-helpers.js': 'export * from "./gone.js";\nexport const loud = () => "!";\n',
  // A JavaScript index whose star exports both export Button.
  'site/Uses.eln': 'import {tone} from "../ui/index.js";\n\ncomponent Uses() {\n  ui {\n    span tone\n  }\n}\n',
  'ui/index.js': 'export * from "./one.js";\nexport * from "./two.js";\nexport const tone = "plain";\n',
  'ui/one.js': 'export {default as Button} from "./Button.eln";\n', 'ui/two.js': 'export {default as Button} from "./Card.eln";\n',
  'ui/Button.eln': badge.replaceAll('Badge', 'Button'), 'ui/Card.eln': badge.replaceAll('Badge', 'Card')});
const linking = list => list.map(d => ({file: path.basename(d.file), code: d.code, line: d.line, message: d.message}))
  .sort((a, b) => `${a.file}:${a.line}:${a.code}`.localeCompare(`${b.file}:${b.line}:${b.code}`));

test('JavaScript linking errors of the modules Surface files reach are the ones check:project reports', t => {
  const dir = linkingProject();
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const entries = ['App.eln', 'Page.eln', 'Uses.eln'].map(name => path.join(dir, 'site', name));
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-linking-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const checked = linking(entries.flatMap(entry => checkSurfaceProject(entry, {outputDir}).diagnostics.filter(d => d.file.endsWith('.js'))));
  assert.deepEqual(checked.map(d => `${d.file}:${d.code}:${d.line}`),
    ['helpers.js:TS2305:1', 'helpers.js:TS2307:2', 'index.js:TS2308:2', 'panel-helpers.js:TS2307:1']);
  for (const entry of entries) service.open(entry, fs.readFileSync(entry, 'utf8'));
  const found = service.javascriptDiagnostics();
  assert.deepEqual(linking(found), checked);
  // Each is located in its module, for an editor that has not opened it.
  const missing = found.find(d => d.code === 'TS2307' && d.file.endsWith('helpers.js') && !d.file.endsWith('panel-helpers.js'));
  assert.equal(missing.file, path.join(dir, 'ui', 'helpers.js'));
  assert.equal(brokenHelpers.slice(missing.start, missing.start + missing.length), '"./nowhere.js"');
  assert.deepEqual([missing.line, missing.column, missing.endLine, missing.endColumn], [2, 15, 2, 15 + '"./nowhere.js"'.length]);
});

// Any error in a JavaScript index's export declarations decides what a name
// is, as in a TypeScript index, not only a fixed list of linking errors.
test('a JS index with export {nothing} reports TS2304 like the TS index', t => {
  const index = 'export {default as Badge} from "./Badge.eln";\nexport {nothing};\n';
  for (const extension of ['ts', 'js']) {
    const app = `import {Badge} from "./ui/index.${extension}";\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n`;
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, [`ui/index.${extension}`]: index, 'ui/Badge.eln': badge});
    const screenFile = path.join(dir, 'Screen.eln'), indexFile = path.join(dir, 'ui', `index.${extension}`);
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-linking-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const checked = checkSurfaceProject(screenFile, {outputDir}).diagnostics;
    assert.deepEqual(checked.map(d => [path.resolve(d.file), d.code, d.line, d.message]), [[indexFile, 'TS2304', 2, `Cannot find name 'nothing'.`]], extension);
    if (extension === 'ts') continue;
    // In TypeScript, VS Code's TypeScript reports it; in JavaScript, the service.
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    const found = service.javascriptDiagnostics();
    assert.deepEqual(found.map(d => [d.file, d.code, d.line, d.message]), checked.map(d => [path.resolve(d.file), d.code, d.line, d.message]));
    assert.equal(index.slice(found[0].start, found[0].start + found[0].length), 'nothing');
  }
});

// Elnor refuses a CommonJS module by its path and follows it no further, so
// what TypeScript reports in it, and the tag that resolves through it, only
// repeat that refusal.
test('a .cjs or .cts index gives only ELN-MODULE-PATH', t => {
  for (const extension of ['cjs', 'cts']) for (const behind of [false, true]) {
    const via = behind ? './ui/index.ts' : `./ui/index.${extension}`;
    const app = `import {Badge} from "${via}";\ncomponent Screen() {\n  ui {\n    Badge label="Ready"\n  }\n}\n`;
    const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/Badge.eln': badge,
      [`ui/index.${extension}`]: 'export {default as Badge} from "./Badge.eln";\n',
      ...(behind ? {'ui/index.ts': `export {Badge} from "./index.${extension}";\n`} : {})});
    const screenFile = path.join(dir, 'Screen.eln'), name = `${extension}${behind ? ' behind a .ts index' : ''}`;
    const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-commonjs-'));
    t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
    const checked = checkSurfaceProject(screenFile, {outputDir: path.join(outputDir, 'check')}).diagnostics;
    assert.deepEqual(checked.map(d => [d.code, d.file, d.line]), [['ELN-MODULE-PATH', screenFile, 1]], name);
    assert.throws(() => buildSurfaceProject(screenFile, {outputDir: path.join(outputDir, 'build'), checkOutputDir: path.join(outputDir, 'build-check')}),
      error => assert.deepEqual(error.diagnostics.map(d => d.code), ['ELN-MODULE-PATH'], name) ?? true);
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    service.open(screenFile, app);
    assert.deepEqual([...service.diagnostics(screenFile), ...service.javascriptDiagnostics()].map(d => [d.code, d.file, d.line]), [['ELN-MODULE-PATH', screenFile, 1]], name);
  }
});

// An editor publishes markers by path: in a workspace opened through a
// junction or a symbolic link, they belong under the path it opened.
test('JavaScript linking errors are located under the workspace path the editor opened', t => {
  const dir = diskProject({'package.json': '{"type":"module"}', 'App.eln': helped('App', './lib/helpers.js'),
    'lib/a.js': 'export const yes = 1;\n', 'lib/helpers.js': brokenHelpers});
  const outside = diskProject({'shared.js': 'export * from "./gone.js";\nexport const loud = () => "!";\n'});
  const link = path.join(path.dirname(dir), path.basename(dir) + '-link');
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.unlinkSync(link));
  fs.writeFileSync(path.join(dir, 'Page.eln'), helped('Page', path.relative(dir, path.join(outside, 'shared.js')).replaceAll(path.sep, '/').replace(/^(?!\.)/, './')));
  const service = createSurfaceLanguageService({root: link});
  t.after(() => service.dispose());
  for (const name of ['App.eln', 'Page.eln']) service.open(path.join(link, name), fs.readFileSync(path.join(link, name), 'utf8'));
  const files = [...new Set(service.javascriptDiagnostics().map(d => d.file))].sort();
  // A module outside the workspace keeps its own path.
  assert.deepEqual(files, [path.join(link, 'lib', 'helpers.js'), path.join(outside, 'shared.js')].sort());
});

// Every location the service returns is under the path the editor opened, so
// navigating to a file never opens a second tab under its real path.
test('definitions, hover, rename and diagnostics are located under the workspace path the editor opened', t => {
  const app = named.replace('./index.ts', './ui/index.ts');
  const dir = diskProject({'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/index.ts': indexSource, 'ui/Badge.eln': badge});
  const link = path.join(path.dirname(dir), path.basename(dir) + '-link');
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.unlinkSync(link));
  const service = createSurfaceLanguageService({root: link});
  t.after(() => service.dispose());
  const screenFile = path.join(link, 'Screen.eln'), badgeFile = path.join(link, 'ui', 'Badge.eln'), indexFile = path.join(link, 'ui', 'index.ts');
  service.open(screenFile, app);
  // A component reached through the index, and a value it exports.
  assert.deepEqual([...new Set(service.definitions(screenFile, app.indexOf('Badge label') + 2).map(d => d.file))], [badgeFile]);
  assert.deepEqual([...new Set(service.definitions(screenFile, app.indexOf('=Label') + 2).map(d => d.file))], [indexFile]);
  assert.equal(service.hover(screenFile, app.indexOf('Badge label') + 2).file, screenFile);
  assert.deepEqual([...new Set(service.rename(screenFile, app.indexOf('label=') + 2, 'caption').edits.map(e => e.file))].sort(), [screenFile, badgeFile].sort());
  // A component the editor has not opened reports under the opened path too.
  service.open(screenFile, app.replace('label=Label', 'missing=Label'));
  assert.deepEqual([...new Set(service.diagnostics(screenFile).map(d => d.file))], [screenFile]);
  fs.writeFileSync(path.join(dir, 'ui', 'Badge.eln'), badge.replace('span label', 'span missingName'));
  const fresh = createSurfaceLanguageService({root: link});
  t.after(() => fresh.dispose());
  fresh.open(screenFile, app);
  assert.deepEqual(fresh.diagnostics(badgeFile).map(d => [d.file, d.code]), [[badgeFile, 'TS2304']]);
});

// A folder whose name starts with two dots is inside the workspace.
test('JavaScript linking errors in a folder named like ..lib are under the opened workspace path', t => {
  const dir = diskProject({'package.json': '{"type":"module"}', 'App.eln': helped('App', './..lib/helpers.js'),
    '..lib/a.js': 'export const yes = 1;\n', '..lib/helpers.js': brokenHelpers});
  const link = path.join(path.dirname(dir), path.basename(dir) + '-link');
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.unlinkSync(link));
  const service = createSurfaceLanguageService({root: link});
  t.after(() => service.dispose());
  service.open(path.join(link, 'App.eln'), fs.readFileSync(path.join(link, 'App.eln'), 'utf8'));
  const found = service.javascriptDiagnostics();
  assert.equal(found.length, 2);
  assert.deepEqual([...new Set(found.map(d => d.file))], [path.join(link, '..lib', 'helpers.js')]);
});

test('JavaScript linking errors follow buffer and disk edits and the Surface files that reach them', t => {
  const dir = diskProject({'package.json': '{"type":"module"}', 'App.eln': helped('App', './helpers.js'),
    'a.js': 'export const yes = 1;\n', 'helpers.js': brokenHelpers, 'other.js': 'export * from "./missing.js";\n'});
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  const app = path.join(dir, 'App.eln'), helpers = path.join(dir, 'helpers.js');
  const found = () => linking(service.javascriptDiagnostics()).map(d => `${d.file}:${d.code}:${d.line}`);
  service.open(app, fs.readFileSync(app, 'utf8'));
  assert.deepEqual(found(), ['helpers.js:TS2305:1', 'helpers.js:TS2307:2']);
  // An unsaved buffer of the helper is what is checked.
  const fixed = 'export {yes} from "./a.js";\nexport const shout = (text) => text + "!";\n';
  service.open(helpers, fixed);
  assert.deepEqual(found(), []);
  service.open(helpers, '// moved\n' + brokenHelpers);
  assert.deepEqual(found(), ['helpers.js:TS2305:2', 'helpers.js:TS2307:3']);
  // Closed, the file on disk counts again, and follows saved edits.
  service.close(helpers);
  assert.deepEqual(found(), ['helpers.js:TS2305:1', 'helpers.js:TS2307:2']);
  fs.writeFileSync(helpers, fixed); service.invalidateDisk(helpers);
  assert.deepEqual(found(), []);
  fs.writeFileSync(helpers, brokenHelpers); service.invalidateDisk(helpers);
  assert.deepEqual(found(), ['helpers.js:TS2305:1', 'helpers.js:TS2307:2']);
  // A module that only an ordinary open document reaches is not Elnor's to check.
  service.open(path.join(dir, 'main.js'), 'export * from "./other.js";\n');
  assert.deepEqual(found(), ['helpers.js:TS2305:1', 'helpers.js:TS2307:2']);
  // Without the Surface file that reached it, the helper is not checked.
  service.close(app);
  assert.deepEqual(found(), []);
});

// The TypeScript programs built from now on by the module Elnor and its tests
// share, its language service's and transpileModule's included. The module's
// exports cannot be replaced, so TypeScript's own performance marks count
// them: each program marks its start.
function countPrograms(t) {
  const {performance} = createRequire(import.meta.url)('typescript');
  performance.enable();
  t.after(() => performance.disable());
  let start = performance.getCount('beforeProgram');
  return {
    get programs() { return performance.getCount('beforeProgram') - start; },
    set programs(value) { start = performance.getCount('beforeProgram') - value; },
  };
}

// The editor answers each document as its own query. What validation computed
// is kept while what it read is unchanged, so an edit to one screen costs that
// screen again, not the index that every screen imports.
test('an edit to one screen does not re-plan an index that other screens import', t => {
  const count = countPrograms(t), components = ['A', 'B', 'C', 'D', 'E', 'F'];
  const screen = i => `import {A, B, C, tone} from "./ui/index.ts";\ncomponent Screen${i}() {\n  ui {\n    A\n    B\n    C\n    p "Hello"\n    p (tone)\n  }\n}\n`;
  function programs(screens) {
    const files = {'ui/index.ts': components.map(name => `export {default as ${name}} from "./${name}.eln";`).join('\n') + '\nexport const tone = "warm";\n'};
    for (const name of components) files[`ui/${name}.eln`] = `component ${name}() {\n  ui {\n    div {\n    }\n  }\n}\n`;
    for (let i = 1; i <= screens; i++) files[`Screen${i}.eln`] = screen(i);
    const dir = diskProject({'package.json': '{"type":"module"}', ...files});
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    for (const [name, text] of Object.entries(files)) service.open(path.join(dir, name), text);
    const round = () => {
      count.programs = 0;
      for (let i = 1; i <= screens; i++) assert.deepEqual(service.diagnostics(path.join(dir, `Screen${i}.eln`)), []);
      return count.programs;
    };
    round();
    service.open(path.join(dir, 'Screen1.eln'), screen(1).replace('"Hello"', '"Hello "'));
    return {edit: round(), repeat: round()};
  }
  const few = programs(4), many = programs(12);
  assert.equal(many.edit, few.edit, 'the programs one edit costs do not depend on how many screens import the index');
  assert.deepEqual([few.repeat, many.repeat], [0, 0], 'a repeat with nothing changed builds no program');
});

// Each text typed in a module is parsed for the .eln files it names, and kept
// by that text. Those parses have a cache of their own: typing in a module
// that no screen reaches pushes no validation or plan out, so the screens cost
// what they cost after one edit, however long the typing went on.
test('typing in an unrelated module does not push plans and validations out of the cache', t => {
  const count = countPrograms(t);
  const screen = i => `import {A, tone} from "./ui/index.ts";\ncomponent Screen${i}() {\n  ui {\n    A\n    p (tone)\n  }\n}\n`;
  function programs(edits) {
    const files = {'package.json': '{"type":"module"}', 'ui/index.ts': 'export {default as A} from "./A.eln";\nexport const tone = "warm";\n',
      'ui/A.eln': 'component A() {\n  ui {\n    span "a"\n  }\n}\n', 'Screen1.eln': screen(1), 'Screen2.eln': screen(2), 'notes.ts': 'export const n = 0;\n'};
    const dir = diskProject(files);
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    for (const [name, text] of Object.entries(files)) if (name !== 'package.json') service.open(path.join(dir, name), text);
    const round = () => {
      count.programs = 0;
      for (const name of ['Screen1.eln', 'Screen2.eln']) assert.deepEqual(service.diagnostics(path.join(dir, name)), []);
      return count.programs;
    };
    round();
    for (let i = 1; i <= edits; i++) service.open(path.join(dir, 'notes.ts'), `export const n = ${i};\n`);
    return round();
  }
  assert.equal(programs(2100), programs(1));
});

// What planning reads from disk, no editor buffer holds and no watcher has to
// announce: a package scope, a package installed later. Diagnostics follow it.
test('a package.json type change with no watcher event changes the diagnostics', t => {
  const app = 'import {tone} from "./ui/index.js";\ncomponent Screen() {\n  ui {\n    p (tone)\n  }\n}\n';
  const codes = (files, change) => {
    const dir = diskProject({'Screen.eln': app, ...files});
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    const screenFile = path.join(dir, 'Screen.eln'), found = () => service.diagnostics(screenFile).map(d => d.code);
    service.open(screenFile, app);
    const before = found();
    change(dir);
    return [before, found()];
  };
  // Without a "type", the index is CommonJS.
  const [cjs, esm] = codes({'package.json': '{"private":true}', 'ui/index.js': 'export const tone = "warm";\n'},
    dir => fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true,"type":"module"}'));
  assert.ok(cjs.includes('ELN-MODULE-CJS'), cjs.join());
  assert.ok(!esm.includes('ELN-MODULE-CJS'), esm.join());
  const [missing, installed] = codes({'package.json': '{"type":"module"}', 'ui/index.js': 'export {late} from "late-pkg";\nexport const tone = "warm";\n'}, dir => {
    const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true}); fs.writeFileSync(path.join(dir, name), text); };
    write('node_modules/late-pkg/package.json', '{"name":"late-pkg","version":"1.0.0","type":"module","exports":"./index.js"}');
    write('node_modules/late-pkg/index.js', 'export const late = 1;\n');
    write('node_modules/late-pkg/index.d.ts', 'export declare const late: number;\n');
  });
  assert.ok(missing.includes('ELN-PACKAGE-RESOLVE'), missing.join());
  assert.ok(!installed.includes('ELN-PACKAGE-RESOLVE'), installed.join());
});

// What planning reads from an editor buffer is no file a fingerprint sees: a
// kept plan is used again only while each buffer it read says the same. An
// unsaved import.meta in a helper behind the index is reported, and goes
// with the unsaved revert, with no save and no watcher event.
test('an unsaved import.meta edit to a helper behind an index, then its revert, changes the diagnostics', t => {
  const app = 'import {Button, tone} from "./ui/index.ts";\ncomponent Screen() {\n  ui {\n    Button\n    p (tone)\n  }\n}\n';
  const helper = 'export const tone = "warm";\n';
  const files = {'package.json': '{"type":"module"}', 'Screen.eln': app, 'ui/helper.ts': helper,
    'ui/index.ts': 'export {default as Button} from "./Button.eln";\nexport {tone} from "./helper.ts";\n',
    'ui/Button.eln': 'component Button() {\n  ui {\n    span "b"\n  }\n}\n'};
  const dir = diskProject(files);
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  for (const [name, text] of Object.entries(files)) if (name !== 'package.json') service.open(path.join(dir, name), text);
  const screenFile = path.join(dir, 'Screen.eln'), helperFile = path.join(dir, 'ui', 'helper.ts');
  const codes = () => service.diagnostics(screenFile).map(d => d.code);
  assert.deepEqual(codes(), []);
  service.open(helperFile, 'export const tone = String(import.meta.url);\n');
  assert.deepEqual(codes(), ['ELN-MODULE-META']);
  service.open(helperFile, helper);
  assert.deepEqual(codes(), []);
  assert.equal(fs.readFileSync(helperFile, 'utf8'), helper, 'the disk never changed');
});

// A kept result is used again while each directory it read lists the same
// names. One query sees one state of the disk: a directory is listed once in
// it, however many kept results read it.
test('one query lists each directory a kept result depends on once', t => {
  const screen = i => `import {A, B, tone} from "./ui/index.ts";\ncomponent Screen${i}() {\n  ui {\n    A\n    B\n    p (tone)\n  }\n}\n`;
  const files = {'package.json': '{"type":"module"}', 'ui/index.ts': 'export {default as A} from "./A.eln";\nexport {default as B} from "./B.eln";\nexport const tone = "warm";\n'};
  for (const name of ['A', 'B']) files[`ui/${name}.eln`] = `component ${name}() {\n  ui {\n    span "x"\n  }\n}\n`;
  for (let i = 1; i <= 3; i++) files[`Screen${i}.eln`] = screen(i);
  const dir = diskProject(files);
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  for (const [name, text] of Object.entries(files)) if (name !== 'package.json') service.open(path.join(dir, name), text);
  const screenFile = path.join(dir, 'Screen1.eln');
  assert.deepEqual(service.diagnostics(screenFile), []);
  // A directory's fingerprint is its listing, read with no options.
  const listed = new Map(), readdirSync = fs.readdirSync;
  fs.readdirSync = function (directory, ...rest) {
    if (!rest.length) listed.set(path.resolve(String(directory)), (listed.get(path.resolve(String(directory))) ?? 0) + 1);
    return readdirSync.call(this, directory, ...rest);
  };
  try { assert.deepEqual(service.diagnostics(screenFile), []); } finally { fs.readdirSync = readdirSync; }
  assert.ok(listed.size > 0, 'the query checks the directories its kept results read');
  assert.deepEqual([...listed].filter(([, count]) => count > 1), []);
});

// Linking errors are those of the modules Surface files reach: with none
// open, there is nothing to check and no program to build.
test('javascriptDiagnostics builds no program when no Surface document is open', t => {
  const dir = diskProject({'package.json': '{"type":"module"}', 'a.js': 'export const a = 1;\n', 'b.js': 'import {a} from "./a.js";\nexport {a};\n'});
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const service = createSurfaceLanguageService({root: dir});
  t.after(() => service.dispose());
  service.open(path.join(dir, 'b.js'), fs.readFileSync(path.join(dir, 'b.js'), 'utf8'));
  const count = countPrograms(t);
  assert.deepEqual(service.javascriptDiagnostics(), []);
  assert.equal(count.programs, 0);
});

// A Surface document that does not parse, and that the editor cannot
// recover, reaches nothing, as it reaches nothing for check:project: the
// linking errors of the JavaScript module its text names are not reported,
// alone or beside a Surface document that parses.
test('what an unparsed Surface document names is not checked, whatever else parses', t => {
  const app = 'import {shout} from "./helpers.js";\n\ncomponent (\n';
  const dir = diskProject({'package.json': '{"type":"module"}', 'App.eln': app, 'a.js': 'export const yes = 1;\n',
    'helpers.js': 'export {nope} from "./a.js";\nexport const shout = (text) => text + "!";\n', 'Other.eln': 'component Other() {\n  ui {\n    span "o"\n  }\n}\n'});
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const outputDir = temporaryDirectory(path.join(os.tmpdir(), 'elnor-language-check-'));
  t.after(() => fs.rmSync(outputDir, {recursive: true, force: true}));
  const checked = checkSurfaceProject(path.join(dir, 'App.eln'), {outputDir}).diagnostics;
  assert.deepEqual(checked.map(d => [path.basename(d.file), d.code]), [['App.eln', 'ELN-PARSE-COMPONENT']]);
  for (const others of [[], ['Other.eln']]) {
    const service = createSurfaceLanguageService({root: dir});
    t.after(() => service.dispose());
    for (const name of ['App.eln', ...others]) service.open(path.join(dir, name), fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.deepEqual(service.javascriptDiagnostics(), [], others.join() || 'alone');
    assert.deepEqual(service.diagnostics(path.join(dir, 'App.eln')).map(d => [d.code, d.line, d.message]), checked.map(d => [d.code, d.line, d.message]), others.join() || 'alone');
  }
});

// The caller's spelling never reaches key(): the root is resolved when the
// service is made, and every document path by the store, so key() is given
// the same paths in both runs. The forward-slash paths it is given come from
// TypeScript, in both: the virtual directories of this workspace exist only
// through key(), so a key() that mishandles '/' and keeps '\' working fails
// the native run, where the index is no longer reached. The slash run holds
// the layers before key() to the native result.
test('forward-slash roots resolve like native ones', t => {
  const slash = file => file.replaceAll(path.sep, '/');
  const index = path.join(root, 'ui', 'index.ts');
  const barrel = 'export {default as Badge} from "./Badge.eln";\n';
  const inner = path.join(root, 'ui', 'Badge.eln');
  const uses = screen.replace('import Badge from "./Badge.eln";', 'import {Badge} from "./ui/index.ts";')
    .replace('label="Ready"', 'label="Ready" tone="loud"');
  const run = spell => {
    const service = createSurfaceLanguageService({root: spell(root)});
    t.after(() => service.dispose());
    service.open(spell(inner), badge);
    service.open(spell(index), barrel);
    service.open(spell(parent), uses);
    return {
      diagnostics: service.diagnostics(spell(parent)),
      definitions: service.definitions(spell(parent), uses.indexOf('Badge label'))
    };
  };
  const native = run(file => file);
  assert.ok(native.diagnostics.length > 0, 'the fixture reports the unknown prop');
  assert.ok(native.definitions.some(d => d.file === inner), 'the fixture reaches the component through the index (key() of TypeScript\'s forward-slash paths)');
  assert.deepEqual(run(slash), native);
});

// A manifest decides a library's refusal: an edit to one reaches the editor
// with no Surface or TypeScript edit (docs/mvp/COMPONENT-LIBRARIES-DESIGN.md),
// as the extension reports it (invalidateDisk), and the editor decides the
// refusal again, the problem appearing, then fixed in the manifest, as
// check:project decides it. Each kind of refusal a manifest decides:
// ELN-LIBRARY-VERSION and ELN-LIBRARY-ENTRY in a library's manifest,
// ELN-PACKAGE-SURFACE in a package that is no library any more, and the
// application's own name refused (ELN-PACKAGE-RESOLVE) in its manifest.
const kitManifest = (extra = {}) => JSON.stringify({name: 'my-kit', version: '1.0.0', type: 'module',
  exports: {'.': {elnor: './src/index.ts'}, './forms': {elnor: './src/forms/index.ts'}}, peerDependencies: {elnor: `^${elnorVersion()}`}, ...extra});
const manifestRefusals = {
  'ELN-LIBRARY-VERSION': {file: 'app/node_modules/my-kit/package.json', good: kitManifest(), bad: kitManifest({peerDependencies: {elnor: '^99.0.0'}})},
  'ELN-LIBRARY-ENTRY': {file: 'app/node_modules/my-kit/package.json', good: kitManifest(), bad: kitManifest({exports: {'.': {elnor: './src/missing.ts'}}})},
  'ELN-PACKAGE-SURFACE': {file: 'app/node_modules/my-kit/package.json', good: kitManifest(), bad: kitManifest({exports: {'.': './src/index.ts'}})},
  'ELN-PACKAGE-RESOLVE': {file: 'app/package.json', good: '{"private":true,"type":"module"}',
    bad: JSON.stringify({name: 'my-kit', private: true, type: 'module', exports: {'./other': './other.ts'}})},
};
for (const [code, {file, good, bad}] of Object.entries(manifestRefusals)) {
  test(`an edit to a manifest alone decides ${code} again in the editor, both ways`, t => {
    const f = kitProject(t); f.kit(); f.write('app/other.ts', 'export const o = 1;\n');
    f.page('import {Button} from "my-kit";', ['Button label=("Go")']);
    f.write(file, good);
    const service = createSurfaceLanguageService({root: f.app});
    t.after(() => service.dispose());
    service.open(f.entry, fs.readFileSync(f.entry, 'utf8'));
    const shown = () => service.diagnostics(f.entry).map(d => `${d.code}:${d.start}:${d.length}:${d.message}`);
    const checked = () => checkSurfaceProject(f.entry, {outputDir: f.checkOutputDir}).diagnostics.map(d => `${d.code}:${d.start}:${d.length}:${d.message}`);
    const manifest = path.join(f.root, file);
    assert.deepEqual(shown(), []);
    f.write(file, bad); service.invalidateDisk(manifest);
    assert.deepEqual(shown().map(d => d.split(':')[0]), [code]);
    assert.deepEqual(shown(), checked());
    f.write(file, good); service.invalidateDisk(manifest);
    assert.deepEqual(shown(), []);
    assert.deepEqual(checked(), []);
  });
}

// What the classification read or looked for, and the library files the
// service read, for the editor to watch them where a recursive watcher of
// the workspace does not reach (node_modules).
test('the language service names what its classification read', t => {
  const f = kitProject(t); f.kit();
  f.page('import {Button} from "my-kit";\nimport {greet} from "fake-esm";', ['Button label=(greet("Go"))']);
  const service = createSurfaceLanguageService({root: f.app});
  t.after(() => service.dispose());
  service.open(f.entry, fs.readFileSync(f.entry, 'utf8'));
  service.diagnostics(f.entry);
  const inputs = service.classificationInputs().map(file => path.relative(f.root, file).split(path.sep).join('/'));
  // Manifests, the runtime file an ordinary import runs at, a library's
  // index and its Surface file.
  for (const expected of ['app/node_modules/my-kit/package.json', 'app/node_modules/fake-esm/package.json', 'app/node_modules/fake-esm/index.js',
    'app/node_modules/my-kit/src/index.ts', 'app/node_modules/my-kit/src/Button.eln'])
    assert.ok(inputs.includes(expected), inputs.join('\n'));
});

// A library's Surface file, which the editor does not open, is read from
// disk by discovery: a change to it on disk (invalidateDisk) is read again,
// so what the application's use of it types follows, as in check:project.
test('a library\'s Surface file edited on disk is read again', t => {
  const f = kitProject(t), dir = f.kit();
  f.page('import {Button} from "my-kit";', ['Button label=("Go")']);
  const service = createSurfaceLanguageService({root: f.app});
  t.after(() => service.dispose());
  service.open(f.entry, fs.readFileSync(f.entry, 'utf8'));
  assert.deepEqual(service.diagnostics(f.entry), []);
  const button = path.join(dir, 'src', 'Button.eln'), before = fs.readFileSync(button, 'utf8');
  fs.writeFileSync(button, 'component Button(label: number) {\n  ui {\n    p (String(label))\n  }\n}\n');
  service.invalidateDisk(button);
  assert.deepEqual(service.diagnostics(f.entry).map(d => d.code), ['TS2322']);
  fs.writeFileSync(button, before);
  service.invalidateDisk(button);
  assert.deepEqual(service.diagnostics(f.entry), []);
});

// What Elnor's TypeScript plugin cannot read by itself is told to it: the
// root of every run, a project under a node_modules path included, whose
// Surface file reaches no module; and each library a Surface header
// imports, with the name the header writes, the Surface file and its
// run's root, where no module imports the library.
test('the roots of the runs and the libraries Surface headers import are given', t => {
  const at = temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-language-runs-'));
  t.after(() => fs.rmSync(at, {recursive: true, force: true}));
  const write = (name, text) => { const file = path.join(at, name); fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); return file; };
  write('package.json', '{"private":true,"type":"module"}\n');
  write('node_modules/my-kit/package.json', JSON.stringify({name: 'my-kit', version: '1.0.0', type: 'module', exports: {'.': {elnor: './src/index.ts'}}, peerDependencies: {elnor: '*'}}));
  write('node_modules/my-kit/src/index.ts', 'export {default as Button} from "./Button.eln";\n');
  write('node_modules/my-kit/src/Button.eln', 'component Button(label: string) {\n  ui {\n    span label\n  }\n}\n');
  write('node_modules/plain/package.json', '{"name":"plain","version":"1.0.0","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n');
  write('node_modules/plain/index.js', 'export const size = 1;\n'); write('node_modules/plain/index.d.ts', 'export declare const size: number;\n');
  const app = write('App.eln', 'import {Button} from "my-kit";\nimport {size} from "plain";\ncomponent App() {\n  ui {\n    Button label=(String(size))\n  }\n}\n');
  write('node_modules/host/app/package.json', '{"private":true,"type":"module"}\n');
  const nested = write('node_modules/host/app/App.eln', 'component App() {\n  ui {\n    span "a"\n  }\n}\n');
  const service = createSurfaceLanguageService({root: at});
  t.after(() => service.dispose());
  service.open(nested, fs.readFileSync(nested, 'utf8'));
  assert.deepEqual(service.surfaceRuns(), {roots: [at, path.join(at, 'node_modules', 'host', 'app')], libraries: [['my-kit', app, at]]});
});

// A Surface file the service read only to follow an import is no document
// of the editor's: once nothing imports it, it is no entry and gives no
// run root. One the editor opened inside a package is an entry of its own,
// with the package as its project, as check:project run from it has it.
// And a library reached only through another library's module is told with
// the module that imports it.
test('a followed Surface file gives no run once nothing reaches it, and an opened one inside a package does', t => {
  const at = temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-language-runs-'));
  t.after(() => fs.rmSync(at, {recursive: true, force: true}));
  const write = (name, text) => { const file = path.join(at, name); fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); return file; };
  const library = (name, index) => {
    write(`node_modules/${name}/package.json`, JSON.stringify({name, version: '1.0.0', type: 'module', exports: {'.': {elnor: './src/index.ts'}}, peerDependencies: {elnor: '*'}}));
    write(`node_modules/${name}/src/Button.eln`, 'component Button(label: string) {\n  ui {\n    span label\n  }\n}\n');
    return write(`node_modules/${name}/src/index.ts`, index);
  };
  write('package.json', '{"private":true,"type":"module"}\n');
  const index = library('my-kit', 'export {default as Button} from "./Button.eln";\nexport {base} from "base-kit";\n');
  library('base-kit', 'export const base = 1;\n');
  const importing = 'import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="a"\n  }\n}\n', plain = 'component App() {\n  ui {\n    span "a"\n  }\n}\n';
  const app = write('App.eln', importing), kit = path.join(at, 'node_modules', 'my-kit');
  const service = createSurfaceLanguageService({root: at});
  t.after(() => service.dispose());
  service.open(app, importing);
  const told = service.surfaceRuns();
  assert.deepEqual({...told, libraries: [...told.libraries].sort((a, b) => a[0] < b[0] ? -1 : 1)}, {roots: [at], libraries: [['base-kit', index, at], ['my-kit', app, at]]});
  // The header drops the import in the buffer: the library's Surface file
  // the service had read is reached by nothing.
  service.open(app, plain);
  assert.deepEqual(service.surfaceRuns(), {roots: [at], libraries: []});
  service.open(app, importing);
  assert.deepEqual(service.surfaceRuns().roots, [at]);
  // Opened by the editor, the same file is an entry once nothing reaches it.
  const button = path.join(kit, 'src', 'Button.eln');
  service.open(button, fs.readFileSync(button, 'utf8'));
  assert.deepEqual(service.surfaceRuns().roots, [at]);
  service.open(app, plain);
  assert.deepEqual(service.surfaceRuns().roots, [at, kit]);
});

// A rename is refused while any document of the workspace does not parse.
// A library's Surface file the service read to follow an import, which
// does not parse, is such a document only while something imports the
// library: once the header drops the import, a rename asked right away
// answers as a service started then does, with no other query between.
test('a rename right after a header drops a library whose Surface file does not parse answers as a service started then', t => {
  const at = temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-language-rename-'));
  const write = (name, text) => { const file = path.join(at, name); fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); return file; };
  write('package.json', '{"private":true,"type":"module"}\n');
  write('node_modules/my-kit/package.json', JSON.stringify({name: 'my-kit', version: '1.0.0', type: 'module', exports: {'.': {elnor: './src/index.ts'}}, peerDependencies: {elnor: '*'}}));
  write('node_modules/my-kit/src/index.ts', 'export {default as Button} from "./Button.eln";\n');
  write('node_modules/my-kit/src/Button.eln', 'component (\n');
  const importing = 'import {Button} from "my-kit";\ncomponent App() {\n  state count: number = 1;\n  ui {\n    span (String(count))\n  }\n}\n';
  const dropped = '\ncomponent App() {\n  state count: number = 1;\n  ui {\n    span (String(count))\n  }\n}\n';
  const app = write('App.eln', importing);
  const renamed = (service, text) => service.rename(app, text.indexOf('count'), 'total').edits.map(edit => [path.relative(at, edit.file), edit.start, edit.length, edit.newText]);
  const kept = createSurfaceLanguageService({root: at});
  t.after(() => kept.dispose());
  kept.open(app, importing);
  assert.throws(() => renamed(kept, importing), /incomplete or invalid workspace/);
  kept.open(app, dropped);
  const fresh = createSurfaceLanguageService({root: at});
  t.after(() => fresh.dispose());
  fresh.open(app, dropped);
  const expected = renamed(fresh, dropped);
  assert.equal(expected.length, 2);
  assert.deepEqual(renamed(kept, dropped), expected);
  // And with the import back, refused again in both.
  kept.open(app, importing); fresh.open(app, importing);
  assert.throws(() => renamed(kept, importing), /incomplete or invalid workspace/);
  assert.throws(() => renamed(fresh, importing), /incomplete or invalid workspace/);
});

// The modules the workspace's Surface files reach, each with the project
// root check:project would give its entry, are what Elnor's TypeScript
// plugin answers for: with no library in the workspace too, and wherever
// in the tree the Surface file is (another branch, or a project nested
// below the module's own).
test('the project roots of the modules Surface files reach are given with no library in the workspace', t => {
  const at = temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-language-roots-'));
  t.after(() => fs.rmSync(at, {recursive: true, force: true}));
  const write = (name, text) => { const file = path.join(at, name); fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); return file; };
  const app = from => `import {s} from "${from}";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n`;
  write('package.json', '{"private":true,"type":"module"}\n');
  const model = write('src/model/kit.ts', 'import {t} from "./text.ts";\nexport const s: string = t;\n'), text = write('src/model/text.ts', 'export const t = "a";\n');
  write('src/components/App.eln', app('../model/kit.ts'));
  write('nested/package.json', '{"private":true,"type":"module"}\n');
  const outer = write('outer.ts', 'export const s: string = "b";\n');
  write('nested/ui/App.eln', app('../../outer.ts'));
  write('unreached.ts', 'export const u = 1;\n');
  const service = createSurfaceLanguageService({root: at});
  t.after(() => service.dispose());
  const sorted = list => [...list].sort((a, b) => a[0] < b[0] ? -1 : 1);
  assert.deepEqual(sorted(service.projectRoots()), sorted([[model, at], [text, at], [outer, path.join(at, 'nested')]]));
});

// Whatever temporary directory a test above made and did not remove.
after(removeTemporaryDirectories);
