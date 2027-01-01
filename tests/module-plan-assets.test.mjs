import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createModulePlanner} from '../src/module-plan.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-module-assets-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('app.css','p { color: red; }');
  write('logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>');
  write('node_modules/css-only-pkg/package.json','{"name":"css-only-pkg","version":"1.0.0","main":"index.css"}');
  write('node_modules/css-only-pkg/index.css','body { margin: 0; }');
  const app=write('App.eln','component App() {\n  ui { p "ok" }\n}\n');
  const at={line:1,start:0,length:1};
  return {root,app,write,at};
}

test('a local stylesheet import is recorded without bindings',t=>{
  const f=fixture(t),planner=createModulePlanner();
  const result=planner.include('./app.css',f.app,f.at,'none');
  assert.deepEqual(result.errors,[]);
  const [record]=planner.packages();
  assert.equal(record.local,true);assert.equal(record.binding,'none');
  assert.equal(path.resolve(record.specifier),path.join(f.root,'app.css'));
});

test('a stylesheet with bindings is refused',t=>{
  const f=fixture(t),planner=createModulePlanner();
  const [error]=planner.include('./app.css',f.app,{line:3,start:0,length:9},'default').errors;
  assert.equal(error.code,'ELN-ASSET-IMPORT');assert.equal(error.line,3);
});

test('preprocessor and wasm files are refused',t=>{
  const f=fixture(t),planner=createModulePlanner();
  f.write('x.scss','a{}');f.write('m.wasm','');
  for(const specifier of ['./x.scss','./m.wasm','sass-pkg/theme.scss'])
    assert.equal(planner.include(specifier,f.app,f.at,'none').errors[0]?.code,'ELN-ASSET-IMPORT',specifier);
});

test('a missing local asset is reported',t=>{
  const f=fixture(t),planner=createModulePlanner();
  assert.equal(planner.include('./nope.svg',f.app,f.at,'default').errors[0]?.code,'ELN-ASSET-RESOLVE');
});

test('an asset accepts only a default import',t=>{
  const f=fixture(t),planner=createModulePlanner();
  assert.deepEqual(planner.include('./logo.svg',f.app,f.at,'default').errors,[]);
  assert.equal(planner.include('./logo.svg',f.app,f.at,'named').errors[0]?.code,'ELN-ASSET-IMPORT');
  assert.equal(planner.include('./logo.svg',f.app,f.at,'namespace').errors[0]?.code,'ELN-ASSET-IMPORT');
});

test('a package side-effect import skips TypeScript resolution',t=>{
  const f=fixture(t),planner=createModulePlanner();
  assert.deepEqual(planner.include('css-only-pkg',f.app,f.at,'none').errors,[]);
  const [record]=planner.packages();
  assert.equal(record.specifier,'css-only-pkg');assert.equal(record.binding,'none');assert.equal(record.local,undefined);
});

test('URL imports are listed as remotes and kept verbatim',t=>{
  const f=fixture(t),planner=createModulePlanner();
  const url='https://cdn.example.com/x@1/+esm';
  const lib=f.write('lib.ts',`// remote\nimport x from ${JSON.stringify(url)};\nexport const y = x;\n`);
  assert.deepEqual(planner.include('./lib.ts',f.app,f.at).errors,[]);
  const [remote]=planner.remotes();
  assert.equal(remote.url,url);assert.equal(remote.type,'script');assert.equal(remote.binding,'default');
  assert.equal(path.resolve(remote.importer),lib);assert.equal(remote.line,2);
  assert.ok([...planner.files().values()].join('\n').includes(JSON.stringify(url)));
  const style=planner.include('https://cdn.example.com/a@1/a.css',f.app,f.at,'none');
  assert.equal(style.path,'https://cdn.example.com/a@1/a.css');
  assert.equal(planner.remotes().find(item=>item.url.endsWith('a.css')).type,'style');
});

test('http URL imports are accepted only on loopback',t=>{
  const f=fixture(t),planner=createModulePlanner();
  assert.deepEqual(planner.include('http://127.0.0.1:8080/x.js',f.app,f.at,'default').errors,[]);
  assert.equal(planner.include('http://cdn.example.com/x.js',f.app,f.at,'default').errors[0]?.code,'ELN-CDN-ORIGIN');
});

test('asset default imports type-check as string',t=>{
  const f=fixture(t);
  const entry=f.write('Logo.eln','import logo from "./logo.svg";\ncomponent Logo() {\n  state n: number = logo;\n  ui { p "ok" }\n}\n');
  const checked=checkSurfaceProject(entry,{outputDir:path.join(f.root,'check')});
  assert.deepEqual(checked.diagnostics.map(d=>d.code),['TS2322']);
});

test('an undeclared URL import reports the TypeScript error',t=>{
  const f=fixture(t);
  const entry=f.write('Cdn.eln','import x from "https://cdn.example.com/x@1/+esm";\ncomponent Cdn() {\n  state n: number = x;\n  ui { p "ok" }\n}\n');
  const checked=checkSurfaceProject(entry,{outputDir:path.join(f.root,'check')});
  assert.deepEqual(checked.diagnostics.map(d=>d.code),['TS2307']);
});
