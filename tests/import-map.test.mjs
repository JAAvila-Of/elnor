import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createImportMap,manifestModules} from '../src/import-map.mjs';
import {createContentSecurityPolicy} from '../src/content-security-policy.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createProjectPreview} from '../src/project-preview.mjs';

const sri='sha384-'+'A'.repeat(64);
function project(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-import-map-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('lib.ts','export const label = (): string => "ok";\n');
  const entry=write('App.eln','import {label} from "./lib.ts";\ncomponent App() {\n  ui {\n    p label()\n  }\n}\n');
  const outputDir=path.join(root,'out');
  const build=(options={})=>buildSurfaceProject(entry,{outputDir,checkOutputDir:path.join(root,'check'),...options});
  const manifest=()=>JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
  return {root,write,entry,outputDir,build,manifest};
}
async function serve(t,outputDir){
  const server=createProjectPreview({outputDir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/');
  return {html:await response.text(),policy:response.headers.get('content-security-policy')};
}
const mapOf=html=>JSON.parse(/<script type="importmap">([^<]*)<\/script>/.exec(html)[1]);

test('the import map is deterministic and its hash matches its text',()=>{
  const first=createImportMap([['/b.mjs',sri],['/a.mjs',sri]]),second=createImportMap([['/a.mjs',sri],['/b.mjs',sri]]);
  assert.equal(first.text,second.text);
  assert.deepEqual(Object.keys(JSON.parse(first.text).integrity),['/a.mjs','/b.mjs']);
  assert.equal(first.sha256,"'sha256-"+createHash('sha256').update(first.text).digest('base64')+"'");
});

test('the policy lists script hashes only when given',()=>{
  assert.match(createContentSecurityPolicy({scriptHashes:["'sha256-abc='"]}),/script-src 'self' 'sha256-abc='/);
  assert.equal(createContentSecurityPolicy({scriptHashes:[]}),createContentSecurityPolicy());
});

test('the preview page puts the import map first and its hash in the header',async t=>{
  const p=project(t);p.build();
  const {html,policy}=await serve(t,p.outputDir);
  const head=/<head>([\s\S]*)<\/head>/.exec(html)[1];
  assert.match(head,/^<meta charset="utf-8"><script type="importmap">/);
  const text=/<script type="importmap">([^<]*)<\/script>/.exec(html)[1];
  assert.ok(policy.includes("'sha256-"+createHash('sha256').update(text).digest('base64')+"'"),policy);
  assert.equal(p.manifest().contentSecurityPolicy,createContentSecurityPolicy({origins:{}}));
});

test('every module URL the page loads is in the map with the manifest integrity',async t=>{
  const p=project(t);p.build();
  const {html}=await serve(t,p.outputDir),map=mapOf(html);
  for(const record of p.manifest().files.filter(item=>item.file.endsWith('.mjs')))
    assert.equal(map.integrity['/'+record.file],record.integrity,record.file);
  const boot=/src="([^"]+entry\.mjs)"/.exec(html)[1];
  assert.match(map.integrity[boot],/^sha384-/);
});

test('hot builds list their shared module URLs too',async t=>{
  const p=project(t);p.build({hot:true});
  const manifest=p.manifest();assert.ok(manifest.moduleRevision);
  const {html}=await serve(t,p.outputDir),map=mapOf(html);
  const shared=Object.keys(map.integrity).filter(url=>url.startsWith('/.elnor/dev/modules/'+manifest.moduleRevision+'/'));
  assert.ok(shared.some(url=>url.includes('/.elnor-modules/')),JSON.stringify(Object.keys(map.integrity)));
});

test('import map lists no CSS file',async t=>{
  // A stylesheet is linked, not imported: it is no module and has no shared
  // module URL, even in a hot build. The preview serves the build only if
  // its revision, over modules alone, matches the compiler's.
  const p=project(t);p.write('app.css','p { color: red; }\n');p.write('logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>');
  p.write('App.eln','import "./app.css";\nimport logo from "./logo.svg";\nimport {label} from "./lib.ts";\ncomponent App() {\n  ui {\n    p label()\n    p logo\n  }\n}\n');
  p.build({hot:true});
  const manifest=p.manifest();
  assert.ok(manifest.moduleRevision);
  assert.ok(manifest.files.some(record=>record.file.endsWith('.svg')));
  assert.ok(manifest.files.some(record=>record.file.endsWith('.css')&&record.integrity));
  assert.deepEqual(manifestModules(manifest).filter(([url])=>url.endsWith('.css')),[]);
  const {html}=await serve(t,p.outputDir),map=mapOf(html);
  assert.deepEqual(Object.keys(map.integrity).filter(url=>url.endsWith('.css')),[]);
  assert.ok(Object.keys(map.integrity).some(url=>url.startsWith('/.elnor/dev/modules/'+manifest.moduleRevision+'/')),'shared modules stay in the map');
});

test('locked CDN modules and stylesheets carry integrity; unpinned ones do not',async t=>{
  const p=project(t);
  p.write('elnor.json',JSON.stringify({version:1,origins:{script:['https://cdn.example.com','https://js.stripe.com'],style:['https://cdn.example.com']},
    unpinned:[{url:'https://js.stripe.com/v3/',type:'script',reason:'Stripe.js has no versioned files'}]}));
  p.write('elnor.lock.json',JSON.stringify({version:1,modules:{'https://cdn.example.com/x@1/+esm':{type:'script',integrity:sri},'https://cdn.example.com/a@1/a.css':{type:'style',integrity:sri}}}));
  p.write('App.eln','import "https://cdn.example.com/a@1/a.css";\nimport "https://cdn.example.com/x@1/+esm";\ncomponent App() {\n  ui {\n    p "ok"\n  }\n}\n');
  p.build();
  const {html}=await serve(t,p.outputDir),map=mapOf(html);
  assert.equal(map.integrity['https://cdn.example.com/x@1/+esm'],sri);
  assert.ok(html.includes(`<link rel="stylesheet" href="https://cdn.example.com/a@1/a.css" integrity="${sri}" crossorigin="anonymous">`),html);
  assert.ok(html.includes('<script src="https://js.stripe.com/v3/"></script>'),html);
  assert.ok(html.indexOf('<script src="https://js.stripe.com/v3/">')<html.indexOf('<script type="module"'),html);
});

test('the import map keys follow a path prefix',t=>{
  const p=project(t);p.build();
  const modules=manifestModules(p.manifest(),{prefix:'/app/'});
  assert.ok(modules.length>0);
  for(const [url,integrity] of modules){assert.ok(url.startsWith('/app/builds/'),url);assert.match(integrity,/^sha384-/);}
});

test('an import map can remap a stable URL and its default text is unchanged',()=>{
  const plain=createImportMap([['/b.mjs',sri],['/a.mjs',sri]]);
  // The text the preview has always written; its hash is in page policies.
  assert.equal(plain.text,'{"imports":{},"integrity":{"/a.mjs":"'+sri+'","/b.mjs":"'+sri+'"}}');
  const remapped=createImportMap([['/a.mjs',sri]],{imports:{'/w/entry.mjs':'/w/builds/x/A.mjs'}});
  assert.deepEqual(JSON.parse(remapped.text).imports,{'/w/entry.mjs':'/w/builds/x/A.mjs'});
  assert.equal(remapped.sha256,"'sha256-"+createHash('sha256').update(remapped.text).digest('base64')+"'");
});
