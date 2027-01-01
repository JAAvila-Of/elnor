import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {pathToFileURL} from 'node:url';
import {setupDOM, FakeNode} from './fake-dom.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {createTypeScriptOptions,describeTypeScriptConfiguration} from '../src/typescript-configuration.mjs';

// A project with two packages: one that exports only for import, and one whose
// browser condition has different types than its default.
function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-package-resolution-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('node_modules/import-only/package.json',JSON.stringify({name:'import-only',version:'1.0.0',type:'module',
    exports:{'.':{import:{types:'./index.d.ts',default:'./index.js'}}}}));
  write('node_modules/import-only/index.js','export const twice=n=>n*2;');
  write('node_modules/import-only/index.d.ts','export declare function twice(n: number): number;');
  write('node_modules/split/package.json',JSON.stringify({name:'split',version:'1.0.0',type:'module',
    exports:{'.':{browser:{types:'./browser.d.ts',default:'./browser.js'},default:{types:'./node.d.ts',default:'./node.js'}}}}));
  write('node_modules/split/browser.js','export const fromBrowser=()=>"browser";');
  write('node_modules/split/browser.d.ts','export declare function fromBrowser(): string;');
  write('node_modules/split/node.js','export const fromNode=()=>"node";');
  write('node_modules/split/node.d.ts','export declare function fromNode(): string;');
  return {root,write,check:entry=>checkSurfaceProject(entry,{outputDir:path.join(root,'.check')}).diagnostics};
}
const codes=diagnostics=>diagnostics.map(d=>d.code).filter(code=>code.startsWith('TS'));

test('an installed buffer package works in the browser without enabling node:buffer', async t => {
  const f = fixture(t);
  const source = name => 'import {Buffer} from "' + name + '";\ncomponent App() {\n  state value: string = Buffer.from("ok");\n  ui { p value }\n}\n';
  const entry = f.write('App.eln', source('buffer'));
  const service = createSurfaceLanguageService({root: f.root});
  t.after(() => service.dispose());
  service.open(entry, source('buffer'));
  const refused = diagnostics => assert.ok(diagnostics.some(d => d.code === 'ELN-PACKAGE-NODE'), JSON.stringify(diagnostics));
  refused(f.check(entry));
  refused(service.diagnostics(entry));
  f.write('node_modules/buffer/package.json', JSON.stringify({
    name: 'buffer', type: 'module', exports: {'.': {browser: './browser.js', default: './other.js'}}
  }));
  f.write('node_modules/buffer/browser.d.ts', 'export declare const Buffer: {from(value: string): string};');
  f.write('node_modules/buffer/browser.js', 'export const Buffer = {from: value => "browser-" + value};');
  f.write('node_modules/buffer/other.js', 'throw Error("wrong entry");');
  assert.deepEqual(f.check(entry), []);
  service.invalidateDisk(path.join(f.root, 'node_modules/buffer/package.json'));
  assert.deepEqual(service.diagnostics(entry), []);
  const built = buildSurfaceProject(entry, {outputDir: path.join(f.root, 'out'), checkOutputDir: path.join(f.root, '.check')});
  const {mount} = await import(pathToFileURL(path.join(built.output, built.entryOutput)).href);
  setupDOM();
  const target = new FakeNode('root');
  const dispose = mount(target, {});
  assert.match(target.textContent, /browser-ok/);
  dispose();
  f.write('App.eln', source('node:buffer'));
  refused(f.check(entry));
  service.open(entry, source('node:buffer'));
  refused(service.diagnostics(entry));
});

test('an import-only package resolves for the checker',t=>{
  const f=fixture(t);
  const entry=f.write('App.eln','import {twice} from "import-only";\ncomponent App() {\n  state value: number = twice("x");\n  ui { p "ok" }\n}\n');
  assert.deepEqual(codes(f.check(entry)),['TS2345']);
});

test('the browser condition is chosen for types',t=>{
  const f=fixture(t);
  const entry=f.write('App.eln','import {fromBrowser} from "split";\ncomponent App() {\n  state value: string = fromBrowser();\n  ui { p value }\n}\n');
  assert.deepEqual(codes(f.check(entry)),[]);
});

test('a local module resolves packages in ESM mode too',t=>{
  const f=fixture(t);
  f.write('lib/math.ts','import {twice} from "import-only";\nexport const four = (): number => twice(2);\n');
  const entry=f.write('App.eln','import {four} from "./lib/math.ts";\ncomponent App() {\n  state value: number = four();\n  ui { p "ok" }\n}\n');
  assert.deepEqual(codes(f.check(entry)),[]);
});

test('the language service resolves the same files',t=>{
  const f=fixture(t);
  const source='import {twice} from "import-only";\nimport {fromBrowser} from "split";\ncomponent App() {\n  state value: number = twice(2);\n  state label: string = fromBrowser();\n  ui { p label }\n}\n';
  const entry=f.write('App.eln',source);
  const service=createSurfaceLanguageService({root:f.root});t.after(()=>service.dispose());
  service.open(entry,source);
  assert.deepEqual(service.diagnostics(entry).filter(d=>String(d.code).startsWith('TS')).map(d=>d.code),[]);
});

test('the profile is named elnor-browser-v2 with the elnor and browser conditions',()=>{
  assert.equal(describeTypeScriptConfiguration().profile,'elnor-browser-v2');
  assert.deepEqual(createTypeScriptOptions().customConditions,['elnor','browser']);
});

test('the language service loads declaration files listed in types',t=>{
  const f=fixture(t);
  const declarations=f.write('types/globals.d.ts','declare namespace fakemaps { function center(): number; }');
  const source='component App() {\n  state where: number = fakemaps.center();\n  ui { p "ok" }\n}\n';
  const entry=f.write('App.eln',source);
  const codesFor=types=>{
    const service=createSurfaceLanguageService({root:f.root,types});t.after(()=>service.dispose());
    service.open(entry,source);
    return service.diagnostics(entry).map(d=>d.code).filter(code=>String(code).startsWith('TS'));
  };
  assert.deepEqual(codesFor([]),['TS2304']);
  assert.deepEqual(codesFor([declarations]),[]);
});

test('a node condition listed before browser does not choose the types',t=>{
  const f=fixture(t);
  f.write('node_modules/node-first/package.json',JSON.stringify({name:'node-first',version:'1.0.0',type:'module',
    exports:{'.':{node:{types:'./node.d.ts',default:'./node.js'},browser:{types:'./browser.d.ts',default:'./browser.js'}}}}));
  f.write('node_modules/node-first/node.d.ts','export declare function fromNode(): string;');
  f.write('node_modules/node-first/browser.d.ts','export declare function fromBrowser(): string;');
  // The runtime targets the build bundles: without them the import is one
  // the build cannot resolve (ELN-PACKAGE-RESOLVE).
  f.write('node_modules/node-first/node.js','export const fromNode=()=>"node";');
  f.write('node_modules/node-first/browser.js','export const fromBrowser=()=>"browser";');
  const entry=f.write('App.eln','import {fromNode} from "node-first";\ncomponent App() {\n  state value: string = fromNode();\n  ui { p value }\n}\n');
  assert.deepEqual(codes(f.check(entry)),['TS2305']);
});
