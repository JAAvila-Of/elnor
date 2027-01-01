import {skipForEnvironment} from './runtime.mjs';
// The TypeScript server plugin that the VS Code extension ships, against a
// TypeScript language service decorated as tsserver decorates it, then the
// bundled plugin inside a real tsserver process over its stdio protocol.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import init from '../src/typescript-plugin.mjs';
import {createTypeScriptOptions} from '../src/typescript-configuration.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {createRequire} from 'node:module';
import {removeLink,heedsCase,temporaryDirectory,removeTemporaryDirectories} from './file-system-fixture.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import {classificationCount} from '../src/component-library.mjs';
import {projectRoot} from '../src/project-file.mjs';
import {findFiles} from './vscode-watchers.mjs';
// The folders the extension skips, from the extension itself.
import ignoredFolders from '../editors/vscode/ignored-folders.cjs';
const {bundleProblem}=createRequire(import.meta.url)('../editors/vscode/plugin-bundle.cjs');

const repository=fileURLToPath(new URL('../',import.meta.url));
const slash=file=>file.replaceAll('\\','/');
const button='import type {Tone} from "./tone.ts";\n\ncomponent Button(label: string, tone?: Tone) {\n  ui {\n    span label\n  }\n}\n';
const files={
  'package.json':'{"type":"module"}\n',
  'ui/tone.ts':'export type Tone = "plain" | "loud";\n',
  'ui/Button.eln':button,
  'ui/Card.eln':'component Card(title: string) {\n  ui {\n    span title\n  }\n}\n',
  'ui/more.ts':'export {default as Card} from "./Card.eln";\nexport const formatDate = (date: Date) => date.toISOString();\n',
  'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\nexport type {Tone} from "./tone.ts";\n',
};
// What the VS Code extension tells the plugin of a workspace: the project
// roots that hold its Surface files, from the editor's index, each the
// nearest directory above a Surface file with a package.json. The plugin
// walks no directory to find them, so a project whose Surface files are in
// another branch than a module (the fixture's are all in ui/) is Elnor's
// there by these roots.
const sentByExtension=root=>({surfaceRoots:[...new Set(findFiles(root,'**/*.eln',`**/{${ignoredFolders.join(',')}}/**`)
  .map(file=>projectRoot(file)??path.dirname(file)))].sort()});
function project(t,extra={}){
  const root=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-ts-plugin-'));
  t.after(()=>{
    assert.ok(path.basename(root).startsWith('elnor-ts-plugin-'));
    fs.rmSync(root,{recursive:true,force:true});
  });
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
  for(const [name,text] of Object.entries({...files,...extra}))write(name,text);
  return {root,write,file:name=>slash(path.join(root,name))};
}
// A host as an editor keeps one: disk files versioned by their modification
// time, the project version bumped when anything changes. The plugin then
// decorates it the way tsserver lets a plugin decorate its project.
// unreadableAsEmpty: a file that exists but cannot be read is an empty
// script, as tsserver reads it; otherwise the host has no script for it.
// options: compiler options over Elnor's, as a project's tsconfig sets them.
// linked: the project is opened through a link to its directory, as a
// workspace opened through a junction, a symbolic link or a subst drive; the
// host names every file by that path. Undefined when no link can be made.
function service(t,extra={},{roots,typescript=ts,withoutResolvedModule=false,edits,serverHost,unreadableAsEmpty=false,options={},linked=false,realpath}={}){
  let fixture=project(t,extra);
  if(linked){
    const opened=fixture.root+'-opened';
    if(!linkDirectory(fixture.root,opened))return undefined;
    // The link only, never what it leads to.
    t.after(()=>{removeLink(opened);});
    fixture={...fixture,root:opened,real:fixture.root,file:name=>slash(path.join(opened,name))};
  }
  let projectVersion=0;
  const host={
    getCompilationSettings:()=>({...createTypeScriptOptions(),...options}),
    getScriptFileNames:()=>(roots??Object.keys(extra).filter(name=>/\.[cm]?[jt]s$/.test(name))).map(fixture.file),
    getScriptVersion:file=>String(ts.sys.getModifiedTime(file)?.getTime()??0),
    getProjectVersion:()=>String(projectVersion),
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file)??(unreadableAsEmpty&&ts.sys.fileExists(file)?'':undefined);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>fixture.root,
    getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),
    fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,readDirectory:ts.sys.readDirectory,
    directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,
    realpath,
    useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames,
  };
  const plugin=init({typescript});
  plugin.onConfigurationChanged(sentByExtension(fixture.root));
  let languageService=ts.createLanguageService(host,ts.createDocumentRegistry());
  // A program as TypeScript 5.0 to 5.2 give it, without getResolvedModule.
  if(withoutResolvedModule){
    const inner=languageService;
    languageService={...inner,getProgram:()=>{const program=inner.getProgram();return program&&new Proxy(program,{get:(target,key)=>key==='getResolvedModule'?undefined:target[key]});}};
  }
  // Edit features that answer with the given file changes, as a TypeScript
  // feature that ignores the library flag would.
  if(edits){
    const changes=edits(fixture.file);
    languageService={...languageService,
      getEditsForRefactor:()=>({edits:changes}),getCombinedCodeFix:()=>({changes}),
      getEditsForFileRename:()=>changes,organizeImports:()=>changes,
      getCodeFixesAtPosition:()=>changes.map((change,index)=>({fixName:`fix${index}`,description:`fix ${index}`,changes:[change]}))};
  }
  let refreshes=0;
  const projectStub={markAsDirty(){projectVersion++;},refreshDiagnostics(){refreshes++;}};
  const ls=plugin.create({languageServiceHost:host,languageService,project:projectStub,serverHost:serverHost?.(fixture),config:{}});
  t.after(()=>ls.dispose());
  const diagnostics=name=>[...ls.getSyntacticDiagnostics(fixture.file(name)),...ls.getSemanticDiagnostics(fixture.file(name))];
  return {...fixture,plugin,ls,host,diagnostics,
    edit(name,text){fixture.write(name,text);projectVersion++;},
    touch(){projectVersion++;},
    // How often the plugin asked the editor for diagnostics again.
    refreshes:()=>refreshes,
    codes:name=>diagnostics(name).map(d=>d.code),
    at:(name,text,offset=0)=>fs.readFileSync(path.join(fixture.root,name),'utf8').indexOf(text)+offset};
}
const text=d=>ts.flattenDiagnosticMessageText(d.messageText,'\n');

test('the plugin accepts an installed buffer package but rejects node:buffer', t => {
  const s = service(t, {
    'node_modules/buffer/package.json': JSON.stringify({name: 'buffer', type: 'module', exports: './index.js'}),
    'node_modules/buffer/index.js': 'export const value = 1;',
    'node_modules/buffer/index.d.ts': 'export declare const value: number;',
    'use.ts': 'import {value} from "buffer"; export const n: number = value;'
  }, {roots: ['use.ts']});
  assert.deepEqual(s.codes('use.ts'), []);
  s.edit('use.ts', 'import "node:buffer";');
  assert.ok(s.codes('use.ts').includes('ELN-PACKAGE-NODE'));
});

test('an index re-exporting .eln files has no diagnostics',t=>{
  const s=service(t,{'ui/index.js':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\n'},{roots:['ui/index.ts','ui/index.js']});
  assert.deepEqual(s.diagnostics('ui/index.ts').map(text),[]);
  assert.deepEqual(s.diagnostics('ui/index.js').map(text),[]);
});

// As check:project reports it, at the specifier without its quotes. JavaScript
// is reported only with checkJs, as the server's own 2307 would be.
test('a misspelled .eln path is ELN-IMPORT, as check:project reports it',t=>{
  const s=service(t,{'ui/broken.ts':'export const x = 1;\nexport {default as Button} from "./Buton.eln";\n'});
  assert.deepEqual(s.diagnostics('ui/broken.ts').map(d=>[d.code,d.start,d.length,text(d),d.source]),
    [['ELN-IMPORT',s.at('ui/broken.ts','./Buton.eln'),'./Buton.eln'.length,'missing component import ./Buton.eln','elnor']]);
});

// A path that names a file by another case than the disk's (./foo.mjs for
// Foo.mts, ./button.eln for Button.eln), as check:project reports it, where
// it is written: the module resolves by the name the disk spells, so the
// server holds the file once and says nothing of two names (TS1149 or, with
// the module listed first, TS1261); the Surface file is left unresolved, as
// a missing one. Where the file system the project is made on heeds case
// (heedsCase), each path names another file, which is missing, and is
// reported as one: TypeScript's own TS2307 for the module, ELN-IMPORT
// (missing component import) for the Surface file, and nothing of a case.
test('a path in another case is reported where it is written, as check:project reports it',t=>{
  const lib='import {k} from "./foo.mjs";\nexport {default as B} from "./button.eln";\nexport const z: number = k;\n';
  const s=service(t,{'ui/Foo.mts':'export const k: number = 1;\n','ui/lib.ts':lib},{roots:['ui/lib.ts','ui/Foo.mts']});
  if(heedsCase()){
    assert.deepEqual(s.diagnostics('ui/lib.ts').map(d=>[d.code,d.start,d.length,text(d),d.source]).sort((a,b)=>a[1]-b[1]),[
      [2307,s.at('ui/lib.ts','"./foo.mjs"'),'"./foo.mjs"'.length,"Cannot find module './foo.mjs' or its corresponding type declarations.",undefined],
      ['ELN-IMPORT',s.at('ui/lib.ts','./button.eln'),'./button.eln'.length,'missing component import ./button.eln','elnor']]);
    assert.deepEqual(s.ls.getProgram().getSourceFiles().filter(source=>/foo\.mts$/i.test(source.fileName)).map(source=>path.basename(source.fileName)),['Foo.mts']);
    return;
  }
  assert.deepEqual(s.diagnostics('ui/lib.ts').map(d=>[d.code,d.start,d.length,text(d),d.source]),[
    ['ELN-IMPORT',s.at('ui/lib.ts','./button.eln'),'./button.eln'.length,"Component import './button.eln' differs in case from the file on disk: './Button.eln'",'elnor'],
    ['ELN-MODULE-RESOLVE',s.at('ui/lib.ts','./foo.mjs'),'./foo.mjs'.length,"Local module path './foo.mjs' differs in case from the file on disk: './Foo.mjs'",'elnor']]);
  assert.deepEqual(s.ls.getProgram().getSourceFiles().filter(source=>/foo\.mts$/i.test(source.fileName)).map(source=>path.basename(source.fileName)),['Foo.mts']);
});

// A Surface header resolves as check:project's projection resolves it, by
// Elnor's own lookup, which the server's resolution does not watch. A file
// that lookup missed and that appears later (here the browser types of a
// package) changes the answer at the next request, as check:project reads
// it anew, with no event the server hears of.
test('a file a Surface header\'s lookup missed changes the answer when it appears',t=>{
  const pkg=JSON.stringify({name:'pkg',type:'module',exports:{'.':{browser:{types:'./browser.d.ts'},default:{types:'./default.d.ts'}}}});
  const s=service(t,{
    'node_modules/pkg/package.json':pkg,'node_modules/pkg/default.d.ts':'export type T = string;\n',
    'ui/Typed.eln':'import type {T} from "pkg";\ncomponent Typed(label: T) {\n  ui {\n    span (String(label))\n  }\n}\n',
    'use.ts':'import Typed from "./ui/Typed.eln";\nexport const p: Parameters<typeof Typed>[0] = {label: 1};\n',
  },{roots:['use.ts']});
  assert.deepEqual(s.codes('use.ts'),[2322,'ELN-COMPONENT-USE']);
  fs.writeFileSync(path.join(s.root,'node_modules/pkg/browser.d.ts'),'export type T = number;\n');
  assert.deepEqual(s.codes('use.ts'),['ELN-COMPONENT-USE']);
});

const splitTypes = {
  'node_modules/pkg/package.json': JSON.stringify({name:'pkg', type:'module', exports:{'.':{
    node:{types:'./node.d.ts'}, browser:{types:'./browser.d.ts'}, default:{types:'./fallback.d.ts'}
  }}}),
  'node_modules/pkg/node.d.ts':'export type T = boolean;\n',
  'node_modules/pkg/fallback.d.ts':'export type T = string;\n',
  'use.ts':'import type {T} from "pkg";\nexport const n: T = 1;\nexport const s: T = "s";\n'
};

test('a NodeNext module tracks browser types appearing and disappearing without an importer edit',t=>{
  const s=service(t,splitTypes,{roots:['use.ts'],options:{customConditions:[]}});
  const errors=()=>s.diagnostics('use.ts').map(d=>[d.code,text(d)]);
  const fallback=[[2322,"Type 'number' is not assignable to type 'string'."]];
  assert.deepEqual(errors(),fallback);
  s.write('node_modules/pkg/browser.d.ts','export type T = number;\n');
  assert.deepEqual(errors(),[[2322,"Type 'string' is not assignable to type 'number'."]]);
  fs.unlinkSync(s.file('node_modules/pkg/browser.d.ts'));
  assert.deepEqual(errors(),fallback);
});

test('package entry checks share host real paths only during the current query',t=>{
  const calls=[];
  const s=service(t,{
    'node_modules/pkg/package.json':'{"name":"pkg","type":"module","types":"./index.d.ts","main":"./index.js"}',
    'node_modules/pkg/index.d.ts':'export declare const value: number;',
    'node_modules/pkg/index.js':'export const value = 1;',
    'main.ts':'import {value} from "pkg";\nexport const n: number = value;\n'
  },{roots:['main.ts'],realpath(file){
    if(slash(file).endsWith('/pkg/index.js'))calls.push(file);
    return ts.sys.realpath(file);
  }});
  assert.deepEqual(s.codes('main.ts'),[]);
  assert.equal(calls.length,1);
  s.write('node_modules/pkg/index.js','export const value = 123;');
  assert.deepEqual(s.codes('main.ts'),[]);
  assert.equal(calls.length,2);
});

test('opening a project shares the real path and readability of a shared browser declaration',t=>{
  const roots=Array.from({length:20},(_,i)=>`m${i}.ts`);
  const s=service(t,{
    ...splitTypes,
    'node_modules/pkg/browser.d.ts':'export type T = number;\n',
    ...Object.fromEntries(roots.map(file=>[file,'import type {T} from "pkg";\nexport const n: T = 1;\n']))
  },{roots});
  const native=fs.realpathSync.native,target=s.file('node_modules/pkg/browser.d.ts');
  const stat=fs.statSync;
  let stats=0;
  t.mock.method(fs,'statSync',function(file,...args){
    if(slash(String(file))===target)stats++;
    return stat(file,...args);
  });
  let reads=0;
  t.mock.method(fs.realpathSync,'native',function(file,...args){
    if(slash(String(file))===target)reads++;
    return native(file,...args);
  });
  // tsserver builds the program before the first diagnostics request.
  const program=s.ls.getProgram();
  assert.ok(program.getSourceFile(target));
  assert.equal(reads,1);
  t.diagnostic(`${stats} stats for ${roots.length} importers`);
  assert.ok(stats<roots.length);
  stats=0;
  assert.deepEqual(s.codes(roots.at(-1)),[]);
  assert.ok(stats>0);
});

test('every importer sees a shared browser declaration lose and regain read access',t=>{
  const roots=['a.ts','b.ts'];
  const s=service(t,{
    ...splitTypes,
    'node_modules/pkg/browser.d.ts':'export type T = number;\n',
    ...Object.fromEntries(roots.map(file=>[file,'import type {T} from "pkg";\nexport const n: T = 1;\n']))
  },{roots});
  const target=s.file('node_modules/pkg/browser.d.ts'),stat=fs.statSync,open=fs.openSync;
  let denied=false;
  t.mock.method(fs,'statSync',function(file,...args){
    const info=stat(file,...args);
    if(denied&&slash(String(file))===target)info.ctimeMs++;
    return info;
  });
  t.mock.method(fs,'openSync',function(file,...args){
    if(denied&&slash(String(file))===target)throw Object.assign(Error('permission denied'),{code:'EACCES'});
    return open(file,...args);
  });
  for(denied of [false,true,false]){
    for(const file of roots)assert.deepEqual(s.codes(file),denied?[2307]:[]);
  }
});

test('browser lookups are shared within a directory and every importer follows a new target',t=>{
  const calls=[];
  const counted=Object.create(ts,{resolveModuleName:{value:(name,from,options,...rest)=>{
    if(name==='pkg'&&options.moduleResolution===ts.ModuleResolutionKind.Bundler&&options.customConditions?.includes('workspace'))calls.push(path.dirname(from));
    return ts.resolveModuleName(name,from,options,...rest);
  }}});
  const roots=['a.ts','b.ts','sub/c.ts','sub/d.ts'];
  const s=service(t,{
    ...splitTypes,
    ...Object.fromEntries(roots.map(file=>[file,'import type {T} from "pkg";\nexport const n: T = 1;\n'])),
    'sub/node_modules/pkg/package.json':splitTypes['node_modules/pkg/package.json'],
    'sub/node_modules/pkg/browser.d.ts':'export type T = number;\n'
  },{roots,typescript:counted,options:{customConditions:['workspace']}});
  for(const file of roots)assert.deepEqual(s.codes(file),file.startsWith('sub/')?[]:[2322]);
  assert.equal(new Set(calls).size,2);
  assert.equal(calls.length,2);
  s.write('node_modules/pkg/browser.d.ts','export type T = number;\n');
  for(const file of roots)assert.deepEqual(s.codes(file),[]);
  fs.unlinkSync(s.file('node_modules/pkg/browser.d.ts'));
  for(const file of roots)assert.deepEqual(s.codes(file),file.startsWith('sub/')?[]:[2322]);
});

test('browser package types keep import and require modes separate in Node16 and NodeNext',t=>{
  const exports={'.':{node:{types:'./wrong.d.ts'},browser:{
    import:{types:'./esm.d.mts'},require:{types:'./cjs.d.cts'}
  }}};
  for(const kind of ['Node16','NodeNext']){
    const s=service(t,{
      'node_modules/pkg/package.json':JSON.stringify({name:'pkg',type:'module',exports}),
      'node_modules/pkg/wrong.d.ts':'export type T = boolean;\n',
      'node_modules/pkg/esm.d.mts':'export type T = number;\n',
      'node_modules/pkg/cjs.d.cts':'export type T = string;\n',
      'use.ts':'import type {T} from "pkg";\nimport type {T as C} from "pkg" with {"resolution-mode":"require"};\nexport const n: T = 1;\nexport const c: C = "ok";\n'
    },{roots:['use.ts'],options:{module:ts.ModuleKind[kind],moduleResolution:ts.ModuleResolutionKind[kind]}});
    assert.deepEqual(s.codes('use.ts'),[],kind);
  }
});

// What the plugin reads again on every request is what the program's places
// name now: a path typed into a Surface header and then taken back leaves
// nothing behind, so a request with nothing changed costs what it cost
// before (here, the host's fileExists calls).
test('a request with nothing changed costs the same after a header path is typed and taken back',t=>{
  const header=specifier=>`import type {T} from "${specifier}";\ncomponent Typed(label: T) {\n  ui {\n    span (String(label))\n  }\n}\n`;
  const fixture=project(t,{'node_modules/pkg/package.json':JSON.stringify({name:'pkg',type:'module',exports:{'.':{default:{types:'./default.d.ts'}}}}),
    'node_modules/pkg/default.d.ts':'export type T = string;\n','ui/Typed.eln':header('pkg'),
    'use.ts':'import Typed from "./ui/Typed.eln";\nexport const p: Parameters<typeof Typed>[0] = {label: "x"};\n'});
  let projectVersion=0,exists=0;
  const host={getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>[fixture.file('use.ts')],
    getScriptVersion:file=>String(ts.sys.getModifiedTime(file)?.getTime()??0),getProjectVersion:()=>String(projectVersion),
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>fixture.root,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),
    fileExists:file=>{exists++;return ts.sys.fileExists(file);},readFile:ts.sys.readFile,readDirectory:ts.sys.readDirectory,
    directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames};
  const plugin=init({typescript:ts});
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{markAsDirty(){projectVersion++;},refreshDiagnostics(){}},config:{}});
  t.after(()=>ls.dispose());
  plugin.onConfigurationChanged({workspaceRoot:fixture.root,surfaceDocuments:[]});
  const use=fixture.file('use.ts');
  const cost=()=>{ls.getSemanticDiagnostics(use);const before=exists;ls.getSemanticDiagnostics(use);return exists-before;};
  const baseline=cost();
  const typed='@scope/some-long-package-name';
  for(let length=1;length<=typed.length;length++){
    plugin.onConfigurationChanged({workspaceRoot:fixture.root,surfaceDocuments:[{file:path.join(fixture.root,'ui/Typed.eln'),text:header(typed.slice(0,length))}]});
    ls.getSemanticDiagnostics(use);
  }
  plugin.onConfigurationChanged({workspaceRoot:fixture.root,surfaceDocuments:[]});
  assert.equal(cost(),baseline);
});

test('missing component imports share ancestor lookups only within one resolution', t => {
  const names = Array.from({length: 12}, (_, i) => `Card${i}`);
  const imports = names.map(name => `export {default as ${name}} from "./pending/${name}.eln";`);
  const s = service(t, {'main.ts': imports.join('\n')}, {roots: ['main.ts']});
  const native = fs.realpathSync.native;
  const directory = s.file('pending');
  let probes = 0;
  t.mock.method(fs.realpathSync, 'native', function (file, ...args) {
    if (slash(String(file)) === directory) probes++;
    return native(file, ...args);
  });
  s.ls.getProgram();
  assert.equal(probes, 1);
  assert.deepEqual(s.codes('main.ts'), names.map(() => 'ELN-IMPORT'));
  for (const name of names) {
    s.edit(`pending/${name}.eln`, `component ${name}() {\n  ui {\n    span "Ready"\n  }\n}\n`);
  }
  assert.deepEqual(s.codes('main.ts'), []);
});

test('a missing .eln named by two modules is reported at both, as check:project reports it',t=>{
  const app='import {A} from "./ui/a.ts";\nimport {B} from "./ui/b.ts";\ncomponent App() {\n  ui {\n    A\n    B\n  }\n}\n';
  const s=service(t,{'ui/a.ts':'export {default as A} from "./Gone.eln";\n','ui/b.ts':'export {default as B} from "./Gone.eln";\n','App.eln':app},{roots:['ui/a.ts','ui/b.ts']});
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
  const shown=['ui/a.ts','ui/b.ts'].flatMap(name=>s.diagnostics(name).map(d=>[name,d.code,d.start,d.length,text(d)]));
  assert.deepEqual(checked.map(d=>[slash(path.relative(s.root,d.file)),d.code,d.start,d.length,d.message]),shown);
  assert.equal(shown.length,2);
});

// The server reads a module that exists but cannot be read as an empty script,
// and reports what that module lacks. The plugin says why instead, as
// check:project does, whether a Surface file reaches the module or not.
// locked: the files that cannot be read, or opened to be read.
const lockedRead=(t,locked=/locked\.ts$/)=>{
  for(const name of ['readFileSync','openSync']){
    const original=fs[name];
    t.mock.method(fs,name,function(file,...rest){
      if(locked.test(String(file)))throw Object.assign(Error(`EACCES: permission denied, open '${file}'`),{code:'EACCES'});
      return original.call(this,file,...rest);
    });
  }
};
test('an unreadable re-export target is ELN-MODULE-RESOLVE from the plugin at each declaration that names it',t=>{
  lockedRead(t);
  const index='export const y = 1;\nexport {x} from "./locked.ts";\nexport * from "./locked.ts";\nimport {z} from "./locked.ts";\nexport {z};\n';
  const at=nth=>{let start=-1;for(let i=0;i<=nth;i++)start=index.indexOf('./locked.ts',start+1);return start;};
  // TS2305 at the names from an empty script, TS2307 without one.
  for(const unreadableAsEmpty of [true,false]){
    const s=service(t,{'ui/locked.ts':'export const x = 1, z = 2;\n','ui/barrel.ts':index},{roots:['ui/barrel.ts'],unreadableAsEmpty});
    assert.deepEqual(s.diagnostics('ui/barrel.ts').map(d=>[d.code,d.start,d.length,d.source]),
      [0,1,2].map(nth=>['ELN-MODULE-RESOLVE',at(nth),'./locked.ts'.length,'elnor']),String(unreadableAsEmpty));
    assert.match(text(s.diagnostics('ui/barrel.ts')[0]),/^Cannot read local module '\.\/locked\.ts': EACCES: permission denied/);
  }
});

// An import type reads a member of the empty script: TS2694, as TS2305 at a
// named import, says only what that empty script lacks.
test('an unreadable module an import type names is ELN-MODULE-RESOLVE from the plugin, with no missing member',t=>{
  lockedRead(t);
  const index='export type T = import("./locked.ts").X;\nexport type V = typeof import("./locked.ts").x.y;\n';
  const s=service(t,{'ui/locked.ts':'export const x = {y: 1};\nexport type X = number;\n','ui/types.ts':index},{roots:['ui/types.ts'],unreadableAsEmpty:true});
  assert.deepEqual(s.diagnostics('ui/types.ts').map(d=>[d.code,d.start,d.length]),
    [index.indexOf('./locked.ts'),index.lastIndexOf('./locked.ts')].map(start=>['ELN-MODULE-RESOLVE',start,'./locked.ts'.length]));
});
// Only what the unreadable module answers is dropped: an import type's
// argument and member, an import() call's specifier, a declaration's names
// and specifier. A readable module named elsewhere in that place, in an
// import() call's options or a declaration's attributes, keeps its own
// errors. (In the type arguments of an unreadable import type TypeScript
// checks nothing: the member they apply to is missing.)
test('an error of a readable module nested in a place that names an unreadable one is kept',t=>{
  lockedRead(t);
  const nested='null as unknown as import("./ok.ts").Nope';
  const index=`export const p = import("./locked.ts", {with: {type: ${nested}}});\nexport {x} from "./locked.ts" with {type: ${nested}};\nexport type T = import("./locked.ts").X<import("./ok.ts").Nope>;\n`;
  const s=service(t,{'ui/locked.ts':'export type X<T> = T;\nexport const x = 1;\n','ui/ok.ts':'export type Fine = 1;\n','ui/types.ts':index},{roots:['ui/types.ts'],unreadableAsEmpty:true});
  const found=s.diagnostics('ui/types.ts').filter(d=>[2694,'ELN-MODULE-RESOLVE'].includes(d.code)).map(d=>[d.code,d.start,d.length]).sort((a,b)=>a[1]-b[1]);
  const all=(text,from=0)=>{const at=index.indexOf(text,from);return at<0?[]:[at,...all(text,at+1)];};
  const locked=all('./locked.ts').map(start=>['ELN-MODULE-RESOLVE',start,'./locked.ts'.length]);
  const nope=all('Nope').slice(0,2).map(start=>[2694,start,'Nope'.length]);
  assert.deepEqual(found,[locked[0],nope[0],locked[1],nope[1],locked[2]]);
});

test('an unreadable re-export target a Surface file reaches is reported as check:project reports it',t=>{
  lockedRead(t);
  const app='import {Badge} from "./ui/barrel.ts";\ncomponent App() {\n  ui {\n    Badge label="Ready"\n  }\n}\n';
  const s=service(t,{'ui/locked.ts':'export const x = 1;\n','ui/barrel.ts':'export {default as Badge} from "./Button.eln";\nexport {x} from "./locked.ts";\n','App.eln':app},{roots:['ui/barrel.ts']});
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
  assert.deepEqual(checked.map(d=>[slash(path.relative(s.root,d.file)),d.code,d.start,d.length,d.message]),
    s.diagnostics('ui/barrel.ts').map(d=>['ui/barrel.ts',d.code,d.start,d.length,text(d)]));
  assert.deepEqual(checked.map(d=>d.code),['ELN-MODULE-RESOLVE']);
});

// A source replaces the .js file, while a declaration still needs its runtime.
test('check and the plugin report only unreadable files selected by discovery',t=>{
  const app='import {Button} from "./ui/index.ts";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  const button='export {default as Button} from "./Button.eln";\n';
  const siblings={'ui/locked.ts':'export const x = 1;\n','ui/locked.js':'export const x = 1;\n','ui/index.ts':button+'export {x} from "./locked.js";\n'};
  for(const [name,locked,files,options,selected=true] of [
    ['a .js path to a readable .ts file',/locked\.js$/,siblings,{},false],
    ['a .js path to an unreadable .ts file',/locked\.ts$/,siblings,{}],
    ['a declaration beside unreadable JavaScript',/locked\.js$/,{'ui/locked.d.ts':'export declare const x: number;\n','ui/locked.js':siblings['ui/locked.js'],'ui/index.ts':siblings['ui/index.ts']},{}],
    ['a .mjs file without allowJs',/locked\.mjs$/,{'ui/locked.mjs':'export const x = 1;\n','ui/index.ts':button+'export {x} from "./locked.mjs";\n'},{allowJs:false}]]){
    t.mock.restoreAll();lockedRead(t,locked);
    const s=service(t,{...files,'App.eln':app},{roots:['ui/index.ts'],options});
    const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
    t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
    const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
    const index=files['ui/index.ts'],[,specifier]=index.match(/"(\.\/locked\.m?js)"/);
    assert.deepEqual(checked.map(d=>[slash(path.relative(s.root,d.file)),d.start,d.length,d.code]),selected?[['ui/index.ts',index.indexOf(specifier),specifier.length,'ELN-MODULE-RESOLVE']]:[],name);
    assert.deepEqual(s.diagnostics('ui/index.ts').map(d=>[d.start,d.length,d.code]),checked.map(d=>[d.start,d.length,d.code]),name);
  }
});

// A refused declaration path names a file that a valid import may load too:
// what that import reports is not hidden.
test('a refused declaration path hides nothing a valid import of the same file reports',t=>{
  const s=service(t,{'ui/kinds.js':'export const k = 1;\n','ui/kinds.d.ts':'export interface Kind { a: string }\nexport declare const k: number;\n',
    'App.eln':'import Button from "./ui/Button.eln";\nimport {Kind} from "./ui/kinds.js";\nimport {k} from "./ui/kinds.d.ts";\ncomponent App() {\n  ui {\n    Button label=(String(k))\n    Kind\n  }\n}\n'},{roots:[]});
  const {checked,editor}=checkAndEditor(t,s,[]);
  assert.ok(checked.some(d=>d[2]==='ELN-MODULE-PATH'),JSON.stringify(checked));
  assert.ok(checked.some(d=>d[2]==='ELN-COMPONENT-IMPORT'),JSON.stringify(checked));
  // By file, line and code: TypeScript's TS2846 in the header is on its own
  // line in both.
  assert.ok(checked.some(([file,line,code])=>file==='App.eln'&&line===3&&code==='TS2846'),JSON.stringify(checked));
  assert.deepEqual(editor,checked);
});

// Every place that names an unreadable module has the error, as every place
// that names a missing Surface file has its own: in each declaration, in each
// module, and at an import() or an import type, which discovery follows too.
// check:project, the Surface language service and the plugin agree.
test('an unreadable module is reported at every place that names it, in check, the language service and the plugin',t=>{
  lockedRead(t);
  const app='import {Button} from "./ui/index.ts";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  const button='export {default as Button} from "./Button.eln";\n';
  for(const [name,modules] of [
    ['two declarations in one index',{'ui/index.ts':button+'export {x} from "./locked.ts";\nexport {z} from "./locked.ts";\n'}],
    ['two modules',{'ui/index.ts':button+'export * from "./a.ts";\nexport * from "./b.ts";\n','ui/a.ts':'export {x} from "./locked.ts";\n','ui/b.ts':'export {z} from "./locked.ts";\n'}],
    ['import() and an import type',{'ui/index.ts':button+'export {x} from "./locked.ts";\nexport const load = () => import("./locked.ts");\nexport type L = typeof import("./locked.ts");\n'}]]){
    const s=service(t,{'ui/locked.ts':'export const x = 1, z = 2;\n','App.eln':app,...modules},{roots:Object.keys(modules),unreadableAsEmpty:true});
    const place=(file,d)=>[slash(path.relative(s.root,file)),d.start,d.length,d.code];
    const order=list=>list.sort((a,b)=>`${a}`.localeCompare(`${b}`));
    const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
    t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
    const checked=order(checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics.map(d=>place(d.file,d)));
    const sites=Object.values(modules).reduce((count,text)=>count+text.split('"./locked.ts"').length-1,0);
    assert.equal(checked.length,sites,`${name}: ${JSON.stringify(checked)}`);
    assert.ok(checked.every(d=>d[3]==='ELN-MODULE-RESOLVE'),name);
    const language=createSurfaceLanguageService({root:s.root});
    t.after(()=>language.dispose());
    language.open(path.join(s.root,'App.eln'),app);
    const editor=[...language.diagnostics(path.join(s.root,'App.eln')),...language.javascriptDiagnostics()];
    assert.deepEqual(order(editor.map(d=>place(d.file,d))),checked,name);
    assert.deepEqual(order(Object.keys(modules).flatMap(file=>s.diagnostics(file).map(d=>place(path.join(s.root,file),d)))),checked,name);
  }
});

// Where check:project, the language service and the plugin report Elnor's
// diagnostics: by file (its real path, relative to the project), start,
// length and code. The plugin is asked about modules, named as the editor
// opened them.
function elnorSites(t,s,modules,entry='App.eln'){
  const real=file=>slash(path.relative(s.root,fs.realpathSync.native(file)));
  const sites=(list,fileOf)=>list.filter(d=>String(d.code).startsWith('ELN-')).map(d=>[real(fileOf(d)),d.start,d.length,d.code]).sort((a,b)=>`${a}`.localeCompare(`${b}`));
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const file=path.join(s.root,entry);
  const checked=sites(checkSurfaceProject(file,{outputDir}).diagnostics,d=>d.file);
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  language.open(file,fs.readFileSync(file,'utf8'));
  const editor=sites([...language.diagnostics(file),...language.javascriptDiagnostics()],d=>d.file);
  const plugin=sites(modules.flatMap(name=>s.diagnostics(name).map(d=>({...d,module:path.join(s.root,name)}))),d=>d.module);
  return {checked,editor,plugin};
}
// The sites of what reading the graph finds (ELN-MODULE-RESOLVE, ELN-IMPORT)
// and of component uses, with what the editor shows: the language service's
// and the plugin's, one marker for a code at a range, as VS Code shows them.
function graphSites(t,s,modules,entry='App.eln'){
  const graph=list=>list.filter(site=>['ELN-COMPONENT-USE','ELN-IMPORT','ELN-MODULE-RESOLVE'].includes(site[3]));
  const sites=elnorSites(t,s,modules,entry),[checked,editor,plugin]=[sites.checked,sites.editor,sites.plugin].map(graph);
  const shown=[...new Map([...editor,...plugin].map(site=>[JSON.stringify(site),site])).values()].sort((a,b)=>`${a}`.localeCompare(`${b}`));
  return {checked,editor,plugin,shown};
}
// Where they report a module they cannot read: ELN-MODULE-RESOLVE by file,
// start and length.
function unreadableSites(t,s,modules,entry='App.eln'){
  const only=list=>list.filter(site=>site[3]==='ELN-MODULE-RESOLVE').map(site=>site.slice(0,3));
  const {checked,editor,plugin}=elnorSites(t,s,modules,entry);
  return {checked:only(checked),editor:only(editor),plugin:only(plugin)};
}
const buttonApp=index=>`import {Button} from "${index}";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n`;
const reexportButton='export {default as Button} from "./Button.eln";\n';

// TypeScript refuses a relative module name inside an ambient module block,
// and loads nothing for it; neither does discovery.
test('a relative specifier inside an ambient module block is not followed, in check, the language service and the plugin',t=>{
  lockedRead(t);
  const s=service(t,{'ui/locked.ts':'export const x = 1;\n','ui/index.ts':reexportButton+'declare module "amb" { export * from "./locked.ts"; }\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
  const {checked,editor,plugin}=unreadableSites(t,s,['ui/index.ts']);
  assert.deepEqual(checked,[]);
  assert.deepEqual(editor,[]);
  assert.deepEqual(plugin,[]);
});

// TypeScript skips only the relative import and export declarations of an
// ambient module block. An import type or an import() call there it collects,
// as anywhere, and loads the file it names; so does discovery.
test('an import type or import() inside an ambient module block is followed, in check, the language service and the plugin',t=>{
  for(const [name,block] of [
    ['an import type',`declare module "amb" { export type T = import("./locked.ts").X; }\n`],
    ['a typeof import type',`declare module "amb" { export const v: typeof import("./locked.ts"); }\n`],
    ['an import() call',`declare module "amb" { const p = import("./locked.ts"); }\n`]]){
    t.mock.restoreAll();lockedRead(t);
    const index=reexportButton+block;
    const s=service(t,{'ui/locked.ts':'export const x = 1;\nexport type X = number;\n','ui/index.ts':index,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
    const {checked,editor,plugin}=unreadableSites(t,s,['ui/index.ts']);
    assert.deepEqual(checked,[['ui/index.ts',index.indexOf('./locked.ts'),'./locked.ts'.length]],name);
    assert.deepEqual(editor,checked,name);
    assert.deepEqual(plugin,checked,name);
  }
});

// A Surface file named there is a component use, or a missing component
// import, as at the top level of a module. The editor shows the language
// service's diagnostics and the plugin's. Compared: the sites of those codes
// and ELN-MODULE-RESOLVE. (Packaging's ELN-MODULE-DYNAMIC for an import() in
// a module a Surface file reaches is not: check:project stops at a missing
// Surface file, and the editor goes on.)
test('an import type or import() of a Surface file inside an ambient module block is reported, in check, the language service and the plugin',t=>{
  for(const [name,block,code] of [
    ['an import type of a Surface file',`declare module "./more.ts" { export type O = typeof import("./Other.eln"); }\n`,'ELN-COMPONENT-USE'],
    ['an import() of a Surface file',`declare module "./more.ts" { const p = import("./Other.eln"); }\n`,'ELN-COMPONENT-USE'],
    ['an import type of a missing Surface file',`declare module "./more.ts" { export type O = typeof import("./Gone.eln"); }\n`,'ELN-IMPORT'],
    ['an import() of a missing Surface file',`declare module "./more.ts" { const p = import("./Gone.eln"); }\n`,'ELN-IMPORT']]){
    // Other.eln is reached through nothing else.
    const index=files['ui/index.ts']+block;
    const s=service(t,{'ui/Other.eln':'component Other() {\n  ui {\n    span "o"\n  }\n}\n','ui/index.ts':index,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
    const {checked,plugin,shown}=graphSites(t,s,['ui/index.ts']);
    const specifier=/"(\.\/\w+\.eln)"\)/.exec(block)[1],quoted=code==='ELN-COMPONENT-USE';
    assert.deepEqual(plugin,[['ui/index.ts',index.indexOf(specifier)-(quoted?1:0),specifier.length+(quoted?2:0),code]],name);
    assert.deepEqual(checked,shown,`${name}: ${JSON.stringify(checked)}`);
  }
});

// TypeScript 5.9 takes import.defer() as an import() call: it loads the file
// named, and so discovery follows it. The program is in error all the same
// (TS18060 under Elnor's module setting); what it names is reported as for
// import().
test('an import.defer() call is followed as import() is, in check, the language service and the plugin',t=>{
  const [major,minor]=ts.versionMajorMinor.split('.').map(Number);
  if(major===5&&minor<9){skipForEnvironment(t,import.meta.url,`TypeScript ${ts.version} has no import.defer()`);return;}
  for(const [name,call,code] of [
    ['a Surface file','import.defer("./Other.eln")','ELN-COMPONENT-USE'],
    ['a missing Surface file','import.defer("./Gone.eln")','ELN-IMPORT'],
    ['an unreadable module','import.defer("./locked.ts")','ELN-MODULE-RESOLVE']]){
    t.mock.restoreAll();lockedRead(t);
    const index=reexportButton+`export const p = () => ${call};\n`;
    const s=service(t,{'ui/Other.eln':'component Other() {\n  ui {\n    span "o"\n  }\n}\n','ui/locked.ts':'export const x = 1;\n','ui/index.ts':index,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
    const {checked,plugin,shown}=graphSites(t,s,['ui/index.ts']);
    const specifier=/"([^"]+)"/.exec(call)[1],quoted=code==='ELN-COMPONENT-USE';
    const site=['ui/index.ts',index.indexOf(specifier)-(quoted?1:0),specifier.length+(quoted?2:0),code];
    assert.deepEqual(plugin,[site],name);
    assert.deepEqual(checked,shown,`${name}: ${JSON.stringify(checked)}`);
  }
});

// An import or export declaration nested in a block, other than an ambient
// module's, names no module: TypeScript refuses it and loads nothing for it,
// and discovery does not follow it.
test('a declaration nested in declare global or a namespace is not followed, in check, the language service and the plugin',t=>{
  for(const [name,block] of [
    ['a re-export inside declare global','declare global { export * from "./locked.ts"; }\n'],
    ['a re-export inside declare namespace','declare namespace N { export * from "./locked.ts"; }\n'],
    ['an import inside a namespace','namespace N { import {x} from "./locked.ts"; }\n'],
    ['a re-export of a missing Surface file inside a namespace','declare namespace N { export {default as Gone} from "./Gone.eln"; }\n']]){
    t.mock.restoreAll();lockedRead(t);
    const s=service(t,{'ui/locked.ts':'export const x = 1;\n','ui/index.ts':reexportButton+block,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
    const {checked,editor,plugin}=elnorSites(t,s,['ui/index.ts']);
    assert.deepEqual(checked,[],name);
    assert.deepEqual(editor,[],name);
    assert.deepEqual(plugin,[],name);
  }
});

// Discovery follows a declaration file a module names, and the modules it
// names in turn; the plugin reports there too.
test('an unreadable module a declaration file names is reported there, in check, the language service and the plugin',t=>{
  lockedRead(t);
  const s=service(t,{'ui/locked.ts':'export const x = 1;\n','ui/types.d.ts':'export {x} from "./locked.ts";\nexport type T = string;\n',
    'ui/index.ts':reexportButton+'export type {T} from "./types.d.ts";\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts','ui/types.d.ts']});
  const {checked,editor,plugin}=unreadableSites(t,s,['ui/index.ts','ui/types.d.ts']);
  assert.deepEqual(checked,[['ui/types.d.ts','export {x} from "'.length,'./locked.ts'.length]]);
  assert.deepEqual(editor,checked);
  assert.deepEqual(plugin,checked);
});

// A link to a directory: a junction on Windows, which needs no privilege, and
// a directory symbolic link elsewhere. Whether it was made.
function linkDirectory(target,link){
  try{fs.symlinkSync(target,link,process.platform==='win32'?'junction':'dir');return true;}catch{return false;}
}
// Discovery resolves a specifier from the real path of the module that names
// it, as Node does; so does the plugin, for a module opened through a link.
test('a module opened through a linked directory resolves ../ from its real path, in check, the language service and the plugin',t=>{
  lockedRead(t);
  const s=service(t,{'locked.ts':'export const x = 1;\n','shared/lib.ts':'export {x} from "../locked.ts";\n','ui/index.ts':reexportButton+'export * from "./linked/lib.ts";\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts','ui/linked/lib.ts']});
  if(!linkDirectory(path.join(s.root,'shared'),path.join(s.root,'ui','linked'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  s.touch();
  const {checked,editor,plugin}=unreadableSites(t,s,['ui/linked/lib.ts']);
  assert.deepEqual(checked,[['shared/lib.ts','export {x} from "'.length,'../locked.ts'.length]]);
  assert.deepEqual(editor,checked);
  assert.deepEqual(plugin,checked);
});

// A package's file is decided from its real path, as check:project and the
// design decide it: under preserveSymlinks the program holds a linked
// workspace package by its node_modules path, and it stays the workspace's
// own code, whose TypeScript errors the plugin reports.
test('a linked package the program holds by its node_modules path is the workspace\'s own code',t=>{
  const s=service(t,{'packages/shared/package.json':JSON.stringify({name:'shared',type:'module',exports:'./index.ts'}),
    'packages/shared/index.ts':'export const bad: number = "x";\n','use.ts':'import {bad} from "shared";\nexport const b = bad;\n'},
  {roots:['use.ts'],options:{preserveSymlinks:true}});
  fs.mkdirSync(path.join(s.root,'node_modules'));
  if(!linkDirectory(path.join(s.root,'packages','shared'),path.join(s.root,'node_modules','shared'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  s.touch();
  const held=s.ls.getProgram().getSourceFiles().map(source=>source.fileName).filter(name=>name.endsWith('/index.ts'));
  assert.deepEqual(held,[s.file('node_modules/shared/index.ts')]);
  assert.deepEqual(s.codes('node_modules/shared/index.ts'),[2322]);
});

// A path through links that lead back to each other cannot be read (ELOOP).
test('a module behind a link loop is reported, in check, the language service and the plugin',t=>{
  const s=service(t,{'ui/index.ts':reexportButton+'export * from "./ja/lib.ts";\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
  if(!linkDirectory(path.join(s.root,'ui','jb'),path.join(s.root,'ui','ja'))||!linkDirectory(path.join(s.root,'ui','ja'),path.join(s.root,'ui','jb'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  s.touch();
  const {checked,editor,plugin}=unreadableSites(t,s,['ui/index.ts']);
  const index=reexportButton+'export * from "./ja/lib.ts";\n';
  assert.deepEqual(checked,[['ui/index.ts',index.indexOf('./ja/lib.ts'),'./ja/lib.ts'.length]]);
  assert.deepEqual(editor,checked);
  assert.deepEqual(plugin,checked);
});

// A module behind a directory the user cannot enter, or one whose real path
// the system will not give (Windows refuses it for a file denied to all), is
// reported where it is named, as any module that cannot be read: finding its
// real path stops at the last parent that has one. Real permissions: icacls
// on Windows, chmod elsewhere, undone before the project is removed.
test('a module behind a directory the user cannot enter is reported, in check, the language service and the plugin',t=>{
  for(const [name,denied,specifier] of [['a directory the user cannot enter','ui/locked','./locked/lib.ts'],['a file denied to all','ui/locked/lib.ts','./locked/lib.ts']]){
    const index=reexportButton+`export * from "${specifier}";\n`;
    const s=service(t,{'ui/locked/lib.ts':'export const x = 1;\n','ui/index.ts':index,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts']});
    const target=path.join(s.root,denied),lib=path.join(s.root,'ui','locked','lib.ts');
    const directory=fs.statSync(target).isDirectory();
    if(process.platform==='win32')execFileSync('icacls',[target,'/deny',`*S-1-1-0:${directory?'(OI)(CI)(F)':'(F)'}`],{stdio:'ignore'});
    else fs.chmodSync(target,0);
    try{
      let open=true;
      try{fs.readFileSync(lib);}catch{open=false;}
      if(open){skipForEnvironment(t,import.meta.url,`the user can still read through ${denied}`);continue;}
      const {checked,editor,plugin}=unreadableSites(t,s,['ui/index.ts']);
      assert.deepEqual(checked,[['ui/index.ts',index.indexOf(specifier),specifier.length]],name);
      assert.deepEqual(editor,checked,name);
      assert.deepEqual(plugin,checked,name);
    }finally{
      if(process.platform==='win32')execFileSync('icacls',[target,'/remove:d','*S-1-1-0'],{stdio:'ignore'});
      else fs.chmodSync(target,directory?0o755:0o644);
    }
  }
});

// A missing Surface file a declaration file names is ELN-IMPORT there, as in
// any module discovery reads, though TypeScript checks no declaration file
// under skipLibCheck; once, when a project checks it.
test('a missing .eln a declaration file names is ELN-IMPORT, in check, the language service and the plugin',t=>{
  const types='export {default as Gone} from "./Gone.eln";\nexport type T = typeof import("./Lost.eln");\n';
  for(const skipLibCheck of [true,false]){
    const s=service(t,{'ui/types.d.ts':types,'ui/index.ts':reexportButton+'export type {T} from "./types.d.ts";\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts','ui/types.d.ts'],options:{skipLibCheck}});
    const {checked,plugin,shown}=graphSites(t,s,['ui/index.ts','ui/types.d.ts']);
    assert.deepEqual(checked,['./Gone.eln','./Lost.eln'].map(name=>['ui/types.d.ts',types.indexOf(name),name.length,'ELN-IMPORT']),String(skipLibCheck));
    assert.deepEqual(plugin,checked,String(skipLibCheck));
    assert.deepEqual(shown,checked,String(skipLibCheck));
    assert.deepEqual(s.diagnostics('ui/types.d.ts').filter(d=>d.code===2307),[],String(skipLibCheck));
  }
});

// An unparseable Surface file is reported by check:project in that file, and
// by the language service there too (no module owns it). The plugin leaves the
// file unresolved, as check:project's program has nothing to load for it, and
// reports nothing at the places that name it: an import type, an import()
// call, a declaration file's declarations, whether TypeScript checks that
// file or not (skipLibCheck).
test('an unparseable .eln named by an import type, an import() call or a declaration file is ELN-PARSE in that file, in check, the language service and the plugin',t=>{
  for(const [name,file,module,options] of [
    ['an import type','ui/types.ts','export type T = typeof import("./Broken.eln");\n',{}],
    ['an import() call','ui/types.ts','export const p = () => import("./Broken.eln");\n',{}],
    ['a declaration file re-export','ui/types.d.ts','export {default as Broken} from "./Broken.eln";\n',{}],
    ['a declaration file re-export, checked','ui/types.d.ts','export {default as Broken} from "./Broken.eln";\n',{skipLibCheck:false}],
    ['a declaration file import type','ui/types.d.ts','export type T = typeof import("./Broken.eln");\n',{}],
    ['a declaration file import type, checked','ui/types.d.ts','export type T = typeof import("./Broken.eln");\n',{skipLibCheck:false}]]){
    const index=reexportButton+(file.endsWith('.d.ts')?'export type {} from "./types.d.ts";\n':'export * from "./types.ts";\n');
    const s=service(t,{'ui/Broken.eln':'component (\n',[file]:module,'ui/index.ts':index,'App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts',file],options});
    const parse=list=>list.filter(site=>site[3]==='ELN-PARSE-COMPONENT');
    const sites=elnorSites(t,s,['ui/index.ts',file]),[checked,editor,plugin]=[sites.checked,sites.editor,sites.plugin].map(parse);
    assert.deepEqual(checked,[['ui/Broken.eln',0,1,'ELN-PARSE-COMPONENT']],name);
    assert.deepEqual({editor,plugin},{editor:checked,plugin:[]},name);
    assert.deepEqual(s.diagnostics(file).map(d=>d.code),[],name);
  }
});

// A Surface file is named from the real path of the module that names it, as
// discovery and the build name it: for a module opened through a linked
// directory, ../ leads elsewhere than from where it was opened.
test('a module opened through a linked directory names its Surface files from its real path, in check, the language service and the plugin',t=>{
  const component=name=>`component ${name}(label: string) {\n  ui {\n    span label\n  }\n}\n`;
  for(const [name,lib,extra] of [
    ['missing from the real path only','export {default as Gone} from "../Gone.eln";\n',{'ui/Gone.eln':component('Gone')}],
    ['missing from the opened path only','export {default as Gone} from "../Gone.eln";\n',{'Gone.eln':component('Gone')}],
    ['a component used, from the real path','import O from "../Odd.eln";\nexport const use = O;\n',{'Odd.eln':component('Odd'),'ui/Odd.eln':component('Odd')}],
    ['a component used that only the real path reaches','import O from "../Odd.eln";\nexport const use = O;\n',{'Odd.eln':component('Odd')}],
    ['unparseable from the real path only','export {default as Odd} from "../Odd.eln";\n',{'Odd.eln':'component (\n','ui/Odd.eln':component('Odd')}],
    ['unparseable from the opened path only','export {default as Odd} from "../Odd.eln";\n',{'ui/Odd.eln':'component (\n','Odd.eln':component('Odd')}]]){
    const s=service(t,{...extra,'shared/lib.ts':lib,'ui/index.ts':reexportButton+'export * from "./linked/lib.ts";\n','App.eln':buttonApp('./ui/index.ts')},{roots:['ui/index.ts','ui/linked/lib.ts']});
    if(!linkDirectory(path.join(s.root,'shared'),path.join(s.root,'ui','linked'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
    s.touch();
    const {checked,plugin,shown}=graphSites(t,s,['ui/linked/lib.ts']);
    assert.deepEqual(plugin,checked,name);
    assert.deepEqual(shown,checked,name);
    // The same message: a component is named by its path from the module.
    const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
    t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
    const all=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
    const messages=list=>list.filter(d=>['ELN-IMPORT','ELN-COMPONENT-USE'].includes(d.code)).map(d=>typeof d.message==='string'?d.message:text(d));
    assert.deepEqual(messages(s.diagnostics('ui/linked/lib.ts')),messages(all),name);
    // An unparseable Surface file: check:project reports it in that file, from
    // the real path only, and the plugin nothing at the specifier that names
    // it, by either path.
    assert.equal(all.some(d=>d.code==='ELN-PARSE-COMPONENT'),name==='unparseable from the real path only',name);
    assert.deepEqual(s.diagnostics('ui/linked/lib.ts').filter(d=>String(d.code).startsWith('ELN-PARSE')||d.code===2305||d.code===2307),[],name);
  }
});

// A path to a declaration file, by any name TypeScript gives one (x.d.ts, or
// x.d.a.b.ts for an arbitrary extension), is refused: it has no executable
// source. That refusal hides nothing a tag naming one of its types reports.
test('a refused path to a dotted declaration file keeps the tag error, in check and the editor',t=>{
  const s=service(t,{'ui/kinds.d.a.b.ts':'export interface Kind { a: string }\nexport declare const k: number;\n',
    'App.eln':'import Button from "./ui/Button.eln";\nimport {Kind, k} from "./ui/kinds.d.a.b.ts";\ncomponent App() {\n  ui {\n    Button label=(String(k))\n    Kind\n  }\n}\n'},{roots:[]});
  const {checked,editor}=checkAndEditor(t,s,[]);
  assert.ok(checked.some(d=>d[2]==='ELN-MODULE-PATH'),JSON.stringify(checked));
  assert.ok(checked.some(d=>d[2]==='ELN-COMPONENT-IMPORT'),JSON.stringify(checked));
  const codes=list=>list.map(([file,,code])=>`${file}:${code}`).sort();
  assert.deepEqual(codes(editor),codes(checked));
});

// What check:project reports for a Surface entry, and what the editor shows:
// the Surface language service's diagnostics (the entry's and the linking
// errors of JavaScript modules) with the plugin's in the given modules, by
// file, line and code.
function checkAndEditor(t,s,modules,entry='App.eln'){
  const order=list=>list.sort((a,b)=>`${a}`.localeCompare(`${b}`));
  const relative=file=>slash(path.relative(s.root,file));
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=order(checkSurfaceProject(path.join(s.root,entry),{outputDir}).diagnostics.map(d=>[relative(d.file),d.line,d.code]));
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  const file=path.join(s.root,entry);
  language.open(file,fs.readFileSync(file,'utf8'));
  const plugin=modules.flatMap(name=>s.diagnostics(name).map(d=>[name,d.file.getLineAndCharacterOfPosition(d.start).line+1,typeof d.code==='number'?`TS${d.code}`:d.code]));
  const editor=order([...[...language.diagnostics(file),...language.javascriptDiagnostics()].map(d=>[relative(d.file),d.line,d.code]),...plugin]);
  return {checked,editor,plugin};
}

// Elnor refuses a CommonJS index by its path; the plugin, which resolves the
// Surface file in it, reports nothing there.
test('a .cjs or .cts index gives only ELN-MODULE-PATH, in check, the language service and the plugin',t=>{
  for(const extension of ['cjs','cts'])for(const behind of [false,true]){
    const index=`ui/index.${extension}`,via=behind?'./ui/index.ts':`./${index}`;
    const s=service(t,{[index]:'export {default as Button} from "./Button.eln";\n',...(behind?{'ui/index.ts':`export {Button} from "./index.${extension}";\n`}:{}),
      'App.eln':`import {Button} from "${via}";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n`});
    const {checked,editor,plugin}=checkAndEditor(t,s,behind?[index,'ui/index.ts']:[index]);
    assert.deepEqual(checked,[['App.eln',1,'ELN-MODULE-PATH']],index);
    assert.deepEqual(plugin,[],index);
    assert.deepEqual(editor,checked,index);
  }
});

// Only a module Elnor refuses through a value import stands for what follows
// from it. A CommonJS module reached through types alone is checked as any
// other module, and a tag naming one of its types is told so.
test('a CommonJS module reached only through types keeps its errors, in check, the language service and the plugin',t=>{
  const app=(header,ui='Button label="Ready"')=>`${header}\ncomponent App(t?: T) {\n  ui {\n    ${ui}\n  }\n}\n`.replace('(t?: T)',header.includes('type {T}')?'(t?: T)':'()');
  const button='export {default as Button} from "./Button.eln";\n';
  for(const [name,files,modules,codes] of [
    ['a .cts module a TypeScript index imports as a type',{'ui/index.ts':button+'import type {T} from "./types.cts";\nexport type {T};\n','ui/types.cts':'export type T = Missing;\nexport const bad: number = "x";\n',
      'App.eln':app('import {Button} from "./ui/index.ts";')},['ui/index.ts','ui/types.cts'],['TS2304','TS2322']],
    ['a .cjs module a JavaScript index names in a JSDoc type',{'ui/kit.js':button+'/** @typedef {import("./types.cjs").T} T */\n','ui/types.cjs':'export {nothing};\n',
      'App.eln':app('import {Button} from "./ui/kit.js";')},['ui/kit.js','ui/types.cjs'],['TS2304']],
    ['a .cts module a Surface header imports as a type',{'ui/types.cts':'export type T = Missing;\n','App.eln':app('import {Button} from "./ui/index.ts";\nimport type {T} from "./ui/types.cts";')},
      ['ui/index.ts','ui/types.cts'],['TS2304']],
    ['a tag naming a type a TypeScript index re-exports from a .cts module',{'ui/index.ts':button+'export type {Kind} from "./kinds.cts";\n','ui/kinds.cts':'export interface Kind { a: string }\n',
      'App.eln':app('import {Button, Kind} from "./ui/index.ts";','Button label="Ready"\n    Kind')},['ui/index.ts','ui/kinds.cts'],['ELN-COMPONENT-IMPORT']]]){
    const s=service(t,files,{roots:modules});
    const {checked,editor}=checkAndEditor(t,s,modules);
    for(const code of codes)assert.ok(checked.some(d=>d[2]===code),`${name}: ${JSON.stringify(checked)}`);
    assert.ok(!checked.some(d=>d[2]==='ELN-MODULE-PATH'),name);
    assert.deepEqual(editor,checked,name);
  }
});

test('a missing .eln named by import() or an import type is ELN-IMPORT, as check:project reports it',t=>{
  const index='export const x = 1;\nexport const load = () => import("./Gone.eln");\nexport type L = typeof import("./Lost.eln");\n';
  const s=service(t,{'ui/lazy.ts':index,'App.eln':'import {x} from "./ui/lazy.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n'},{roots:['ui/lazy.ts']});
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
  assert.deepEqual(checked.map(d=>[d.code,d.line]),[['ELN-IMPORT',2],['ELN-IMPORT',3]]);
  assert.deepEqual(s.diagnostics('ui/lazy.ts').map(d=>[d.code,d.start,d.length,text(d)]),checked.map(d=>[d.code,d.start,d.length,d.message]));
});

test('a component\'s props reach an importer',t=>{
  const app='import {Button} from "./ui/index.ts";\nButton({label: 1});\nButton({label: "a", tone: "quiet"});\n';
  const s=service(t,{'app.ts':app});
  const found=s.diagnostics('app.ts');
  const types=found.filter(d=>typeof d.code==='number');
  assert.deepEqual(types.map(d=>[d.code,d.start]),[[2322,app.indexOf('label: 1')],[2322,app.indexOf('tone:')]]);
  assert.match(text(types[1]),/'Tone \| undefined'/,'the prop type comes from the header import');
  const uses=found.filter(d=>d.code==='ELN-COMPONENT-USE');
  assert.deepEqual(uses.map(d=>d.start),[app.indexOf('Button({'),app.lastIndexOf('Button({')]);
  assert.equal(uses[0].source,'elnor');
  assert.equal(uses[0].category,ts.DiagnosticCategory.Error);
  assert.match(text(uses[0]),/'Button' is the Surface component \.\/ui\/Button\.eln/);
});

test('go-to-definition reaches the .eln file',t=>{
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts','ui/index.ts']});
  const component=button.indexOf('Button(');
  for(const [name,offset] of [['app.ts',s.at('app.ts','{Button}',1)],['ui/index.ts',s.at('ui/index.ts','default',1)]]){
    const definitions=s.ls.getDefinitionAtPosition(s.file(name),offset);
    assert.ok(definitions?.length,name);
    for(const definition of definitions){
      if(definition.fileName.endsWith('.ts'))continue; // the alias in the index
      assert.equal(definition.fileName,s.file('ui/Button.eln'));
      assert.deepEqual(definition.textSpan,{start:component,length:'Button'.length});
    }
    const bound=s.ls.getDefinitionAndBoundSpan(s.file(name),offset);
    assert.ok(bound.definitions.some(d=>d.fileName===s.file('ui/Button.eln')),name);
    // Nothing points into the contract text that stands in for the component.
    assert.deepEqual(bound.definitions.filter(d=>d.fileName===s.file('ui/Button.eln')).map(d=>d.textSpan),[{start:component,length:'Button'.length}],name);
  }
});

// Through a link to the workspace (a junction, a symbolic link, a subst
// drive), a Surface file is named by the path the project was opened by, as
// the language service names it: its real path would open it a second time,
// outside the workspace the editor knows.
test('go-to-definition names the .eln file by the opened path of a workspace opened through a link, as the language service does',t=>{
  const app='import {Button} from "./ui/index.ts";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n','App.eln':app},{roots:['app.ts','ui/index.ts'],linked:true});
  if(!s){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  const target=s.file('ui/Button.eln'),component=button.indexOf('Button(');
  for(const [name,offset] of [['app.ts',s.at('app.ts','{Button}',1)],['ui/index.ts',s.at('ui/index.ts','default',1)]]){
    const surface=s.ls.getDefinitionAtPosition(s.file(name),offset).filter(d=>d.fileName.endsWith('.eln'));
    assert.deepEqual(surface.map(d=>[d.fileName,d.textSpan.start]),[[target,component]],name);
    const bound=s.ls.getDefinitionAndBoundSpan(s.file(name),offset).definitions.filter(d=>d.fileName.endsWith('.eln'));
    assert.deepEqual(bound.map(d=>d.fileName),[target],name);
  }
  // The language service, asked from a Surface file of that workspace.
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  const file=path.join(s.root,'App.eln');
  language.open(file,app);
  const definitions=language.definitions(file,app.indexOf('Button label')).filter(d=>d.file.endsWith('.eln'));
  assert.deepEqual(definitions.map(d=>[slash(d.file),d.start]),[[target,component]]);
});

// The project directory may itself be a link inside the workspace (W/app to
// W/pkg). The language service names a Surface file under the workspace root;
// the plugin, given that root by the extension, by the same rule.
test('go-to-definition names the .eln file as the language service does when the project directory is a link inside the workspace',t=>{
  const workspace=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-ts-plugin-'));
  t.after(()=>{removeLink(path.join(workspace,'app'));fs.rmSync(workspace,{recursive:true,force:true});});
  const app='import {Button} from "./ui/index.ts";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  const layout={'package.json':files['package.json'],'ui/tone.ts':files['ui/tone.ts'],'ui/Button.eln':button,'ui/index.ts':reexportButton,'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n','App.eln':app};
  for(const [name,text] of Object.entries(layout)){const file=path.join(workspace,'pkg',name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);}
  if(!linkDirectory(path.join(workspace,'pkg'),path.join(workspace,'app'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  const opened=slash(path.join(workspace,'app'));
  const host={getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>[`${opened}/app.ts`],getScriptVersion:()=>'1',getProjectVersion:()=>'1',
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>opened,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,
    readDirectory:ts.sys.readDirectory,directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,realpath:ts.sys.realpath,
    useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames};
  const plugin=init({typescript:ts});
  plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:workspace});
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{markAsDirty(){},refreshDiagnostics(){}},config:{}});
  t.after(()=>ls.dispose());
  const fromPlugin=ls.getDefinitionAtPosition(`${opened}/app.ts`,layout['app.ts'].indexOf('{Button}')+1).filter(d=>d.fileName.endsWith('.eln')).map(d=>slash(d.fileName));
  const language=createSurfaceLanguageService({root:workspace});
  t.after(()=>language.dispose());
  const file=path.join(workspace,'app','App.eln');
  language.open(file,app);
  const fromLanguage=language.definitions(file,app.indexOf('Button label')).filter(d=>d.file.endsWith('.eln')).map(d=>slash(d.file));
  assert.equal(fromLanguage.length,1);
  assert.deepEqual(fromPlugin,fromLanguage);
});

// The extension forwards a buffer by the path VS Code opened, which in a
// workspace opened through a link may be either path of the file. A buffer
// reaches the plugin, and is dropped, by either path, as a saved file does.
test('an unsaved Surface buffer reaches the plugin by either path of a workspace opened through a link',t=>{
  const app='import {Button} from "./ui/index.ts";\nexport const props: Parameters<typeof Button>[0] = {label: "a"};\n';
  const s=service(t,{'app.ts':app},{roots:['app.ts'],linked:true});
  if(!s){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  const types=()=>s.codes('app.ts').filter(code=>code!=='ELN-COMPONENT-USE');
  const numeric=button.replace('label: string','label: number');
  assert.deepEqual(types(),[]);
  for(const [name,root] of [['the opened path',s.root],['the real path',s.real]]){
    s.plugin.onConfigurationChanged({surfaceDocuments:[{file:path.join(root,'ui','Button.eln'),text:numeric}]});
    assert.deepEqual(types(),[2322],name);
    s.plugin.onConfigurationChanged({surfaceDocuments:[]});
    assert.deepEqual(types(),[],name);
  }
  s.edit('ui/Button.eln',numeric);
  assert.deepEqual(types(),[2322],'a saved file');
});

test('typeof Button reports ELN-COMPONENT-USE',t=>{
  const app='import {Button} from "./ui/index.ts";\nexport type Props = Parameters<typeof Button>[0];\nexport {Button};\n';
  const s=service(t,{'app.ts':app});
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.indexOf('Button>')]]);
});

// As check:project reports it: a Surface file named by import() or an import
// type is a use of its component outside a re-export, at the specifier.
test('import() and import types of a Surface file report ELN-COMPONENT-USE',t=>{
  const app='export const load = () => import("./ui/Button.eln");\nexport type M = typeof import("./ui/Button.eln");\nexport type P = typeof import("./ui/Button.eln").default;\n';
  const s=service(t,{'app.ts':app});
  const specifier='"./ui/Button.eln"',at=line=>app.split('\n').slice(0,line).join('\n').length+(line?1:0)+app.split('\n')[line].indexOf(specifier);
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start,d.length]),[0,1,2].map(line=>['ELN-COMPONENT-USE',at(line),specifier.length]));
});

test('import() and import types of a module whose default is a component report only what they read',t=>{
  const app='export const n: import("./ui/lib.ts").Helper = 1;\nexport type H = typeof import("./ui/lib.ts").helper;\nexport type B = typeof import("./ui/lib.ts").default;\n';
  const s=service(t,{'app.ts':app,'ui/lib.ts':'export {default} from "./Button.eln";\nexport type Helper = number;\nexport const helper = 1;\n'},{roots:['app.ts']});
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.lastIndexOf('default')]]);
});

test('a component read from a namespace by a literal key or a destructuring reports ELN-COMPONENT-USE',t=>{
  const app='import * as ui from "./ui/index.ts";\nexport const a = ui["Button"];\nexport const {Button} = ui;\nexport type T = (typeof ui)["Button"];\nexport const load = () => import("./ui/index.ts").then(m => m["Button"]);\nexport const f = ui["formatDate"];\n';
  const s=service(t,{'app.ts':app},{roots:['app.ts']});
  const at=(text,from=0)=>app.indexOf(text,from);
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start]),
    [['ELN-COMPONENT-USE',at('"Button"')],['ELN-COMPONENT-USE',at('{Button}')+1],['ELN-COMPONENT-USE',at('"Button"',at('typeof ui'))],['ELN-COMPONENT-USE',at('"Button"',at('m =>'))]]);
});

test('a destructuring assignment reads a component, a rest element does not',t=>{
  const app='import * as ui from "./ui/index.ts";\nlet Button: unknown, x: unknown;\n({Button} = ui);\n({Button: x} = ui);\n({"Button": x} = ui);\n({["Button"]: x} = ui);\n({"formatDate": x} = ui);\nexport const {...Card} = ui;\n{ const {formatDate, ...Card} = ui; void Card; }\nexport {Button, x};\n';
  const s=service(t,{'app.ts':app},{roots:['app.ts']});
  // A rest element named like a component (Card) reads no member by that name.
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.indexOf('{Button} =')+1],['ELN-COMPONENT-USE',app.indexOf('{Button: x}')+1],
    ['ELN-COMPONENT-USE',app.indexOf('{"Button"')+1],['ELN-COMPONENT-USE',app.indexOf('["Button"]')+1]]);
});

test('a destructuring default that holds a component is a use',t=>{
  for(const name of ['defaults.ts','defaults.js']){
    const declare=local=>name.endsWith('.ts')?`let ${local}: unknown;`:`let ${local};`;
    const app=`import * as ui from "./ui/index.ts";\nconst [...[{Button} = ui]] = [];\n{ const {a: {Button} = {Button: 1}} = {}; void Button; }\n${declare('B')} [{Button: B} = {}] = [ui];\n`;
    const s=service(t,{[name]:app},{roots:[name]});
    const codes=s.diagnostics(name).filter(d=>typeof d.code==='string');
    assert.deepEqual(codes.map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.indexOf('Button} = ui')],['ELN-COMPONENT-USE',app.indexOf('Button: B')]],name);
  }
});

test('a destructuring assignment through a spread never turns component checks off',t=>{
  for(const name of ['spread.ts','spread.js']){
    const declare=local=>name.endsWith('.ts')?`let ${local}: unknown;`:`let ${local};`;
    const app=`import * as ui from "./ui/index.ts";
let length = 0; [...{length}] = [ui];
${declare('Button')} [...[{Button}]] = [ui];
let first; [first, ...{1: {Button}}] = [1, ui]; [first, ...{0: {Button}}] = [1, ui]; [first, {"Button": first}] = [ui];
export const y = ui.Button;
`;
    const s=service(t,{[name]:app},{roots:[name]});
    const codes=s.diagnostics(name).filter(d=>typeof d.code==='string');
    // Only the rest at its own index 0 reads the namespace; index 1 of the
    // rest and the element past the tuple's end read nothing.
    assert.deepEqual(codes.map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.indexOf('{Button}]]')+1],
      ['ELN-COMPONENT-USE',app.indexOf('{0: {Button}}')+5],['ELN-COMPONENT-USE',app.lastIndexOf('Button')]],name);
  }
});

// Before TypeScript 5.5 there are no JSDoc @import tags, nor ts.isJSDocImportTag.
test('the plugin checks component uses with a TypeScript that has no isJSDocImportTag',t=>{
  const {isJSDocImportTag,...older}=ts;
  const app='import {Button} from "./ui/index.ts";\nexport type Props = Parameters<typeof Button>[0];\nexport {Button};\n';
  const s=service(t,{'app.ts':app},{typescript:older});
  assert.deepEqual(s.diagnostics('app.ts').map(d=>[d.code,d.start]),[['ELN-COMPONENT-USE',app.indexOf('Button>')]]);
});

// Elnor's checks walk every identifier of a module: a program without Surface
// files is never walked, and an unchanged program is walked once per module.
test('the plugin walks a module once per program and never without Surface files',t=>{
  let walks=0;
  const typescript=Object.create(ts,{forEachChild:{value:(...args)=>{walks++;return ts.forEachChild(...args);}}});
  const plain=service(t,{'plain.ts':'export function twice(value: number) { return value * 2; }\n'},{roots:['plain.ts'],typescript});
  assert.deepEqual(plain.codes('plain.ts'),[]);
  assert.deepEqual(plain.codes('plain.ts'),[]);
  assert.equal(walks,0);
  const app='import {Button} from "./ui/index.ts";\nexport type Props = Parameters<typeof Button>[0];\n';
  const s=service(t,{'app.ts':app},{typescript});
  assert.deepEqual(s.codes('app.ts'),['ELN-COMPONENT-USE']);
  const first=walks;
  assert.ok(first>0);
  assert.deepEqual(s.codes('app.ts'),['ELN-COMPONENT-USE']);
  assert.equal(walks,first);
  // A new program is checked again.
  s.edit('app.ts',app.replace('export type Props = Parameters<typeof Button>[0];\n','export {Button};\n'));
  assert.deepEqual(s.codes('app.ts'),[]);
  assert.ok(walks>first);
});

test('editing the .eln changes the contract, on disk and in an open editor',t=>{
  const app='import {Button} from "./ui/index.ts";\nexport const props: Parameters<typeof Button>[0] = {label: "a"};\n';
  const s=service(t,{'app.ts':app});
  const types=()=>s.codes('app.ts').filter(code=>code!=='ELN-COMPONENT-USE');
  assert.deepEqual(types(),[]);
  s.edit('ui/Button.eln',button.replace('label: string','label: number'));
  assert.deepEqual(types(),[2322]);
  // An unsaved buffer, as the extension forwards it, takes precedence over disk.
  s.plugin.onConfigurationChanged({surfaceDocuments:[{file:path.join(s.root,'ui/Button.eln'),text:button}]});
  assert.deepEqual(types(),[]);
  s.plugin.onConfigurationChanged({surfaceDocuments:[]});
  assert.deepEqual(types(),[2322]);
});

// check:project's program has nothing to load for a Surface file that does
// not parse, and reports the parse error in that file. The plugin leaves the
// file unresolved: what the module imports from it is any, so no error follows
// (no missing default export), and the parse error is not repeated at the
// import. Once the file parses, it resolves again.
test('an unparseable .eln stays unresolved, and nothing follows from it',t=>{
  const module='export {default as Broken} from "./Broken.eln";\nimport B from "./Broken.eln";\nexport const p: Parameters<typeof B>[0] = {label: 1};\n';
  const s=service(t,{'ui/Broken.eln':'component (\n','ui/broken.ts':module});
  assert.deepEqual(s.diagnostics('ui/broken.ts').map(d=>[d.code,text(d)]),[]);
  s.edit('ui/Broken.eln','component Broken(label: string) {\n  ui {\n    span label\n  }\n}\n');
  assert.deepEqual(s.codes('ui/broken.ts'),[2322,'ELN-COMPONENT-USE']);
});

// The server does not check JavaScript without checkJs. The linking errors
// check:project reports in JavaScript modules come from the Surface language
// service, which the extension publishes; the plugin does not repeat them.
// What reading the graph finds there (a missing Surface file) needs no
// checker: the plugin reports it in every module discovery reads.
test('the plugin reports component uses and graph errors in JavaScript and leaves linking errors to the Surface language service',t=>{
  const s=service(t,{
    'ui/a.js':'export {default as Button} from "./Button.eln";\n',
    'ui/b.js':'export {default as Button} from "./Card.eln";\n',
    'ui/index.js':'export {default as Missing} from "./Mising.eln";\nexport * from "./a.js";\nexport * from "./b.js";\n',
    'use.js':'import {Button} from "./ui/a.js";\nexport const value = Button;\n',
    'App.eln':'import {shout} from "./helpers.js";\n\ncomponent App(label: string) {\n  ui {\n    span (shout(label))\n  }\n}\n',
    'helpers.js':'export * from "./nowhere.js";\nexport const shout = (text) => text + "!";\n',
  },{roots:['ui/index.js','use.js','helpers.js']});
  assert.deepEqual(s.codes('ui/index.js'),['ELN-IMPORT']);
  assert.deepEqual(s.codes('helpers.js'),[]);
  assert.deepEqual(s.codes('use.js'),['ELN-COMPONENT-USE']);
});

// A server host that counts directory walks and keeps its directory watchers.
function countingHost(){
  const counts={walks:0},watchers=[];
  const make=()=>({...ts.sys,
    getDirectories:directory=>{counts.walks++;return ts.sys.getDirectories(directory);},
    readDirectory:(...args)=>{counts.walks++;return ts.sys.readDirectory(...args);},
    watchDirectory:(directory,callback,recursive)=>{watchers.push({directory,callback,recursive});return {close(){}};},
    watchFile:()=>({close(){}})});
  return {counts,watchers,make};
}

test('the plugin never walks the project or watches a directory',async t=>{
  const server=countingHost();
  const s=service(t,{'App.eln':'import {shout} from "./helpers.js";\n\ncomponent App(label: string) {\n  ui {\n    span (shout(label))\n  }\n}\n',
    'helpers.js':'export * from "./nowhere.js";\nexport const shout = (text) => text + "!";\n',
    'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['helpers.js','app.ts'],serverHost:()=>server.make()});
  for(let i=0;i<3;i++){s.codes('helpers.js');s.codes('app.ts');s.codes('ui/index.ts');}
  // Anything left for later would have run by now.
  await new Promise(resolve=>setTimeout(resolve,50));
  s.codes('helpers.js');
  assert.equal(server.counts.walks,0);
  assert.deepEqual(server.watchers,[]);
});

// Whether a module's project is Elnor's is decided by a few reads, whatever
// the size of the workspace: its project's manifest and elnor.json, and the
// module's own directory and those above it up to the project's. No
// directory below is read, and none is watched. The plugin is loaded in
// every TypeScript workspace, so one that is not Elnor's still pays those
// reads on every request, once for each directory that holds a module of
// the program (see the next test).
test('a large workspace that is not Elnor\'s is decided without walking or watching its directories',t=>{
  const server=countingHost(),tree={};
  for(let i=0;i<300;i++){tree[`plain/src/feature${i}/deep/data.txt`]='';tree[`plain/.next/cache/${i}/chunk.txt`]='';tree[`plain/build/${i}/out.txt`]='';}
  const s=service(t,{'plain/package.json':'{"name":"plain","private":true,"type":"module"}\n',
    'plain/src/main.ts':'import "missingpkg";\nexport const a: number = 1;\n',...tree},{roots:['plain/src/main.ts'],serverHost:()=>server.make()});
  const read=[],readdir=fs.readdirSync;
  fs.readdirSync=(directory,...rest)=>{read.push(slash(String(directory)));return readdir(directory,...rest);};
  try{for(let i=0;i<3;i++)assert.deepEqual(s.codes('plain/src/main.ts'),[]);}
  finally{fs.readdirSync=readdir;}
  // The module's directory and its project's, once a request each at most
  // (three requests, and the first resolution before them).
  const own=new Set([s.file('plain/src'),s.file('plain')].map(name=>name.toLowerCase()));
  assert.deepEqual(read.filter(directory=>!own.has(directory.toLowerCase())),[]);
  assert.ok(read.length<=8,JSON.stringify(read));
  assert.deepEqual(server.watchers,[]);
  assert.equal(server.counts.walks,0);
});

// What a request costs in a workspace that is not Elnor's grows with the
// directories its modules are in, never with the modules: each directory is
// listed once and asked for its package.json once, no module's real path is
// looked up, and a package's files, however many, cost one real path for
// the package. Sixty modules in three directories and forty declaration
// files of one package are decided by the reads of three directories and
// of the project's root.
test('a request in a workspace that is not Elnor\'s reads each directory once, whatever the number of modules',t=>{
  const tree={'plain/package.json':'{"name":"plain","private":true,"type":"module"}\n',
    'plain/node_modules/big/package.json':JSON.stringify({name:'big',version:'1.0.0',types:'./lib/m0.d.ts',main:'./lib/m0.js'}),'plain/node_modules/big/lib/m0.js':''};
  const directory=i=>`plain/src/feature${i%3}`;
  for(let i=0;i<60;i++){
    const next=i+1<60?`import {v${i+1}} from "../feature${(i+1)%3}/m${i+1}.ts";\n`:'import type {T0} from "big";\nexport const t: T0 = {a: 1};\n';
    tree[`${directory(i)}/m${i}.ts`]=`${next}export const v${i}: number = 1${i+1<60?`+v${i+1}`:''};\n`;
  }
  for(let i=0;i<40;i++)tree[`plain/node_modules/big/lib/m${i}.d.ts`]=`${i+1<40?`import type {T${i+1}} from "./m${i+1}.js";\n`:''}export type T${i} = {a: number${i+1<40?`; next?: T${i+1}`:''}};\n`;
  const s=service(t,tree,{roots:['plain/src/feature0/m0.ts']});
  assert.deepEqual(s.codes('plain/src/feature0/m0.ts'),[]);
  assert.equal(s.ls.getProgram().getSourceFiles().filter(source=>source.fileName.startsWith(s.file('plain/'))).length,100);
  const calls={readdirSync:[],existsSync:[],realpath:[],openSync:[]},originals={readdirSync:fs.readdirSync,existsSync:fs.existsSync,openSync:fs.openSync},native=fs.realpathSync.native;
  for(const [name,original] of Object.entries(originals))fs[name]=(target,...rest)=>{calls[name].push(slash(path.relative(s.root,String(target))));return original(target,...rest);};
  fs.realpathSync.native=(target,...rest)=>{calls.realpath.push(slash(path.relative(s.root,String(target))));return native(target,...rest);};
  try{assert.deepEqual(s.ls.getSemanticDiagnostics(s.file('plain/src/feature0/m0.ts')),[]);}
  finally{Object.assign(fs,originals);fs.realpathSync.native=native;}
  // The three directories, then those above them up to the project's.
  assert.deepEqual(calls.readdirSync.sort(),['plain','plain/src','plain/src/feature0','plain/src/feature1','plain/src/feature2']);
  // A package.json beside the modules, up to the project's; its elnor.json.
  assert.deepEqual(calls.existsSync.sort(),['plain/elnor.json','plain/package.json','plain/src/feature0/package.json','plain/src/feature1/package.json','plain/src/feature2/package.json','plain/src/package.json']);
  // The project's directory and its manifest, and the package's directory
  // for the forty files of it; no module's.
  assert.deepEqual(calls.realpath.sort(),['plain','plain/node_modules/big','plain/package.json']);
  assert.deepEqual(calls.openSync,[]);
});

// Nothing under node_modules is listed or read to decide whose a module
// is: a package's declaration files are importers too, and the server
// resolves many. A request with nothing changed reads no directory and no
// manifest there, in a workspace that is Elnor's or not.
for(const [what,surface] of [['is not Elnor\'s',{}],['is Elnor\'s',{'plain/src/App.eln':'component App() {\n  ui {\n    span "a"\n  }\n}\n'}]])
test(`a request reads nothing under node_modules to decide whose a module is, in a workspace that ${what}`,t=>{
  const s=service(t,{'plain/package.json':'{"name":"plain","private":true,"type":"module"}\n',...surface,
    'plain/src/main.ts':'import type {A} from "dep";\nexport const a: A = 1;\n',
    'plain/node_modules/dep/package.json':JSON.stringify({name:'dep',version:'1.0.0',types:'./index.d.ts',main:'./index.js'}),'plain/node_modules/dep/index.js':'',
    'plain/node_modules/dep/index.d.ts':'export * from "./lib/a.js";\n','plain/node_modules/dep/lib/a.d.ts':'import type {B} from "./deep/b.js";\nexport type A = B;\n',
    'plain/node_modules/dep/lib/deep/b.d.ts':'export type B = number;\n'},{roots:['plain/src/main.ts']});
  assert.deepEqual(s.codes('plain/src/main.ts'),[]);
  const read=[],originals={};
  for(const name of ['readdirSync','existsSync','readFileSync'])originals[name]=fs[name];
  for(const [name,original] of Object.entries(originals))fs[name]=(target,...rest)=>{if(/[\\/]node_modules[\\/]/.test(String(target)))read.push(`${name} ${slash(path.relative(s.root,String(target)))}`);return original(target,...rest);};
  try{for(let i=0;i<3;i++)assert.deepEqual(s.codes('plain/src/main.ts'),[]);}
  finally{Object.assign(fs,originals);}
  assert.deepEqual(read,[]);
});

test('contract modules stay out of workspace results',t=>{
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts']});
  const surface=s.file('ui/Button.eln');
  assert.deepEqual(s.ls.getNavigateToItems('__contract').filter(item=>item.fileName===surface),[]);
  assert.deepEqual(s.ls.getNavigateToItems('props').filter(item=>item.fileName===surface),[]);
  // References of the re-exported default include the contract's declaration
  // unless the plugin hides it.
  const references=s.ls.getReferencesAtPosition(s.file('ui/index.ts'),s.at('ui/index.ts','default',1))??[];
  assert.ok(references.some(r=>r.fileName===s.file('app.ts')));
  assert.deepEqual(references.filter(r=>r.fileName===surface).map(r=>r.textSpan),[]);
  const symbols=s.ls.findReferences(s.file('ui/index.ts'),s.at('ui/index.ts','default',1))??[];
  assert.deepEqual(symbols.flatMap(symbol=>symbol.references).filter(r=>r.fileName===surface),[]);
});

test('a Surface file is never emitted or edited as TypeScript',t=>{
  const app='import {Button} from "./ui/index.ts";\ndeclare const p: Parameters<typeof Button>[0];\np.foo;\nexport const q: Parameters<typeof Button>[0] = {label: 1};\n';
  const s=service(t,{'app.ts':app});
  const found=s.diagnostics('app.ts');
  // Prop checks still apply.
  assert.deepEqual(found.filter(d=>typeof d.code==='number').map(d=>[d.code,app.slice(d.start,d.start+d.length)]),[[2339,'foo'],[2322,'label']]);
  const missing=found.find(d=>d.code===2339);
  const surface=s.file('ui/Button.eln'),intoSurface=changes=>changes.filter(change=>change.fileName===surface);
  const fixes=s.ls.getCodeFixesAtPosition(s.file('app.ts'),missing.start,missing.start+missing.length,[2339],{},{});
  assert.deepEqual(intoSurface(fixes.flatMap(fix=>fix.changes)),[],fixes.map(fix=>fix.description).join());
  for(const fixId of ['fixMissingMember','fixAddMissingMember']){
    let combined;
    try{combined=s.ls.getCombinedCodeFix({type:'file',fileName:s.file('app.ts')},fixId,{},{});}catch{continue;}
    assert.deepEqual(intoSurface(combined.changes),[]);
  }
  const emitted=s.ls.getEmitOutput(surface);
  assert.deepEqual(emitted.outputFiles,[]);
  assert.deepEqual(s.ls.getFormattingEditsForDocument(surface,ts.getDefaultFormatCodeSettings()),[]);
  assert.deepEqual(intoSurface(s.ls.organizeImports({type:'file',fileName:s.file('app.ts')},{},{})),[]);
});

test('formatting and refactorings never write into a Surface file',t=>{
  // A header TypeScript's formatter would respace, and a statement to move.
  const spaced='import type {Tone}  from "./tone.ts" ;\n\ncomponent Button(label: string, tone?: Tone) {\n  ui {\n    span label\n  }\n}\n';
  const app='import {Button} from "./ui/index.ts";\nexport const answer = 42;\nexport {Button};\n';
  const s=service(t,{'app.ts':app,'ui/Button.eln':spaced},{roots:['app.ts']});
  const surface=s.file('ui/Button.eln'),settings=ts.getDefaultFormatCodeSettings();
  s.diagnostics('app.ts');
  assert.deepEqual(s.ls.getFormattingEditsForRange(surface,0,spaced.length,settings),[]);
  // A new line after the respaced import makes TypeScript format it.
  assert.deepEqual(s.ls.getFormattingEditsAfterKeystroke(surface,spaced.indexOf('\n')+1,'\n',settings),[]);
  const range={pos:app.indexOf('export const'),end:app.indexOf('42;')+3};
  const moved=s.ls.getEditsForRefactor(s.file('app.ts'),settings,range,'Move to file','Move to file',{},{targetFile:surface});
  assert.ok(moved,'TypeScript offers the move');
  assert.deepEqual(moved.edits.filter(change=>change.fileName===surface),[]);
  // A Surface file no module names: TypeScript would add an import at its
  // start and the statement at its end; the move is refused as a whole.
  s.write('ui/Other.eln','component Other() {\n  ui {\n    span "x"\n  }\n}\n');
  const other=s.ls.getEditsForRefactor(s.file('app.ts'),settings,range,'Move to file','Move to file',{},{targetFile:s.file('ui/Other.eln')});
  assert.deepEqual(other?.edits??[],[]);
});

test('TypeScript edits into a Surface file keep its header and drop the rest',t=>{
  const header={span:{start:0,length:'import'.length},newText:'import'};
  const body={span:{start:button.indexOf('ui {'),length:0},newText:'x'};
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts'],
    edits:file=>[{fileName:file('ui/Button.eln'),textChanges:[header,body]},{fileName:file('ui/Button.eln'),textChanges:[header]},{fileName:file('app.ts'),textChanges:[body]},
      // A Surface file no module resolved has no known header, not even at its start.
      {fileName:file('ui/Unknown.eln'),textChanges:[{span:{start:0,length:0},newText:'x'}]}]});
  s.diagnostics('app.ts');
  const surface=s.file('ui/Button.eln'),settings=ts.getDefaultFormatCodeSettings();
  const expected=[{fileName:surface,textChanges:[header]},{fileName:surface,textChanges:[header]},{fileName:s.file('app.ts'),textChanges:[body]}];
  // A refactoring is one unit: one that reaches past a header is refused whole.
  assert.deepEqual(s.ls.getEditsForRefactor(s.file('app.ts'),settings,{pos:0,end:1},'r','a',{}).edits,[]);
  // A combined fix is one unit too: refused whole, never applied in part.
  assert.deepEqual(s.ls.getCombinedCodeFix({type:'file',fileName:s.file('app.ts')},'fix',settings,{}).changes,[]);
  assert.deepEqual(s.ls.getEditsForFileRename(s.file('ui/tone.ts'),s.file('ui/tones.ts'),settings,{}),expected);
  assert.deepEqual(s.ls.organizeImports({type:'file',fileName:s.file('app.ts')},settings,{}),expected);
  // A fix is applied whole, so one that reaches past the header is not offered.
  assert.deepEqual(s.ls.getCodeFixesAtPosition(s.file('app.ts'),0,1,[2339],settings,{}).map(fix=>fix.fixName),['fix1','fix2']);
});

test('a combined fix within Surface headers is applied whole',t=>{
  const header={span:{start:0,length:'import'.length},newText:'import'};
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts'],
    edits:file=>[{fileName:file('ui/Button.eln'),textChanges:[header]},{fileName:file('app.ts'),textChanges:[header]}]});
  s.diagnostics('app.ts');
  const settings=ts.getDefaultFormatCodeSettings();
  assert.deepEqual(s.ls.getCombinedCodeFix({type:'file',fileName:s.file('app.ts')},'fix',settings,{}).changes,
    [{fileName:s.file('ui/Button.eln'),textChanges:[header]},{fileName:s.file('app.ts'),textChanges:[header]}]);
});

test('renaming a symbol a Surface header imports renames it in that header only',t=>{
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts','ui/tone.ts']});
  const surface=s.file('ui/Button.eln'),headerEnd=button.indexOf('component');
  s.diagnostics('app.ts');
  const at=s.at('ui/tone.ts','Tone',1);
  for(const providePrefixAndSuffixTextForRename of [true,false]){
    const locations=s.ls.findRenameLocations(s.file('ui/tone.ts'),at,false,false,{providePrefixAndSuffixTextForRename})??[];
    const inSurface=locations.filter(location=>location.fileName===surface);
    assert.equal(inSurface.length,1,'the header import is renamed');
    assert.ok(inSurface.every(location=>location.textSpan.start+location.textSpan.length<=headerEnd));
    const [{textSpan,prefixText='',suffixText=''}]=inSurface;
    const renamed=button.slice(0,textSpan.start)+prefixText+'Shade'+suffixText+button.slice(textSpan.start+textSpan.length);
    assert.match(renamed.slice(0,renamed.indexOf('component')),/import type \{Shade as Tone\} from "\.\/tone\.ts";/);
  }
  const references=s.ls.getReferencesAtPosition(s.file('ui/tone.ts'),at)??[];
  assert.deepEqual(references.filter(r=>r.fileName===surface).map(r=>r.textSpan),[{start:button.indexOf('Tone'),length:4}]);
});

test('renaming a module a Surface header imports edits that header only',t=>{
  const extra='import type {Tone} from "./tone.ts";\n\ncomponent Button(label: string, tone?: Tone) {\n  ui {\n    span label\n  }\n}\n';
  const s=service(t,{'app.ts':'import {Button} from "./ui/index.ts";\nexport {Button};\n'},{roots:['app.ts']});
  const surface=s.file('ui/Button.eln');
  s.diagnostics('app.ts');
  const edits=s.ls.getEditsForFileRename(s.file('ui/tone.ts'),s.file('ui/tones.ts'),{},{}).filter(change=>change.fileName===surface);
  assert.equal(edits.length,1,'the header import follows the rename');
  let source=extra;
  for(const change of [...edits[0].textChanges].sort((a,b)=>b.span.start-a.span.start))source=source.slice(0,change.span.start)+change.newText+source.slice(change.span.start+change.span.length);
  assert.equal(source,extra.replace('./tone.ts','./tones.ts'));
});

test('a Move to file suggestion does not trip over Surface files',t=>{
  const app='import {Button} from "./ui/index.ts";\nexport const answer = 42;\nexport {Button};\n';
  const s=service(t,{'app.ts':app},{roots:['app.ts','ui/index.ts']});
  s.diagnostics('app.ts');
  const suggestions=s.ls.getMoveToRefactoringFileSuggestions(s.file('app.ts'),{pos:app.indexOf('export const'),end:app.indexOf('42;')+3});
  assert.ok(suggestions.files.includes(s.file('ui/index.ts')),suggestions.files.join());
  assert.deepEqual(suggestions.files.filter(file=>file.endsWith('.eln')),[]);
});

test('TypeScript 5.0 to 5.2 resolve Surface files without Program.getResolvedModule',t=>{
  const older={...ts,version:'5.2.2',versionMajorMinor:'5.2'};
  const s=service(t,{
    'ui/index.js':'export {default as Missing} from "./Mising.eln";\nexport {default as Button} from "./Button.eln";\n',
    'app.ts':'import {Button} from "./ui/index.ts";\nexport const props: Parameters<typeof Button>[0] = {label: 1};\n',
  },{typescript:older,withoutResolvedModule:true});
  assert.deepEqual(s.codes('ui/index.ts'),[]);
  assert.deepEqual(s.codes('app.ts'),[2322,'ELN-COMPONENT-USE']);
  assert.deepEqual(s.codes('ui/index.js'),['ELN-IMPORT']);
});

test('a TypeScript before 5.0 is reported once per module, without false missing modules',t=>{
  const older={...ts,version:'4.9.5',versionMajorMinor:'4.9'};
  const two='export {default as Button} from "./Button.eln";\nexport {default as Card} from "./Card.eln";\nexport {default as Typo} from "./Buton.eln";\n';
  const s=service(t,{'ui/two.ts':two},{typescript:older});
  const found=s.diagnostics('ui/two.ts');
  // Existing Surface files are not "Cannot find module"; a misspelled one is.
  assert.deepEqual(found.map(d=>[d.code,d.start]),[[2307,two.indexOf('"./Buton.eln"')],['ELN-PLUGIN',two.indexOf('"./Button.eln"')]]);
  assert.match(text(found[1]),/TypeScript 5\.0 or later.*4\.9\.5/);
});

// Under classic module resolution (module esnext, no moduleResolution),
// TypeScript's "Cannot find module" is TS2792: an existing Surface file is
// not reported as missing there either.
test('a TypeScript before 5.0 under classic module resolution reports no existing Surface file as missing',t=>{
  const older={...ts,version:'4.9.5',versionMajorMinor:'4.9'};
  const two='export {default as Button} from "./Button.eln";\nexport {default as Typo} from "./Buton.eln";\n';
  const s=service(t,{'ui/two.ts':two},{typescript:older,options:{module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Classic}});
  const found=s.diagnostics('ui/two.ts');
  assert.deepEqual(found.map(d=>[d.code,d.start]),[[2792,two.indexOf('"./Buton.eln"')],['ELN-PLUGIN',two.indexOf('"./Button.eln"')]]);
});

// tsserver's stdio protocol: JSON requests one per line, responses framed by
// Content-Length headers. ELNOR_TSSERVER and ELNOR_TSSERVER_NODE select another
// server and runtime, such as VS Code's bundled tsserver.js run by VS Code's
// executable with ELECTRON_RUN_AS_NODE=1 (no window opens in that mode).
function tsserver(t,root){
  const server=spawn(process.env.ELNOR_TSSERVER_NODE??process.execPath,[process.env.ELNOR_TSSERVER??path.join(repository,'node_modules/typescript/lib/tsserver.js'),
    '--globalPlugins','elnor-typescript-plugin','--pluginProbeLocations',path.join(repository,'editors/vscode'),
    '--disableAutomaticTypingAcquisition','--suppressDiagnosticEvents','--locale','en'],{cwd:root,stdio:['pipe','pipe','inherit']});
  let buffer=Buffer.alloc(0),seq=0;
  const pending=new Map();
  let updates=0,wake;
  server.stdout.on('data',chunk=>{
    buffer=Buffer.concat([buffer,chunk]);
    for(;;){
      const header=buffer.indexOf('\r\n\r\n');
      if(header<0)return;
      const length=Number(/Content-Length: (\d+)/.exec(buffer.subarray(0,header).toString())[1]);
      if(buffer.length<header+4+length)return;
      const message=JSON.parse(buffer.subarray(header+4,header+4+length).toString());
      buffer=buffer.subarray(header+4+length);
      if(message.type==='response'&&pending.has(message.request_seq)){pending.get(message.request_seq)(message);pending.delete(message.request_seq);}
      else if(message.type==='event'&&message.event==='projectsUpdatedInBackground'){updates++;wake?.();}
    }
  });
  const exited=new Promise(resolve=>server.once('exit',resolve));
  const request=(command,args)=>new Promise((resolve,reject)=>{
    const id=++seq,timer=setTimeout(()=>reject(Error(`tsserver did not answer ${command}`)),60000);
    pending.set(id,message=>{clearTimeout(timer);message.success?resolve(message.body):reject(Error(`${command}: ${message.message}`));});
    server.stdin.write(JSON.stringify({seq:id,type:'request',command,arguments:args})+'\n');
  });
  // The fixture directory is removed only after the server has let go of it.
  request.close=()=>{server.stdin.end();server.kill();return exited;};
  request.updates=()=>updates;
  // One waiter per server. Wake on the event or at the observation limit.
  request.waitForUpdate=ms=>new Promise(resolve=>{
    const timer=setTimeout(finish,ms);
    function finish(){clearTimeout(timer);wake=undefined;resolve();}
    wake=finish;
  });
  return request;
}
// refreshDiagnostics emits projectsUpdatedInBackground before the answer.
// Without disk changes, exercise 20 consecutive requests (the old 5 s
// poll at 250 ms intervals) plus the three final checks.
async function assertStable(request,codes,expected,{beforeWrite}={}){
  const deadline=Date.now()+30000;
  while(Date.now()<deadline){
    const start=request.updates();
    if(beforeWrite!==undefined){
      // Require a refresh after the write. Independent directory watchers
      // can still fire later (1 s on Linux plus a 2.5 s throttle in TS 5.9).
      // No protocol event acknowledges a watcher that never fires.
      const remaining=deadline-Date.now();
      await request.waitForUpdate(start===beforeWrite?remaining:Math.min(5000,remaining));
      if(start===beforeWrite||request.updates()!==start||remaining<5000)continue;
    }
    const rounds=beforeWrite===undefined?23:3;
    for(let i=0;i<rounds&&request.updates()===start;i++){
      assert.deepEqual(await codes(),expected);
    }
    if(request.updates()!==start)continue;
    await request.waitForUpdate(500);
    if(request.updates()===start)return;
  }
  assert.fail(`tsserver did not settle within 30 s (${request.updates()} updates)`);
}
// Server-side watchers are asynchronous: ask again until the answer changes.
async function eventually(read,expected){
  let last;
  for(const deadline=Date.now()+20000;Date.now()<deadline;await new Promise(resolve=>setTimeout(resolve,200))){
    last=await read();
    if(JSON.stringify(last)===JSON.stringify(expected))return;
  }
  assert.deepEqual(last,expected);
}

test('the bundled plugin loads in tsserver',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  // The build stamps its sources, so the extension sees a current bundle.
  assert.equal(bundleProblem(path.join(repository,'editors/vscode')),undefined);
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowJs:true,allowImportingTsExtensions:true}}),
    'misuse.ts':'import {Button} from "./ui/index.ts";\nexport type Props = Parameters<typeof Button>[0];\n',
  });
  const request=tsserver(t,fixture.root);
  try{
  const index=fixture.file('ui/index.ts'),misuse=fixture.file('misuse.ts');
  await request('open',{file:index,projectRootPath:fixture.root});
  assert.deepEqual(await request('semanticDiagnosticsSync',{file:index}),[]);
  assert.deepEqual(await request('syntacticDiagnosticsSync',{file:index}),[]);
  await request('open',{file:misuse,projectRootPath:fixture.root});
  const found=await request('semanticDiagnosticsSync',{file:misuse});
  assert.deepEqual(found.map(d=>d.code),['ELN-COMPONENT-USE']);
  assert.equal(found[0].source,'elnor');
  assert.deepEqual(found[0].start,{line:2,offset:'export type Props = Parameters<typeof '.length+1});
  const definitions=await request('definition',{file:index,line:1,offset:'export {d'.length});
  const surface=definitions.find(d=>slash(d.file).endsWith('/ui/Button.eln'));
  assert.ok(surface,JSON.stringify(definitions));
  assert.deepEqual(surface.start,{line:3,offset:'component '.length+1});
  // An unsaved buffer forwarded by the extension changes the contract.
  const checked='import {Button} from "./ui/index.ts";\nexport const props: Parameters<typeof Button>[0] = {label: "a"};\n';
  await request('change',{file:misuse,line:1,offset:1,endLine:3,endOffset:1,insertString:checked});
  assert.deepEqual((await request('semanticDiagnosticsSync',{file:misuse})).map(d=>d.code),['ELN-COMPONENT-USE']);
  await request('configurePlugin',{pluginName:'elnor-typescript-plugin',configuration:{surfaceDocuments:[{file:path.join(fixture.root,'ui/Button.eln'),text:button.replace('label: string','label: number')}]}});
  const codes=async()=>(await request('semanticDiagnosticsSync',{file:misuse})).map(d=>d.code).sort();
  assert.deepEqual(await codes(),[2322,'ELN-COMPONENT-USE']);
  // Without the buffer the file on disk counts again, and follows its edits.
  await request('configurePlugin',{pluginName:'elnor-typescript-plugin',configuration:{surfaceDocuments:[]}});
  assert.deepEqual(await codes(),['ELN-COMPONENT-USE']);
  fs.writeFileSync(path.join(fixture.root,'ui/Button.eln'),button.replace('label: string','label: boolean'));
  await eventually(codes,[2322,'ELN-COMPONENT-USE']);
  // A Surface file that appears after its importer resolves without a restart.
  const later=fixture.file('later.ts');
  fs.writeFileSync(later,'export {default as Later} from "./ui/Later.eln";\n');
  await request('open',{file:later,projectRootPath:fixture.root});
  assert.deepEqual((await request('semanticDiagnosticsSync',{file:later})).map(d=>d.code),['ELN-IMPORT']);
  fs.writeFileSync(path.join(fixture.root,'ui/Later.eln'),files['ui/Card.eln'].replace('Card','Later'));
  await eventually(async()=>(await request('semanticDiagnosticsSync',{file:later})).map(d=>d.code),[]);
  }finally{await request.close();}
});

// The modules check:project and the language service type a stylesheet or
// an asset import with (src/asset-module.d.mts, src/stylesheet-module.d.mts)
// are the plugin's too: its resolution gives them, from beside the bundle,
// so an asset import is typed alike in every tool.
test('in tsserver, an asset import is typed by Elnor\'s asset module',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'package.json':'{"type":"module"}\n',
    'node_modules/modal/package.json':JSON.stringify({name:'modal',version:'1.0.0',main:'./index.js'}),'node_modules/modal/index.js':'','node_modules/modal/logo.svg':'<svg/>\n',
    'logo.png':'','style.css':'p {}\n',
    'assets.ts':'import "./style.css";\nimport logo from "./logo.png";\nimport url from "modal/logo.svg";\nexport const urls: string[] = [logo, url];\nexport const wrong: number = url;\n',
  });
  const request=tsserver(t,fixture.root);
  try{
    const assets=fixture.file('assets.ts');
    await request('open',{file:assets,projectRootPath:fixture.root});
    // The asset's default export is its URL, a string, as Elnor types it.
    assert.deepEqual((await request('semanticDiagnosticsSync',{file:assets})).map(d=>[d.start.line,d.code]),[[5,2322]]);
  }finally{await request.close();}
});

// An Elnor project's own declaration of an asset pattern (a Vite or svgr
// style env.d.ts) changes nothing: Elnor's module types the import, in the
// editor as in check:project, whether the project lists the declaration in
// its elnor.json or only its tsconfig reaches it, and whatever the
// tsconfig's skipLibCheck. Nothing is declared twice.
test('in tsserver, an Elnor project\'s own declaration of an asset pattern types nothing, as in check:project',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'env.d.ts':'declare module "*.svg" { const Icon: (props: {title?: string}) => string; export default Icon; }\ndeclare module "*.css" { const sheet: {rules: number}; export default sheet; }\n',
    'logo.svg':'<svg/>\n','style.css':'p {}\n',
    'assets.ts':'import "./style.css";\nimport logo from "./logo.svg";\nexport const s: string = logo;\nexport const n: number = logo;\n',
    'App.eln':'import {s} from "./assets.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n',
  });
  const checked=()=>checkSurfaceProject(path.join(fixture.root,'App.eln'),{outputDir:path.join(fixture.root,'.elnor/check')}).diagnostics.map(d=>[path.basename(d.file),d.line,d.code]);
  assert.deepEqual(checked(),[['assets.ts',4,'TS2322']]);
  fixture.write('elnor.json',JSON.stringify({version:1,types:['./env.d.ts']}));
  assert.deepEqual(checked(),[['assets.ts',4,'TS2322']]);
  const request=tsserver(t,fixture.root);
  try{
    const diagnostics=async name=>{
      await request('open',{file:fixture.file(name),projectRootPath:fixture.root});
      return (await request('semanticDiagnosticsSync',{file:fixture.file(name)})).map(d=>[d.start.line,d.code]);
    };
    assert.deepEqual(await diagnostics('assets.ts'),[[4,2322]]);
    assert.deepEqual(await diagnostics('env.d.ts'),[]);
  }finally{await request.close();}
});

// TypeScript names the module Elnor types a stylesheet or an asset with in
// what it says of a member the module does not have, and the bundle's copy
// of that module is at another path than check:project's: each such error
// is ELN-ASSET-IMPORT at the same place, with check:project's text.
test('in tsserver, an error that would name Elnor\'s stylesheet or asset module is ELN-ASSET-IMPORT, as in check:project',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'esnext',moduleResolution:'bundler',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'logo.svg':'<svg/>\n','style.css':'p {}\n',
    'kit.ts':'export const s: string = "a";\nexport type T = typeof import("./style.css").default;\nexport type U = typeof import("./logo.svg").nope;\n',
    'App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n',
  });
  const checked=checkSurfaceProject(path.join(fixture.root,'App.eln'),{outputDir:path.join(fixture.root,'.elnor/check')}).diagnostics.map(d=>[path.basename(d.file),d.line,d.code,d.message]);
  assert.deepEqual(checked,[['kit.ts',2,'ELN-ASSET-IMPORT','A stylesheet import has no bindings; write import "./style.css"'],
    ['kit.ts',3,'ELN-ASSET-IMPORT','An asset import gives its URL as the default export only: \'./logo.svg\'']]);
  const request=tsserver(t,fixture.root);
  try{
    await request('open',{file:fixture.file('kit.ts'),projectRootPath:fixture.root});
    const found=(await request('semanticDiagnosticsSync',{file:fixture.file('kit.ts')})).map(d=>['kit.ts',d.start.line,d.code,d.text]);
    assert.deepEqual(found,checked);
  }finally{await request.close();}
});

// A declaration written for one stylesheet or asset (style.d.css.ts), which
// the server reads where the workspace's tsconfig sets
// allowArbitraryExtensions and check:project never does, types nothing in
// an Elnor project: Elnor's module does, so the editor says what
// check:project says.
test('in tsserver, a stylesheet\'s or an asset\'s own declaration types nothing, as in check:project',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'esnext',moduleResolution:'bundler',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true,allowArbitraryExtensions:true}}),
    'style.css':'.x {}\n','style.d.css.ts':'declare const classes: {x: string};\nexport default classes;\n',
    'logo.svg':'<svg/>\n','logo.d.svg.ts':'declare const Icon: (props: {title?: string}) => string;\nexport default Icon;\n',
    'kit.ts':'import classes from "./style.css";\nimport logo from "./logo.svg";\nexport const s: string = classes.nope + logo;\nexport const n: number = logo;\n',
    'App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n',
  });
  const checked=checkSurfaceProject(path.join(fixture.root,'App.eln'),{outputDir:path.join(fixture.root,'.elnor/check')}).diagnostics.map(d=>[path.basename(d.file),d.line,d.code]);
  // The stylesheet's binding is the planner's to tell, where the Surface
  // file imports the module; the asset is its URL.
  assert.deepEqual(checked,[['App.eln',1,'ELN-ASSET-IMPORT'],['kit.ts',4,'TS2322']]);
  const request=tsserver(t,fixture.root);
  try{
    await request('open',{file:fixture.file('kit.ts'),projectRootPath:fixture.root});
    assert.deepEqual((await request('semanticDiagnosticsSync',{file:fixture.file('kit.ts')})).map(d=>[d.start.line,d.code]),[[4,2322]]);
  }finally{await request.close();}
});

// A project with no elnor.json and no elnor dependency, whose Surface files
// are in another branch of the tree than the module they import (or below
// it): the documented flow, which check:project accepts. The plugin walks no
// directory, so it learns that the project is Elnor's from the extension,
// which sends the project roots that hold Surface files and the modules they
// reach. With them the editor says what check:project says; without them
// (another editor) only the plugin's own bounded rule applies, and with them
// taken back the module is plain TypeScript again.
for(const [what,layout] of [
  ['in another branch of the tree',{entry:'src/components/App.eln',module:'src/model/kit.ts',from:'../model/kit.ts',asset:'../../logo.svg',manifests:['package.json'],roots:root=>[root]}],
  ['below the module',{entry:'ui/App.eln',module:'kit.ts',from:'../kit.ts',asset:'./logo.svg',manifests:['package.json'],roots:root=>[root]}],
  // The Surface file's project is nested: the module is of the outer one,
  // which holds no Surface file, and is Elnor's as what a Surface file reaches.
  ['in a nested project that reaches out',{entry:'ui/App.eln',module:'kit.ts',from:'../kit.ts',asset:'./logo.svg',manifests:['package.json','ui/package.json'],roots:root=>[path.join(root,'ui')],reached:true}],
])test(`in tsserver, a module reached by a Surface file ${what} is Elnor's by the roots the extension sends, with no mark`,async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const root=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-ts-plugin-roots-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=name=>slash(path.join(root,name));
  const kit=`import url from "${layout.asset}";\nimport "missingpkg";\nimport "./a.css?inline";\nexport const s: string = url;\nexport const n: number = url;\n`;
  for(const [name,text] of Object.entries({
    'tsconfig.json':JSON.stringify({compilerOptions:{strict:true,module:'esnext',moduleResolution:'bundler',target:'es2022',noEmit:true,allowImportingTsExtensions:true}}),
    ...Object.fromEntries(layout.manifests.map(name=>[name,'{"name":"app","private":true,"type":"module"}\n'])),
    'logo.svg':'<svg/>\n',[path.posix.join(path.posix.dirname(layout.module),'a.css')]:'p {}\n',
    [layout.entry]:`import {s} from "${layout.from}";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n`,[layout.module]:kit,
  })){fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),text);}
  const checked=checkSurfaceProject(path.join(root,layout.entry),{outputDir:path.join(root,'.check')}).diagnostics
    .filter(d=>slash(d.file)===file(layout.module)).map(d=>[d.line,d.code,d.message]).sort();
  // The query suffix is told where the Surface file imports the module.
  assert.deepEqual(checked.map(([line,code])=>[line,code]),[[2,'ELN-PACKAGE-RESOLVE'],[5,'TS2322']]);
  const request=tsserver(t,root);
  try{
    const diagnostics=async()=>(await request('semanticDiagnosticsSync',{file:file(layout.module)})).map(d=>[d.start.line,typeof d.code==='number'?`TS${d.code}`:d.code,d.text]).sort();
    const configure=configuration=>request('configurePlugin',{pluginName:'elnor-typescript-plugin',configuration:{surfaceDocuments:[],workspaceRoot:root,projectRoots:[],surfaceRoots:[],...configuration}});
    await request('open',{file:file(layout.module),projectRootPath:root});
    // The plugin alone: no mark, and no Surface file beside the module or
    // above it. TypeScript knows no module for the asset, and says nothing
    // of the package that is not installed.
    const plain=[[1,'TS2307']];
    assert.deepEqual((await diagnostics()).map(([line,code])=>[line,code]),plain);
    await configure({surfaceRoots:layout.roots(root),projectRoots:layout.reached?[[fs.realpathSync.native(path.join(root,layout.module)),path.join(root,'ui')]]:[]});
    assert.deepEqual(await diagnostics(),checked);
    assert.deepEqual(await diagnostics(),checked);
    await configure({});
    assert.deepEqual((await diagnostics()).map(([line,code])=>[line,code]),plain);
  }finally{await request.close();}
});

// A module outside any Elnor project is Elnor's to answer for while an Elnor
// module imports it, as check:project checks whatever an entry reaches, and
// no longer once the import is gone: the editor's answer follows the files,
// not what the server saw before.
test('in tsserver, a module an Elnor module stops importing gets TypeScript\'s own answers again',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const root=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-ts-plugin-adopt-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=name=>slash(path.join(root,name));
  for(const [name,text] of Object.entries({
    'tsconfig.json':JSON.stringify({compilerOptions:{strict:true,module:'esnext',moduleResolution:'bundler',target:'es2022',noEmit:true,allowImportingTsExtensions:true},include:['app','shared']}),
    'app/package.json':'{"name":"app","private":true,"type":"module"}\n',
    'app/App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n',
    'app/kit.ts':'import {u} from "../shared/util.ts";\nexport const s: string = u;\n',
    'shared/package.json':'{"name":"shared","private":true,"type":"module"}\n',
    'shared/util.ts':'import "missingpkg";\nexport const u: string = "a";\n',
  })){fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),text);}
  const checked=()=>checkSurfaceProject(path.join(root,'app/App.eln'),{outputDir:path.join(root,'.check')}).diagnostics.map(d=>[path.basename(d.file),d.line,d.code]);
  const request=tsserver(t,root);
  try{
    const diagnostics=async name=>(await request('semanticDiagnosticsSync',{file:file(name)})).map(d=>[d.start.line,d.code]);
    for(const name of ['app/kit.ts','shared/util.ts'])await request('open',{file:file(name),projectRootPath:root});
    assert.deepEqual(checked(),[['util.ts',1,'ELN-PACKAGE-RESOLVE']]);
    assert.deepEqual(await diagnostics('app/kit.ts'),[]);
    assert.deepEqual(await diagnostics('shared/util.ts'),[[1,'ELN-PACKAGE-RESOLVE']]);
    // The import is removed, on disk and in the editor's buffer.
    const text='export const s: string = "x";\n';
    fs.writeFileSync(path.join(root,'app/kit.ts'),text);
    await request('updateOpen',{changedFiles:[{fileName:file('app/kit.ts'),textChanges:[{start:{line:1,offset:1},end:{line:3,offset:1},newText:text}]}]});
    assert.deepEqual(checked(),[]);
    assert.deepEqual(await diagnostics('app/kit.ts'),[]);
    assert.deepEqual(await diagnostics('shared/util.ts'),[]);
    // And added again.
    const again='import {u} from "../shared/util.ts";\nexport const s: string = u;\n';
    fs.writeFileSync(path.join(root,'app/kit.ts'),again);
    await request('updateOpen',{changedFiles:[{fileName:file('app/kit.ts'),textChanges:[{start:{line:1,offset:1},end:{line:2,offset:1},newText:again}]}]});
    assert.deepEqual(await diagnostics('app/kit.ts'),[]);
    assert.deepEqual(await diagnostics('shared/util.ts'),[[1,'ELN-PACKAGE-RESOLVE']]);
  }finally{await request.close();}
});

// The editor loads the plugin in every TypeScript workspace. One with no
// Surface file is not Elnor's: it keeps TypeScript's own answers, with its
// own asset declarations, its bundler's query suffixes and its own missing
// modules, and nothing of Elnor's is reported. It becomes Elnor's with its
// first Surface file, with no restart.
test('in tsserver, a workspace with no Surface file keeps TypeScript\'s own answers until it has one',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const root=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-ts-plugin-plain-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=name=>slash(path.join(root,name));
  for(const [name,text] of Object.entries({
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'esnext',moduleResolution:'bundler',target:'es2022',strict:true,noEmit:true}}),
    'package.json':'{"type":"module"}\n',
    'node_modules/pkg/package.json':JSON.stringify({name:'pkg',version:'1.0.0'}),'node_modules/pkg/a.css':'p {}\n',
    'src/env.d.ts':'declare module "*.svg" { const src: string; export default src; }\ndeclare module "*?inline" { const css: string; export default css; }\n',
    'src/main.ts':'import logo from "./logo.svg";\nimport css from "pkg/a.css?inline";\nimport "./a.css";\nimport "missingpkg";\nimport picture from "./picture.png";\nexport const s: string = logo + css;\nexport const n: number = picture;\n',
  })){fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),text);}
  const request=tsserver(t,root);
  try{
    const diagnostics=async name=>(await request('semanticDiagnosticsSync',{file:file(name)})).map(d=>[d.start.line,d.code]);
    for(const name of ['src/main.ts','src/env.d.ts'])await request('open',{file:file(name),projectRootPath:root});
    // TypeScript's own: the workspace declares no "*.png", and its own
    // "*.svg" is declared once.
    assert.deepEqual(await diagnostics('src/main.ts'),[[5,2307]]);
    assert.deepEqual(await diagnostics('src/env.d.ts'),[]);
    // With a Surface file the project is Elnor's: the package path's query
    // suffix and the absent package are refused, and Elnor's module types
    // the assets, the workspace's own declaration left alone.
    fs.writeFileSync(path.join(root,'src','App.eln'),'component App() {\n  ui {\n    span ("a")\n  }\n}\n');
    await eventually(()=>diagnostics('src/main.ts'),[[7,2322],[2,'ELN-MODULE-PATH'],[4,'ELN-PACKAGE-RESOLVE']]);
    assert.deepEqual(await diagnostics('src/env.d.ts'),[]);
    // And no longer once the file is gone.
    fs.rmSync(path.join(root,'src','App.eln'));
    await eventually(()=>diagnostics('src/main.ts'),[[5,2307]]);
  }finally{await request.close();}
});

// In tsserver, whose resolution cache keeps its own answers and watches only
// what its own lookups looked at: a file only Elnor's header lookup would
// find (a package's browser types) appears with no event from the client.
// The first request after it changes the answer, as check:project reads it
// anew, and once the server has settled, later requests leave it, and the
// project, alone. ELNOR_TSSERVER_LATENCY (ms) delays each request, as a
// loaded machine would.
test('in tsserver, a file a Surface header\'s lookup missed changes the answer at the next request',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'node_modules/pkg/package.json':JSON.stringify({name:'pkg',type:'module',exports:{'.':{browser:{types:'./browser.d.ts'},default:{types:'./default.d.ts'}}}}),
    'node_modules/pkg/default.d.ts':'export type T = string;\n',
    'ui/Typed.eln':'import type {T} from "pkg";\ncomponent Typed(label: T) {\n  ui {\n    span (String(label))\n  }\n}\n',
    'use.ts':'import Typed from "./ui/Typed.eln";\nexport const p: Parameters<typeof Typed>[0] = {label: 1};\n',
  });
  const request=tsserver(t,fixture.root);
  try{
    const latency=Number(process.env.ELNOR_TSSERVER_LATENCY??0);
    const use=fixture.file('use.ts'),codes=async()=>{
      if(latency)await new Promise(resolve=>setTimeout(resolve,latency));
      return (await request('semanticDiagnosticsSync',{file:use})).map(d=>d.code);
    };
    await request('open',{file:use,projectRootPath:fixture.root});
    for(let round=0;round<2;round++)assert.deepEqual(await codes(),[2322,'ELN-COMPONENT-USE']);
    const beforeWrite=request.updates();
    fs.writeFileSync(path.join(fixture.root,'node_modules/pkg/browser.d.ts'),'export type T = number;\n');
    assert.deepEqual(await codes(),['ELN-COMPONENT-USE']);
    // The server also hears of the new file itself and updates its projects
    // on a throttle of its own, whatever the plugin did. Once it has
    // settled, later requests give the same answer and bring no further
    // update: the plugin does not keep asking.
    await assertStable(request,codes,['ELN-COMPONENT-USE'],{beforeWrite});
  }finally{await request.close();}
});

test('in tsserver, NodeNext uses browser types only in the Elnor project',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    ...splitTypes,
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',target:'es2022',strict:true,noEmit:true}}),
    'App.eln':'import {n} from "./use.ts";\ncomponent App() {\n  ui {\n    span (String(n))\n  }\n}\n',
    'plain/package.json':'{"type":"module"}',
    'plain/use.ts':splitTypes['use.ts']
  });
  const request=tsserver(t,fixture.root);
  try{
    const use=fixture.file('use.ts'),plain=fixture.file('plain/use.ts');
    const lines=async file=>(await request('semanticDiagnosticsSync',{file})).map(d=>[d.code,d.start.line]);
    for(const file of [use,plain])await request('open',{file,projectRootPath:fixture.root});
    assert.deepEqual(await lines(use),[[2322,2]]);
    assert.deepEqual(await lines(plain),[[2322,2],[2322,3]]);
    fixture.write('node_modules/pkg/browser.d.ts','export type T = number;\n');
    assert.deepEqual(await lines(use),[[2322,3]]);
    assert.deepEqual(await lines(plain),[[2322,2],[2322,3]]);
  }finally{await request.close();}
});

// In tsserver, a module that cannot be read on disk, named through one
// directory link (linked -> other) by a Surface header and by a module, and
// open in the editor through a second (alias -> other), which the server
// lists first. The server holds the file by alias/kit.ts, the open buffer's
// name: the program reads it there, once, as the Surface language service
// reads the buffer, with no false error from an empty script and no second
// copy of the file. Once the server has settled, the answer stays and
// brings no further update.
test('in tsserver, a module open in the editor by a second link is read by the name the server holds it by',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const kit='export class Tone { private v = 1; }\nexport const A = new Tone();\ndeclare global { const kitFlag: number; }\n';
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'other/kit.ts':kit,
    'Badge.eln':'import {Tone} from "./linked/kit.ts";\ncomponent Badge(tone: Tone) {\n  ui {\n    span (String(tone))\n  }\n}\n',
    'lib.ts':'export {default as Badge} from "./Badge.eln";\nimport {A} from "./linked/kit.ts";\nexport const x = A;\n',
  });
  const links=[];
  try{
    for(const name of ['linked','alias']){
      if(!linkDirectory(path.join(fixture.root,'other'),path.join(fixture.root,name))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
      links.push(path.join(fixture.root,name));
    }
    const denied=path.join(fixture.root,'other/kit.ts');
    if(process.platform==='win32')execFileSync('icacls',[denied,'/deny','*S-1-1-0:(RD)'],{stdio:'ignore'});
    else fs.chmodSync(denied,0);
    try{
      let readable=true;
      try{fs.readFileSync(denied);}catch{readable=false;}
      if(readable){skipForEnvironment(t,import.meta.url,'this user can still read other/kit.ts');return;}
      const request=tsserver(t,fixture.root);
      try{
        await request('configurePlugin',{pluginName:'elnor-typescript-plugin',configuration:{workspaceRoot:fixture.root,surfaceDocuments:[]}});
        const lib=fixture.file('lib.ts');
        await request('open',{file:lib,projectRootPath:fixture.root});
        await request('open',{file:fixture.file('alias/kit.ts'),fileContent:kit,projectRootPath:fixture.root});
        const codes=async()=>(await request('semanticDiagnosticsSync',{file:lib})).map(d=>d.code);
        await eventually(codes,[]);
        await assertStable(request,codes,[]);
        const listed=(await request('projectInfo',{file:lib,needFileNameList:true})).fileNames.filter(file=>file.endsWith('/kit.ts'));
        assert.deepEqual(listed,[fixture.file('alias/kit.ts')]);
      }finally{await request.close();}
    }finally{
      if(process.platform==='win32')execFileSync('icacls',[denied,'/remove:d','*S-1-1-0'],{stdio:'ignore'});
      else fs.chmodSync(denied,0o644);
    }
  }finally{
    // The links only, never what they lead to.
    for(const link of links.reverse())removeLink(link);
  }
});

test('triple-slash references keep the first alias until it is removed during resolution',t=>{
  const s=service(t,{'other/kit.ts':'export const value = 1;\n'},{roots:['a.ts','b.ts']});
  const link=path.join(s.root,'linked');
  if(!linkDirectory(path.join(s.root,'other'),link)){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  try{
    const resolve=(file,dir)=>{
      const reference=dir?`/// <reference path="./${dir}/kit.ts" />\n`:'';
      const source=ts.createSourceFile(s.file(file),reference+'import {value} from "./other/kit.ts";',ts.ScriptTarget.Latest,true);
      source.impliedNodeFormat=ts.ModuleKind.ESNext;
      source.imports=[source.statements[0].moduleSpecifier];
      return s.host.resolveModuleNameLiterals(source.imports,source.fileName,undefined,s.host.getCompilationSettings(),source)[0].resolvedModule.resolvedFileName;
    };
    assert.equal(resolve('a.ts','linked'),s.file('linked/kit.ts'));
    assert.equal(resolve('b.ts','other'),s.file('linked/kit.ts'));
    assert.equal(resolve('a.ts'),s.file('other/kit.ts'));
    assert.equal(resolve('a.ts','linked'),s.file('other/kit.ts'));
    assert.equal(resolve('b.ts'),s.file('linked/kit.ts'));
  }finally{removeLink(link);}
});

// In tsserver, a module that is not a project file, named by a triple-slash
// reference through a directory link (linked -> other) in a module that
// imports nothing, and imported by that path in another. TypeScript holds
// the reference's file by the path it writes, so the import takes that name:
// the reference, which no resolution sees, is found in the program the
// server built, before the first answer is given, and the import resolves
// again, once. So the first answer is already the final one, the program
// holds the file once, and the answer stays and brings no further update.
test('in tsserver, a module a triple-slash reference names through a link is held once',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({files:['lib.ts','ref.ts'],compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}}),
    'other/kit.ts':'export class Tone { private v = 1; }\ndeclare global { var kitTone: Tone; }\n',
    'ref.ts':'/// <reference path="./linked/kit.ts" />\nexport const r = 1;\n',
    'lib.ts':'import {r} from "./ref.ts";\nimport {Tone} from "./linked/kit.ts";\nexport const x: Tone = kitTone;\nexport const y = r;\n',
  });
  const link=path.join(fixture.root,'linked');
  if(!linkDirectory(path.join(fixture.root,'other'),link)){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  try{
    const request=tsserver(t,fixture.root);
    try{
      await request('configurePlugin',{pluginName:'elnor-typescript-plugin',configuration:{workspaceRoot:fixture.root,surfaceDocuments:[]}});
      const lib=fixture.file('lib.ts');
      await request('open',{file:lib,projectRootPath:fixture.root});
      const codes=async()=>(await request('semanticDiagnosticsSync',{file:lib})).map(d=>d.code);
      assert.deepEqual(await codes(),[],'the first answer');
      await assertStable(request,codes,[]);
      const listed=(await request('projectInfo',{file:lib,needFileNameList:true})).fileNames.filter(file=>file.endsWith('/kit.ts'));
      assert.deepEqual(listed,[fixture.file('linked/kit.ts')]);
    }finally{await request.close();}
  }finally{
    // The link only, never what it leads to.
    removeLink(link);
  }
});

// The server passes its own TypeScript; Elnor's is loaded only to parse a
// Surface file, so a server whose projects have none never loads a second one.
test('the bundled plugin loads Elnor\'s TypeScript only for a Surface file',t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  // The bundle beside a `typescript` that counts its loads, in Node and Bun alike.
  const fixture=project(t,{'plain.ts':'export const answer = 42;\n','app.ts':'export {Button} from "./ui/index.ts";\n',
    'plugin/index.cjs':fs.readFileSync(path.join(repository,'editors/vscode/typescript-plugin/index.cjs'),'utf8'),
    'plugin/node_modules/typescript/package.json':'{"name":"typescript","main":"index.js"}\n',
    'plugin/node_modules/typescript/index.js':'globalThis.typescriptLoads=(globalThis.typescriptLoads??0)+1;\nmodule.exports=require(process.env.ELNOR_PROBE_TYPESCRIPT);\n',
    'probe.cjs':`const path=require('node:path');
const loads=()=>globalThis.typescriptLoads??0;
const [bundle,typescript,root]=process.argv.slice(2),ts=require(typescript);
const plugin=require(bundle)({typescript:ts});
const answers=[];
for(const name of ['plain.ts','app.ts']){
  const file=path.join(root,name).replaceAll(path.sep,'/');
  const host={getCompilationSettings:()=>({module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext,allowImportingTsExtensions:true,noEmit:true,strict:true}),
    getScriptFileNames:()=>[file],getScriptVersion:()=>'1',getProjectVersion:()=>'1',
    getScriptSnapshot:f=>{const text=ts.sys.readFile(f);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>root,getDefaultLibFileName:o=>ts.getDefaultLibFilePath(o),
    fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,readDirectory:ts.sys.readDirectory,directoryExists:ts.sys.directoryExists,
    getDirectories:ts.sys.getDirectories,useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames};
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host),project:{},config:{}});
  answers.push({name,codes:ls.getSemanticDiagnostics(file).map(d=>d.code),loads:loads()});
}
process.stdout.write(JSON.stringify(answers));
`});
  const typescript=path.join(repository,'node_modules/typescript/lib/typescript.js');
  const output=execFileSync(process.execPath,[fixture.file('probe.cjs'),fixture.file('plugin/index.cjs'),typescript,fixture.root],
    {cwd:fixture.root,encoding:'utf8',env:{...process.env,ELNOR_PROBE_TYPESCRIPT:typescript}});
  assert.deepEqual(JSON.parse(output),[{name:'plain.ts',codes:[],loads:0},{name:'app.ts',codes:[],loads:1}]);
});

test('tsserver never lists, emits or edits a Surface file as a project file',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const fixture=project(t,{
    'tsconfig.json':JSON.stringify({compileOnSave:true,include:['**/*.ts','**/*.js'],compilerOptions:{module:'nodenext',moduleResolution:'nodenext',target:'es2022',strict:true,allowJs:true,
      composite:true,outDir:'out',rewriteRelativeImportExtensions:true}}),
    'app.ts':'import {Button} from "./ui/index.ts";\ndeclare const p: Parameters<typeof Button>[0];\np.foo;\nexport const answer = 42;\n',
    // A page nothing imports, whose header takes a broken JavaScript helper.
    'Page.eln':'import {loud} from "./page-helpers.js";\n\ncomponent Page() {\n  ui {\n    span (loud())\n  }\n}\n',
    'page-helpers.js':'export * from "./gone.js";\nexport const loud = () => "!";\n',
  });
  const request=tsserver(t,fixture.root);
  try{
    const index=fixture.file('ui/index.ts'),app=fixture.file('app.ts'),surface=fixture.file('ui/Button.eln');
    await request('open',{file:index,projectRootPath:fixture.root});
    // A composite project lists its files; a Surface file is not one of them.
    assert.deepEqual((await request('semanticDiagnosticsSync',{file:index})).map(d=>d.text),[]);
    // The server may refuse to emit a file that is not a project file; either
    // way nothing is written for it.
    await request('compileOnSaveEmitFile',{file:surface,forced:true}).catch(error=>assert.match(error.message,/No content available/));
    const emitted=await request('emit-output',{file:surface}).catch(error=>(assert.match(error.message,/No content available/),{outputFiles:[]}));
    assert.deepEqual(emitted.outputFiles??[],[]);
    await request('compileOnSaveEmitFile',{file:index,forced:true});
    const written=fs.readdirSync(path.join(fixture.root,'out'),{recursive:true}).map(slash).sort();
    assert.ok(written.includes('ui/index.js'),written.join());
    assert.deepEqual(written.filter(name=>name.includes('.eln')),[]);
    await request('open',{file:app,projectRootPath:fixture.root});
    const missing=(await request('semanticDiagnosticsSync',{file:app})).find(d=>d.code===2339);
    assert.ok(missing);
    const fixes=await request('getCodeFixes',{file:app,startLine:missing.start.line,startOffset:missing.start.offset,endLine:missing.end.line,endOffset:missing.end.offset,errorCodes:[2339]});
    assert.deepEqual(fixes.flatMap(fix=>fix.changes).filter(change=>slash(change.fileName).endsWith('.eln')),[]);
    // Move to file lists target files across the program, Surface files included.
    const moving={file:app,startLine:4,startOffset:1,endLine:4,endOffset:'export const answer = 42;'.length+1};
    const targets=await request('getMoveToRefactoringFileSuggestions',moving);
    assert.ok(targets.files.some(file=>slash(file).endsWith('/ui/index.ts')),targets.files.join());
    assert.deepEqual(targets.files.filter(file=>file.endsWith('.eln')),[]);
    // The helper of a page: its linking errors are the Surface language
    // service's to report, not the server's.
    const helpers=fixture.file('page-helpers.js');
    await request('open',{file:helpers,projectRootPath:fixture.root});
    // Asked again after a pause, so work the plugin might defer has run.
    for(const pause of [0,1000]){
      await new Promise(resolve=>setTimeout(resolve,pause));
      assert.deepEqual((await request('semanticDiagnosticsSync',{file:helpers})).map(d=>d.code),[]);
    }
  }finally{await request.close();}
});

// An Elnor library installed in node_modules (docs/mvp/COMPONENT-LIBRARIES-DESIGN.md):
// its exports name the TypeScript index under the elnor condition alone, and
// its peer range admits this Elnor.
const kitManifest=(extra={})=>JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`},...extra});
const kitFiles={
  'node_modules/my-kit/package.json':kitManifest(),
  'node_modules/my-kit/src/index.ts':'export {default as Badge} from "./Badge.eln";\nexport const formatDate = (date: Date): string => date.toISOString();\n',
  'node_modules/my-kit/src/Badge.eln':'component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n',
};
// A workspace whose tsconfig resolves with node10, which reads no exports.
const node10Config=JSON.stringify({compilerOptions:{module:'esnext',moduleResolution:'node10',target:'es2022',strict:true,noEmit:true,allowImportingTsExtensions:true}});

// In tsserver, a project module imports a library by name under a tsconfig
// that knows nothing of the elnor condition: the plugin resolves it to the
// library's index, as check:project does, so the module has no TS2307, its
// bindings are the library's, and the answer stays once the server settles.
test('in tsserver, a project module resolves a library with a node10 tsconfig',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const use='import {formatDate} from "my-kit";\nexport const day = formatDate(new Date());\n';
  const fixture=project(t,{'tsconfig.json':node10Config,...kitFiles,'use.ts':use});
  const request=tsserver(t,fixture.root);
  try{
    const file=fixture.file('use.ts'),codes=async()=>(await request('semanticDiagnosticsSync',{file})).map(d=>d.code);
    await request('open',{file,projectRootPath:fixture.root});
    assert.deepEqual(await codes(),[]);
    const offset='export const day = f'.length;
    const info=await request('quickinfo',{file,line:2,offset});
    assert.match(info.displayString,/formatDate\(date: Date\): string/);
    const definitions=await request('definition',{file,line:2,offset});
    assert.ok(definitions.some(d=>slash(d.file).endsWith('/node_modules/my-kit/src/index.ts')),JSON.stringify(definitions));
    await assertStable(request,codes,[]);
  }finally{await request.close();}
});

// In tsserver, a package that is no library (types only, whose types differ
// between node10, which reads its "types" field, and Elnor's profile, which
// reads its exports) keeps the workspace's resolution beside a library.
test('in tsserver, a non-library bare specifier keeps the workspace resolution',async t=>{
  execFileSync(process.execPath,[path.join(repository,'scripts/build-typescript-plugin.mjs')],{cwd:repository,stdio:'inherit'});
  const use='import type {T} from "plain";\nimport {formatDate} from "my-kit";\nexport const day: T = formatDate(new Date());\nexport const n: T = 1;\n';
  const fixture=project(t,{'tsconfig.json':node10Config,...kitFiles,
    'node_modules/plain/package.json':JSON.stringify({name:'plain',version:'1.0.0',types:'./old.d.ts',exports:{'.':{types:'./new.d.ts'}}}),
    'node_modules/plain/old.d.ts':'export type T = string;\n','node_modules/plain/new.d.ts':'export type T = number;\n','use.ts':use});
  const request=tsserver(t,fixture.root);
  try{
    const file=fixture.file('use.ts');
    await request('open',{file,projectRootPath:fixture.root});
    const found=await request('semanticDiagnosticsSync',{file});
    assert.deepEqual(found.map(d=>[d.code,d.start.line,d.text]),[[2322,4,"Type 'number' is not assignable to type 'string'."]]);
  }finally{await request.close();}
});

// A library check:project refuses (its peer range leaves this Elnor out, or
// "types" is listed before "elnor"), imported by a module: the plugin
// reports what check:project reports, at the specifiers, alone, under
// Elnor's options and under a node10 tsconfig: the import resolves to no
// module, so its bindings are any and nothing follows from it.
test('the plugin reports ELN-LIBRARY-VERSION and ELN-LIBRARY-ENTRY where check:project does',t=>{
  const refused={
    'ELN-LIBRARY-VERSION':{'node_modules/my-kit/package.json':kitManifest({peerDependencies:{elnor:'^99.0.0'}})},
    'ELN-LIBRARY-ENTRY':{'node_modules/my-kit/package.json':kitManifest({exports:{'.':{types:'./src/index.d.ts',elnor:'./src/index.ts'}}}),
      'node_modules/my-kit/src/index.d.ts':'export declare const Badge: any;\nexport declare const formatDate: (date: Date) => string;\n'},
  };
  const kit='import {formatDate} from "my-kit";\nexport {Badge} from "my-kit";\nexport const day: number = formatDate(new Date());\n';
  const app='import {Badge} from "./kit.ts";\ncomponent App() {\n  ui {\n    Badge label="Go"\n  }\n}\n';
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  for(const [code,files] of Object.entries(refused))for(const options of [{},{module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Node10}]){
    const s=service(t,{...kitFiles,...files,'kit.ts':kit,'App.eln':app},{roots:['kit.ts'],options});
    const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics;
    const shown=s.diagnostics('kit.ts').map(d=>['kit.ts',d.code,d.start,d.length,text(d)]);
    assert.deepEqual(shown,checked.map(d=>[slash(path.relative(s.root,d.file)),d.code,d.start,d.length,d.message]));
    assert.deepEqual(shown.map(d=>[d[1],d[2]]),[[code,kit.indexOf('my-kit')],[code,kit.lastIndexOf('my-kit')]]);
  }
});

// What is a package's file is asked from the project, whose root is never
// inside a package: the modules of an application kept under some
// node_modules path are Elnor's to answer for as anywhere else (a Surface
// file resolves, an asset is typed by Elnor's module), and what the
// application installs is still a package's.
test('an application under a node_modules path is answered for as the same application elsewhere',t=>{
  const shown={};
  for(const place of ['plain/app','node_modules/host/app']){
    const at=name=>`${place}/${name}`;
    const s=service(t,{[at('package.json')]:'{"private":true,"type":"module"}\n',[at('App.eln')]:'component App() {\n  ui {\n    span "a"\n  }\n}\n',
      [at('logo.svg')]:'<svg/>\n',[at('ui.ts')]:'export {default as App} from "./App.eln";\n',
      [at('node_modules/dep/package.json')]:'{"name":"dep","version":"1.0.0","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n',[at('node_modules/dep/index.js')]:'export const size = 1;\n',[at('node_modules/dep/index.d.ts')]:'export * from "./Gone.eln";\nexport declare const size: number;\n',
      [at('kit.ts')]:'import logo from "./logo.svg";\nimport {size} from "dep";\nexport {App} from "./ui.ts";\nexport const n: number = logo;\nexport const t: string = size;\n'},{roots:[at('kit.ts')]});
    s.plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:path.join(s.root,place),projectRoots:[],surfaceRoots:[path.join(s.root,place)]});
    shown[place]=[at('kit.ts'),at('ui.ts')].map(name=>s.diagnostics(name).map(d=>`${d.code} ${d.start}`));
  }
  // The asset is typed by Elnor's module, and the installed package, whose
  // declarations lead to a Surface file, is refused as a package is.
  assert.deepEqual(shown['plain/app'],[['2322 99','ELN-PACKAGE-SURFACE 51'],[]]);
  assert.deepEqual(shown['node_modules/host/app'],shown['plain/app']);
});

// A library's source stays inside its package. A relative path in the
// header of a library's Surface file that leaves it, an import only types
// read included, resolves to no module in the Surface file's contract
// module, as in check:project: the prop it would type is any.
test('a library Surface header\'s path out of the package resolves to no module in its contract',t=>{
  const button='import type {Tone} from "../../../tone.ts";\nimport type {Inside} from "./inside.ts";\n\ncomponent Button(label: string, tone?: Tone, inside?: Inside) {\n  ui {\n    span label\n  }\n}\n';
  const s=service(t,{...kitFiles,'node_modules/my-kit/src/index.ts':'export {default as Button} from "./Button.eln";\n','node_modules/my-kit/src/Button.eln':button,
    'node_modules/my-kit/src/inside.ts':'export type Inside = 1;\n','tone.ts':'export type Tone = "plain" | "loud";\n','kit.ts':'export {Button} from "my-kit";\n'},{roots:['kit.ts']});
  s.diagnostics('kit.ts');
  const program=s.ls.getProgram(),contract=program.getSourceFiles().find(source=>source.fileName.endsWith('/my-kit/src/Button.eln'));
  assert.ok(contract,program.getSourceFiles().map(source=>source.fileName).filter(name=>name.includes('my-kit')).join('\n'));
  const resolved=name=>{
    const literal=contract.imports.find(item=>item.text===name);
    return program.getResolvedModule(contract,name,ts.getModeForUsageLocation(contract,literal,program.getCompilerOptions()))?.resolvedModule?.resolvedFileName;
  };
  assert.equal(resolved('../../../tone.ts'),undefined);
  assert.match(resolved('./inside.ts')??'',/my-kit\/src\/inside\.ts$/);
});

// A library's file carries no package identity in a resolution. A package
// whose manifest loses its elnor condition is no library's any more: at the
// next request its files resolve with TypeScript's identity again, without
// a restart.
test('a package that stops being a library gets its package identity back without a restart',t=>{
  const s=service(t,{...kitFiles,'node_modules/my-kit/src/index.ts':'export {helper} from "./helper.ts";\n','node_modules/my-kit/src/helper.ts':'export const helper = 1;\n',
    'use.ts':'import {helper} from "my-kit";\nexport const h: number = helper;\n'},{roots:['use.ts']});
  const identity=()=>{
    const program=s.ls.getProgram(),index=program.getSourceFiles().find(source=>slash(source.fileName).endsWith('/my-kit/src/index.ts'));
    const literal=index.imports[0];
    return program.getResolvedModule(index,literal.text,ts.getModeForUsageLocation(index,literal,program.getCompilerOptions())).resolvedModule.packageId;
  };
  assert.deepEqual(s.codes('use.ts'),[]);
  assert.equal(identity(),undefined);
  s.edit('node_modules/my-kit/package.json',JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{types:'./src/index.ts',import:'./src/index.ts'}}}));
  assert.deepEqual(s.codes('use.ts'),[]);
  assert.equal(identity()?.name,'my-kit');
});

// A Surface header that reads a refused library's import only in types keeps
// it (check:project's planner drops the import); once an edit reads it as a
// value, the import is refused at the next request, and what a module types
// through the Surface file follows, as check:project reports it.
test('a Surface header import read as a value after an edit is refused at the next request',t=>{
  const header='import {formatDate} from "my-kit";\ncomponent Card(day: ReturnType<typeof formatDate>) {\n  ui {\n    span (String(day))\n  }\n}\n';
  const use='import Card from "./Card.eln";\nexport const props: Parameters<typeof Card>[0] = {day: 1};\n';
  const app='import Card from "./Card.eln";\nimport {props} from "./use.ts";\ncomponent App() {\n  ui {\n    Card day=(String(props.day))\n  }\n}\n';
  const s=service(t,{...kitFiles,'node_modules/my-kit/package.json':kitManifest({peerDependencies:{elnor:'^99.0.0'}}),'Card.eln':header,'use.ts':use,'App.eln':app},{roots:['use.ts']});
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=()=>checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics.filter(d=>path.basename(d.file)==='use.ts').map(d=>d.code).sort();
  const shown=()=>s.codes('use.ts').map(code=>typeof code==='number'?`TS${code}`:code).sort();
  assert.deepEqual(shown(),['ELN-COMPONENT-USE','TS2322']);
  assert.deepEqual(shown(),checked());
  s.edit('Card.eln',header.replace('    span (String(day))\n','    span (String(day))\n    span (formatDate(new Date()))\n'));
  assert.deepEqual(shown(),['ELN-COMPONENT-USE']);
  assert.deepEqual(shown(),checked());
});

// A library in node_modules, its index using its component as a value, so
// that what is reported there names the component's file by package.
const usedKit=(at,{name='my-kit',version='1.0.0',index='import Button from "./Button.eln";\nexport {Button};\nexport const used = Button;\n'}={})=>({
  [`${at}/package.json`]:kitManifest({name,version}),[`${at}/src/index.ts`]:index,
  [`${at}/src/Button.eln`]:'component Button(label: string) {\n  ui {\n    span label\n  }\n}\n'});
const otherKit=at=>({[`${at}/package.json`]:kitManifest({name:'other'}),[`${at}/src/index.ts`]:'export {Button as OtherButton} from "my-kit";\n'});

// Two projects of a monorepo reach one installed copy of a library, which is
// the copy a bare import reaches from the first project's root and not from
// the second's: the plugin names its files from the first project by path,
// as check:project run from that project does, whichever project the server
// resolved first.
test('the plugin names a library two projects reach from the first project by path',t=>{
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const s=service(t,{...usedKit('node_modules/my-kit'),...otherKit('node_modules/other'),
    'apps/a/package.json':'{"type":"module"}\n','apps/a/use.ts':'export {Button} from "my-kit";\n',
    'apps/a/App.eln':'import {Button} from "./use.ts";\ncomponent App() {\n  ui {\n    Button label="a"\n  }\n}\n',
    'apps/b/package.json':'{"type":"module"}\n',...usedKit('apps/b/node_modules/my-kit',{version:'2.0.0'}),'apps/b/use.ts':'export {OtherButton} from "other";\n'},
  {roots:['apps/b/use.ts','apps/a/use.ts']});
  assert.deepEqual(s.codes('apps/b/use.ts'),[]);
  const shown=s.diagnostics('node_modules/my-kit/src/index.ts').filter(d=>d.code==='ELN-COMPONENT-USE').map(text);
  const checked=checkSurfaceProject(path.join(s.root,'apps/a/App.eln'),{outputDir}).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE'&&d.file==='my-kit/src/index.ts').map(d=>d.message);
  assert.equal(checked.length,1);
  assert.deepEqual(shown,checked);
});

// A module under a nested package.json (a marker such as {"type": "module"}
// in src/) is not a project of its own to check:project, which names a
// library's files from the root of the entry that reaches the module. The
// plugin knows no entry: the Surface language service gives it each
// module's root (projectRoots, which the extension forwards), so the name of
// a library copy other than the root's, hashed from that root, is the same.
test('a module under a nested package.json names library copies from the root of its entry, as check:project does',t=>{
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const s=service(t,{...usedKit('node_modules/my-kit'),...otherKit('node_modules/other'),...usedKit('node_modules/other/node_modules/my-kit'),
    'src/package.json':'{"type":"module"}\n','src/kit.ts':'import {OtherButton} from "other";\nexport {OtherButton};\nexport const held = OtherButton;\n',
    'App.eln':'import {OtherButton} from "./src/kit.ts";\ncomponent App() {\n  ui {\n    OtherButton label="a"\n  }\n}\n'},{roots:['src/kit.ts']});
  const used=()=>s.diagnostics('src/kit.ts').filter(d=>d.code==='ELN-COMPONENT-USE').map(text);
  const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE'&&path.basename(d.file)==='kit.ts').map(d=>d.message);
  assert.equal(checked.length,1);
  assert.match(checked[0],/component my-kit@1\.0\.0\+[0-9a-f]{8}\/src\/Button\.eln;/);
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  language.open(path.join(s.root,'App.eln'),fs.readFileSync(path.join(s.root,'App.eln'),'utf8'));
  const roots=language.projectRoots();
  assert.ok(roots.some(([file,root])=>slash(file)===slash(fs.realpathSync.native(path.join(s.root,'src/kit.ts')))&&slash(root)===slash(s.root)),JSON.stringify(roots));
  s.plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:s.root,projectRoots:roots});
  assert.deepEqual(used(),checked);
});

// The names an ordinary package's files write are classified once a run:
// five declaration files of a package that each import another package read
// that package's manifest once for the plugin, beside TypeScript's own read.
test('an ordinary package\'s imports are classified once a run',t=>{
  const files={'node_modules/dep/package.json':'{"name":"dep","types":"./index.d.ts"}\n','node_modules/dep/index.d.ts':'export type D = 1;\n',
    'node_modules/pkg/package.json':'{"name":"pkg","types":"./index.d.ts"}\n','node_modules/pkg/index.d.ts':[1,2,3,4,5].map(n=>`export * from "./part${n}.js";\n`).join(''),
    ...Object.fromEntries([1,2,3,4,5].map(n=>[`node_modules/pkg/part${n}.d.ts`,`export type {D as D${n}} from "dep";\n`])),
    'use.ts':'import type {D1} from "pkg";\nexport const d: D1 = 1;\n'};
  const fixture=project(t,files),reads=[];
  const host={
    getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>[fixture.file('use.ts')],getScriptVersion:()=>'1',getProjectVersion:()=>'1',
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>fixture.root,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),
    fileExists:ts.sys.fileExists,readFile:file=>{reads.push(slash(file));return ts.sys.readFile(file);},readDirectory:ts.sys.readDirectory,
    directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames,
    // A resolution cache, as tsserver's project has one: TypeScript reads a
    // package's manifest once.
    resolveModuleNameLiterals:(literals,containingFile,redirected,options,sourceFile)=>literals.map(literal=>
      ts.resolveModuleName(literal.text,containingFile,options,host,cache,redirected,ts.getModeForUsageLocation(sourceFile,literal,options))),
  };
  let cache;
  const manifestReads=()=>reads.filter(file=>file.endsWith('/node_modules/dep/package.json')).length;
  // TypeScript's own reads, without the plugin.
  cache=ts.createModuleResolutionCache(fixture.root,file=>file,createTypeScriptOptions());
  const plain=ts.createLanguageService({...host},ts.createDocumentRegistry());
  assert.deepEqual(plain.getSemanticDiagnostics(fixture.file('use.ts')).map(d=>d.code),[]);
  plain.dispose();
  const own=manifestReads();
  reads.length=0;
  cache=ts.createModuleResolutionCache(fixture.root,file=>file,createTypeScriptOptions());
  const plugin=init({typescript:ts});
  plugin.onConfigurationChanged(sentByExtension(fixture.root));
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{},config:{}});
  t.after(()=>ls.dispose());
  assert.deepEqual(ls.getSemanticDiagnostics(fixture.file('use.ts')).map(d=>d.code),[]);
  assert.equal(manifestReads(),own+1);
});

// In an Elnor project that imports ordinary packages, a request with
// nothing changed classifies no import again, and compares each path the
// classification read with the disk once: what a bare import classifies as
// is a fact of the disk, kept while the disk stays as it was read. A
// manifest that changes is found at the next request, with no event. A
// module that can no longer be read is found too (the permission cells of
// the parity suite), by its change time.
test('a request with nothing changed classifies no package import again, and a changed manifest is read at the next',t=>{
  const files={'package.json':'{"name":"app","type":"module"}\n','App.eln':'component App() {\n  ui {\n    span "a"\n  }\n}\n'},roots=[];
  for(let i=0;i<4;i++){
    files[`node_modules/pkg${i}/package.json`]=JSON.stringify({name:`pkg${i}`,version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}});
    files[`node_modules/pkg${i}/index.js`]=`export const f${i} = () => ${i};\n`;
    files[`node_modules/pkg${i}/index.d.ts`]=`export declare function f${i}(): number;\n`;
  }
  for(let i=0;i<12;i++){files[`src/m${i}.ts`]=`import {f${i%4}} from "pkg${i%4}";\nimport {f${(i+1)%4}} from "pkg${(i+1)%4}";\nexport const v${i}: number = f${i%4}() + f${(i+1)%4}();\n`;roots.push(`src/m${i}.ts`);}
  const s=service(t,files,{roots});
  assert.deepEqual(s.codes('src/m0.ts'),[]);
  const before=classificationCount(),stats=[],opened=[],stat=fs.statSync,open=fs.openSync;
  fs.statSync=(target,...rest)=>{stats.push(slash(String(target)));return stat(target,...rest);};
  fs.openSync=(target,...rest)=>{opened.push(slash(String(target)));return open(target,...rest);};
  try{for(let i=0;i<3;i++)assert.deepEqual(s.codes('src/m0.ts'),[]);}
  finally{fs.statSync=stat;fs.openSync=open;}
  assert.equal(classificationCount(),before,'nothing is classified again');
  // Nor is a module that was found readable opened again while its size
  // and times stay: whether it can be read is asked by a stat.
  assert.deepEqual(opened,[]);
  // Each path once a request, however many modules import the package.
  const manifest=slash(path.join(s.root,'node_modules/pkg0/package.json'));
  assert.equal(stats.filter(file=>file===manifest).length,3);
  // The classifier and the readability check share the declaration's
  // fingerprint within a request, and sample it again on the next one.
  const declaration=s.file('node_modules/pkg0/index.d.ts');
  assert.equal(stats.filter(file=>file===declaration).length,3);
  // The package now names a runtime file that is not there.
  fs.writeFileSync(path.join(s.root,'node_modules/pkg0/package.json'),JSON.stringify({name:'pkg0',version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./gone.js'}}}));
  assert.deepEqual(s.codes('src/m0.ts'),['ELN-PACKAGE-RESOLVE']);
  assert.ok(classificationCount()>before);
});

test('first diagnostics skip real paths of unrelated files without triple-slash references',t=>{
  const files=Object.fromEntries(Array.from({length:40},(_,i)=>[`m${i}.ts`,'export const x = 1;\n']));
  const s=service(t,files);
  // tsserver has already built the program when it asks for diagnostics.
  s.ls.getProgram();
  const native=fs.realpathSync.native,others=new Set(Object.keys(files).slice(1).map(s.file)),seen=[];
  t.mock.method(fs.realpathSync,'native',function(file,...args){
    if(others.has(slash(String(file))))seen.push(file);
    return native(file,...args);
  });
  assert.deepEqual(s.ls.getSemanticDiagnostics(s.file('m0.ts')),[]);
  assert.equal(seen.length,0);
});

test('cold package lookups read the same manifest a bounded number of times per query',t=>{
  const count=24,modules=Array.from({length:count},(_,i)=>'m'+i+'.ts');
  const app=modules.map((name,i)=>`import {x as x${i}} from "./${name}";`).join('\n')+'\ncomponent App() {\n  state n: number = x0;\n  ui {\n    span (String(n))\n  }\n}\n';
  const s=service(t,{'App.eln':app,'node_modules/pkg/package.json':'{"name":"pkg","types":"./index.d.ts"}',
    'node_modules/pkg/index.d.ts':'export type T = number;',
    ...Object.fromEntries(modules.map(name=>[name,'import type {T} from "pkg";\nexport const x: T = 1;\n']))},{roots:modules});
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  language.open(s.file('App.eln'),app);
  const read=fs.readFileSync,manifest=s.file('node_modules/pkg/package.json');
  let reads=0;
  t.mock.method(fs,'readFileSync',function(file,...rest){
    if(typeof file==='string'&&slash(file)===manifest)reads++;
    return read.call(this,file,...rest);
  });
  for(const [name,query] of [['plugin',()=>s.ls.getSemanticDiagnostics(s.file('m0.ts'))],['language',()=>language.diagnostics(s.file('App.eln'))]]){
    reads=0;
    assert.deepEqual(query().map(d=>d.code),[]);
    assert.ok(reads>0&&reads<=5,`${name}: ${reads} reads`);
  }
  s.write('node_modules/pkg/next.d.ts','export type T = string;');
  s.edit('node_modules/pkg/package.json','{"name":"pkg","types":"./next.d.ts"}');
  language.invalidateDisk(manifest);
  assert.deepEqual(s.ls.getSemanticDiagnostics(s.file('m0.ts')).map(d=>d.code),[2322]);
  assert.deepEqual(language.diagnostics(s.file('App.eln')).map(d=>d.code),['TS2322']);
});

// A project without Elnor libraries: the plugin asks no module format of
// its own, and reads each manifest once more than TypeScript does (its
// classification, and the resolution that looks for an ordinary package's
// Surface files: ELN-PACKAGE-SURFACE), kept while the file stays the same,
// whatever the number of files and of requests.
test('a project without libraries costs the plugin no module format and one manifest read a package, kept across requests',t=>{
  const count=40,files={'package.json':'{"name":"app","type":"module"}\n','node_modules/pkg/package.json':'{"name":"pkg","types":"./index.d.ts"}\n',
    'node_modules/pkg/index.d.ts':'export type D = 1;\nexport type {E} from "dep";\n',
    'node_modules/dep/package.json':'{"name":"dep","types":"./index.d.ts"}\n','node_modules/dep/index.d.ts':'export type E = 2;\n',...Object.fromEntries(Array.from({length:count},(_,n)=>[`src/m${n}.ts`,`import type {D} from "pkg";\nexport const d${n}: D = 1;\n`]))};
  const fixture=project(t,files),reads=[],names=Object.keys(files).filter(name=>name.startsWith('src/')).map(fixture.file);
  let cache;
  const host={getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>names,getScriptVersion:()=>'1',getProjectVersion:()=>'1',
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>fixture.root,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),fileExists:ts.sys.fileExists,
    readFile:file=>{reads.push(slash(file));return ts.sys.readFile(file);},readDirectory:ts.sys.readDirectory,directoryExists:ts.sys.directoryExists,
    getDirectories:ts.sys.getDirectories,useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames,
    resolveModuleNameLiterals:(literals,containingFile,redirected,options,sourceFile)=>literals.map(literal=>
      ts.resolveModuleName(literal.text,containingFile,options,host,cache,redirected,ts.getModeForUsageLocation(sourceFile,literal,options)))};
  const manifests=()=>Object.fromEntries(['/package.json','/node_modules/pkg/package.json','/node_modules/dep/package.json'].map(end=>[end,reads.filter(file=>file===slash(fixture.root)+end).length]));
  cache=ts.createModuleResolutionCache(fixture.root,file=>file,createTypeScriptOptions());
  const plain=ts.createLanguageService({...host},ts.createDocumentRegistry());
  for(const name of names)plain.getSemanticDiagnostics(name);
  plain.dispose();
  const own=manifests();
  reads.length=0;
  cache=ts.createModuleResolutionCache(fixture.root,file=>file,createTypeScriptOptions());
  let formats=0;
  const counted=Object.create(ts,{getImpliedNodeFormatForFile:{value:(...args)=>{formats++;return ts.getImpliedNodeFormatForFile(...args);}}});
  const plugin=init({typescript:counted});
  plugin.onConfigurationChanged(sentByExtension(fixture.root));
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{},config:{}});
  t.after(()=>ls.dispose());
  for(const name of names)assert.deepEqual(ls.getSemanticDiagnostics(name).map(d=>d.code),[]);
  assert.equal(formats,0);
  const once={'/package.json':own['/package.json']+1,'/node_modules/pkg/package.json':own['/node_modules/pkg/package.json']+1,
    '/node_modules/dep/package.json':own['/node_modules/dep/package.json']+1};
  assert.deepEqual(manifests(),once);
  // Asked again, every file reads nothing more; nor do 50 more requests,
  // with no change on disk, for a bare name a declaration file in
  // node_modules writes ("dep") either.
  for(const name of names)ls.getSemanticDiagnostics(name);
  for(let request=0;request<50;request++)ls.getSemanticDiagnostics(names[request%names.length]);
  assert.deepEqual(manifests(),once);
});

// The project roots the extension sends again unchanged (with each change of
// an unsaved Surface buffer) are not read again: nothing is renamed and the
// server is not asked for diagnostics again.
test('project roots sent again unchanged change nothing',t=>{
  const s=service(t,{'use.ts':'export const u = 1;\n'},{roots:['use.ts']});
  let refreshes=0;
  const plugin=init({typescript:ts});
  const host={getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>[s.file('use.ts')],getScriptVersion:()=>'1',
    getScriptSnapshot:file=>{const text=ts.sys.readFile(file);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>s.root,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,
    directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames};
  const ls=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{refreshDiagnostics(){refreshes++;}},config:{}});
  t.after(()=>ls.dispose());
  const roots=[[s.file('use.ts'),s.root]];
  plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:s.root,projectRoots:roots});
  assert.equal(refreshes,1);
  for(let round=0;round<3;round++)plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:s.root,projectRoots:roots.map(pair=>[...pair])});
  assert.equal(refreshes,1);
  plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:s.root,projectRoots:[]});
  assert.equal(refreshes,2);
});

// Two libraries that import each other, a-kit from the application and the
// copy of b-kit nested in a-kit only from a-kit: with no root forwarded,
// b-kit's files take a-kit's root, the application's, as check:project names
// them, whichever library the plugin roots first.
test('libraries that import each other are named from the application\'s root',t=>{
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-ts-plugin-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const nested='node_modules/a-kit/node_modules/b-kit';
  const s=service(t,{
    'node_modules/a-kit/package.json':kitManifest({name:'a-kit'}),'node_modules/a-kit/src/index.ts':'export {Button as BButton} from "b-kit";\nexport const a = 1;\n',
    ...usedKit(nested,{name:'b-kit',index:'import Button from "./Button.eln";\nexport {Button};\nexport const used = Button;\nexport {a} from "a-kit";\n'}),
    ...usedKit('node_modules/b-kit',{name:'b-kit',version:'2.0.0'}),
    'use.ts':'export {BButton} from "a-kit";\n','App.eln':'import {BButton} from "./use.ts";\ncomponent App() {\n  ui {\n    BButton label="a"\n  }\n}\n'},{roots:['use.ts']});
  assert.deepEqual(s.codes('use.ts'),[]);
  const shown=s.diagnostics(`${nested}/src/index.ts`).filter(d=>d.code==='ELN-COMPONENT-USE').map(text);
  const checked=checkSurfaceProject(path.join(s.root,'App.eln'),{outputDir}).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE').map(d=>d.message);
  assert.equal(checked.length,1);
  assert.match(checked[0],/component b-kit@1\.0\.0\+[0-9a-f]{8}\/src\/Button\.eln;/);
  assert.deepEqual(shown,checked);
});

// "First by path" is one key in every editor tool: the least project root by
// path. With entries in /w/a-b and /w/a/sub (whose project is /w/a), both
// reaching one module, the module is /w/a's, though the entry in /w/a-b sorts
// first as a file.
test('the language service takes the first project root by path for a module two projects reach',t=>{
  const s=service(t,{...usedKit('node_modules/my-kit'),'w/a-b/package.json':'{"type":"module"}\n','w/a/package.json':'{"type":"module"}\n',
    'w/lib/kit.ts':'export {Button} from "my-kit";\n',
    'w/a-b/X.eln':'import {Button} from "../lib/kit.ts";\ncomponent X() {\n  ui {\n    Button label="x"\n  }\n}\n',
    'w/a/sub/Y.eln':'import {Button} from "../../lib/kit.ts";\ncomponent Y() {\n  ui {\n    Button label="y"\n  }\n}\n'},{roots:['w/lib/kit.ts']});
  const language=createSurfaceLanguageService({root:s.root});
  t.after(()=>language.dispose());
  for(const name of ['w/a-b/X.eln','w/a/sub/Y.eln'])language.open(path.join(s.root,name),fs.readFileSync(path.join(s.root,name),'utf8'));
  const kit=slash(fs.realpathSync.native(path.join(s.root,'w/lib/kit.ts')));
  const roots=language.projectRoots().filter(([file])=>slash(file)===kit).map(([,root])=>slash(root));
  assert.deepEqual(roots,[slash(path.join(s.root,'w/a'))]);
});

// A module that a linked ordinary package's index names but that is missing
// appears with a Surface re-export: the plugin refuses the package at the
// next request, with no edit to the importer, as check:project does.
test('a module that appears behind a linked package\'s index makes the plugin refuse the package',t=>{
  const s=service(t,{'package.json':files['package.json'],
    'packages/plain-kit/package.json':JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}}),
    'packages/plain-kit/src/index.ts':'export {helper} from "./util.ts";\nexport const size = 1;\n',
    'kit.ts':'import {size} from "plain-kit";\nexport const s: string = String(size);\n'},{roots:['kit.ts']});
  fs.mkdirSync(path.join(s.root,'node_modules'));
  if(!linkDirectory(path.join(s.root,'packages','plain-kit'),path.join(s.root,'node_modules','plain-kit'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  t.after(()=>{try{removeLink(path.join(s.root,'node_modules','plain-kit'));}catch{}});
  assert.deepEqual(s.codes('kit.ts'),[]);
  s.write('packages/plain-kit/src/util.ts','export {default as Badge} from "./Badge.eln";\nexport const helper = 1;\n');
  s.write('packages/plain-kit/src/Badge.eln','component Badge() {\n  ui {\n    span "b"\n  }\n}\n');
  s.touch();
  assert.deepEqual(s.codes('kit.ts'),['ELN-PACKAGE-SURFACE']);
});

// A manifest decides a library's refusal: an edit to one alone, which
// changes no file of the program, reaches the plugin through the server's
// file watcher (the server host's watchFile, as a Surface file does), and
// the plugin decides again and asks the editor for diagnostics, the problem
// appearing, then fixed in the manifest, as check:project decides it.
function watchingHost(){
  const watched=new Map();
  const make=()=>({...ts.sys,watchDirectory:()=>({close(){}}),
    watchFile:(file,callback)=>{watched.set(slash(path.resolve(file)),callback);return {close(){watched.delete(slash(path.resolve(file)));}};}});
  return {watched,make};
}
for(const viaEvent of [true,false]){
  test(`package watchers follow a new runtime entry ${viaEvent?'on a manifest event':'at the next diagnostic without an event'}`,t=>{
    const server=watchingHost(),manifest='node_modules/pkg/package.json';
    const entry=name=>JSON.stringify({name:'pkg',type:'module',exports:{types:'./index.d.ts',default:'./'+name}});
    const s=service(t,{
      [manifest]:entry('old.js'),
      'node_modules/pkg/index.d.ts':'export declare const value: number;',
      'node_modules/pkg/old.js':'export const value = 1;',
      'node_modules/pkg/replacement.js':'export const value = 2;',
      'use.ts':'import {value} from "pkg";\nexport const n: number = value;\n'
    },{roots:['use.ts'],serverHost:server.make});
    const old=s.file('node_modules/pkg/old.js'),next=s.file('node_modules/pkg/replacement.js');
    assert.deepEqual(s.codes('use.ts'),[]);
    assert.ok(server.watched.has(old));
    const count=server.watched.size;
    s.write(manifest,entry('replacement.js'));
    if(viaEvent)server.watched.get(s.file(manifest))();
    else assert.deepEqual(s.codes('use.ts'),[]);
    assert.ok(server.watched.has(next),'watch the new target even when the import is still valid');
    assert.ok(!server.watched.has(old),'release the old target');
    assert.equal(server.watched.size,count);
    const before=s.refreshes();
    fs.unlinkSync(next);
    server.watched.get(next)();
    assert.ok(s.refreshes()>before);
    assert.deepEqual(s.codes('use.ts'),['ELN-PACKAGE-RESOLVE']);
  });
}
test('one unchanged package event checks the project version once across importers',t=>{
  const server=watchingHost(),roots=Array.from({length:20},(_,i)=>`m${i}.ts`);
  const s=service(t,{
    ...splitTypes,
    'node_modules/pkg/browser.d.ts':'export type T = number;\n',
    ...Object.fromEntries(roots.map(file=>[file,'import type {T} from "pkg";\nexport const n: T = 1;\n']))
  },{roots,serverHost:server.make});
  assert.deepEqual(s.codes(roots[0]),[]);
  const version=s.host.getProjectVersion;
  let calls=0;
  s.host.getProjectVersion=()=>{calls++;return version();};
  server.watched.get(s.file('node_modules/pkg/package.json'))();
  assert.equal(calls,1);
});
test('package rechecks follow edits between type and value imports',t=>{
  const server=watchingHost(),manifest='node_modules/pkg/package.json';
  const entry=name=>JSON.stringify({name:'pkg',type:'module',exports:{types:'./index.d.ts',default:'./'+name}});
  const types='import type {value} from "pkg";\nexport type T = typeof value;\n';
  const s=service(t,{
    [manifest]:entry('index.js'),
    'node_modules/pkg/index.d.ts':'export declare const value: number;',
    'node_modules/pkg/index.js':'export const value = 1;',
    'use.ts':types
  },{roots:['use.ts'],serverHost:server.make});
  assert.deepEqual(s.codes('use.ts'),[]);
  s.edit('use.ts','import {value} from "pkg";\nexport const n: number = value;\n');
  assert.deepEqual(s.codes('use.ts'),[]);
  s.write(manifest,entry('missing.js'));
  server.watched.get(s.file(manifest))();
  assert.deepEqual(s.codes('use.ts'),['ELN-PACKAGE-RESOLVE']);
  const before=s.refreshes();
  assert.deepEqual(s.codes('use.ts'),['ELN-PACKAGE-RESOLVE']);
  assert.equal(s.refreshes(),before);
  s.edit('use.ts',types);
  assert.deepEqual(s.codes('use.ts'),[]);
  const stable=s.refreshes();
  for(const name of ['index.js','missing.js']){
    s.write(manifest,entry(name));
    server.watched.get(s.file(manifest))();
    assert.deepEqual(s.codes('use.ts'),[]);
    assert.equal(s.refreshes(),stable);
  }
});
test('removing package imports releases their probes and keeps shared inputs watched',t=>{
  const server=watchingHost(),use=name=>`import {value} from "${name}";\nexport const n: number = value;\n`;
  const pkg=name=>({
    [`node_modules/${name}/package.json`]:JSON.stringify({name,type:'module',exports:{types:'./index.d.ts',default:'./index.js'}}),
    [`node_modules/${name}/index.d.ts`]:'export declare const value: number;',
    [`node_modules/${name}/index.js`]:'export const value = 1;'
  });
  const s=service(t,{...pkg('keep'),...pkg('drop'),'a.ts':use('keep'),'b.ts':use('keep'),'child.ts':use('drop')},
    {roots:['a.ts','b.ts'],serverHost:server.make});
  const paths=()=>[...server.watched.keys()].sort();
  const check=()=>assert.deepEqual(s.codes('a.ts'),[]);
  check();
  const initial=paths();
  for(const source of [use('drop'),'export * from "./child.ts";\n']){
    s.edit('b.ts',source);
    check();
    assert.ok(server.watched.has(s.file('node_modules/drop/index.js')));
    s.edit('b.ts','export {};\n');
    check();
    assert.deepEqual(paths(),initial);
  }
  const stat=fs.statSync,seen=[];
  t.mock.method(fs,'statSync',function(file,...args){
    if(slash(String(file)).includes('/node_modules/drop/'))seen.push(file);
    return stat(file,...args);
  });
  check();
  assert.deepEqual(seen,[]);
  const target=s.file('node_modules/keep/index.js');
  fs.unlinkSync(target);
  server.watched.get(target)();
  assert.deepEqual(s.codes('a.ts'),['ELN-PACKAGE-RESOLVE']);
});
{
  const kitWithForms=(extra={})=>kitManifest({exports:{'.':{elnor:'./src/index.ts'}},...extra});
  const refusals={
    'ELN-LIBRARY-VERSION':{file:'node_modules/my-kit/package.json',good:kitWithForms(),bad:kitWithForms({peerDependencies:{elnor:'^99.0.0'}})},
    'ELN-LIBRARY-ENTRY':{file:'node_modules/my-kit/package.json',good:kitWithForms(),bad:kitWithForms({exports:{'.':{elnor:'./src/missing.ts'}}})},
    'ELN-PACKAGE-SURFACE':{file:'node_modules/my-kit/package.json',good:kitWithForms(),bad:kitWithForms({exports:{'.':'./src/index.ts'}})},
    'ELN-PACKAGE-RESOLVE':{file:'package.json',good:files['package.json'],bad:JSON.stringify({name:'my-kit',type:'module',exports:{'./other':'./other.ts'}})},
  };
  const use='import {formatDate} from "my-kit";\nexport const day: string = formatDate(new Date());\n';
  for(const [code,{file,good,bad}] of Object.entries(refusals)){
    test(`an edit to a manifest alone decides ${code} again in the plugin, both ways`,t=>{
      const server=watchingHost();
      const s=service(t,{...kitFiles,'other.ts':'export const o = 1;\n','use.ts':use,[file]:good},{roots:['use.ts'],serverHost:()=>server.make()});
      const shown=()=>s.diagnostics('use.ts').map(d=>[d.code,d.start]);
      assert.deepEqual(shown(),[]);
      const manifest=slash(path.join(s.root,file));
      assert.ok(server.watched.has(manifest),[...server.watched.keys()].join());
      for(const [text,expected] of [[bad,[[code,use.indexOf('my-kit')]]],[good,[]]]){
        const before=s.refreshes();
        fs.writeFileSync(path.join(s.root,file),text);
        server.watched.get(manifest)();
        assert.equal(s.refreshes(),before+1,'the plugin asks for diagnostics again');
        assert.deepEqual(shown(),expected);
      }
    });
  }
}

// Whatever temporary directory a test above made and did not remove.
after(removeTemporaryDirectories);
