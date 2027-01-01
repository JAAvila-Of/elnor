import {skipForEnvironment} from './runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {removeLink,heedsCase} from './file-system-fixture.mjs';
import {checkSurfaceProject,readSurfaceGraph} from '../src/project-check.mjs';
import {sourcePath,pathCase,sameRealPaths,queryLookup} from '../src/source-identity.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';

const script=fileURLToPath(new URL('../scripts/check-project.mjs',import.meta.url));
function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-check-')),workspace=path.join(root,'my project');fs.mkdirSync(workspace);
  const links=[];
  t.after(()=>{
    for(const link of links)fs.unlinkSync(link);
    assert.ok(path.resolve(root).startsWith(path.resolve(fs.realpathSync.native(os.tmpdir()))+path.sep)&&path.basename(root).startsWith('elnor-project-check-'));
    fs.rmSync(root,{recursive:true,force:true});
  });
  const write=(name,source)=>{const file=path.join(workspace,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,source);return file;};
  write('Badge.eln','component Badge(label: string) { ui { span label } }');
  const entry=write('App.eln','import Badge from "./Badge.eln";\ncomponent App() {\n  ui {\n    Badge label="Ready"\n  }\n}\n');
  return {root,workspace,entry,write,outputDir:path.join(root,'cache'),
    link(name,target){const file=path.join(workspace,name);fs.symlinkSync(path.join(workspace,target),file,'file');links.push(file);}};
}
test('project CLI checks a local entry outside the example layout without changing its sources',t=>{
  const f=fixture(t),before=fs.readFileSync(f.entry,'utf8');f.write('Unused.eln','not a component; it is outside this entry graph');
  const result=spawnSync(process.execPath,[script,f.entry],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/OK: 2 Surface component/);
  assert.match(result.stdout,/elnor-browser-v2/);assert.match(result.stdout,/tsconfig.json is not loaded/);
  assert.equal(fs.readFileSync(f.entry,'utf8'),before);assert.deepEqual(fs.readdirSync(f.workspace).sort(),['App.eln','Badge.eln','Unused.eln']);
});

test('project CLI reports the original file and source line for a component type error',t=>{
  const f=fixture(t);f.write('App.eln',fs.readFileSync(f.entry,'utf8').replace('label="Ready"','label=42'));
  const failed=spawnSync(process.execPath,[script,f.entry],{encoding:'utf8'});
  assert.equal(failed.status,1);assert.match(failed.stderr,/TS2322/);assert.ok(failed.stderr.includes('App.eln:4:'));
  assert.match(failed.stderr,/4 \|\s+Badge label=42/);assert.doesNotMatch(failed.stdout,/OK:/);
  assert.match(failed.stderr,/No executable build was produced/);
});

test('project loader retains parse snapshots and reports missing dependencies without a generated-code stack',t=>{
  const f=fixture(t);f.write('Badge.eln','component Badge(label: string) { ui { span label }');
  const parsed=checkSurfaceProject(f.entry,{outputDir:f.outputDir});assert.ok(parsed.diagnostics.some(d=>d.code==='ELN-PARSE-003'&&d.file.endsWith('Badge.eln')));
  assert.ok(parsed.sources.get(path.join(f.workspace,'Badge.eln')).includes('span label'));
  fs.unlinkSync(path.join(f.workspace,'Badge.eln'));const missing=checkSurfaceProject(f.entry,{outputDir:f.outputDir});
  // Reported at the import that names it, as behind an index.
  const imported=missing.diagnostics.find(d=>d.code==='ELN-IMPORT');
  assert.deepEqual([imported?.file,imported?.line,imported?.message],[f.entry,1,'missing component import ./Badge.eln']);
  assert.equal(fs.readFileSync(f.entry,'utf8').slice(imported.start,imported.start+imported.length),'./Badge.eln');
  assert.equal(fs.existsSync(f.outputDir),false,'parse/load failures need no generated projection');
});

test('project discovery terminates cyclic imports without scanning unrelated files',t=>{
  const f=fixture(t),a=f.write('A.eln','import B from "./B.eln"; component A() { ui { span "A" } }');
  f.write('B.eln','import A from "./A.eln"; component B() { ui { span "B" } }');
  const result=readSurfaceGraph(a);assert.deepEqual(result.diagnostics,[]);assert.equal(result.graph.size,2);assert.equal(result.sources.size,2);
  assert.ok(!result.graph.has(f.entry));
});

test('project discovery deduplicates physical file aliases while preserving import type checks',t=>{
  const f=fixture(t);f.link('BadgeAlias.eln','Badge.eln');
  f.write('App.eln','import Badge from "./Badge.eln"; import Other from "./BadgeAlias.eln"; component App() { ui { Badge label="One"\n Other label="Two" } }');
  const result=checkSurfaceProject(f.entry,{outputDir:f.outputDir});assert.deepEqual(result.diagnostics,[]);assert.equal(result.graph.size,2);
});

test('project checks resolve and refresh ordinary TS contracts from their original directory',t=>{
  const f=fixture(t),module=f.write('types data/Model.mts','export interface Model { label: string; }');
  f.write('App.eln','import type {Model} from "./types data/Model.mjs"; import Badge from "./Badge.eln";\ncomponent App(model: Model) { ui { Badge label=model.label } }');
  assert.deepEqual(checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics,[]);
  fs.writeFileSync(module,'export interface Model { label: number; }');
  const result=checkSurfaceProject(f.entry,{outputDir:f.outputDir});assert.ok(result.diagnostics.some(d=>d.code==='TS2322'&&d.file.endsWith('App.eln')));
});

test('project checking uses the fixed profile without executing imports or initializers',t=>{
  const f=fixture(t);f.write('side.mts','(globalThis as any).__elnorProjectExecuted = true; export function read() { return 0; }');
  f.write('App.eln','import {read} from "./side.mjs"; component App() { state count = read(); ui { span count } }');
  assert.equal(globalThis.__elnorProjectExecuted,undefined);
  assert.deepEqual(checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics,[]);
  assert.equal(globalThis.__elnorProjectExecuted,undefined);
  f.write('tsconfig.json','{"compilerOptions":{"strict":false}}');
  f.write('App.eln','component App() { state label: string = null; ui { span label } }');
  const result=checkSurfaceProject(f.entry,{outputDir:f.outputDir});assert.equal(result.configuration.profile,'elnor-browser-v2');
  assert.ok(result.diagnostics.some(d=>d.code==='TS2322'));
});

test('project CLI refuses invalid arguments and reports an absent entry as failure',t=>{
  const f=fixture(t);
  for(const args of [[],[f.entry,'--build'],[path.join(f.workspace,'App.ts')]]){
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(result.status,1);assert.match(result.stderr,/Usage:/);
  }
  const missing=spawnSync(process.execPath,[script,path.join(f.workspace,'Missing.eln')],{encoding:'utf8'});
  assert.equal(missing.status,1);assert.match(missing.stderr,/ENOENT/);assert.doesNotMatch(missing.stderr,/at main|at readSurfaceGraph/);
  assert.throws(()=>checkSurfaceProject(f.entry),/explicit generated check directory/);
});

test('check reports elnor.json problems as diagnostics and skips typechecking',t=>{
  const f=fixture(t);f.write('package.json','{"private":true}');
  f.write('elnor.json',JSON.stringify({version:1,origins:{image:['http://example.com']}}));
  f.write('App.eln','component App() { state label: string = null; ui { span label } }');
  const result=checkSurfaceProject(f.entry,{outputDir:f.outputDir});
  assert.deepEqual(result.diagnostics.map(d=>d.code),['ELN-PROJECT-CONFIG']);
  assert.match(result.diagnostics[0].message,/origins\.image\[0\]/);
});

test('check returns the normalized origins of the project',t=>{
  const f=fixture(t);f.write('package.json','{"private":true}');
  f.write('elnor.json',JSON.stringify({version:1,origins:{font:['https://FONTS.gstatic.com/']}}));
  const result=checkSurfaceProject(f.entry,{outputDir:f.outputDir});
  assert.deepEqual(result.diagnostics,[]);
  assert.deepEqual(result.project.origins,{font:['https://fonts.gstatic.com']});
  assert.equal(path.basename(result.project.file),'elnor.json');
});

test('declarations listed in types reach the checker',t=>{
  const f=fixture(t);f.write('package.json','{"private":true,"type":"module"}');
  f.write('node_modules/@types/fake.maps/package.json','{"name":"@types/fake.maps","version":"1.0.0","types":"index.d.ts"}');
  f.write('node_modules/@types/fake.maps/index.d.ts','declare namespace fakemaps { function center(): number; }');
  f.write('node_modules/untyped/package.json','{"name":"untyped","version":"1.0.0","type":"module","exports":"./index.js"}');
  f.write('node_modules/untyped/index.js','export const twice=n=>n*2;');
  f.write('types/packages.d.ts','declare module "untyped" { export function twice(n: number): number; }');
  f.write('lib/maps.ts','import {twice} from "untyped";\nexport function centerOf(): number { return twice(fakemaps.center()); }\n');
  f.write('App.eln','import {centerOf} from "./lib/maps.ts";\ncomponent App() {\n  state where: number = centerOf();\n  ui { p "ok" }\n}\n');
  const codes=()=>checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics.map(d=>d.code).filter(code=>code.startsWith('TS')).sort();
  assert.deepEqual(codes(),['TS2304','TS7016']);
  f.write('elnor.json',JSON.stringify({version:1,types:['@types/fake.maps','./types/packages.d.ts']}));
  assert.deepEqual(codes(),[]);
});

test('a package without types reports TS7016 with the elnor.json hint',t=>{
  const f=fixture(t);f.write('package.json','{"private":true,"type":"module"}');
  f.write('node_modules/untyped/package.json','{"name":"untyped","version":"1.0.0","type":"module","exports":"./index.js"}');
  f.write('node_modules/untyped/index.js','export const twice=n=>n*2;');
  f.write('App.eln','import {twice} from "untyped";\ncomponent App() {\n  state value: number = twice(2);\n  ui { p "ok" }\n}\n');
  const diagnostic=checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics.find(d=>d.code==='TS7016');
  assert.ok(diagnostic);assert.match(diagnostic.message,/@types package or declare the module in a \.d\.ts file listed in elnor\.json "types"/);
});

// A Surface file that is missing is reported where it is named; so is a
// directory in its place, which is no file, as TypeScript and discovery take
// it. (One that exists and cannot be read is reported there too, with the
// read error: tests/parity.test.mjs.)
test('a missing imported source is reported where it is named and a parse error at its own line',t=>{
  const f=fixture(t);
  f.write('App.eln','\nimport Gone from "./Gone.eln";\ncomponent App() {\n  ui {\n    Gone\n  }\n}\n');
  const missing=checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics;
  assert.deepEqual(missing.map(d=>[d.code,path.basename(d.file),d.line,d.message]),[['ELN-IMPORT','App.eln',2,'missing component import ./Gone.eln']]);
  // A directory in place of the file.
  fs.mkdirSync(path.join(f.workspace,'Gone.eln'));
  assert.deepEqual(checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics,missing);
  f.write('App.eln','import Badge from "./Badge.eln";\ncomponent App() {\n  ui {\n    Badge label="Ready"\n  }\n}\n');
  f.write('Badge.eln','component Badge(label: string) {\n  ui {\n    span label\n    ???\n  }\n}\n');
  const parse=checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics.find(d=>d.file.endsWith('Badge.eln'));
  assert.equal(parse?.code,'ELN-UI-UNSUPPORTED');assert.equal(parse.line,4,'A parse error keeps its own line');
});

// Paths past Windows' classic 260-character limit: the Surface files, the
// modules and the projections' names beside them. check:project and the
// language service still read them, and agree: a prop of the wrong type
// through a module, and a path without its extension two levels up.
test('check:project and the language service agree on paths longer than 260 characters',async t=>{
  const {createSurfaceLanguageService}=await import('../src/language-service.mjs');
  const {projectionName}=await import('../src/source-identity.mjs');
  const base=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-long-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  // Four long directories, and more while the entry's path would not pass
  // 260 characters: the temporary directory is shorter on some systems
  // (/tmp) than on others.
  const segment='a-rather-long-directory-name-for-the-check-0123456789';
  let root=path.join(base,segment,segment,segment,segment);
  while(path.join(root,'pages/deep/Page.eln').length<=260)root=path.join(root,segment);
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"type":"module"}\n');
  write('lib/helper.ts','export const k = 1;\n');
  write('pages/deep/Button.eln','component Button(label: string) {\n  ui {\n    span label\n  }\n}\n');
  for(const [specifier,expression,codes] of [['../../lib/helper.ts','k',['TS2322']],['../../lib/helper','String(k)',['ELN-MODULE-PATH','TS2835']]]){
    const text=`import Button from "./Button.eln";\nimport {k} from "${specifier}";\ncomponent Page() {\n  ui {\n    Button label=(${expression})\n  }\n}\n`;
    const entry=write('pages/deep/Page.eln',text),outputDir=path.join(root,'.elnor','check');
    assert.ok(entry.length>260,`${entry.length}`);
    for(const ir of readSurfaceGraph(entry).graph.values())assert.ok(projectionName(ir.filename).length>260);
    const checked=checkSurfaceProject(entry,{outputDir}).diagnostics.map(d=>[d.code,d.line,d.message]).sort();
    const service=createSurfaceLanguageService({root});
    let editor;
    try{service.open(entry,text);editor=service.diagnostics(entry).map(d=>[d.code,d.line,d.message]).sort();}
    finally{service.dispose();}
    assert.deepEqual(checked.map(([code])=>code),codes,specifier);
    assert.deepEqual(editor,checked,specifier);
  }
});

// A Surface header that names X.eln.mjs names a file on disk, as the build
// imports it: a real X.eln.mts or X.eln.mjs beside it, with or without a
// Surface file X.eln, imported or not. Only an X.eln path names the Surface
// file. check:project and the language service read the same file.
test('a Surface header that names X.eln.mjs names the file on disk',async t=>{
  const {createSurfaceLanguageService}=await import('../src/language-service.mjs');
  const data='component Data() {\n  ui {\n    span "d"\n  }\n}\n';
  const page=(header,use='')=>`${header}component App() {\n  ui {\n${use}    span (String(k))\n  }\n}\n`;
  for(const [name,files,text] of [
    ['a real data.eln.mts',{'data.eln.mts':'export const k: number = 1;\n'},page('import {k} from "./data.eln.mjs";\n')],
    ['a real data.eln.mts beside a data.eln',{'data.eln.mts':'export const k: number = 1;\n','data.eln':data},page('import {k} from "./data.eln.mjs";\n')],
    ['a real data.eln.mjs',{'data.eln.mjs':'export const k = 1;\n'},page('import {k} from "./data.eln.mjs";\n')],
    ['a real Data.eln.mts beside the Data.eln the header imports',{'Data.eln.mts':'export const k: number = 1;\n','Data.eln':data},
      page('import Data from "./Data.eln";\nimport {k} from "./Data.eln.mjs";\n','    Data\n')]]){
    const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-header-mjs-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
    for(const [file,source] of Object.entries(files))fs.writeFileSync(path.join(root,file),source);
    const entry=path.join(root,'App.eln');fs.writeFileSync(entry,text);
    const checked=checkSurfaceProject(entry,{outputDir:path.join(root,'.elnor','check')}).diagnostics.map(d=>[d.code,d.line,d.message]).sort();
    const service=createSurfaceLanguageService({root});
    let editor;
    try{service.open(entry,text);editor=service.diagnostics(entry).map(d=>[d.code,d.line,d.message]).sort();}
    finally{service.dispose();}
    assert.deepEqual(checked,[],name);
    assert.deepEqual(editor,checked,name);
  }
});

// A path that names a file by another case than the disk's (./Lib/data.mjs
// for lib/Data.mts, ./badge.eln for Badge.eln): the build fails where the
// file system heeds case, so the check says so where the path is written,
// with the path as the disk would have it, and the editor says the same. A
// Surface file named so is taken as missing there, as such a file system
// takes it; a module is still resolved, by the name the disk spells. Where
// the file system heeds case, such a path names another file, which is
// missing, and every tool says so as of any missing file, never of a case.
// Whether it heeds case is asked of the disk the projects are made on
// (heedsCase), not of the platform.
const caseInsensitive=()=>!heedsCase();
// What check:project and the editor say of a header path that names a module
// no file holds (where the file system heeds case): TypeScript cannot find
// it, and packaging cannot resolve it, where the path is written.
function assertMissingModule(checked,editor,specifier,name){
  assert.deepEqual(checked.map(([code,line])=>[code,line]),[['ELN-MODULE-RESOLVE',1],['TS2307',1]],name);
  assert.ok(checked[0][4].startsWith(`Cannot resolve executable local module '${specifier}' `),checked[0][4]);
  // check:project gives TypeScript's errors by line only.
  const byLine=list=>list.map(([code,line,start,length,message])=>code.startsWith('TS')?[code,line,message]:[code,line,start,length,message]);
  assert.deepEqual(byLine(editor),byLine(checked),name);
}
async function checkAndEdit(root,entry){
  const {createSurfaceLanguageService}=await import('../src/language-service.mjs');
  const checked=checkSurfaceProject(entry,{outputDir:path.join(root,'.elnor','check')}).diagnostics.map(d=>[d.code,d.line,d.start,d.length,d.message]).sort();
  const service=createSurfaceLanguageService({root});
  try{
    const text=fs.readFileSync(entry,'utf8');service.open(entry,text);
    const editor=[...service.diagnostics(entry),...service.javascriptDiagnostics()].map(d=>[d.code,d.line,d.start,d.length,d.message]).sort();
    return {checked,editor};
  }finally{service.dispose();}
}
test('a Surface header that names a module in another case reports it where it is written',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-header-case-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
  fs.mkdirSync(path.join(root,'lib'));fs.writeFileSync(path.join(root,'lib','Data.mts'),'export const k: number = 1;\n');
  const entry=path.join(root,'App.eln');
  fs.writeFileSync(entry,'import {k} from "./Lib/data.mjs";\ncomponent App() {\n  ui {\n    span (String(k))\n  }\n}\n');
  const {checked,editor}=await checkAndEdit(root,entry);
  if(!caseInsensitive()){assertMissingModule(checked,editor,'./Lib/data.mjs');return;}
  assert.deepEqual(checked,[['ELN-MODULE-RESOLVE',1,17,14,"Local module path './Lib/data.mjs' differs in case from the file on disk: './lib/Data.mjs'"]]);
  assert.deepEqual(editor,checked);
});
test('a path that names a Surface file in another case is reported where it is written',async t=>{
  for(const [name,files,site] of [
    ['a header',{'App.eln':'import Badge from "./ui/badge.eln";\ncomponent App() {\n  ui {\n    Badge label="x"\n  }\n}\n'},['App.eln',1,19,14,'./ui/badge.eln','./ui/Badge.eln']],
    ['a module',{'ui/index.ts':'export {default as Badge} from "./badge.eln";\n',
      'App.eln':'import {Badge} from "./ui/index.ts";\ncomponent App() {\n  ui {\n    Badge label="x"\n  }\n}\n'},['ui/index.ts',1,32,11,'./badge.eln','./Badge.eln']],
    ['a directory',{'App.eln':'import Badge from "./UI/Badge.eln";\ncomponent App() {\n  ui {\n    Badge label="x"\n  }\n}\n'},['App.eln',1,19,14,'./UI/Badge.eln','./ui/Badge.eln']]]){
    const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-surface-case-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
    fs.mkdirSync(path.join(root,'ui'));fs.writeFileSync(path.join(root,'ui','Badge.eln'),'component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n');
    for(const [file,text] of Object.entries(files))fs.writeFileSync(path.join(root,file),text);
    const entry=path.join(root,'App.eln'),[,line,start,length,specifier,stored]=site;
    const {checked,editor}=await checkAndEdit(root,entry);
    const message=caseInsensitive()?`Component import '${specifier}' differs in case from the file on disk: '${stored}'`:`missing component import ${specifier}`;
    assert.deepEqual(checked,[['ELN-IMPORT',line,start,length,message]],name);
    assert.deepEqual(editor,checked,name);
  }
});
// A project given by a path in another case than the disk's (a terminal at
// c:\users\...): only what a path in the project writes is compared with the
// disk, never the directories the project was given by.
test('a project given by a path in another case reports no path in another case',async t=>{
  if(!caseInsensitive()){skipForEnvironment(t,import.meta.url,'the file system heeds case: a path in another case names no project');return;}
  const base=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-given-case-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const real=path.join(base,'Proj');fs.mkdirSync(path.join(real,'kit'),{recursive:true});
  for(const [file,text] of Object.entries({'package.json':'{"type":"module"}\n','kit/Badge.eln':'component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n',
    'kit/Foo.mts':'export const k: number = 1;\n','kit/Ref.ts':'export {};\ndeclare global { var refValue: number; }\n',
    'lib.ts':'/// <reference path="./kit/Ref.ts" />\nimport {k} from "./kit/Foo.mjs";\nexport const x: number = k + refValue;\n',
    'App.eln':'import Badge from "./kit/Badge.eln";\nimport {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    Badge label=(String(x))\n  }\n}\n'}))
    fs.writeFileSync(path.join(real,file),text);
  const given=path.join(base,'proj');
  const {checked,editor}=await checkAndEdit(given,path.join(given,'App.eln'));
  assert.deepEqual(checked,[]);
  assert.deepEqual(editor,[]);
});
// Each part a path writes is compared with the name its directory holds,
// through links: a link's own name is the part its directory lists.
test('a path in another case through a link is reported where it is written',async t=>{
  for(const [name,specifier,stored,code,message] of [
    ['a module in a linked directory','./kit/foo.mjs','./kit/Foo.mjs','ELN-MODULE-RESOLVE','Local module path'],
    ['a linked directory by another case','./Kit/Foo.mjs','./kit/Foo.mjs','ELN-MODULE-RESOLVE','Local module path'],
    ['a Surface file in a linked directory','./kit/badge.eln','./kit/Badge.eln','ELN-IMPORT','Component import'],
    ['a linked directory by another case, to a Surface file','./Kit/Badge.eln','./kit/Badge.eln','ELN-IMPORT','Component import']]){
    const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-link-case-'));
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
    fs.mkdirSync(path.join(root,'store'));
    fs.writeFileSync(path.join(root,'store','Foo.mts'),'export const k: number = 1;\n');
    fs.writeFileSync(path.join(root,'store','Badge.eln'),'component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n');
    try{fs.symlinkSync(path.join(root,'store'),path.join(root,'kit'),process.platform==='win32'?'junction':'dir');}
    catch{fs.rmSync(root,{recursive:true,force:true});skipForEnvironment(t,import.meta.url,'no link can be made here');return;}
    t.after(()=>{removeLink(path.join(root,'kit'));fs.rmSync(root,{recursive:true,force:true});});
    const header=specifier.endsWith('.eln')?`import Badge from "${specifier}";\n`:`import {k} from "${specifier}";\n`;
    const entry=path.join(root,'App.eln');
    fs.writeFileSync(entry,`${header}component App() {\n  ui {\n    ${specifier.endsWith('.eln')?'Badge label="x"':'span (String(k))'}\n  }\n}\n`);
    const {checked,editor}=await checkAndEdit(root,entry);
    const start=header.indexOf(specifier);
    if(!caseInsensitive()&&code==='ELN-MODULE-RESOLVE'){assertMissingModule(checked,editor,specifier,name);continue;}
    assert.deepEqual(checked,[[code,1,start,specifier.length,caseInsensitive()?`${message} '${specifier}' differs in case from the file on disk: '${stored}'`:`missing component import ${specifier}`]],name);
    assert.deepEqual(editor,checked,name);
  }
});

// A module that a triple-slash reference names by a path through a directory
// link, and that a module or a Surface header imports by that path: TypeScript
// holds the reference's file by the path it writes, with no hook, so the
// import takes that name too, and the program holds the file once. A class
// with a private member and a global it declares are then one each.
test('a module a triple-slash reference and an import name through a link is held once',async t=>{
  const kit='export class Tone { private v = 1; }\ndeclare global { var kitTone: Tone; }\n';
  for(const [name,files] of [
    ['a module references and imports it',{'lib.ts':'/// <reference path="./linked/kit.ts" />\nimport {Tone} from "./linked/kit.ts";\nexport const x: Tone = kitTone;\n',
      'App.eln':'import {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n'}],
    ['a module references it and a Surface header imports it',{'lib.ts':'/// <reference path="./linked/kit.ts" />\nexport const x: number = 1;\n',
      'App.eln':'import {Tone} from "./linked/kit.ts";\nimport {x} from "./lib.ts";\ncomponent App() {\n  state t: Tone = kitTone;\n  ui {\n    span (String(x))\n  }\n}\n'}]]){
    const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-reference-link-'));
    const link=path.join(root,'linked');
    // The link only, never what it leads to, then the project.
    t.after(()=>{removeLink(link);fs.rmSync(root,{recursive:true,force:true});});
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
    fs.mkdirSync(path.join(root,'other'));
    fs.writeFileSync(path.join(root,'other','kit.ts'),kit);
    try{fs.symlinkSync(path.join(root,'other'),link,process.platform==='win32'?'junction':'dir');}
    catch{skipForEnvironment(t,import.meta.url,'no link can be made here');return;}
    for(const [file,text] of Object.entries(files))fs.writeFileSync(path.join(root,file),text);
    const {checked,editor}=await checkAndEdit(root,path.join(root,'App.eln'));
    assert.deepEqual(checked,[],name);
    assert.deepEqual(editor,checked,name);
  }
});

// A triple-slash reference that names its file by the name an import of it
// gets anyway changes no name, so it costs no build: check:project builds its
// program as often as for a project with no reference, and the language
// service resolves App.eln's imports as often on each revision. Counted by
// the looks at lib.ts, which each build reads and each resolution of
// App.eln's import asks about: in check:project through its dependency
// hook, in the language service through TypeScript's file system, whose
// answers the editor's host asks for each.
test('a triple-slash reference that changes no name costs no build',async t=>{
  const {createSurfaceLanguageService}=await import('../src/language-service.mjs');
  const ts=(await import('typescript')).default;
  const counts={};
  for(const [name,files,link] of [['none',{'lib.ts':'export const x: number = 1;\n'}],
    ['a reference',{'g.d.ts':'declare const gg: number;\n','lib.ts':'/// <reference path="./g.d.ts" />\nexport const x: number = gg;\n'}],
    ['a reference through a link',{'other/g.d.ts':'declare const gg: number;\n','lib.ts':'/// <reference path="./linked/g.d.ts" />\nexport const x: number = gg;\n'},true]]){
    const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-reference-builds-'));
    // The link only, never what it leads to, then the project.
    t.after(()=>{if(link)removeLink(path.join(root,'linked'));fs.rmSync(root,{recursive:true,force:true});});
    fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}\n');
    for(const [file,text] of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),text);}
    if(link){
      try{fs.symlinkSync(path.join(root,'other'),path.join(root,'linked'),process.platform==='win32'?'junction':'dir');}
      catch{skipForEnvironment(t,import.meta.url,'no link can be made here');return;}
    }
    const entry=path.join(root,'App.eln'),lib=path.join(root,'lib.ts'),text='import {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n';
    fs.writeFileSync(entry,text);
    let checked=0;
    const onDependency=({file})=>{if(path.resolve(file)===lib)checked++;};
    assert.deepEqual(checkSurfaceProject(entry,{outputDir:path.join(root,'.elnor','check'),onDependency}).diagnostics,[],name);
    const fileExists=ts.sys.fileExists,service=createSurfaceLanguageService({root}),revisions=[];
    let asked=0;
    ts.sys.fileExists=file=>{if(path.resolve(file)===lib)asked++;return fileExists.call(ts.sys,file);};
    try{
      for(let revision=0;revision<3;revision++){
        service.open(entry,text+' '.repeat(revision));
        asked=0;
        assert.deepEqual(service.diagnostics(entry),[],name);
        revisions.push(asked);
      }
    }finally{ts.sys.fileExists=fileExists;service.dispose();}
    counts[name]={checked,revisions};
  }
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.none.checked>0&&counts.none.revisions.every(count=>count>0),JSON.stringify(counts));
  assert.deepEqual(counts['a reference'],counts.none);
  // A reference through a link changes a name: once, when the language
  // service first meets it, and never again while it stays.
  assert.deepEqual(counts['a reference through a link'].revisions.slice(1),counts.none.revisions.slice(1),JSON.stringify(counts));
});

// check:project writes nothing that outlives the run: the directory it
// bundles packages in is removed with the run.
test('check:project leaves no run directory behind',async t=>{
  const {main}=await import('../scripts/check-project.mjs');
  const f=fixture(t),runs=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-check-runs-'));
  t.after(()=>fs.rmSync(runs,{recursive:true,force:true}));
  const log=console.log;console.log=()=>{};
  try{main([f.entry],{runDirectory:runs});}finally{console.log=log;process.exitCode=undefined;}
  assert.deepEqual(fs.readdirSync(runs),[]);
});

// A project reached by a UNC path (\\localhost\C$\...), on Windows when the
// administrative share answers.
const uncProject=t=>{
  if(process.platform!=='win32'){skipForEnvironment(t,import.meta.url,'UNC paths are a Windows matter');return undefined;}
  const local=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-unc-'));
  t.after(()=>fs.rmSync(local,{recursive:true,force:true}));
  const root='\\\\localhost\\'+local[0]+'$'+local.slice(2);
  try{fs.readdirSync(root);}catch{skipForEnvironment(t,import.meta.url,'\\\\localhost\\'+local[0]+'$ does not answer here');return undefined;}
  return {local,root};
};
test('sourcePath keeps a UNC path that names no share',t=>{
  const unc=uncProject(t);
  if(!unc)return;
  const missing='\\\\localhost\\elnor-no-such-share\\lib\\helper.ts';
  assert.equal(sourcePath(missing),missing);
});
// A path written from a root (a drive, a UNC share, /): the part it writes
// below the root is compared with the root's own listing, as from any other
// directory. Here the first part below the temporary directory's root, in
// another case.
function rootCase(t,root,local){
  const first=path.relative(path.parse(local).root,local).split(path.sep)[0],other=first===first.toLowerCase()?first.toUpperCase():first.toLowerCase();
  if(other===first){skipForEnvironment(t,import.meta.url,`${first} has no letter to write in another case`);return;}
  const target=path.join(root,other);
  // Where the file system heeds case, the path names another directory,
  // which is missing: no part of it differs in case from anything. That
  // answer comes from pathCase's first test (the target's real path is the
  // path itself, a missing one keeping its spelling), before any directory
  // is listed, so this is no test of how a listing's entry in another case
  // is taken (storedName): the tests through a link above are.
  assert.deepEqual(sameRealPaths(()=>pathCase(root,`./${other}`,target)),caseInsensitive()?{specifier:`./${first}`,file:slash(path.join(root,first))}:undefined);
  assert.equal(sameRealPaths(()=>pathCase(root,`./${first}`,path.join(root,first))),undefined);
}
const slash=file=>file.replaceAll('\\','/');
test('host probes keep missing files local to one reader and one synchronous query',()=>{
  const files=new Set(),exists=queryLookup(file=>files.has(file)),other=queryLookup(()=>true);
  const file='pkg/browser.d.ts';
  assert.throws(()=>sameRealPaths(()=>{
    assert.equal(exists(file),false);
    files.add(file);
    assert.equal(sameRealPaths(()=>exists(file)),false);
    assert.equal(other(file),true);
    throw new Error('interrupted query');
  }),/interrupted query/);
  assert.equal(sameRealPaths(()=>exists(file)),true);
  files.clear();
  assert.equal(exists(file),false);
});

test('a cached ancestor still allows child links and follows a new target on the next query', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-linked-import-'));
  const link = path.join(root, 'kit');
  t.after(() => { removeLink(link); fs.rmSync(root, {recursive:true, force:true}); });
  for (const target of ['first', 'second']) {
    const store = path.join(root, target);
    fs.mkdirSync(store);
    try { fs.symlinkSync(store, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (target === 'second') throw error;
      skipForEnvironment(t, import.meta.url, 'no link can be made here');
      return;
    }
    sameRealPaths(() => {
      assert.equal(sourcePath(root), root);
      for (const name of ['A.eln', 'B.eln']) {
        assert.equal(sourcePath(path.join(link, 'missing', name)), path.join(store, 'missing', name));
      }
    });
    removeLink(link);
  }
});

// Within one sameRealPaths run, a directory is listed once, and whether the
// name written in another case is there is asked once too, so a directory
// that changes during the run cannot make two calls disagree: the run sees
// one state of the disk. Through a link (kit -> store), so that pathCase
// weighs the listing. Where the file system ignores case, Foo.mts goes away
// between the calls; where it heeds case, foo.mts appears.
test('pathCase gives one answer for one name within one run while the directory changes',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-case-run-'));
  t.after(()=>{removeLink(path.join(root,'kit'));fs.rmSync(root,{recursive:true,force:true});});
  fs.mkdirSync(path.join(root,'store'));fs.writeFileSync(path.join(root,'store','Foo.mts'),'export {};\n');
  try{fs.symlinkSync(path.join(root,'store'),path.join(root,'kit'),process.platform==='win32'?'junction':'dir');}
  catch{skipForEnvironment(t,import.meta.url,'no link can be made here');return;}
  const ask=()=>pathCase(root,'./kit/foo.mts',path.join(root,'kit','foo.mts'));
  const [first,second]=sameRealPaths(()=>{
    const first=ask();
    if(caseInsensitive())fs.rmSync(path.join(root,'store','Foo.mts'));
    else fs.writeFileSync(path.join(root,'store','foo.mts'),'export {};\n');
    return [first,ask()];
  });
  assert.deepEqual(first,caseInsensitive()?{specifier:'./kit/Foo.mts',file:slash(path.join(root,'kit','Foo.mts'))}:undefined);
  assert.deepEqual(second,first);
});
test('a path in another case written from a drive root is reported',t=>{
  const local=fs.realpathSync.native(os.tmpdir());
  rootCase(t,path.parse(local).root,local);
});
test('a path in another case written from a UNC share root is reported',t=>{
  const unc=uncProject(t);
  if(!unc)return;
  const share='\\\\localhost\\'+unc.local[0]+'$\\';
  rootCase(t,share,unc.local);
});
// TypeScript's root for a UNC path is //server/, not //server/share/, so a
// header path that climbs past the share and comes back down by the
// drive-relative path names no file there, in check:project as in the editor.
test('check:project and the language service agree on a UNC path that climbs past its share',async t=>{
  const unc=uncProject(t);
  if(!unc)return;
  const {createSurfaceLanguageService}=await import('../src/language-service.mjs');
  const {local,root}=unc;
  fs.writeFileSync(path.join(local,'package.json'),'{"type":"module"}\n');
  fs.mkdirSync(path.join(local,'lib'));fs.writeFileSync(path.join(local,'lib','helper.ts'),'export const k = 1;\n');
  fs.mkdirSync(path.join(local,'pages'));
  const below=local.slice(3).split(path.sep).join('/');
  for(const [specifier,code] of [['../lib/helper','TS2835'],['../'.repeat(below.split('/').length+3)+below+'/lib/helper','TS2834']]){
    const text=`import {k} from "${specifier}";\ncomponent Page() {\n  ui {\n    span (String(k))\n  }\n}\n`;
    fs.writeFileSync(path.join(local,'pages','Page.eln'),text);
    const entry=path.join(root,'pages','Page.eln');
    const checked=checkSurfaceProject(entry,{outputDir:path.join(local,'.elnor','check')}).diagnostics.map(d=>[d.code,d.line,d.message]).sort();
    const service=createSurfaceLanguageService({root});
    let editor;
    try{service.open(entry,text);editor=service.diagnostics(entry).map(d=>[d.code,d.line,d.message]).sort();}
    finally{service.dispose();}
    assert.deepEqual(checked.map(([code])=>code),['ELN-MODULE-PATH',code],specifier);
    assert.deepEqual(editor,checked,specifier);
  }
});


// TypeScript names the module Elnor types a stylesheet or an asset with in
// what it says of members the module does not have: a file of Elnor's. Each
// such error is ELN-ASSET-IMPORT where TypeScript reports it, in the user's
// terms, naming the specifier where the place or the file gives one.
test('a TypeScript error that would name Elnor\'s stylesheet or asset module is ELN-ASSET-IMPORT at its place',t=>{
  const f=fixture(t);
  f.write('package.json','{"private":true,"type":"module"}');f.write('a.css','p {}\n');f.write('b.css','p {}\n');f.write('logo.svg','<svg/>\n');
  const typed='export const s: string = "a";\nexport type T = typeof import("./a.css").default;\nexport type U = typeof import("./logo.svg").nope;\n';
  const kit=f.write('kit.ts',typed);
  f.write('App.eln','import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n');
  const found=()=>checkSurfaceProject(f.entry,{outputDir:f.outputDir}).diagnostics.filter(d=>d.code!=='ELN-MODULE-DYNAMIC').map(({code,file,line,start,length,message})=>({code,file,line,start,length,message}));
  assert.deepEqual(found(),[
    {code:'ELN-ASSET-IMPORT',file:kit.replaceAll('\\','/'),line:2,start:typed.indexOf('default'),length:7,message:'A stylesheet import has no bindings; write import "./a.css"'},
    {code:'ELN-ASSET-IMPORT',file:kit.replaceAll('\\','/'),line:3,start:typed.indexOf('nope'),length:4,message:'An asset import gives its URL as the default export only: \'./logo.svg\''}]);
  // Away from the import, with two stylesheets in the file, none is named.
  const dynamic='import "./b.css";\nexport const s: string = "a";\nexport const p = import("./a.css");\nexport const q = p.then(m => m.default);\n';
  f.write('kit.ts',dynamic);
  assert.deepEqual(found(),[{code:'ELN-ASSET-IMPORT',file:kit.replaceAll('\\','/'),line:4,start:dynamic.indexOf('default'),length:7,message:'A stylesheet import has no bindings'}]);
});

// A package's file is decided from the project: the project root is never
// inside a package. An application whose own directory lies under some
// node_modules path (an example kept inside a package, a project checked
// out under one) is the application all the same: check:project, the
// language service and the build say of it what they say of the same
// project anywhere else, and the packages it installs stay packages.
test('a project under a node_modules path is checked and built as the same project elsewhere',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-place-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const files={'package.json':'{"private":true,"type":"module"}\n',
    'node_modules/dep/package.json':'{"name":"dep","version":"1.0.0","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n',
    'node_modules/dep/index.js':'export const size = 1;\n','node_modules/dep/index.d.ts':'export declare const size: number;\n',
    'node_modules/dep/x.ts':'export const wrong: string = 1;\n',
    'kit.ts':'import {size} from "dep";\nexport const s: string = size;\n',
    'inside.ts':'export {wrong} from "./node_modules/dep/x.ts";\n',
    'App.eln':'import {s} from "./kit.ts";\nimport {wrong} from "./inside.ts";\ncomponent App() {\n  state n: string = 2;\n  ui {\n    span (s + wrong + n)\n  }\n}\n'};
  const told=place=>{
    const app=path.join(root,place);
    for(const [name,text] of Object.entries(files)){const file=path.join(app,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);}
    const entry=path.join(app,'App.eln'),shown=list=>list.map(d=>`${path.relative(app,d.file).split(path.sep).join('/')} ${d.line} ${d.code}`).sort();
    const checked=shown(checkSurfaceProject(entry,{outputDir:path.join(root,place+'-check')}).diagnostics);
    const service=createSurfaceLanguageService({root:app});
    let editor;
    try{service.open(entry,files['App.eln']);editor=shown(service.diagnostics(entry));}finally{service.dispose();}
    let built;
    try{buildSurfaceProject(entry,{outputDir:path.join(root,place+'-out'),checkOutputDir:path.join(root,place+'-build')});built=[];}
    catch(error){if(!error.diagnostics)throw error;built=shown(error.diagnostics);}
    return {checked,editor,built};
  };
  const plain=told('plain/app'),nested=told('node_modules/host/app');
  assert.deepEqual(plain.checked,['App.eln 2 ELN-MODULE-PATH','App.eln 4 TS2322','kit.ts 2 TS2322']);
  assert.deepEqual(plain.editor,['App.eln 2 ELN-MODULE-PATH','App.eln 4 TS2322']);
  assert.deepEqual(plain.built,plain.checked);
  assert.deepEqual(nested,plain);
});
