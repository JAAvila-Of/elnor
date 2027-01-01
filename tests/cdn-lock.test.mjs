import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readProjectFile} from '../src/project-file.mjs';
import {readCdnLock,originAllowed} from '../src/cdn-lock.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';

const sri='sha384-'+'A'.repeat(64);
function project(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-cdn-lock-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  const declare=value=>write('elnor.json',JSON.stringify({version:1,...value}));
  const lock=modules=>write('elnor.lock.json',JSON.stringify({version:1,modules}));
  write('cdn.d.ts','declare module "https://cdn.example.com/x@1/+esm" { const x: string; export default x; }\n');
  const entry=write('App.eln','import x from "https://cdn.example.com/x@1/+esm";\ncomponent App() {\n  ui {\n    p x\n  }\n}\n');
  const check=()=>checkSurfaceProject(entry,{outputDir:path.join(root,'check')});
  return {root,write,declare,lock,entry,check};
}
const stripe={url:'https://js.stripe.com/v3/',type:'script',reason:'Stripe serves Stripe.js only from this URL'};

test('unpinned entries are read with their reason',t=>{
  const p=project(t);p.declare({origins:{script:['https://js.stripe.com']},unpinned:[stripe]});
  const read=readProjectFile(p.entry);
  assert.deepEqual(read.diagnostics,[]);assert.deepEqual(read.unpinned,[stripe]);
});

test('an unpinned origin must be declared for its kind',t=>{
  const p=project(t);p.declare({origins:{style:['https://js.stripe.com']},unpinned:[stripe]});
  const [error]=readProjectFile(p.entry).diagnostics;
  assert.equal(error.code,'ELN-PROJECT-CONFIG');assert.match(error.message,/origins\.script/);assert.match(error.message,/https:\/\/js\.stripe\.com/);
});

test('an unpinned entry may use http on loopback, as origins may',t=>{
  const p=project(t),local={url:'http://127.0.0.1:4393/vendor/sdk.js',type:'script',reason:'A local test host'};
  p.declare({origins:{script:['http://127.0.0.1:4393']},unpinned:[local]});
  assert.deepEqual(readProjectFile(p.entry).unpinned,[local]);
});

test('an unpinned entry needs a reason and https',t=>{
  const p=project(t);
  for(const entry of [{...stripe,reason:''},{...stripe,reason:undefined},{...stripe,url:'http://js.stripe.com/v3/'},{...stripe,type:'module'},{...stripe,extra:1}]){
    p.declare({origins:{script:['https://js.stripe.com']},unpinned:[entry]});
    assert.equal(readProjectFile(p.entry).diagnostics[0]?.code,'ELN-PROJECT-CONFIG',JSON.stringify(entry));
  }
});

test('origins match exactly or through a wildcard subdomain',()=>{
  assert.equal(originAllowed('https://cdn.example.com/x.js',['https://cdn.example.com']),true);
  assert.equal(originAllowed('https://a.cdn.example.com/x.js',['https://*.cdn.example.com']),true);
  assert.equal(originAllowed('https://cdn.example.com/x.js',['https://*.cdn.example.com']),false);
  assert.equal(originAllowed('https://cdn.example.com:8443/x.js',['https://cdn.example.com']),false);
});

test('a URL import missing from the lock fails check with the command to run',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com']},types:['./cdn.d.ts']});
  const [error]=p.check().diagnostics;
  assert.equal(error.code,'ELN-CDN-LOCK');assert.equal(error.line,1);assert.match(error.message,/lock:project/);
});

test('a URL import with an undeclared origin fails with ELN-CDN-ORIGIN',t=>{
  const p=project(t);p.declare({types:['./cdn.d.ts']});p.lock({'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri}});
  const [error]=p.check().diagnostics;
  assert.equal(error.code,'ELN-CDN-ORIGIN');assert.match(error.message,/origins\.script/);
});

test('a lock entry reached through imports needs its origin declared',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com']},types:['./cdn.d.ts']});
  p.lock({'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri,imports:['https://other.example.com/y.js']},
    'https://other.example.com/y.js':{type:'script',integrity:sri}});
  const [error]=p.check().diagnostics;
  assert.equal(error.code,'ELN-CDN-ORIGIN');assert.match(error.file,/elnor\.lock\.json$/);
});

test('a malformed lock fails with ELN-CDN-LOCK at the lock file',t=>{
  const p=project(t);
  for(const text of ['{','{"version":2,"modules":{}}','{"version":1,"modules":{"https://cdn.example.com/x":{"type":"script","integrity":"md5-x"}}}']){
    p.write('elnor.lock.json',text);
    const read=readCdnLock(p.root);
    assert.equal(read.diagnostics[0]?.code,'ELN-CDN-LOCK',text);assert.match(read.diagnostics[0].file,/elnor\.lock\.json$/);
  }
  assert.deepEqual(readCdnLock(path.join(p.root,'missing')),{file:path.join(p.root,'missing','elnor.lock.json'),modules:new Map(),diagnostics:[]});
});

test('check warns ELN-UNPINNED every run',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com','https://js.stripe.com']},types:['./cdn.d.ts'],unpinned:[stripe]});
  p.lock({'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri}});
  for(let run=0;run<2;run++){
    const checked=p.check();
    assert.deepEqual(checked.diagnostics,[]);
    assert.deepEqual(checked.warnings.map(w=>w.code),['ELN-UNPINNED']);assert.match(checked.warnings[0].message,/Stripe serves/);
  }
});

test('the manifest records locked modules and unpinned entries',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com','https://js.stripe.com']},types:['./cdn.d.ts'],unpinned:[stripe]});
  p.lock({'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri,imports:['https://cdn.example.com/dep@1/+esm']},
    'https://cdn.example.com/dep@1/+esm':{type:'script',integrity:sri},'https://cdn.example.com/unused.js':{type:'script',integrity:sri}});
  buildSurfaceProject(p.entry,{outputDir:path.join(p.root,'out'),checkOutputDir:path.join(p.root,'check')});
  const manifest=JSON.parse(fs.readFileSync(path.join(p.root,'out','manifest.json'),'utf8'));
  assert.deepEqual(manifest.cdn,[{url:'https://cdn.example.com/dep@1/+esm',type:'script',integrity:sri},{url:'https://cdn.example.com/x@1/+esm',type:'script',integrity:sri}]);
  assert.deepEqual(manifest.unpinned,[stripe]);
  assert.deepEqual(manifest.warnings.map(w=>w.code),['ELN-UNPINNED']);
});

test('a remote stylesheet import leaves no URL in emitted modules',t=>{
  const p=project(t),css='https://cdn.example.com/a@1/a.css';
  p.declare({origins:{style:['https://cdn.example.com']}});
  p.lock({[css]:{type:'style',integrity:sri}});
  p.write('theme.ts',`import ${JSON.stringify(css)};\nexport const theme = "dark";\n`);
  p.write('App.eln',`import ${JSON.stringify(css)};\nimport {theme} from "./theme.ts";\ncomponent App() {\n  ui {\n    p theme\n  }\n}\n`);
  buildSurfaceProject(p.entry,{outputDir:path.join(p.root,'out'),checkOutputDir:path.join(p.root,'check')});
  const manifest=JSON.parse(fs.readFileSync(path.join(p.root,'out','manifest.json'),'utf8'));
  assert.deepEqual(manifest.stylesheets,[{url:css}]);
  for(const record of manifest.files.filter(item=>item.file.endsWith('.mjs')))
    assert.ok(!fs.readFileSync(path.join(p.root,'out',record.file),'utf8').includes(css),record.file);
});

test('a lock missing a module that a pinned module imports fails check',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com']},types:['./cdn.d.ts']});
  p.lock({'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri,imports:['https://cdn.example.com/dep@1/+esm']}});
  const [error]=p.check().diagnostics;
  assert.equal(error?.code,'ELN-CDN-LOCK');assert.match(error.message,/dep@1/);assert.match(error.message,/lock:project/);
});

test('a lock entry whose type differs from the import fails check',t=>{
  const p=project(t);p.declare({origins:{script:['https://cdn.example.com'],style:['https://cdn.example.com']},types:['./cdn.d.ts']});
  p.lock({'https://cdn.example.com/x@1/+esm':{type:'style',integrity:sri}});
  assert.equal(p.check().diagnostics[0]?.code,'ELN-CDN-LOCK');
});
