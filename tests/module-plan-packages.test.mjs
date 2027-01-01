import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createModulePlanner} from '../src/module-plan.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {importLocation} from '../src/import-validation.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-module-packages-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('node_modules/fake-esm/package.json','{"name":"fake-esm","version":"1.0.0","type":"module","exports":"./index.js"}');
  write('node_modules/fake-esm/index.js','export const value=1;');
  write('node_modules/fake-esm/index.d.ts','export declare const value: number;');
  write('node_modules/@scope/pkg/package.json','{"name":"@scope/pkg","version":"1.0.0","type":"module","exports":{"./sub":"./sub.js"}}');
  write('node_modules/@scope/pkg/sub.js','export const sub=2;');
  const app=write('App.eln','import {value} from "fake-esm";\ncomponent App() {\n  state n: number = value;\n  ui { p "ok" }\n}\n');
  const lib=write('lib.ts','// a local module\nimport {sub} from "@scope/pkg/sub";\nexport const read = (): number => sub;\n');
  return {root,app,lib,write};
}

test('bare specifiers are recorded with importer, line and span',t=>{
  const f=fixture(t),planner=createModulePlanner();
  const direct=planner.include('fake-esm',f.app,{line:1,start:21,length:10});
  assert.deepEqual(direct.errors,[]);assert.match(direct.path,/^elnor-package:[a-f0-9]{16}$/);
  const local=planner.include('./lib.ts',f.app,{line:1,start:0,length:1});
  assert.deepEqual(local.errors,[]);
  const records=planner.packages();
  assert.deepEqual(records.map(record=>record.specifier).sort(),['@scope/pkg/sub','fake-esm']);
  const fromEln=records.find(record=>record.specifier==='fake-esm');
  assert.equal(fromEln.id,direct.path.slice('elnor-package:'.length));
  assert.equal(path.resolve(fromEln.importer),path.resolve(f.app));assert.equal(path.resolve(fromEln.resolveDir),path.resolve(f.root));
  assert.deepEqual([fromEln.line,fromEln.start,fromEln.length],[1,21,10]);
  const fromModule=records.find(record=>record.specifier==='@scope/pkg/sub');
  assert.equal(path.resolve(fromModule.importer),path.resolve(f.lib));assert.equal(fromModule.line,2);
  const code=[...planner.files().values()].join('\n');
  assert.ok(code.includes(JSON.stringify('elnor-package:'+fromModule.id)),code);
  assert.equal(planner.include('fake-esm',f.app).path,direct.path,'One id per importer directory and specifier');
});

test('node: and built-in names are refused with ELN-PACKAGE-NODE',t=>{
  const f=fixture(t),planner=createModulePlanner();
  for(const specifier of ['node:fs','fs','path/posix','fs/promises']){
    const {errors}=planner.include(specifier,f.app);
    assert.deepEqual(errors.map(error=>error.code),['ELN-PACKAGE-NODE'],specifier);
    assert.ok(errors[0].message.includes(specifier));
  }
  assert.deepEqual(planner.packages(),[]);
});

test('a require helper never hides or invents a source import of module', t => {
  const f = fixture(t);
  for (const explicit of [false, true]) {
    f.write('lib.ts', [
      'import pkg = require("fake-esm");',
      explicit ? 'import "module";' : '',
      'export const value = pkg.value;'
    ].join('\n'));
    const {errors} = createModulePlanner().include('./lib.ts', f.app);
    assert.deepEqual(errors.map(e => [e.code, e.line]), [
      ['ELN-MODULE-CJS', 1],
      ...(explicit ? [['ELN-PACKAGE-NODE', 2]] : [])
    ]);
  }
});

test('an unresolvable package is refused with ELN-PACKAGE-RESOLVE in the check',t=>{
  const f=fixture(t);
  const entry=f.write('Missing.eln','import {x} from "missing-pkg";\ncomponent Missing() {\n  state n: number = x;\n  ui { p "ok" }\n}\n');
  const diagnostics=checkSurfaceProject(entry,{outputDir:path.join(f.root,'.check')}).diagnostics;
  const diagnostic=diagnostics.find(d=>d.code==='ELN-PACKAGE-RESOLVE');
  assert.ok(diagnostic,JSON.stringify(diagnostics));assert.equal(diagnostic.line,1);assert.match(diagnostic.message,/missing-pkg/);
});

// URL imports are CDN modules since piece 2b (module-plan-assets.test.mjs).
test('unsupported specifier forms keep ELN-MODULE-PATH',t=>{
  const f=fixture(t),planner=createModulePlanner();
  for(const specifier of ['C:/x.mjs','/abs.mjs','Upper-Case'])
    assert.deepEqual(planner.include(specifier,f.app).errors.map(error=>error.code),['ELN-MODULE-PATH'],specifier);
  // A bare specifier is told as a package's, never as a local path: its
  // name is not one npm accepts.
  for(const specifier of ['Upper-Case','My-Kit/forms','@scope','@/alias'])
    assert.deepEqual(planner.include(specifier,f.app).errors.map(error=>error.message.replace(/ \(.*\)$/,'')),[`Only packages with a valid npm name, in lower case, are packaged: '${specifier}'`],specifier);
  assert.match(planner.include('/abs.mjs',f.app).errors[0].message,/^Only relative local ESM module paths are packaged: '\/abs\.mjs'/);
});

// Each index of a star chain is emitted, and settles the runtime names of the
// part of the chain below it: depth*(depth+1)/2 entries in all. A name set that
// grows sends only the entries that read it back to be computed.
test('settling a star chain recomputes only the dependants of an entry that grew',t=>{
  const f=fixture(t),depth=20;
  for(let k=0;k<depth;k++){
    const names=[2*k,2*k+1].map(i=>'C'+i);
    for(const name of names)f.write(`ui/${name}.eln`,`component ${name}() {\n  ui {\n    div {\n    }\n  }\n}\n`);
    f.write(`ui/l${k}.ts`,names.map(name=>`export {default as ${name}} from "./${name}.eln";`).join('\n')+`\nexport const v${k} = ${k};\n`+(k+1<depth?`export * from "./l${k+1}.ts";\n`:''));
  }
  const planner=createModulePlanner(undefined,{root:f.root});
  assert.deepEqual(planner.include('./ui/l0.ts',f.app).errors,[]);
  const entries=depth*(depth+1)/2,{settleVisits}=planner.stats();
  assert.ok(settleVisits<=3*entries,`${settleVisits} visits for ${entries} entries`);
});

test('the location of a Surface package import reaches the record',t=>{
  const f=fixture(t),planner=createModulePlanner();
  const source=fs.readFileSync(f.app,'utf8'),ir={source},imp={pathSpan:{start:source.indexOf('fake-esm'),length:8}};
  planner.include('fake-esm',f.app,importLocation(ir,imp));
  const [record]=planner.packages();
  assert.deepEqual([record.line,record.start,record.length],[1,source.indexOf('fake-esm'),8]);
});
