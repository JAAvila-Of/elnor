import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../src/project-build.mjs';

// A page Elnor did not generate integrates a build through host files.
const sri='sha384-'+'A'.repeat(64);
const unpinnedUrl='https://js.stripe.com/v3/?a=1&b=2';
function project(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-host-files-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,'app',name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('app.css','.app { color: rgb(1, 2, 3); }\n');
  write('elnor.json',JSON.stringify({version:1,origins:{script:['https://cdn.example.com','https://js.stripe.com'],style:['https://cdn.example.com'],
    image:['data:','https://*.example.com']},unpinned:[{url:unpinnedUrl,type:'script',reason:'The vendor publishes no versioned files'}]}));
  write('elnor.lock.json',JSON.stringify({version:1,modules:{'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri,imports:[]},
    'https://cdn.example.com/a@1/a.css':{type:'style',integrity:sri,imports:[]}}}));
  const entry=write('Widget.eln','import "./app.css";\nimport "https://cdn.example.com/a@1/a.css";\nimport "https://cdn.example.com/x@1/+esm";\ncomponent Widget() {\n  ui {\n    p "ok"\n  }\n}\n');
  const outputDir=path.join(root,'site','widget');
  const build=(options={})=>buildSurfaceProject(entry,{outputDir,checkOutputDir:path.join(root,'check'),...options});
  const read=name=>fs.readFileSync(path.join(outputDir,name),'utf8');
  const manifest=()=>JSON.parse(read('manifest.json'));
  return {root,write,entry,outputDir,build,read,manifest};
}
const mapText=html=>/<script type="importmap">([^<]*)<\/script>/.exec(html)[1];
function snapshot(directory){
  const found={};
  for(const entry of fs.readdirSync(directory,{withFileTypes:true,recursive:true}))
    if(entry.isFile()){const file=path.join(entry.parentPath,entry.name);found[path.relative(directory,file)]=fs.readFileSync(file,'base64');}
  return found;
}

test('the import map sends the stable entry to the build',t=>{
  const p=project(t);const built=p.build({base:'/widget/'});
  const json=JSON.parse(p.read('host.json')),manifest=p.manifest(),map=JSON.parse(json.importMap.text);
  assert.equal(json.kind,'elnor-host-v2');assert.equal(json.buildId,manifest.buildId);
  assert.equal(json.base,'/widget/');assert.equal(json.entry,'/widget/entry.mjs');
  assert.deepEqual(map.imports,{'/widget/entry.mjs':'/widget/'+manifest.entryOutput});
  for(const record of manifest.files.filter(record=>record.file.endsWith('.mjs')))
    assert.equal(map.integrity['/widget/'+record.file],record.integrity,record.file);
  assert.equal(map.integrity['https://cdn.example.com/x@1/+esm'],sri);
  assert.equal(json.importMap.sha256,"'sha256-"+createHash('sha256').update(json.importMap.text).digest('base64')+"'");
  assert.deepEqual(built.host,{entry:path.join(p.outputDir,'entry.mjs'),html:path.join(p.outputDir,'host.html'),json:path.join(p.outputDir,'host.json')});
});

test('host.html carries the same map, links and scripts',t=>{
  const p=project(t);p.build({base:'/widget/'});
  const html=p.read('host.html'),json=JSON.parse(p.read('host.json')),manifest=p.manifest();
  assert.equal(mapText(html),json.importMap.text);
  // Widget.eln imports app.css before the CDN stylesheet.
  const [stylesheet]=manifest.stylesheets;
  assert.match(stylesheet.integrity,/^sha384-[A-Za-z0-9+/]{64}$/);
  const own=html.indexOf(`<link rel="stylesheet" href="/widget/${stylesheet.file}" integrity="${stylesheet.integrity}">`);
  const cdn=html.indexOf(`<link rel="stylesheet" href="https://cdn.example.com/a@1/a.css" integrity="${sri}" crossorigin="anonymous">`);
  const script=html.indexOf('<script src="https://js.stripe.com/v3/?a=1&amp;b=2"></script>');
  assert.ok(html.indexOf('<script type="importmap">')<own&&own<cdn&&cdn<script,html);
  assert.deepEqual(json.stylesheets,[{href:'/widget/'+stylesheet.file,integrity:stylesheet.integrity},{href:'https://cdn.example.com/a@1/a.css',integrity:sri}]);
  assert.deepEqual(json.scripts,[{src:unpinnedUrl}]);
  assert.match(html,new RegExp('^<!-- Elnor build '+manifest.buildId+'\\.'));
});

test('host.html links every stylesheet in manifest order with its integrity',t=>{
  const p=project(t),vendor='https://cdn.example.com/vendor.css';
  p.write('elnor.json',JSON.stringify({version:1,origins:{script:['https://cdn.example.com'],style:['https://cdn.example.com']},
    unpinned:[{url:vendor,type:'style',reason:'The vendor publishes no versioned files'}]}));
  p.write('late.css','.late { color: rgb(4, 5, 6); }\n');
  p.write('Widget.eln','import "./app.css";\nimport "https://cdn.example.com/a@1/a.css";\nimport "./late.css";\ncomponent Widget() {\n  ui {\n    p "ok"\n  }\n}\n');
  p.build({base:'/widget/'});
  const html=p.read('host.html'),json=JSON.parse(p.read('host.json')),manifest=p.manifest();
  assert.equal(json.kind,'elnor-host-v2');
  const [first,remote,second]=manifest.stylesheets;
  assert.deepEqual(remote,{url:'https://cdn.example.com/a@1/a.css'});
  assert.deepEqual([...html.matchAll(/<link [^>]*>/g)].map(match=>match[0]),[
    `<link rel="stylesheet" href="${vendor}">`,
    `<link rel="stylesheet" href="/widget/${first.file}" integrity="${first.integrity}">`,
    `<link rel="stylesheet" href="https://cdn.example.com/a@1/a.css" integrity="${sri}" crossorigin="anonymous">`,
    `<link rel="stylesheet" href="/widget/${second.file}" integrity="${second.integrity}">`]);
  assert.deepEqual(json.stylesheets,[{href:vendor},{href:'/widget/'+first.file,integrity:first.integrity},
    {href:'https://cdn.example.com/a@1/a.css',integrity:sri},{href:'/widget/'+second.file,integrity:second.integrity}]);
});

test('host.json lists the policy additions',t=>{
  const p=project(t);p.build({base:'/widget/'});
  const {policy,importMap}=JSON.parse(p.read('host.json'));
  assert.deepEqual(policy['script-src'],["'self'",'https://cdn.example.com','https://js.stripe.com',importMap.sha256]);
  assert.deepEqual(policy['style-src'],["'self'",'https://cdn.example.com']);
  assert.deepEqual(policy['img-src'],['data:','https://*.example.com']);
  assert.equal(policy['font-src'],undefined);
  for(const sources of Object.values(policy))for(const source of sources)
    assert.ok(!['*',"'unsafe-inline'",'https:','http:'].includes(source),source);
});

test('entry.mjs is a guard that imports nothing',async t=>{
  const p=project(t);const {buildId}=p.build({base:'/widget/'});
  const guard=p.read('entry.mjs');
  assert.ok(guard.startsWith('// Elnor host entry for build '+buildId+'.'),guard);
  // No import statement, re-export or dynamic import: no build code can run.
  assert.doesNotMatch(guard,/^\s*import[\s{*"']|\bfrom\s*["']|\bimport\s*\(/m);
  await assert.rejects(import(pathToFileURL(path.join(p.outputDir,'entry.mjs')).href),/ELN-HOST-ENTRY: \/widget\/entry\.mjs was loaded directly/);
});

test('host files appear only with a base and leave with the next build without one',t=>{
  const p=project(t);
  p.build();for(const name of ['entry.mjs','host.html','host.json'])assert.ok(!fs.existsSync(path.join(p.outputDir,name)),name);
  p.build({base:'/widget/'});for(const name of ['entry.mjs','host.html','host.json'])assert.ok(fs.existsSync(path.join(p.outputDir,name)),name);
  p.build();for(const name of ['entry.mjs','host.html','host.json'])assert.ok(!fs.existsSync(path.join(p.outputDir,name)),name);
});

test('an invalid base writes nothing',t=>{
  const p=project(t);p.build({base:'/widget/'});
  const before=snapshot(p.outputDir);
  for(const base of ['widget/','/widget','/Widget//','//','///','/a//b/','/a/../b/','/./','/%41/','/a b/','/a?x/','/a#x/','\\a\\','',null]){
    assert.throws(()=>p.build({base}),/ELN-HOST-BASE/,String(base));
    assert.deepEqual(snapshot(p.outputDir),before,String(base));
  }
});

test('the build command takes --base',async t=>{
  const {spawnSync}=await import('node:child_process');
  const p=project(t),script=fileURLToPath(new URL('../scripts/build-project.mjs',import.meta.url));
  const run=spawnSync(process.execPath,[script,p.entry,'--out',p.outputDir,'--base','/widget/'],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(p.read('host.json')).base,'/widget/');
  const bad=spawnSync(process.execPath,[script,p.entry,'--out',p.outputDir,'--base'],{encoding:'utf8'});
  assert.notEqual(bad.status,0);assert.match(bad.stderr,/\[--base <path>\]/);
});

// URLs reach three places with three rules: HTML attributes escape them, JSON
// keeps them raw, and the inline import map never contains "<".
test('URLs are escaped for HTML, kept raw in JSON and safe inside the import map',async t=>{
  const {createHostFiles}=await import('../src/host-files.mjs');
  const p=project(t);p.build();
  const manifest=p.manifest(),odd='https://cdn.example.com/x@1/a"b<c>&d.js';
  manifest.cdn=[...manifest.cdn,{url:odd,type:'script',integrity:sri}];
  manifest.unpinned=[{url:odd,type:'script',reason:'test'}];
  const {html,json}=createHostFiles(manifest,{base:'/widget/'});
  assert.ok(html.includes('<script src="https://cdn.example.com/x@1/a&quot;b&lt;c&gt;&amp;d.js"></script>'),html);
  assert.deepEqual(json.scripts,[{src:odd}]);
  const map=/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1];
  assert.ok(!map.includes('<')&&map.includes('\\u003cc>'),map);
  assert.equal(JSON.parse(map).integrity[odd],sri);
});
