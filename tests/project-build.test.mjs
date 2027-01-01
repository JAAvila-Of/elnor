import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createContentSecurityPolicy} from '../src/content-security-policy.mjs';
import {setupDOM,FakeNode,tick} from './fake-dom.mjs';
import {packageProject} from './package-fixtures.mjs';
import {removeLink} from './file-system-fixture.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {sourceKey,projectPath} from '../src/source-identity.mjs';

const script=fileURLToPath(new URL('../scripts/build-project.mjs',import.meta.url));
function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-build-')),project=path.join(root,'project with spaces');fs.mkdirSync(project);
  const links=[];
  t.after(()=>{
    for(const link of links)if(fs.lstatSync(link,{throwIfNoEntry:false}))fs.unlinkSync(link);
    assert.ok(path.resolve(root).startsWith(path.resolve(fs.realpathSync.native(os.tmpdir()))+path.sep)&&path.basename(root).startsWith('elnor-project-build-'));
    fs.rmSync(root,{recursive:true,force:true});
  });
  for(const name of ['App.eln','Counter.eln'])fs.writeFileSync(path.join(project,name),fs.readFileSync(new URL('../examples/authoring/'+name,import.meta.url)));
  return {root,project,entry:path.join(project,'App.eln'),outputDir:path.join(root,'output with spaces'),checkOutputDir:path.join(root,'check'),
    read:name=>fs.readFileSync(path.join(project,name),'utf8'),write:(name,source)=>fs.writeFileSync(path.join(project,name),source),
    link(link,target,type='file'){fs.symlinkSync(target,link,type);links.push(link);}};
}

test('project build CLI publishes a manifest for an explicit entry without changing source files',t=>{
  const f=fixture(t),before=f.read('Counter.eln');f.write('App.eln',f.read('App.eln').replace('component App()','component RenamedRoot()'));
  const result=spawnSync(process.execPath,[script,f.entry,'--out',f.outputDir],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);const built=JSON.parse(result.stdout);
  const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
  // Relative to the root the build used: this fixture has no package.json.
  assert.equal(manifest.entrySource,projectPath(f.entry,built.root));assert.equal(manifest.entryOutput,built.entryOutput);
  assert.equal(manifest.components.length,2);assert.ok(fs.existsSync(path.join(f.outputDir,manifest.entryOutput)));
  assert.ok(manifest.components.some(component=>component.source===projectPath(f.entry,built.root)&&component.name==='RenamedRoot'));
  for(const file of manifest.files)assert.equal(createHash('sha256').update(fs.readFileSync(path.join(f.outputDir,file.file))).digest('hex'),file.sha256);
  assert.equal(f.read('Counter.eln'),before);assert.deepEqual(fs.readdirSync(f.project).sort(),['App.eln','Counter.eln']);
});

const build=f=>buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
const readManifest=f=>JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
async function exercise(f,built,increment){
  const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
  setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
  target.descendants('button')[0].click();await tick();
  assert.match(target.textContent,new RegExp('Clicks: '+increment));assert.match(target.textContent,new RegExp('Last event: '+increment));
  dispose();assert.equal(target.childNodes.length,0);
}

test('new builds execute updated events and keep previous generations and unrelated files intact',async t=>{
  const f=fixture(t);fs.mkdirSync(f.outputDir);const first=build(f),old=readManifest(f);
  await exercise(f,first,1);const bytes=fs.readFileSync(path.join(f.outputDir,first.entryOutput),'utf8');
  fs.writeFileSync(path.join(f.outputDir,'notes.txt'),'keep');f.write('Counter.eln',f.read('Counter.eln').replace('count++;','count += 2;'));
  const second=build(f);await exercise(f,second,2);assert.notEqual(second.buildId,first.buildId);
  assert.equal(readManifest(f).ownerId,old.ownerId);assert.equal(fs.readFileSync(path.join(f.outputDir,'notes.txt'),'utf8'),'keep');
  assert.equal(fs.readFileSync(path.join(f.outputDir,first.entryOutput),'utf8'),bytes);
});

test('a failed typecheck retains the active manifest and every previous build file',t=>{
  const f=fixture(t);build(f);const before=fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
  const generations=fs.readdirSync(path.join(f.outputDir,'builds'));
  f.write('App.eln',f.read('App.eln').replace('Counter label=','Counter missing='));
  assert.throws(()=>build(f),error=>error.diagnostics?.some(d=>d.code==='TS2353'));
  assert.equal(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'),before);
  assert.deepEqual(fs.readdirSync(path.join(f.outputDir,'builds')),generations);
});

test('build refuses foreign nonempty destinations and file destinations without adopting them',t=>{
  const f=fixture(t);fs.mkdirSync(f.outputDir);fs.writeFileSync(path.join(f.outputDir,'keep.txt'),'foreign');
  assert.throws(()=>build(f),/without project ownership/);assert.deepEqual(fs.readdirSync(f.outputDir),['keep.txt']);
  const file=path.join(f.root,'destination.txt');fs.writeFileSync(file,'do not overwrite');
  assert.throws(()=>buildSurfaceProject(f.entry,{outputDir:file,checkOutputDir:f.checkOutputDir}),/must be a directory/);
  assert.equal(fs.readFileSync(file,'utf8'),'do not overwrite');
});

test('build refuses output overlap with entry or imported Surface sources',t=>{
  const f=fixture(t),original=f.read('App.eln');
  assert.throws(()=>buildSurfaceProject(f.entry,{outputDir:f.project,checkOutputDir:f.checkOutputDir}),/contain the entry source/);
  if(process.platform==='win32'){
    const suppliedProject=path.join(os.tmpdir(),path.relative(fs.realpathSync.native(os.tmpdir()),f.project));
    assert.throws(()=>buildSurfaceProject(f.entry,{outputDir:suppliedProject,checkOutputDir:f.checkOutputDir}),/contain the entry source/);
  }
  assert.equal(f.read('App.eln'),original);build(f);const before=fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
  const added=path.join(f.outputDir,'Added.eln');fs.writeFileSync(added,'component Added() { ui { span "kept" } }');
  f.write('App.eln','import Added from "../output with spaces/Added.eln";\n'+original);
  assert.throws(()=>build(f),/contain imported Surface sources/);assert.equal(fs.readFileSync(added,'utf8'),'component Added() { ui { span "kept" } }');
  assert.equal(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'),before);
});

// A link above the output is where the user keeps it (as macOS links /var):
// the build writes through it. A link inside the output is refused.
test('build writes through a linked output ancestor and refuses links inside the output',t=>{
  const f=fixture(t),target=path.join(f.root,'external');fs.mkdirSync(target);fs.writeFileSync(path.join(target,'keep.txt'),'keep');
  const link=path.join(f.root,'linked');f.link(link,target,process.platform==='win32'?'junction':'dir');
  const through=buildSurfaceProject(f.entry,{outputDir:path.join(link,'child'),checkOutputDir:f.checkOutputDir});
  assert.deepEqual(fs.readdirSync(target).sort(),['child','keep.txt']);
  assert.ok(fs.existsSync(path.join(target,'child',through.entryOutput)));
  build(f);const before=fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
  const generations=path.join(f.outputDir,'builds'),backup=path.join(f.outputDir,'saved-builds'),scope=fs.realpathSync(f.root)+path.sep;
  assert.ok(fs.realpathSync(generations).startsWith(scope)&&path.resolve(backup).startsWith(scope));
  fs.renameSync(generations,backup);f.link(generations,target,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>build(f),/symlinks or junctions/);assert.deepEqual(fs.readdirSync(target).sort(),['child','keep.txt']);
  assert.equal(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'),before);
});

test('build refuses metadata symlinks without replacing external files',t=>{
  for(const name of ['manifest.json','.elnor-project-output.json']){
    const f=fixture(t);build(f);const metadata=path.join(f.outputDir,name),original=fs.readFileSync(metadata,'utf8');
    fs.renameSync(metadata,path.join(f.outputDir,'saved-'+name));
    const external=path.join(f.root,'external.json');fs.writeFileSync(external,original);f.link(metadata,external);
    assert.throws(()=>build(f),/regular owned metadata/);assert.equal(fs.readFileSync(external,'utf8'),original);
  }
});

test('build refuses corrupt manifests and output ownership for another entry',t=>{
  const f=fixture(t);build(f);const manifest=path.join(f.outputDir,'manifest.json'),original=fs.readFileSync(manifest,'utf8');
  fs.writeFileSync(manifest,'not a build manifest');assert.throws(()=>build(f),/Invalid existing build manifest/);
  assert.equal(fs.readFileSync(manifest,'utf8'),'not a build manifest');fs.writeFileSync(manifest,original);
  const owner=path.join(f.outputDir,'.elnor-project-output.json'),data=JSON.parse(fs.readFileSync(owner,'utf8'));data.entryHash='0'.repeat(64);
  fs.writeFileSync(owner,JSON.stringify(data));assert.throws(()=>build(f),/ownership does not match/);
});

test('build packages ordinary ESM without executing application imports during compilation',async t=>{
  const f=fixture(t);t.after(()=>{delete globalThis.__elnorBuildExecuted;});
  f.write('initial.mts','(globalThis as any).__elnorBuildExecuted=true; export function initial() { return 7; }');
  f.write('App.eln','import {initial} from "./initial.mjs";\n'+f.read('App.eln').replace('state latest = 0;','state latest = initial();'));
  assert.equal(globalThis.__elnorBuildExecuted,undefined);const result=build(f);assert.equal(globalThis.__elnorBuildExecuted,undefined);
  assert.ok(readManifest(f).files.some(file=>file.file.includes('/.elnor-modules/')));
  const {mount}=await import(pathToFileURL(path.join(f.outputDir,result.entryOutput)).href);assert.equal(globalThis.__elnorBuildExecuted,true);
  setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});assert.match(target.textContent,/Last event: 7/);dispose();
});

test('build requires explicit disjoint output/cache paths and rejects invalid CLI arguments',t=>{
  const f=fixture(t);assert.throws(()=>buildSurfaceProject(f.entry),/Explicit project output/);
  assert.throws(()=>buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:path.join(f.outputDir,'cache')}),/disjoint/);
  for(const args of [[],[f.entry],[f.entry,'--out'],[f.entry,'--out',f.outputDir,'--force']]){
    const failed=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(failed.status,1);assert.match(failed.stderr,/Usage:/);
  }
  const missing=spawnSync(process.execPath,[script,path.join(f.project,'Missing.eln'),'--out',f.outputDir],{encoding:'utf8'});
  assert.equal(missing.status,1);assert.match(missing.stderr,/ENOENT/);assert.equal(fs.existsSync(f.outputDir),false);
});

const manifestOf=f=>JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
const declare=(f,origins)=>{
  f.write('package.json','{"private":true}');
  f.write('elnor.json',JSON.stringify({version:1,origins}));
};

test('the manifest records origins and the policy generated from them',t=>{
  const f=fixture(t);declare(f,{image:['https://img.example.com'],connect:['https://api.example.com']});
  build(f);const manifest=manifestOf(f);
  assert.equal(manifest.kind,'elnor-project-build-v5');
  assert.deepEqual(manifest.origins,{image:['https://img.example.com'],connect:['https://api.example.com']});
  assert.equal(manifest.contentSecurityPolicy,createContentSecurityPolicy({origins:manifest.origins}));
  assert.deepEqual(Object.keys(manifest).slice(Object.keys(manifest).indexOf('profile'),Object.keys(manifest).indexOf('profile')+3),
    ['profile','origins','contentSecurityPolicy']);
});

test('a project without elnor.json records the default policy and no origins',t=>{
  const f=fixture(t);build(f);const manifest=manifestOf(f);
  assert.deepEqual(manifest.origins,{});assert.equal(manifest.contentSecurityPolicy,createContentSecurityPolicy());
});

test('an invalid elnor.json publishes no build and keeps the previous manifest',t=>{
  const f=fixture(t);build(f);const before=fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
  declare(f,{script:["'unsafe-inline'"]});
  assert.throws(()=>build(f),error=>error.diagnostics?.some(d=>d.code==='ELN-PROJECT-CONFIG'));
  assert.equal(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'),before);
});

test('a build replaces an output whose active manifest is version 1',t=>{
  const f=fixture(t);build(f);const file=path.join(f.outputDir,'manifest.json'),old=manifestOf(f);
  old.kind='elnor-project-build-v1';old.entrySource=f.entry;delete old.origins;delete old.contentSecurityPolicy;fs.writeFileSync(file,JSON.stringify(old));
  const result=build(f);assert.notEqual(result.buildId,old.buildId);assert.equal(manifestOf(f).kind,'elnor-project-build-v5');
});

test('package builds release scratch on success, cache reuse and failure', t => {
  const f = packageProject(t);
  const keep = f.write('check/packages-existing/keep.txt', 'unrelated');
  const packageCache = {runs: 0};
  const compile = () => buildSurfaceProject(f.entry, {
    outputDir: f.outputDir, checkOutputDir: f.checkOutputDir, packageCache
  });
  const clean = () => {
    assert.deepEqual(fs.readdirSync(f.checkOutputDir), ['packages-existing']);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'unrelated');
  };
  const first = compile();
  clean();
  const second = compile();
  clean();
  assert.equal(packageCache.runs, 1);
  assert.ok(fs.existsSync(path.join(f.outputDir, first.entryOutput)));
  f.write('app/lib.ts', 'export const total = () => 5;');
  f.write('app/node_modules/fake-esm/index.js', 'export {greet} from "missing-package";');
  assert.throws(compile, error => error.diagnostics?.some(d => d.code.startsWith('ELN-PACKAGE')));
  assert.equal(packageCache.runs, 2);
  clean();
  assert.equal(readManifest(f).buildId, second.buildId);
});

test('a build packages npm imports and lists their files with checksums',async t=>{
  const f=packageProject(t);
  const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir}),manifest=readManifest(f);
  const packaged=manifest.files.filter(record=>record.file.includes('/.elnor-packages/'));
  assert.ok(packaged.length>=2,JSON.stringify(manifest.files));
  for(const record of packaged)assert.equal(createHash('sha256').update(fs.readFileSync(path.join(f.outputDir,record.file))).digest('hex'),record.sha256);
  assert.deepEqual(manifest.warnings,[]);assert.deepEqual(built.warnings,[]);
  const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
  setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
  assert.match(target.textContent,/Hello Ada/);assert.match(target.textContent,/5/);dispose();
});

test('check:project reports a bundling-only error at the application import',t=>{
  const f=packageProject(t);
  f.pkg('pkg-a',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},{'index.js':'export {read} from "pkg-b";','index.d.ts':'export declare function read(): unknown;'});
  f.pkg('pkg-b',{type:'module',exports:'./index.js'},{'index.js':'import fs from "fs";export const read=()=>fs;'});
  f.write('app/Reader.eln','import {read} from "pkg-a";\ncomponent Reader() {\n  state value: unknown = read();\n  ui { p "ok" }\n}\n');
  const entry=path.join(f.app,'Reader.eln');
  assert.deepEqual(checkSurfaceProject(entry,{outputDir:f.checkOutputDir}).diagnostics,[],'The editor-level check does not bundle');
  const diagnostic=checkSurfaceProject(entry,{outputDir:f.checkOutputDir,bundle:true}).diagnostics.find(d=>d.code==='ELN-PACKAGE-NODE');
  assert.ok(diagnostic);assert.equal(diagnostic.line,1);assert.match(diagnostic.message,/pkg-b/);
  const cli=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/check-project.mjs',import.meta.url)),entry],{encoding:'utf8'});
  assert.equal(cli.status,1);assert.match(cli.stderr,/ELN-PACKAGE-NODE/);
});

// A dependency of an ordinary package that cannot be resolved, which the
// project never imports itself: check:project, as the command runs it
// (bundling), refuses what both builds refuse, with one diagnostic, at the
// project's import that pulls the package in. Only bundling finds it: the
// editor-level check, which does not bundle, has nothing to say.
for(const [what,layout] of [
  ['that is not installed',f=>{f.pkg('pkg-a',{type:'module',main:'./index.js',types:'./index.d.ts'},{'index.js':'import {b} from "pkg-b";\nexport const v = b;\n','index.d.ts':'export declare const v: number;\n'});}],
  // A linked package resolves its own imports from its real path, where the
  // sibling the application links beside it is out of reach.
  ['that is linked beside the package, out of reach of its real path',f=>{
    f.write('packages/a/package.json',JSON.stringify({name:'pkg-a',version:'1.0.0',type:'module',main:'./index.js',types:'./index.d.ts'}));
    f.write('packages/a/index.js','import {b} from "pkg-b";\nexport const v = b;\n');f.write('packages/a/index.d.ts','export declare const v: number;\n');
    f.write('packages/b/package.json',JSON.stringify({name:'pkg-b',version:'1.0.0',type:'module',exports:'./b.js'}));f.write('packages/b/b.js','export const b = 1;\n');
    for(const name of ['a','b']){const link=path.join(f.app,'node_modules','pkg-'+name);fs.symlinkSync(path.join(f.root,'packages',name),link,process.platform==='win32'?'junction':'dir');f.links.push(link);}
  }],
])test(`a package's own dependency ${what} is ELN-PACKAGE-RESOLVE at the project's import, in check:project and in every build`,t=>{
  const f={...packageProject(t),links:[]};
  try{
    layout(f);
    const kit=f.write('app/kit.ts','import {v} from "pkg-a";\nexport const s: string = String(v);\n');
    const entry=f.write('app/Entry.eln','import {s} from "./kit.ts";\ncomponent Entry() {\n  ui {\n    p (s)\n  }\n}\n');
    const told=({code,file,line,start,length,message})=>({code,file,line,start,length,message});
    const refused=[{code:'ELN-PACKAGE-RESOLVE',file:fs.realpathSync.native(kit),line:1,start:'import {v} from '.length,length:'"pkg-a"'.length,
      message:'Package \'pkg-a\' imports \'pkg-b\', which cannot be resolved (reached from \'pkg-a\')'}];
    assert.deepEqual(checkSurfaceProject(entry,{outputDir:f.checkOutputDir,bundle:true}).diagnostics.map(told),refused);
    for(const mode of ['development','production']){
      let failure;
      try{buildSurfaceProject(entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});}catch(error){failure=error;}
      assert.deepEqual(failure?.diagnostics?.map(told),refused,mode);
    }
    const cli=spawnSync(process.execPath,[script.replace('build-project','check-project'),entry],{encoding:'utf8'});
    assert.equal(cli.status,1);assert.match(cli.stderr,/ELN-PACKAGE-RESOLVE .*kit\.ts:1: Package 'pkg-a' imports 'pkg-b', which cannot be resolved/);
    assert.deepEqual(checkSurfaceProject(entry,{outputDir:f.checkOutputDir,bundle:false}).diagnostics,[],'the editor-level check does not bundle');
  }finally{for(const link of f.links)removeLink(link);}
});

test('a build warning appears in the result and the manifest',t=>{
  const f=packageProject(t);
  f.pkg('pkg-dual',{exports:{'.':{types:'./index.d.ts',import:'./m.mjs',require:'./c.cjs'}}},{'m.mjs':'export const n=1;','c.cjs':'exports.n=1;','index.d.ts':'export declare const n: number;'});
  f.pkg('needs-dual',{main:'index.js',types:'index.d.ts'},{'index.js':'exports.read=()=>require("pkg-dual").n;','index.d.ts':'export declare function read(): number;'});
  f.write('app/Dual.eln','import {n} from "pkg-dual";\nimport {read} from "needs-dual";\ncomponent Dual() {\n  state a: number = n + read();\n  ui { p a }\n}\n');
  const entry = path.join(f.app, 'Dual.eln');
  const packageCache = {runs: 0};
  const build = (file, cache) => buildSurfaceProject(file, {
    outputDir: f.outputDir, checkOutputDir: f.checkOutputDir, packageCache: cache
  });
  const built = build(entry, packageCache);
  assert.deepEqual(built.warnings.map(w=>w.code),['ELN-PACKAGE-DUAL']);
  assert.deepEqual(readManifest(f).warnings.map(w=>w.code),['ELN-PACKAGE-DUAL']);
  const prefix = '\n\n';
  fs.writeFileSync(entry, prefix + fs.readFileSync(entry, 'utf8'));
  const moved = build(entry, packageCache);
  assert.equal(packageCache.runs, 1);
  assert.equal(moved.warnings[0].line, 3);
  assert.equal(moved.warnings[0].start, built.warnings[0].start + prefix.length);
  assert.deepEqual(readManifest(f).warnings, moved.warnings);
  assert.deepEqual(moved.warnings, build(entry).warnings);
  assert.equal(built.warnings[0].line, 1);
  assert.equal('importId' in moved.warnings[0], false);
  const other = f.write('app/Other.eln', fs.readFileSync(entry, 'utf8'));
  const renamed = buildSurfaceProject(other, {
    outputDir: path.join(f.root, 'other-output'), checkOutputDir: f.checkOutputDir, packageCache
  });
  assert.equal(packageCache.runs, 1);
  assert.equal(renamed.warnings[0].file, 'Other.eln');
  assert.equal(moved.warnings[0].file, 'Dual.eln');
});

// A project whose stylesheets come from local files and from a pinned CDN.
function cascadeProject(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-cascade-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,'app',name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('elnor.json',JSON.stringify({version:1,origins:{style:['https://cdn.example']}}));
  write('elnor.lock.json',JSON.stringify({version:1,modules:{'https://cdn.example/theme.css':{type:'style',integrity:'sha384-'+'A'.repeat(64),imports:[]}}}));
  for(const name of ['a','b','c'])write(name+'.css','.seg-'+name+' { color: red; }\n');
  const outputDir=path.join(root,'out');
  const build=entry=>buildSurfaceProject(write(...entry),{outputDir,checkOutputDir:path.join(root,'check')});
  const read=file=>fs.readFileSync(path.join(outputDir,...file.split('/')));
  const manifest=()=>JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
  // Each stylesheet as its URL, or as the selectors its file holds, in order.
  const sequence=()=>manifest().stylesheets.map(item=>item.url??[...read(item.file).toString('utf8').matchAll(/\.(seg-[a-z]+)/g)].map(match=>match[1]));
  return {root,write,build,read,manifest,sequence};
}

test('stylesheets follow evaluation order with CDN sheets between local segments',t=>{
  const p=cascadeProject(t);
  p.write('Child.eln','import "https://cdn.example/theme.css";\nimport "./b.css";\ncomponent Child() {\n  ui {\n    p "child"\n  }\n}\n');
  p.build(['App.eln','import "./a.css";\nimport Child from "./Child.eln";\nimport "./c.css";\ncomponent App() {\n  ui {\n    Child\n  }\n}\n']);
  const manifest=p.manifest();
  assert.equal(manifest.kind,'elnor-project-build-v5');
  assert.equal(manifest.stylesheet,undefined);assert.equal(manifest.cdnStylesheets,undefined);
  assert.deepEqual(p.sequence(),[['seg-a'],'https://cdn.example/theme.css',['seg-b','seg-c']]);
  for(const item of manifest.stylesheets.filter(item=>item.file)){
    assert.deepEqual(Object.keys(item).sort(),['file','integrity']);
    assert.equal(item.integrity,'sha384-'+createHash('sha384').update(p.read(item.file)).digest('base64'),item.file);
    assert.equal(manifest.files.find(record=>record.file===item.file).integrity,item.integrity);
  }
  assert.deepEqual(manifest.stylesheets.filter(item=>item.url),[{url:'https://cdn.example/theme.css'}]);
});

test('a CDN stylesheet imported only from a local module keeps its place between local sheets',t=>{
  const p=cascadeProject(t);
  p.write('theme.ts','import "https://cdn.example/theme.css";\nexport const tone = "dark";\n');
  p.build(['App.eln','import "./a.css";\nimport {tone} from "./theme.ts";\nimport "./c.css";\ncomponent App() {\n  ui {\n    p tone\n  }\n}\n']);
  assert.deepEqual(p.sequence(),[['seg-a'],'https://cdn.example/theme.css',['seg-c']]);
});

test('a CDN stylesheet of a component that is never rendered is locked but not linked',t=>{
  const p=cascadeProject(t);
  p.write('Unused.eln','import "https://cdn.example/theme.css";\ncomponent Unused() {\n  ui {\n    p "unused"\n  }\n}\n');
  p.write('Used.eln','import "./b.css";\ncomponent Used() {\n  ui {\n    p "used"\n  }\n}\n');
  p.write('index.ts','export {default as Unused} from "./Unused.eln";\nexport {default as Used} from "./Used.eln";\n');
  const entry=['App.eln','import "./a.css";\nimport {Used} from "./index.ts";\ncomponent App() {\n  ui {\n    Used\n  }\n}\n'];
  p.build(entry);
  assert.deepEqual(p.sequence(),[['seg-a','seg-b']]);
  const checked=checkSurfaceProject(path.join(p.root,'app','App.eln'),{outputDir:path.join(p.root,'check')});
  assert.deepEqual(checked.cdn.map(item=>item.url),['https://cdn.example/theme.css']);
});

// Outputs written before manifest version 4 held absolute source paths and
// the entry's key in the ownership marker; they rebuild in place.
test('an output from before version 4 is rebuilt in place and its marker rewritten',t=>{
  const f=fixture(t);build(f);
  const owner=path.join(f.outputDir,'.elnor-project-output.json'),marker=JSON.parse(fs.readFileSync(owner,'utf8'));
  fs.writeFileSync(owner,JSON.stringify({kind:'elnor-project-output-v1',id:marker.id,entryKey:sourceKey(f.entry)}));
  const old=manifestOf(f);old.kind='elnor-project-build-v3';old.entrySource=f.entry;
  for(const component of old.components)component.source=path.join(f.project,component.source);
  fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(old));
  const result=build(f),rewritten=JSON.parse(fs.readFileSync(owner,'utf8'));
  assert.notEqual(result.buildId,old.buildId);assert.equal(manifestOf(f).kind,'elnor-project-build-v5');
  assert.equal(rewritten.kind,'elnor-project-output-v2');assert.equal(rewritten.id,marker.id);
  assert.match(rewritten.entryHash,/^[0-9a-f]{64}$/);assert.equal(rewritten.entryKey,undefined);
});

test('a version 2 marker for another entry is refused',t=>{
  const f=fixture(t);build(f);
  const owner=path.join(f.outputDir,'.elnor-project-output.json'),marker=JSON.parse(fs.readFileSync(owner,'utf8'));
  assert.equal(marker.kind,'elnor-project-output-v2');
  fs.writeFileSync(owner,JSON.stringify({...marker,entryHash:'0'.repeat(64)}));
  assert.throws(()=>build(f),/ownership does not match/);
});

// What the build resolves at runtime decides an ordinary package import,
// in every mode: esbuild bundles a package under the conditions browser,
// import and default, with development or production for the mode, while
// check:project types it with TypeScript's resolution. An import that the
// build cannot resolve in either mode is ELN-PACKAGE-RESOLVE at its
// specifier, with the build's message, in check:project and in the build of
// both modes, so that a clean check means a build in every mode. A mode
// target that exists, as separate development and production builds, is
// normal npm practice and no error. A package imported only for types is
// never bundled.
function modalProject(t,manifest,files,header='import {value} from "modal";',body='p (String(value))'){
  const f=packageProject(t);
  f.pkg('modal',{type:'module',...manifest},{'index.d.ts':'export declare const value: number;\n',...files});
  f.write('app/Modal.eln',`${header}\ncomponent Modal() {\n  ui {\n    ${body}\n  }\n}\n`);
  return {...f,entry:path.join(f.app,'Modal.eln')};
}
// The refusal names each failing mode and why, the same in every tool.
const resolveError=(f,told,specifier='modal')=>({code:'ELN-PACKAGE-RESOLVE',message:`Cannot resolve package '${specifier}' from ${fs.realpathSync.native(f.app)} ${told}`});
const buildIn=(f,mode)=>{
  try{buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});}
  catch(error){if(error.diagnostics)return error.diagnostics.map(({code,message})=>({code,message}));throw error;}
  return [];
};
const checked=f=>checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics.map(({code,message})=>({code,message}));
for(const [mode,other] of [['production','development'],['development','production']]){
  test(`an exports condition for ${mode} listed before default, whose target is missing, is ELN-PACKAGE-RESOLVE in check:project and in every build`,t=>{
    const f=modalProject(t,{exports:{'.':{types:'./index.d.ts',[mode]:'./missing.js',default:'./index.js'}}},{'index.js':'export const value = 1;\n'});
    const refused=resolveError(f,`in ${mode}: exports target ./missing.js does not exist`);
    assert.deepEqual(checked(f),[refused]);
    assert.deepEqual(buildIn(f,mode),[refused]);
    assert.deepEqual(buildIn(f,other),[refused]);
  });
}
test('a package with only types is ELN-PACKAGE-RESOLVE at a value import in check:project and in every build',t=>{
  const exportsReason=mode=>`its "exports" give the root no target for the conditions browser, import, default and ${mode}`;
  for(const [manifest,told] of [[{types:'./index.d.ts'},'in development and production: it has no "exports", "browser", "module" or "main" entry and no index file'],
    [{exports:{'.':{types:'./index.d.ts'}}},`in development: ${exportsReason('development')}; in production: ${exportsReason('production')}`]]){
    const f=modalProject(t,manifest,{});
    assert.deepEqual(checked(f),[resolveError(f,told)],JSON.stringify(manifest));
    for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[resolveError(f,told)],mode);
  }
});
for(const typeOnly of [true,false])test(`a global declared through a ${typeOnly?'type-only':'side-effect'} import ${typeOnly?'skips':'runs'} its initializer`,async t=>{
  const f=fixture(t);
  f.write('package.json','{"type":"module"}');
  f.write('App.eln','import {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n');
  const header=typeOnly?'import type {} from "./globals.ts";':'import "./globals.ts";';
  f.write('lib.ts',header+'\nexport const x: typeof globalFlag = globalThis.globalFlag ?? 1;\n');
  f.write('globals.ts','export {};\ndeclare global { var globalFlag: number; }\nglobalThis.globalFlag = 2;\n');
  assert.equal('globalFlag' in globalThis,false);
  t.after(()=>{delete globalThis.globalFlag;});
  for(const mode of ['development','production']){
    delete globalThis.globalFlag;
    const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});
    const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
    setupDOM();
    const target=new FakeNode('root'),dispose=mount(target,{});
    assert.equal(target.textContent,typeOnly?'1':'2');
    dispose();
  }
});

test('a package imported only for types needs no runtime target',t=>{
  const f=modalProject(t,{types:'./index.d.ts'},{},'import type {value} from "modal";','p (String(1 as typeof value))');
  assert.deepEqual(checked(f),[]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[],mode);
});
test('separate development and production targets that exist build in each mode',async t=>{
  const f=modalProject(t,{exports:{'.':{types:'./index.d.ts',development:'./dev.js',production:'./prod.js',default:'./index.js'}}},
    {'dev.js':'export const value = 2;\n','prod.js':'export const value = 3;\n','index.js':'export const value = 1;\n'});
  assert.deepEqual(checked(f),[]);
  for(const [mode,value] of [['development','2'],['production','3']]){
    const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});
    const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
    setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
    assert.equal(target.textContent,value,mode);dispose();
  }
});
test('a package whose main is missing builds from its module field or index, as esbuild resolves it',t=>{
  for(const [manifest,files] of [[{main:'./missing.js',module:'./m.js'},{'m.js':'export const value = 1;\n'}],[{main:'./missing.js'},{'index.js':'export const value = 1;\n'}],
    [{main:'./lib/main'},{'lib/main.js':'export const value = 1;\n'}],[{main:'./lib'},{'lib/index.js':'export const value = 1;\n'}]]){
    const f=modalProject(t,{types:'./index.d.ts',...manifest},files);
    assert.deepEqual(checked(f),[],JSON.stringify(manifest));
    for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[],mode+' '+JSON.stringify(manifest));
  }
});

// Elnor's resolver decides where an ordinary package's import runs, and the
// build obeys it, so check and build agree by construction. Layouts where
// a hand copy of esbuild's resolution used to check clean while the build
// failed: types from @types alone, a browser field that maps the entry to a
// missing file, a main that names a directory whose package.json names a
// missing file, and a package directory without a package.json.
function entryProject(t,name,files){
  const f=packageProject(t);
  for(const [file,text] of Object.entries(files))f.write(path.join('app/node_modules',file),text);
  f.write('app/Entry.eln',`import {value} from "${name}";\ncomponent Entry() {\n  ui {\n    p (String(value))\n  }\n}\n`);
  return {...f,entry:path.join(f.app,'Entry.eln')};
}
const declared='export declare const value: number;\n';
for(const [name,files,told] of [
  ['ghost',{'@types/ghost/package.json':JSON.stringify({name:'@types/ghost',version:'1.0.0',types:'index.d.ts'}),'@types/ghost/index.d.ts':declared},'in development and production: ghost is not installed'],
  ['bmap',{'bmap/package.json':JSON.stringify({name:'bmap',version:'1.0.0',main:'./index.js',types:'./index.d.ts',browser:{'./index.js':'./missing.js'}}),'bmap/index.js':'export const value = 1;\n','bmap/index.d.ts':declared},
    'in development and production: its "browser" field maps ./index.js to ./missing.js, which does not exist'],
  ['nested',{'nested/package.json':JSON.stringify({name:'nested',version:'1.0.0',main:'./lib',types:'./index.d.ts'}),'nested/index.d.ts':declared,'nested/lib/package.json':JSON.stringify({main:'./nope.js'})},
    'in development and production: "./lib" and its index name no file'],
  ['nomani',{'nomani/index.d.ts':declared},'in development and production: it has no "exports", "browser", "module" or "main" entry and no index file (it has no package.json)'],
])test(`${name}: what the build cannot resolve is ELN-PACKAGE-RESOLVE in check:project and in every build`,t=>{
  const f=entryProject(t,name,files),refused=resolveError(f,told,name);
  assert.deepEqual(checked(f),[refused]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
});
test('the build runs an ordinary package where Elnor resolved it: a browser map, a directory without a package.json, a .tsx twin, a folder mapping',async t=>{
  for(const [name,files,expected] of [
    ['bmapok',{'bmapok/package.json':JSON.stringify({name:'bmapok',version:'1.0.0',main:'./index.js',types:'./index.d.ts',browser:{'./index.js':'./browser.js'}}),
      'bmapok/index.js':'export const value = 1;\n','bmapok/browser.js':'export const value = 2;\n','bmapok/index.d.ts':declared},'2'],
    ['plain',{'plain/index.js':'export const value = 3;\n','plain/index.d.ts':declared},'3'],
    // A JavaScript path whose file is its TypeScript twin, .tsx here, as esbuild reads it.
    ['tsxtwin',{'tsxtwin/package.json':JSON.stringify({name:'tsxtwin',version:'1.0.0',exports:{'.':{types:'./index.d.ts',default:'./dist/index.js'}}}),
      'tsxtwin/dist/index.tsx':'export const value: number = 4;\n','tsxtwin/index.d.ts':declared},'4'],
    // The deprecated exports folder mapping, which esbuild still reads.
    ['folder/a.js',{'folder/package.json':JSON.stringify({name:'folder',version:'1.0.0',exports:{'./':'./'}}),'folder/a.js':'export const value = 5;\n','folder/a.d.ts':declared},'5']]){
    const f=entryProject(t,name,files);
    assert.deepEqual(checked(f),[],name);
    const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
    const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
    setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
    assert.equal(target.textContent,expected,name);dispose();
  }
});

// An import Elnor's resolver cannot resolve is refused in check:project and
// in every build whatever its extension, a stylesheet's or an asset's
// included, and so is an import of a name nothing provides where TypeScript
// reports nothing: one with no bindings, a stylesheet or an asset. The
// build compiles the file Elnor resolved.
function importProject(t,{header,module}){
  const f=packageProject(t);
  f.pkg('modal',{main:'./index.js'},{'index.js':'export const value = 1;\n','index.d.ts':declared,'a.css':'p { color: red; }\n','logo.svg':'<svg/>\n',
    'dist/socket.io.d.ts':declared});
  if(module)f.write('app/kit.ts',module);
  f.write('app/Entry.eln',`${header??'import {s} from "./kit.ts";'}\ncomponent Entry() {\n  ui {\n    p (${header?'"a"':'s'})\n  }\n}\n`);
  return {...f,entry:path.join(f.app,'Entry.eln')};
}
const absent=name=>`in development and production: ${name} is not installed`;
for(const [what,shape,specifier,told] of [
  ['a missing stylesheet of an installed package',{module:'import "modal/missing.css";\nexport const s: string = "a";\n'},'modal/missing.css','in development and production: ./missing.css names no file'],
  ['a missing asset of an installed package',{module:'import url from "modal/missing.svg";\nexport const s: string = url;\n'},'modal/missing.svg','in development and production: ./missing.svg names no file'],
  ['a dotted subpath typed but missing at runtime',{module:'import {value} from "modal/dist/socket.io";\nexport const s: string = String(value);\n'},'modal/dist/socket.io','in development and production: ./dist/socket.io names no file'],
  ['a side-effect import of a package not installed, by a module',{module:'import "missingpkg";\nexport const s: string = "a";\n'},'missingpkg',absent('missingpkg')],
  ['a side-effect import of a package not installed, by a Surface header',{header:'import "missingpkg";'},'missingpkg',absent('missingpkg')],
  ['a stylesheet of a package not installed',{module:'import "missingpkg/a.css";\nexport const s: string = "a";\n'},'missingpkg/a.css',absent('missingpkg')],
  ['an asset of a package not installed',{module:'import url from "missingpkg/a.svg";\nexport const s: string = url;\n'},'missingpkg/a.svg',absent('missingpkg')],
])test(`${what} is ELN-PACKAGE-RESOLVE in check:project and in every build`,t=>{
  const f=importProject(t,shape),refused=resolveError(f,told,specifier);
  assert.deepEqual(checked(f),[refused]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
});
// A package path that leaves its package's directory is refused, never
// bundled: a ".." in the subpath, plain or percent-encoded through a folder
// mapping, and a target that climbs out. esbuild alone would bundle the
// file each names.
for(const [what,specifier,manifest,leads] of [
  ['a subpath that starts with ".."','modal/../outside.js',{main:'./index.js'},'../outside.js'],
  ['an encoded ".." through a folder mapping','modal/sub/%2e%2e/outside.js',{exports:{'./sub/':'./'}},'../outside.js'],
  ['an exports target with an encoded ".."','modal/out',{exports:{'./out':'./%2e%2e/outside.js'}},'../outside.js'],
])test(`${what} is ELN-PACKAGE-RESOLVE in check:project and in every build, and the file outside the package is not bundled`,t=>{
  const f=importProject(t,{module:`import "${specifier}";\nexport const s: string = "a";\n`});
  f.pkg('modal',manifest,{'index.js':'export const value = 1;\n'});
  f.write('app/node_modules/outside.js','globalThis.outside = "bundled-from-outside";\n');
  const refused=resolveError(f,`in development and production: it names ${leads}, outside the package's directory`,specifier);
  assert.deepEqual(checked(f),[refused]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
});
// A path that leaves its package through a link inside it reads as the
// package's own: the refusal names the link and the directory it leads to.
test('a package path that leaves its package through a link is ELN-PACKAGE-RESOLVE naming the link and where it leads',t=>{
  const f=importProject(t,{module:'import "modal/lib/x.js";\nexport const s: string = "a";\n'});
  f.write('shared/x.js','globalThis.outside = "bundled-from-outside";\n');
  const link=path.join(f.app,'node_modules','modal','lib');
  fs.symlinkSync(path.join(f.root,'shared'),link,process.platform==='win32'?'junction':'dir');
  try{
    const refused=resolveError(f,`in development and production: it names lib/x.js, where lib is a link to ${path.join(fs.realpathSync.native(f.root),'shared')}, outside the package's directory`,'modal/lib/x.js');
    assert.deepEqual(checked(f),[refused]);
    for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
  }finally{removeLink(link);}
});
// A package's file is not the application's source, and no tool checks it:
// a relative path that reaches one would have the build compile, as a local
// module, code that check:project never reviewed. check:project and every
// build refuse the path alike, and the type error in the file never passes.
test('a module of a package named by a relative path into node_modules is refused in check:project and in every build',t=>{
  const f=importProject(t,{module:'export {s} from "./node_modules/modal/typed.ts";\n'});
  f.write('app/node_modules/modal/typed.ts','export const s: string = 1;\n');
  const refused={code:'ELN-MODULE-PATH',message:`'./node_modules/modal/typed.ts' names a file of a package under node_modules, which is not the application's source: import the package by its name (${path.join(fs.realpathSync.native(f.app),'kit.ts')}:1)`};
  assert.deepEqual(checked(f),[refused]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
});
test('a stylesheet and an asset of an installed package build from the file Elnor resolved',t=>{
  const f=importProject(t,{module:'import "modal/a.css";\nimport url from "modal/logo.svg";\nexport const s: string = url;\n'});
  assert.deepEqual(checked(f),[]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[],mode);
});
test('a value import of a package not installed keeps TypeScript\'s TS2307 and the planner\'s ELN-PACKAGE-RESOLVE',t=>{
  const f=importProject(t,{module:'import {value} from "missingpkg";\nexport const s: string = String(value);\n'});
  const expected=[{code:'ELN-PACKAGE-RESOLVE',message:`Cannot resolve package 'missingpkg' from ${fs.realpathSync.native(f.app)}; is it installed? (${path.join(fs.realpathSync.native(f.app),'kit.ts')}:1)`},
    {code:'TS2307',message:'Cannot find module \'missingpkg\' or its corresponding type declarations.'}];
  assert.deepEqual(checked(f),expected);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),expected,mode);
});

// A package file whose own name has a "#" is that file, as a local one is:
// the specifier names it whole, and only where no file has that name is the
// "#" a suffix.
test('a package file and a local file whose names have a "#" check clean and are bundled in every build',t=>{
  const f=importProject(t,{module:'import {hashed} from "modal/a#b.js";\nimport {local} from "./c#d.ts";\nexport const s: string = hashed + local;\n'});
  f.write('app/node_modules/modal/a#b.js','export const hashed = "hashed-package-file";\n');
  f.write('app/node_modules/modal/a#b.d.ts','export declare const hashed: string;\n');
  f.write('app/c#d.ts','export const local: string = "hashed-local-file";\n');
  assert.deepEqual(checked(f),[]);
  for(const mode of ['development','production']){
    assert.deepEqual(buildIn(f,mode),[],mode);
    const emitted=fs.readdirSync(f.outputDir,{recursive:true}).map(name=>path.join(f.outputDir,name)).filter(file=>fs.statSync(file).isFile()).map(file=>fs.readFileSync(file,'utf8')).join('\n');
    for(const text of ['hashed-package-file','hashed-local-file'])assert.ok(emitted.includes(text),`${mode}: ${text}`);
  }
});
// A query or hash suffix on a package's specifier is refused, as on a local
// path (ELN-MODULE-PATH), in check:project and in every build, whether the
// file without the suffix is there or not: the message says why.
for(const [what,module,specifier] of [
  ['a stylesheet','import "modal/a.css?inline";\nexport const s: string = "a";\n','modal/a.css?inline'],
  ['a module','import {value} from "modal/index.js?v=1";\nexport const s: string = String(value);\n','modal/index.js?v=1'],
  ['a module with a hash','import "modal/index.js#top";\nexport const s: string = "a";\n','modal/index.js#top'],
])test(`${what} of a package with a query or hash suffix is ELN-MODULE-PATH in check:project and in every build`,t=>{
  const f=importProject(t,{module});
  const refused={code:'ELN-MODULE-PATH',message:`Only package paths without a query or hash suffix are packaged: '${specifier}'`};
  assert.deepEqual(checked(f),[refused]);
  for(const mode of ['development','production'])assert.deepEqual(buildIn(f,mode),[refused],mode);
});
