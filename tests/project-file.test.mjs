import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ORIGIN_KINDS} from '../src/content-security-policy.mjs';
import {normalizeOrigins,projectRootWarning,readProjectFile,workspaceTypes} from '../src/project-file.mjs';
import {sourcePath} from '../src/source-identity.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {lockProject} from '../src/lock-project.mjs';

test('a home or volume root warns even one level above the entry directory', () => {
  const home = path.resolve('home');
  const volume = path.parse(home).root;
  const entry = path.join(home, 'demo', 'App.eln');
  assert.equal(projectRootWarning(entry, home, home).code, 'ELN-PROJECT-ROOT');
  assert.equal(projectRootWarning(path.join(volume, 'src', 'App.eln'), volume, home).code, 'ELN-PROJECT-ROOT');
  assert.equal(projectRootWarning(entry, null, home), undefined);
  assert.equal(projectRootWarning(path.join(home, 'App.eln'), home, home), undefined);
});

test('a distant project root warns locally without changing the published build', async t => {
  const {root, app} = fixture(t);
  const folder = path.join(app, 'projects', 'demo', 'client', 'src');
  fs.mkdirSync(folder, {recursive: true});
  const entry = path.join(folder, 'App.eln');
  fs.writeFileSync(entry, 'component App() { ui { h1 "Hi" } }');
  const checkOutputDir = path.join(root, 'check');
  const outputDir = path.join(root, 'out');
  const checked = checkSurfaceProject(entry, {outputDir: checkOutputDir});
  assert.equal(checked.project.root, app);
  assert.deepEqual(checked.warnings.map(w => w.code), ['ELN-PROJECT-ROOT']);
  assert.match(checked.warnings[0].message, /\.\.\/\.\.\/\.\.\/\.\.\/package.json/);
  const locked = await lockProject([entry, entry]);
  assert.deepEqual(locked.errors, []);
  assert.deepEqual(locked.warnings, checked.warnings);
  const built = buildSurfaceProject(entry, {outputDir, checkOutputDir});
  assert.deepEqual(built.warnings, checked.warnings);
  assert.deepEqual(JSON.parse(fs.readFileSync(built.manifest, 'utf8')).warnings, []);
  fs.writeFileSync(path.join(app, 'projects', 'package.json'), '{}');
  assert.deepEqual(checkSurfaceProject(entry, {outputDir: checkOutputDir}).warnings, []);
});

function fixture(t,{packageJson=true}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'elnor-project-file-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const app=path.join(root,'app');fs.mkdirSync(app);
  if(packageJson)fs.writeFileSync(path.join(app,'package.json'),'{"private":true}');
  const entry=path.join(app,'App.eln');fs.writeFileSync(entry,'component App() { ui { h1 "Hi" } }');
  const write=value=>fs.writeFileSync(path.join(app,'elnor.json'),typeof value==='string'?value:JSON.stringify(value));
  return {root,app,entry,write};
}
const one=(result)=>{assert.equal(result.diagnostics.length,1,JSON.stringify(result.diagnostics));return result.diagnostics[0];};

test('no package.json above the entry means no project file and no origins',t=>{
  const f=fixture(t,{packageJson:false});
  // The temporary directory has no package.json up to the filesystem root on CI and here.
  const result=readProjectFile(f.entry);
  assert.equal(result.file,null);assert.deepEqual(result.origins,{});assert.deepEqual(result.diagnostics,[]);
});

test('the nearest package.json sets the root and only that directory is read',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'package.json'),'{}');
  fs.writeFileSync(path.join(f.root,'elnor.json'),JSON.stringify({version:1,origins:{image:['https://outer.example.com']}}));
  let result=readProjectFile(f.entry);
  assert.equal(path.resolve(result.root),path.resolve(f.app));assert.equal(result.file,null);assert.deepEqual(result.origins,{});
  f.write({version:1,origins:{image:['https://inner.example.com']}});
  result=readProjectFile(f.entry);
  assert.equal(path.resolve(result.file),path.join(path.resolve(f.app),'elnor.json'));
  assert.deepEqual(result.origins,{image:['https://inner.example.com']});
});

test('origins are normalized: case, trailing slash, default ports, duplicates and order',()=>{
  const {origins,diagnostics}=normalizeOrigins({image:['HTTPS://IMG.example.com/','data:','https://img.example.com:443','https://a.example.com:8443'],
    connect:['wss://live.example.com:443','http://127.0.0.1:80'],script:[]},'elnor.json');
  assert.deepEqual(diagnostics,[]);
  assert.deepEqual(origins,{image:['data:','https://a.example.com:8443','https://img.example.com'],connect:['http://127.0.0.1','wss://live.example.com']});
  assert.deepEqual(Object.keys(normalizeOrigins({connect:['https://a.example.com'],script:['https://b.example.com']},'x').origins),['script','connect']);
});

test('origin hosts must be ASCII before case folding', () => {
  const ascii = 'https://K.example.com';
  assert.deepEqual(normalizeOrigins({script: [ascii]}, 'elnor.json').origins, {script: ['https://k.example.com']});
  const result = normalizeOrigins({script: [ascii, 'https://\u212A.example.com']}, 'elnor.json');
  assert.match(one(result).message, /origins\.script\[1\].*ASCII/);
  assert.deepEqual(result.origins, {});
});

test('accepted forms per kind',()=>{
  const value={script:['https://*.example.com'],style:['https://fonts.googleapis.com'],font:['data:','https://fonts.gstatic.com'],
    image:['http://127.0.0.1:4391','http://localhost:3000','http://[::1]:8080','https://203.0.113.5'],media:['https://media.example.com'],
    connect:['wss://live.example.com','ws://localhost:9000','https://api.example.com']};
  const {origins,diagnostics}=normalizeOrigins(value,'elnor.json');
  assert.deepEqual(diagnostics,[]);
  for(const kind of ORIGIN_KINDS)assert.equal(origins[kind].length,value[kind].length,kind);
});

test('rejected forms name the file, the location and the value',()=>{
  const rejected=[
    ['script',"'unsafe-inline'"],['script','*'],['script','https:'],['script','https://cdn.example.com/lib'],
    ['script','https://user@x.example.com'],['script','https://x.example.com?a=1'],['script','https://x.example.com#a'],
    ['script','https://*.com'],['image','wss://x.example.com'],['image','http://example.com'],['image','ws://localhost'],
    ['image','http://*.localhost'],['script','data:'],['script','ftp://x.example.com'],['script',42],['script','https://x.example.com:0'],
    ['script','https://x.example.com:65536'],['script','https://exa mple.com'],['script','blob:'],
  ];
  for(const [kind,value] of rejected){
    const diagnostic=one(normalizeOrigins({[kind]:['https://ok.example.com',value]},'app/elnor.json'));
    assert.equal(diagnostic.code,'ELN-PROJECT-CONFIG');
    assert.match(diagnostic.message,/app\/elnor\.json/,String(value));
    assert.ok(diagnostic.message.includes('origins.'+kind+'[1]'),diagnostic.message);
    assert.ok(diagnostic.message.includes(JSON.stringify(value)),diagnostic.message);
  }
});

test('unknown keys, missing or wrong version and non-array kinds are refused',t=>{
  const f=fixture(t);
  const cases=[
    [{version:1,extra:true},/extra/],[{origins:{}},/version/],[{version:2},/version/],[{version:'1'},/version/],
    [{version:1,origins:{frame:['https://x.example.com']}},/origins\.frame/],[{version:1,origins:{image:'https://x.example.com'}},/origins\.image/],
    [{version:1,origins:[]},/origins/],
  ];
  for(const [value,pattern] of cases){
    f.write(value);
    const diagnostic=one(readProjectFile(f.entry));
    assert.equal(diagnostic.code,'ELN-PROJECT-CONFIG');assert.match(diagnostic.message,pattern);
    assert.equal(diagnostic.line,1);assert.equal(path.resolve(diagnostic.file),path.join(path.resolve(f.app),'elnor.json'));
  }
  f.write({$schema:'../../schema/elnor.schema.json',version:1});
  assert.deepEqual(readProjectFile(f.entry).diagnostics,[]);
});

for (const [method, code] of [['lstatSync', 'EPERM'], ['readFileSync', 'EACCES']]) {
  test('a failed ' + method + ' of elnor.json reports ' + code + ' as a configuration error', t => {
    const f = fixture(t);
    f.write({version: 1, origins: {script: ['https://cdn.example.com']}});
    const file = path.resolve(f.app, 'elnor.json');
    const original = fs[method];
    let result;
    try {
      fs[method] = (name, ...args) => {
        if (name === file) throw Object.assign(new Error(code + ': access denied'), {code});
        return original(name, ...args);
      };
      result = readProjectFile(f.entry);
    } finally {
      fs[method] = original;
    }
    const error = one(result);
    assert.equal(error.code, 'ELN-PROJECT-CONFIG');
    assert.equal(error.file, file);
    assert.match(error.message, new RegExp('cannot read elnor.json.*' + code));
    assert.doesNotMatch(error.message, /invalid JSON/);
    assert.deepEqual(result.origins, {});
    assert.deepEqual(result.types, []);
    assert.deepEqual(result.unpinned, []);
  });
}

test('invalid JSON, a non-object root, a directory and a symlink are refused without throwing',t=>{
  const f=fixture(t),file=path.join(f.app,'elnor.json');
  for(const text of ['{"version":1,','[]','null','"text"']){
    f.write(text);
    const result=readProjectFile(f.entry);
    if(text.startsWith('{'))assert.match(one(result).message,/invalid JSON/);
    assert.equal(one(result).code,'ELN-PROJECT-CONFIG');assert.deepEqual(result.origins,{});
  }
  fs.rmSync(file);fs.mkdirSync(file);
  assert.match(one(readProjectFile(f.entry)).message,/regular file/);
  fs.rmdirSync(file);
  const target=path.join(f.root,'target.json');fs.writeFileSync(target,'{"version":1}');
  fs.symlinkSync(target,file,'file');
  t.after(()=>{if(fs.lstatSync(file,{throwIfNoEntry:false}))fs.unlinkSync(file);});
  assert.match(one(readProjectFile(f.entry)).message,/regular file/);
});

test('onDependency sees every probed package.json and the elnor.json path even when absent',t=>{
  const f=fixture(t),nested=path.join(f.app,'src');fs.mkdirSync(nested);
  const entry=path.join(nested,'App.eln');fs.renameSync(f.entry,entry);
  const seen=[];readProjectFile(entry,{onDependency:dependency=>seen.push(dependency)});
  const files=seen.map(dependency=>{assert.equal(dependency.kind,'file');return path.resolve(dependency.file);});
  assert.ok(files.includes(path.join(path.resolve(nested),'package.json')));
  assert.ok(files.includes(path.join(path.resolve(f.app),'package.json')));
  assert.ok(files.includes(path.join(path.resolve(f.app),'elnor.json')));
  assert.ok(!files.includes(path.join(path.resolve(f.root),'package.json')),'Probing stops at the root');
});

test('the schema lists exactly the validator kinds and forbids extra keys',()=>{
  const schema=JSON.parse(fs.readFileSync(fileURLToPath(new URL('../schema/elnor.schema.json',import.meta.url)),'utf8'));
  assert.equal(schema.$schema,'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.additionalProperties,false);assert.deepEqual(schema.required,['version']);
  assert.equal(schema.properties.origins.additionalProperties,false);
  assert.deepEqual(Object.keys(schema.properties.origins.properties),[...ORIGIN_KINDS]);
});

test('ports with leading zeros normalize to the same origin as without them',()=>{
  const {origins,diagnostics}=normalizeOrigins({image:['https://a.example.com:0443','https://b.example.com:08443','https://b.example.com:8443','https://a.example.com']},'elnor.json');
  assert.deepEqual(diagnostics,[]);
  assert.deepEqual(origins,{image:['https://a.example.com','https://b.example.com:8443']});
});

test('normalizing normalized origins changes nothing',()=>{
  const inputs={script:['HTTPS://*.Example.com/','https://x.example.com:00443'],font:['data:','https://fonts.gstatic.com/'],
    image:['http://LOCALHOST:080','http://[::1]:8080','https://203.0.113.5:0444'],media:['https://m.example.com:443'],
    connect:['WSS://live.example.com:443','ws://127.0.0.1:09000','https://api.example.com']};
  const once=normalizeOrigins(inputs,'elnor.json');assert.deepEqual(once.diagnostics,[]);
  const twice=normalizeOrigins(once.origins,'elnor.json');assert.deepEqual(twice.diagnostics,[]);
  assert.equal(JSON.stringify(twice.origins),JSON.stringify(once.origins));
});

test('a UTF-8 byte order mark, as Windows PowerShell 5.1 writes it, is accepted',t=>{
  const f=fixture(t);
  f.write('﻿'+JSON.stringify({version:1,origins:{font:['https://fonts.gstatic.com']}}));
  const result=readProjectFile(f.entry);
  assert.deepEqual(result.diagnostics,[]);assert.deepEqual(result.origins,{font:['https://fonts.gstatic.com']});
});

function typesFixture(t){
  const f=fixture(t),put=(name,text)=>{const file=path.join(f.app,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  put('node_modules/@types/fake.maps/package.json','{"name":"@types/fake.maps","version":"1.0.0","types":"index.d.ts"}');
  const maps=put('node_modules/@types/fake.maps/index.d.ts','declare namespace fakemaps { function center(): number; }');
  const local=put('types/packages.d.ts','declare module "untyped" { export function twice(n: number): number; }');
  return {...f,put,maps,local};
}

test('types resolves an @types package from the project root and a local declaration file',t=>{
  const f=typesFixture(t);f.write({version:1,types:['@types/fake.maps','./types/packages.d.ts']});
  const seen=[];const result=readProjectFile(f.entry,{onDependency:dependency=>seen.push(path.resolve(dependency.file))});
  assert.deepEqual(result.diagnostics,[]);
  // Compared by real path: TypeScript names the @types package by where a
  // link above the project leads (macOS's temporary directory sits below
  // /var), the local file keeps the path the project gives.
  assert.deepEqual(result.types.map(sourcePath),[sourcePath(f.maps),sourcePath(f.local)]);
  assert.ok(seen.map(sourcePath).includes(sourcePath(f.local))&&seen.map(sourcePath).includes(sourcePath(f.maps)),'Type files are observed');
});

test('types refuses other package names, outside paths, non-d.ts files and missing entries',t=>{
  const f=typesFixture(t);f.put('types/code.ts','export {};');fs.writeFileSync(path.join(f.root,'outside.d.ts'),'export {};');
  for(const entry of ['lodash','../outside.d.ts','./types/code.ts','./types/missing.d.ts','@types/absent','types/packages.d.ts',42]){
    f.write({version:1,types:[entry]});
    const result=readProjectFile(f.entry),diagnostic=one(result);
    assert.equal(diagnostic.code,'ELN-PROJECT-CONFIG');assert.ok(diagnostic.message.includes('types[0]'),diagnostic.message);
    assert.ok(diagnostic.message.includes(JSON.stringify(entry)),diagnostic.message);assert.deepEqual(result.types,[]);
  }
  f.write({version:1,types:'./types/packages.d.ts'});
  assert.match(one(readProjectFile(f.entry)).message,/types must be an array/);
});

test('local declarations cannot escape through an intermediate directory link', t => {
  const f = typesFixture(t);
  const link = path.join(f.app, 'types', 'linked');
  const external = path.join(f.root, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'outside.d.ts'), 'declare const outside: number;');
  fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    f.write({version: 1, types: ['./types/packages.d.ts', './types/linked/outside.d.ts']});
    const result = readProjectFile(f.entry);
    assert.equal(one(result).code, 'ELN-PROJECT-CONFIG');
    assert.match(one(result).message, /types\[1\].*link/);
    assert.deepEqual(result.types, []);
    assert.deepEqual(workspaceTypes(f.app), []);
  } finally {
    fs.unlinkSync(link);
  }
});

test('a linked workspace can still declare a local type file', t => {
  const f = typesFixture(t);
  const link = path.join(f.root, 'linked-app');
  f.write({version: 1, types: ['./types/packages.d.ts']});
  fs.symlinkSync(f.app, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.deepEqual(workspaceTypes(link), [path.join(link, 'types', 'packages.d.ts')]);
  } finally {
    fs.unlinkSync(link);
  }
});

test('the browser project refuses explicit Node globals even when installed', t => {
  const f = typesFixture(t);
  f.put('node_modules/@types/node/index.d.ts', 'declare const process: unknown;');
  f.write({version: 1, types: ['./types/packages.d.ts', '@types/node']});
  const result = readProjectFile(f.entry);
  assert.equal(one(result).code, 'ELN-PROJECT-CONFIG');
  assert.match(one(result).message, /types\[1\].*@types\/node.*browser/);
  assert.deepEqual(workspaceTypes(f.app), []);
});

test('without types the list is empty',t=>{
  const f=fixture(t);f.write({version:1});assert.deepEqual(readProjectFile(f.entry).types,[]);
  assert.deepEqual(readProjectFile(fixture(t,{packageJson:false}).entry).types,[]);
});

test('the schema accepts types and still forbids unknown keys',()=>{
  const schema=JSON.parse(fs.readFileSync(fileURLToPath(new URL('../schema/elnor.schema.json',import.meta.url)),'utf8'));
  assert.equal(schema.properties.types.type,'array');assert.equal(schema.additionalProperties,false);
  assert.deepEqual(schema.properties.types.items.not, {const: '@types/node'});
});

test('workspace types come from the project at the workspace root',t=>{
  const f=typesFixture(t);f.write({version:1,types:['./types/packages.d.ts']});
  assert.deepEqual(workspaceTypes(f.app).map(file=>path.resolve(file)),[path.resolve(f.local)]);
  f.write('{"version":1,');assert.deepEqual(workspaceTypes(f.app),[]);
});
