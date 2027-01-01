import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createProjectPreview} from '../src/project-preview.mjs';
import {packageProject} from './package-fixtures.mjs';
import {sourceKey} from '../src/source-identity.mjs';
import {ownerEntryHash} from '../src/project-output.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'elnor-project-preview-')),entry=path.join(root,'App.eln');
  const links=[];
  t.after(()=>{
    for(const link of links)if(fs.lstatSync(link,{throwIfNoEntry:false}))fs.unlinkSync(link);
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(root).startsWith('elnor-project-preview-'));
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.writeFileSync(entry,'component DifferentName(label: string) { ui { h1 label } }');
  const outputDir=path.join(root,'output');
  const build=()=>buildSurfaceProject(entry,{outputDir,checkOutputDir:path.join(root,'check')});
  const built=build();
  return {root,entry,outputDir,built,build,manifest:()=>JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8')),
    link(file,target,type='file'){fs.symlinkSync(target,file,type);links.push(file);}};
}
// The server and the test's fetch share one event loop, and a build
// blocks it. Where one takes longer than Node's five seconds of keep-alive
// (a loaded machine), the server's timer closes the idle connection just
// as fetch reuses it, and the request fails with ECONNRESET. The test's
// server keeps its connections for the whole test, and closes them all at
// its end. The product's server is not changed.
async function start(t,f,options={}){
  const server=createProjectPreview({outputDir:f.outputDir,...options});
  server.keepAliveTimeout=10*60_000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return {server,url:'http://127.0.0.1:'+server.address().port};
}
const bootPath=html=>html.match(/src="([^"]+entry\.mjs)"/)[1];
// A page's policy is the build's recorded policy plus the hash of its import map.
const importMapText=html=>/<script type="importmap">([^<]*)<\/script>/.exec(html)[1];
const pagePolicy=(manifest,html)=>manifest.contentSecurityPolicy.replace(/script-src ([^;]*)/,(_,sources)=>
  'script-src '+sources+" 'sha256-"+createHash('sha256').update(importMapText(html)).digest('base64')+"'");

test('project preview serves manifest entry, explicit JSON props and CSS under restrictive CSP',async t=>{
  const f=fixture(t),cssFile=path.join(f.root,'chosen.css');fs.writeFileSync(cssFile,'h1 { color: green; }');
  const {url}=await start(t,f,{props:JSON.parse('{"label":"</script> quoted","__proto__":{"x":1}}'),cssFile});
  const response=await fetch(url),html=await response.text();
  assert.equal(response.status,200);assert.match(response.headers.get('content-security-policy'),/script-src 'self'/);
  // The only inline script is the import map, whose hash the header carries.
  assert.match(response.headers.get('content-security-policy'),/connect-src 'none'/);
  assert.doesNotMatch(html.replace(/<script type="importmap">[^<]*<\/script>/,''),/<script[^>]*>[^<]+/);
  assert.equal(response.headers.get('content-security-policy'),pagePolicy(f.manifest(),html));
  const boot=await (await fetch(url+bootPath(html))).text();assert.ok(boot.includes(f.built.entryOutput));
  assert.match(boot,/JSON\.parse/);assert.ok(boot.includes('__proto__'));assert.doesNotMatch(boot,/preview-fixtures/);
  assert.equal(await (await fetch(url+'/preview/style.css')).text(),'h1 { color: green; }');
  const module=await fetch(url+'/'+f.built.entryOutput);assert.equal(module.status,200);assert.match(await module.text(),/export .*mount/);
});

test('navigation selects a new build while existing page modules retain verified bytes',async t=>{
  const f=fixture(t),{url}=await start(t,f),firstHtml=await (await fetch(url)).text();
  const oldBoot=await (await fetch(url+bootPath(firstHtml))).text(),oldModule=await (await fetch(url+'/'+f.built.entryOutput)).text();
  fs.writeFileSync(f.entry,'component NewRoot(label: string) { ui { p label } }');const next=f.build();
  const nextHtml=await (await fetch(url)).text();assert.notEqual(bootPath(nextHtml),bootPath(firstHtml));
  assert.ok((await (await fetch(url+bootPath(nextHtml))).text()).includes(next.entryOutput));
  fs.writeFileSync(path.join(f.outputDir,f.built.entryOutput),'tampered after snapshot');
  assert.equal(await (await fetch(url+'/'+f.built.entryOutput)).text(),oldModule);
  assert.equal(await (await fetch(url+bootPath(firstHtml))).text(),oldBoot);
  fs.writeFileSync(path.join(f.outputDir,'manifest.json'),'broken');assert.equal((await fetch(url)).status,503);
  assert.equal(await (await fetch(url+'/'+f.built.entryOutput)).text(),oldModule);
});

test('experimental development builds give the verified local module graph a stable URL',async t=>{
  const f=fixture(t),manifestFile=path.join(f.outputDir,'manifest.json');
  const source='import {value} from "./model.mjs";\ncomponent App() { ui { h1 value } }';
  const leaf=path.join(f.root,'leaf.mts');
  fs.writeFileSync(f.entry,source);
  fs.writeFileSync(path.join(f.root,'model.mts'),'export {value} from "./leaf.mjs";');
  fs.writeFileSync(leaf,'export const value = "first";');
  const build=()=>buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:path.join(f.root,'check'),hot:true});
  const first=build();
  const {url}=await start(t,f);
  const read=async pathname=>{
    const response=await fetch(url+pathname);assert.equal(response.status,200);return response.text();
  };
  const imported=(code,pattern)=>{const match=code.match(pattern);assert.ok(match,code);return match[1];};
  const modelPath=entry=>read('/'+entry.entryOutput).then(code=>imported(code,/"(\/\.elnor\/dev\/modules\/[\w./-]+\.mjs)"/));
  const firstUrl=await modelPath(first),firstModel=await read(firstUrl);
  const leafUrl=model=>read(model).then(code=>new URL(imported(code,/"(\.\/[a-f0-9]+\.mjs)"/),url+model).pathname);
  const firstLeaf=await leafUrl(firstUrl);
  assert.match(await read(firstLeaf),/"first"/);

  fs.writeFileSync(f.entry,source.replace('h1 value','p value'));
  const edited=build();await read('/');
  assert.notEqual(edited.buildId,first.buildId);
  assert.equal(await modelPath(edited),firstUrl);
  fs.writeFileSync(leaf,'export const value = "second";');
  const changed=build();await read('/');
  const nextUrl=await modelPath(changed);
  assert.notEqual(nextUrl,firstUrl);
  assert.match(await read(await leafUrl(nextUrl)),/"second"/);
  assert.equal(await read(firstUrl),firstModel);
  assert.match(await read(firstLeaf),/"first"/);

  const manifest=f.manifest();
  manifest.moduleRevision='0'.repeat(64);
  fs.writeFileSync(manifestFile,JSON.stringify(manifest));
  assert.equal((await fetch(url)).status,503);
  assert.equal(await read(firstUrl),firstModel);
});

test('preview exposes only snapshotted modules and rejects foreign hosts and write requests',async t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.outputDir,'secret.txt'),'not public');const {server,url}=await start(t,f);
  for(const route of ['/manifest.json','/.elnor-project-output.json','/secret.txt','/App.eln','/builds/no/runtime.mjs','/%2e%2e/secret.txt'])
    assert.equal((await fetch(url+route)).status,404,route);
  const requestHost=Host=>new Promise((resolve,reject)=>{
    http.get(url,{headers:{Host}},response=>{response.resume();resolve(response.statusCode);}).on('error',reject);
  });
  assert.equal(await requestHost('attacker.example'),403);
  assert.equal(await requestHost('127.0.0.1:'+(server.address().port===8080?8081:8080)),403);
  const address=server.address;
  server.address=()=>null;
  try{assert.equal(await requestHost('127.0.0.1:undefined'),403);}
  finally{server.address=address;}
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
});

test('preview refuses a changed entry for a generation already referenced by an open page',async t=>{
  const f=fixture(t),{url}=await start(t,f),html=await (await fetch(url)).text(),boot=bootPath(html);
  const before=await (await fetch(url+boot)).text(),manifest=f.manifest();
  manifest.entryOutput=manifest.files.find(record=>record.file.endsWith('/runtime.mjs')).file;
  fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(manifest));
  assert.equal((await fetch(url)).status,503);assert.equal(await (await fetch(url+boot)).text(),before);
});

test('preview refuses corrupt manifests, changed module hashes and non-owned output',t=>{
  for(const change of [
    f=>fs.writeFileSync(path.join(f.outputDir,f.built.entryOutput),'changed'),
    f=>fs.writeFileSync(path.join(f.outputDir,'manifest.json'),'{}'),
    f=>{const m=f.manifest();m.files.push({...m.files[0]});fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(m));},
    f=>{const m=f.manifest();m.entryOutput='../../private.mjs';fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(m));},
    f=>fs.writeFileSync(path.join(f.outputDir,'.elnor-project-output.json'),'{}'),
  ]){const f=fixture(t);change(f);assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/ELN-PROJECT-PREVIEW/);}
});

test('preview refuses linked metadata, modules and output ancestors',t=>{
  for(const location of ['manifest.json','module','ancestor']){
    const f=fixture(t);let outputDir=f.outputDir;
    if(location==='ancestor'){
      const link=path.join(f.root,'linked');f.link(link,f.outputDir,process.platform==='win32'?'junction':'dir');outputDir=link;
    }else{
      const file=path.join(f.outputDir,location==='module'?f.built.entryOutput:location),external=path.join(f.root,'external');
      fs.writeFileSync(external,fs.readFileSync(file));fs.unlinkSync(file);f.link(file,external);
    }
    assert.throws(()=>createProjectPreview({outputDir}),/ELN-PROJECT-PREVIEW/);
  }
});

test('preview requires an explicit output and JSON object props without executing application code',t=>{
  const f=fixture(t);assert.throws(()=>createProjectPreview(),/ELN-PROJECT-PREVIEW/);
  for(const props of [null,[],1,'text',{bad:undefined},{bad:()=>{}},{bad:Infinity}])
    assert.throws(()=>createProjectPreview({outputDir:f.outputDir,props}),/ELN-PROJECT-PREVIEW/);
  fs.writeFileSync(path.join(f.root,'side-effect.mts'),'(globalThis as any).__elnorPreviewExecuted = true; export const label="not executed";');
  fs.writeFileSync(f.entry,'import {label} from "./side-effect.mjs";\ncomponent App() { ui { h1 label } }');
  f.build();const server=createProjectPreview({outputDir:f.outputDir});server.close();assert.equal(globalThis.__elnorPreviewExecuted,undefined);
});

const script=fileURLToPath(new URL('../scripts/preview-project.mjs',import.meta.url));
test('project preview CLI rejects ambiguous options and invalid props without starting apps',t=>{
  const f=fixture(t),badProps=path.join(f.root,'bad.json');fs.writeFileSync(badProps,'[]');
  for(const args of [[],[f.outputDir,'--force'],[f.outputDir,'--css'],[f.outputDir,'--port','65536'],
    [f.outputDir,'--port','1','--port','2'],[f.outputDir,'--props',badProps]]){
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(result.status,1);assert.ok(result.stderr);
  }
});

test('project preview CLI serves a build with explicit props and CSS without rebuilding',async t=>{
  const f=fixture(t),props=path.join(f.root,'props.json'),css=path.join(f.root,'style.css');
  fs.writeFileSync(props,'{"label":"CLI preview"}');fs.writeFileSync(css,'h1 {color: blue}');
  const before=fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
  const child=spawn(process.execPath,[script,f.outputDir,'--props',props,'--css',css,'--port','0'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const ended=new Promise(resolve=>child.once('exit',resolve));child.kill();await ended;}});
  const url=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('Preview CLI did not start')),10000);t.after(()=>clearTimeout(timeout));
    let output='';child.stdout.on('data',bytes=>{output+=bytes;const match=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(match){clearTimeout(timeout);resolve(match[0]);}});
    child.once('error',reject);child.once('exit',code=>reject(Error('Preview CLI exited: '+code)));
  });
  const html=await (await fetch(url)).text();assert.match(await (await fetch(url+bootPath(html))).text(),/CLI preview/);
  assert.equal(await (await fetch(url+'/preview/style.css')).text(),'h1 {color: blue}');
  assert.equal(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'),before);
});

const declare=(f,origins)=>{
  fs.writeFileSync(path.join(f.root,'package.json'),'{"private":true}');
  fs.writeFileSync(path.join(f.root,'elnor.json'),JSON.stringify({version:1,origins}));
};
const editManifest=(f,edit)=>{const manifest=f.manifest();edit(manifest);fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(manifest));};

test('the page header is the policy recorded by the build it serves',async t=>{
  const f=fixture(t);declare(f,{image:['https://img.example.com']});f.build();
  const {url}=await start(t,f),response=await fetch(url),html=await response.text();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-security-policy'),pagePolicy(f.manifest(),html));
  assert.match(response.headers.get('content-security-policy'),/img-src 'self' https:\/\/img\.example\.com;/);
});

test('a new build with new origins changes the header on the next navigation',async t=>{
  const f=fixture(t),{url}=await start(t,f);
  assert.match((await fetch(url)).headers.get('content-security-policy'),/img-src 'self';/);
  declare(f,{image:['https://img.example.com']});f.build();
  const response=await fetch(url);
  assert.match(response.headers.get('content-security-policy'),/img-src 'self' https:\/\/img\.example\.com;/);
  const html=await response.text(),module=await fetch(url+bootPath(html));
  assert.equal(module.headers.get('content-security-policy'),pagePolicy(f.manifest(),html));
});

test('a version 1 manifest is refused with a message to rebuild',t=>{
  const f=fixture(t);
  editManifest(f,manifest=>{manifest.kind='elnor-project-build-v1';delete manifest.origins;delete manifest.contentSecurityPolicy;});
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/manifest version 1; rebuild it with this version of Elnor/);
});

test('the preview accepts builds made with elnor-browser-v1 and elnor-browser-v2',t=>{
  const f=fixture(t);
  for(const profile of ['elnor-browser-v1','elnor-browser-v2']){
    editManifest(f,manifest=>{manifest.profile=profile;});
    createProjectPreview({outputDir:f.outputDir}).close();
  }
});

test('the preview refuses a build made with an unknown profile',t=>{
  const f=fixture(t);
  for(const profile of ['elnor-browser-v3','elnor-browser-v0','']){
    editManifest(f,manifest=>{manifest.profile=profile;});
    assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/Invalid owned build manifest/);
  }
});

test('a hand-edited policy or non-normalized origins are refused',t=>{
  const f=fixture(t);
  editManifest(f,manifest=>{manifest.contentSecurityPolicy=manifest.contentSecurityPolicy.replace("script-src 'self'","script-src 'self' 'unsafe-inline'");});
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/Invalid owned build manifest/);
  f.build();
  editManifest(f,manifest=>{manifest.origins={script:['HTTPS://CDN.example.com']};manifest.contentSecurityPolicy=manifest.contentSecurityPolicy.replace("script-src 'self'","script-src 'self' HTTPS://CDN.example.com");});
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/Invalid owned build manifest/);
  f.build();
  editManifest(f,manifest=>{manifest.origins={script:['*']};manifest.contentSecurityPolicy=manifest.contentSecurityPolicy.replace("script-src 'self'","script-src 'self' *");});
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/Invalid owned build manifest/);
});

test('the preview serves package files and nothing from node_modules',async t=>{
  const p=packageProject(t);
  buildSurfaceProject(p.entry,{outputDir:p.outputDir,checkOutputDir:p.checkOutputDir});
  const {url}=await start(t,{outputDir:p.outputDir});
  const manifest=JSON.parse(fs.readFileSync(path.join(p.outputDir,'manifest.json'),'utf8'));
  const packaged=manifest.files.filter(record=>record.file.includes('/.elnor-packages/'));assert.ok(packaged.length);
  for(const record of packaged){const response=await fetch(url+'/'+record.file);assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/javascript/);}
  assert.equal((await fetch(url+'/node_modules/fake-esm/index.js')).status,404);
});

test('experimental hot builds import packages from one stable URL across component edits',async t=>{
  const p=packageProject(t);
  const build=()=>buildSurfaceProject(p.entry,{outputDir:p.outputDir,checkOutputDir:p.checkOutputDir,hot:true});
  const first=build();const {url}=await start(t,{outputDir:p.outputDir});
  const packageUrl=async built=>{
    await fetch(url+'/');const code=await (await fetch(url+'/'+built.entryOutput)).text();
    const match=code.match(/"(\/\.elnor\/dev\/modules\/[a-f0-9]+\/\.elnor-packages\/[\w.-]+\.mjs)"/);assert.ok(match,code);return match[1];
  };
  const before=await packageUrl(first);
  assert.equal((await fetch(url+before)).status,200);
  fs.writeFileSync(p.entry,fs.readFileSync(p.entry,'utf8').replace('p message','h1 message'));
  const edited=build();assert.notEqual(edited.buildId,first.buildId);
  assert.equal(await packageUrl(edited),before,'A component edit keeps the same package module, so one instance');
});

// Version 4 names sources relative to the project; the preview still serves
// version 3 outputs, whose ownership marker holds the entry's key. Before
// version 5 a build had no ordered stylesheet list; these fixtures have none.
const asVersion3=(f,manifest)=>{manifest.kind='elnor-project-build-v3';manifest.entrySource=f.entry;delete manifest.stylesheets;manifest.cdnStylesheets=[];};
const rewriteOwner=(f,change)=>{const file=path.join(f.outputDir,'.elnor-project-output.json');fs.writeFileSync(file,JSON.stringify(change(JSON.parse(fs.readFileSync(file,'utf8')))));};
test('the preview serves a version 5 build only for its own entry',t=>{
  const f=fixture(t);
  assert.equal(f.manifest().kind,'elnor-project-build-v5');
  assert.doesNotThrow(()=>createProjectPreview({outputDir:f.outputDir,expectedEntry:f.entry}));
  const other=path.join(f.root,'Other.eln');fs.writeFileSync(other,'component Other() { ui { p "x" } }');
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir,expectedEntry:other}),/ELN-PROJECT-PREVIEW/);
});
test('the preview still serves a version 3 build with a version 1 marker',t=>{
  const f=fixture(t);
  rewriteOwner(f,owner=>({kind:'elnor-project-output-v1',id:owner.id,entryKey:sourceKey(f.entry)}));
  editManifest(f,manifest=>asVersion3(f,manifest));
  assert.doesNotThrow(()=>createProjectPreview({outputDir:f.outputDir,expectedEntry:f.entry}));
});
test('a portable manifest with an absolute or escaping entry source is refused',t=>{
  for(const source of [null,'../App.eln','a/../../App.eln']){
    const f=fixture(t);
    editManifest(f,manifest=>{manifest.entrySource=source??f.entry;});
    assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/ELN-PROJECT-PREVIEW/);
  }
});
test('the preview links v5 stylesheets in order, after unpinned and before live CSS',async t=>{
  const f=fixture(t),sri='sha384-'+'A'.repeat(64),theme='https://cdn.example.com/theme.css',vendor='https://cdn.example.com/vendor.css';
  const write=(name,text)=>fs.writeFileSync(path.join(f.root,name),text);
  write('package.json','{"private":true,"type":"module"}');
  write('elnor.json',JSON.stringify({version:1,origins:{style:['https://cdn.example.com']},unpinned:[{url:vendor,type:'style',reason:'No versioned files'}]}));
  write('elnor.lock.json',JSON.stringify({version:1,modules:{[theme]:{type:'style',integrity:sri,imports:[]}}}));
  write('a.css','.a { color: red; }\n');write('b.css','.b { color: blue; }\n');write('live.css','h1 { color: green; }\n');
  write('App.eln',`import "./a.css";\nimport "${theme}";\nimport "./b.css";\ncomponent App() {\n  ui {\n    h1 "x"\n  }\n}\n`);
  f.build();
  const manifest=f.manifest(),[first,,second]=manifest.stylesheets;
  assert.equal(manifest.kind,'elnor-project-build-v5');
  const {url}=await start(t,f,{cssFile:path.join(f.root,'live.css')}),html=await (await fetch(url)).text();
  assert.deepEqual([...html.matchAll(/<link [^>]*>/g)].map(match=>match[0]),[
    `<link rel="stylesheet" href="${vendor}">`,
    `<link rel="stylesheet" href="/${first.file}" integrity="${first.integrity}">`,
    `<link rel="stylesheet" href="${theme}" integrity="${sri}" crossorigin="anonymous">`,
    `<link rel="stylesheet" href="/${second.file}" integrity="${second.integrity}">`,
    '<link rel="stylesheet" href="/preview/style.css">']);
  for(const item of [first,second])assert.equal((await fetch(url+'/'+item.file)).status,200);
});
// A rebuild rewrites an old marker before it publishes its manifest; if it
// fails in between, the version 3 build it leaves must still be served.
test('the preview serves a version 3 build under a version 2 marker',t=>{
  const f=fixture(t);
  editManifest(f,manifest=>asVersion3(f,manifest));
  assert.doesNotThrow(()=>createProjectPreview({outputDir:f.outputDir,expectedEntry:f.entry}));
  const other=path.join(f.root,'Other.eln');fs.writeFileSync(other,'component Other() { ui { p "x" } }');
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir,expectedEntry:other}),/ELN-PROJECT-PREVIEW/);
});

// Version 4 outputs as the version 4 build (74f0202) wrote them, with their
// files, except runtime.mjs: both the file and its record in the manifest's
// files are left out, to keep the fixtures small. The preview serves what
// the manifest lists, and a build that adopts the output does not read it.
const version4={
  "manifest": {
    "kind": "elnor-project-build-v4",
    "ownerId": "17166669-b4dc-4665-81b8-c98cf8338270",
    "buildId": "90ffffce-fe71-4614-8f82-f27fd79745cd",
    "builtAt": "2026-12-07T16:48:48.662Z",
    "stylesheet": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-assets/app-XIL3VKGG.css",
    "profile": "elnor-browser-v1",
    "origins": {
      "style": [
        "https://cdn.example.com"
      ]
    },
    "contentSecurityPolicy": "default-src 'none'; script-src 'self'; style-src 'self' https://cdn.example.com; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "warnings": [],
    "cdn": [
      {
        "url": "https://cdn.example.com/theme.css",
        "type": "style",
        "integrity": "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
      }
    ],
    "cdnStylesheets": [
      "https://cdn.example.com/theme.css"
    ],
    "unpinned": [],
    "entrySource": "App.eln",
    "entryOutput": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
    "components": [
      {
        "source": "App.eln",
        "name": "App",
        "file": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
        "alias": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/App.mjs"
      }
    ],
    "files": [
      {
        "file": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
        "sha256": "9013e758698c404aae81ab3b2c160ad981d2f772744d920be520b68d9e693ac0",
        "integrity": "sha384-4x2MEasn34BDYsFT2Ik1jyIU1OyjFYpvxi6Yv1XqZY9vh9Xa/BlnKEyuHEr9wIHE"
      },
      {
        "file": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-assets/app-XIL3VKGG.css",
        "sha256": "35bbd481f8c9dfa3be47c0c0ae1b53784e2ef1f50c8888aee338711bff4c1ba9",
        "integrity": "sha384-vn987gvTS7t85oR6WB6jHBcE6V5bcc6pEdte3IIEjVUEUpEZ1QWx0h5wzKo+de8T"
      },
      {
        "file": "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/App.mjs",
        "sha256": "a0fa6522406c5b9c45b234c11e1fc1b838a4ad9e074b3bd7d6ea5501673f56bf",
        "integrity": "sha384-wpWpVAwd3ecAAgC+PSSsD9DxQ5GGiXqU0gx4IyQBY0fbxEBy1yN3eU1GvUTn2PTg"
      }
    ]
  },
  "files": {
    "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs": "// Elnor Spike 003 generated output. Bounded experimental grammar.\nimport { literalText as __elnor_runtime_literalText, mountBoundary as __elnor_runtime_mountBoundary } from \"../runtime.mjs\";\nfunction __elnor_mount(__elnor_target, __elnor_props, __elnor_handlers = {}, __elnor_slots = {}) {\n    return __elnor_runtime_mountBoundary(__elnor_target, (__elnor_root, __elnor_scope) => __elnor_render(__elnor_root, __elnor_props, __elnor_handlers, __elnor_slots, __elnor_scope));\n}\nfunction __elnor_render(__elnor_root, __elnor_props, __elnor_handlers, __elnor_slots, __elnor_scope) {\n    const __elnor_state = {};\n    const __elnor_calc = {};\n    const __elnor_emit = {};\n    __elnor_runtime_literalText(__elnor_root, \"p\", (\"v4\"), __elnor_scope);\n}\nexport { __elnor_mount as mount, __elnor_render as renderOwned };\n",
    "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/.elnor-assets/app-XIL3VKGG.css": "/* app.css */\n.app {\n  color: red;\n}\n\n/* elnor-stylesheet.css */\n",
    "builds/90ffffce-fe71-4614-8f82-f27fd79745cd/App.mjs": "export {mount} from \"./.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs\";\n"
  }
};
// A development (hot) build of App.eln below. Its moduleRevision covers
// every file under the shared directories, the stylesheet included, as
// version 4 computed it.
const version4Hot={
  "manifest": {
    "kind": "elnor-project-build-v4",
    "ownerId": "cbf50706-63f4-47b3-b3d3-faa74121ee7b",
    "buildId": "e725f37d-4a89-4ebe-b565-ebeb487311c2",
    "builtAt": "2026-12-07T21:15:30.287Z",
    "stylesheet": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-assets/app-XIL3VKGG.css",
    "profile": "elnor-browser-v1",
    "origins": {},
    "contentSecurityPolicy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "warnings": [],
    "cdn": [],
    "cdnStylesheets": [],
    "unpinned": [],
    "entrySource": "App.eln",
    "entryOutput": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
    "moduleRevision": "c8fc7032d56ef86736272dfe9a7a0e5d299334ffd72d28d829e6cf0a220a44e5",
    "components": [
      {
        "source": "App.eln",
        "name": "App",
        "file": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
        "alias": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/App.mjs"
      }
    ],
    "files": [
      {
        "file": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs",
        "sha256": "cb957466b4f2b5b22e33351ac83d25aa603719249022768f123a141c6925a893",
        "integrity": "sha384-zEsRTGSlrYSpSLqTcCCIRJ2mFDTvKnzEVv05MBuRG4iRwPn4Pw5x/0iU4SE9jrmb"
      },
      {
        "file": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-modules/81dd92027e3ebfd6b4505b033a159779f506876f674994378c7498a493e892a6.mjs",
        "sha256": "b2bb5579bac128592dbc5eca2945b2124c2e471265270b96a66a9196d885c4ef",
        "integrity": "sha384-qsA6cJQdqg/AY2VOhxQsfRqKPPLa8HPLGfnapd6IVcZYnkGwYKxenamhh8w2F67A"
      },
      {
        "file": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-assets/app-XIL3VKGG.css",
        "sha256": "35bbd481f8c9dfa3be47c0c0ae1b53784e2ef1f50c8888aee338711bff4c1ba9",
        "integrity": "sha384-vn987gvTS7t85oR6WB6jHBcE6V5bcc6pEdte3IIEjVUEUpEZ1QWx0h5wzKo+de8T"
      },
      {
        "file": "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/App.mjs",
        "sha256": "a0fa6522406c5b9c45b234c11e1fc1b838a4ad9e074b3bd7d6ea5501673f56bf",
        "integrity": "sha384-wpWpVAwd3ecAAgC+PSSsD9DxQ5GGiXqU0gx4IyQBY0fbxEBy1yN3eU1GvUTn2PTg"
      }
    ]
  },
  "files": {
    "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs": "// Elnor Spike 003 generated output. Bounded experimental grammar.\nimport { title } from \"/.elnor/dev/modules/c8fc7032d56ef86736272dfe9a7a0e5d299334ffd72d28d829e6cf0a220a44e5/.elnor-modules/81dd92027e3ebfd6b4505b033a159779f506876f674994378c7498a493e892a6.mjs\";\nimport { text as __elnor_runtime_text, mountBoundary as __elnor_runtime_mountBoundary } from \"../runtime.mjs\";\nfunction __elnor_mount(__elnor_target, __elnor_props, __elnor_handlers = {}, __elnor_slots = {}) {\n    return __elnor_runtime_mountBoundary(__elnor_target, (__elnor_root, __elnor_scope) => __elnor_render(__elnor_root, __elnor_props, __elnor_handlers, __elnor_slots, __elnor_scope));\n}\nfunction __elnor_render(__elnor_root, __elnor_props, __elnor_handlers, __elnor_slots, __elnor_scope) {\n    const __elnor_state = {};\n    const __elnor_calc = {};\n    const __elnor_emit = {};\n    __elnor_runtime_text(__elnor_root, \"p\", () => ((title)), __elnor_scope);\n}\nexport { __elnor_mount as mount, __elnor_render as renderOwned };\n",
    "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-modules/81dd92027e3ebfd6b4505b033a159779f506876f674994378c7498a493e892a6.mjs": "export const title = \"v4\";\n",
    "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/.elnor-assets/app-XIL3VKGG.css": "/* app.css */\n.app {\n  color: red;\n}\n\n/* elnor-stylesheet.css */\n",
    "builds/e725f37d-4a89-4ebe-b565-ebeb487311c2/App.mjs": "export {mount} from \"./.elnor-components/117dec9359bae45f33a6c3221e175f6139d0baf06bacb2d68dede51d70a75bb4.mjs\";\n"
  }
};

// The project each stored output was built from, beside the output.
const version4Sources={
  'elnor.json':JSON.stringify({version:1,origins:{style:['https://cdn.example.com']}}),
  'elnor.lock.json':JSON.stringify({version:1,modules:{'https://cdn.example.com/theme.css':{type:'style',integrity:'sha384-'+'A'.repeat(64),imports:[]}}}),
  'App.eln':'import "./app.css";\nimport "https://cdn.example.com/theme.css";\ncomponent App() {\n  ui {\n    p "v4"\n  }\n}\n'};
const version4HotSources={
  'title.ts':'export const title: string = "v4";\n',
  'App.eln':'import "./app.css";\nimport {title} from "./title.ts";\ncomponent App() {\n  ui {\n    p title\n  }\n}\n'};
function writeVersion4(t,stored=version4,sources=version4Sources){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-preview-v4-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,...name.split('/'));fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('app/package.json','{"private":true,"type":"module"}');
  write('app/app.css','.app { color: red; }\n');
  for(const [name,text] of Object.entries(sources))write('app/'+name,text);
  const entry=path.join(root,'app','App.eln'),id=stored.manifest.ownerId;
  write('out/.elnor-project-output.json',JSON.stringify({kind:'elnor-project-output-v2',id,entryHash:ownerEntryHash(id,sourceKey(entry))}));
  write('out/manifest.json',JSON.stringify(stored.manifest,null,2));
  for(const [name,text] of Object.entries(stored.files))write('out/'+name,text);
  return {root,entry,outputDir:path.join(root,'out')};
}
test('a v4 build directory is still accepted by preview and inspectOutput',async t=>{
  const v=writeVersion4(t),{manifest}=version4;
  const {url}=await start(t,v,{expectedEntry:v.entry}),response=await fetch(url),html=await response.text();
  assert.equal(response.status,200);
  // A version 4 page links its CDN stylesheets before its own one, which
  // carries the integrity its file record holds.
  const {integrity}=manifest.files.find(record=>record.file===manifest.stylesheet);
  assert.match(integrity,/^sha384-/);
  assert.deepEqual([...html.matchAll(/<link [^>]*>/g)].map(match=>match[0]),[
    '<link rel="stylesheet" href="https://cdn.example.com/theme.css" integrity="sha384-'+'A'.repeat(64)+'" crossorigin="anonymous">',
    '<link rel="stylesheet" href="/'+manifest.stylesheet+'" integrity="'+integrity+'">']);
  assert.equal((await fetch(url+'/'+manifest.entryOutput)).status,200);
  assert.equal((await fetch(url+'/'+manifest.stylesheet)).status,200);
  // A build checks the output it adopts: it owns this version 4 output.
  const built=buildSurfaceProject(v.entry,{outputDir:v.outputDir,checkOutputDir:path.join(v.root,'check')});
  assert.notEqual(built.buildId,manifest.buildId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(v.outputDir,'manifest.json'),'utf8')).kind,'elnor-project-build-v5');
  assert.ok(fs.existsSync(path.join(v.outputDir,...manifest.entryOutput.split('/'))));
});
test('a v4 development build is served with the module revision it recorded',async t=>{
  const v=writeVersion4(t,version4Hot,version4HotSources),{manifest}=version4Hot;
  const {url}=await start(t,v,{expectedEntry:v.entry}),response=await fetch(url);
  assert.equal(response.status,200,await response.text());
  // The entry imports the local module from its shared URL, which carries
  // the recorded revision.
  const entry=await (await fetch(url+'/'+manifest.entryOutput)).text();
  const shared=entry.match(/"(\/\.elnor\/dev\/modules\/[a-f0-9]{64}\/[\w./-]+\.mjs)"/)[1];
  assert.ok(shared.startsWith('/.elnor/dev/modules/'+manifest.moduleRevision+'/'));
  const module=await fetch(url+shared);
  assert.equal(module.status,200);assert.equal(await module.text(),'export const title = "v4";\n');
});

test('the preview refuses a build whose recorded integrity does not match the bytes',t=>{
  // Well formed, but the SHA-384 of no file here.
  const wrong='sha384-'+'A'.repeat(64);
  const module=fixture(t);
  editManifest(module,manifest=>{manifest.files.find(record=>record.file===module.built.entryOutput).integrity=wrong;});
  assert.throws(()=>createProjectPreview({outputDir:module.outputDir}),/ELN-PROJECT-PREVIEW: Module checksum mismatch/);
  // A stylesheet whose record and link agree with each other, not with its bytes.
  const sheet=fixture(t);
  fs.writeFileSync(path.join(sheet.root,'package.json'),'{"private":true,"type":"module"}');
  fs.writeFileSync(path.join(sheet.root,'app.css'),'h1 { color: red; }\n');
  fs.writeFileSync(sheet.entry,'import "./app.css";\ncomponent App(label: string) { ui { h1 label } }');
  sheet.build();
  assert.doesNotThrow(()=>createProjectPreview({outputDir:sheet.outputDir}));
  editManifest(sheet,manifest=>{
    const [linked]=manifest.stylesheets;
    assert.ok(linked.file.endsWith('.css'));
    linked.integrity=wrong;manifest.files.find(record=>record.file===linked.file).integrity=wrong;
  });
  assert.throws(()=>createProjectPreview({outputDir:sheet.outputDir}),/ELN-PROJECT-PREVIEW: Module checksum mismatch/);
});

test('the preview keeps only the current and the previous 8 builds',async t=>{
  const f=fixture(t),cssFile=path.join(f.root,'live.css');fs.writeFileSync(cssFile,'h1 { color: green; }');
  // A development preview: every map it keeps per build is in use.
  const {server,url}=await start(t,f,{readInputs:()=>({serializedProps:'{}',style:fs.readFileSync(cssFile),revision:'0'.repeat(64)}),hotContract:()=>undefined});
  const builds=[];
  async function publish(index){
    if(index>0){fs.writeFileSync(f.entry,`component DifferentName(label: string) { ui { h1 "build ${index}" } }`);f.build();}
    const html=await (await fetch(url)).text(),manifest=f.manifest();
    builds.push({id:manifest.buildId,entry:'/'+manifest.entryOutput,boot:bootPath(html)});
  }
  const serves=async build=>{
    const statuses=await Promise.all([build.entry,build.boot].map(async route=>(await fetch(url+route)).status));
    return statuses.every(status=>status===200)?true:statuses.every(status=>status===404)?false:statuses;
  };
  for(let index=0;index<9;index++)await publish(index);
  const full=server.stats();
  assert.deepEqual({...full,routes:undefined},{signatures:9,entries:9,hotEntries:9,leases:0,routes:undefined});
  for(let index=9;index<11;index++)await publish(index);
  assert.deepEqual(server.stats(),full,'each build has as many routes as the build it evicts');
  assert.equal(new Set(builds.map(build=>build.id)).size,11);
  for(const build of builds.slice(0,2))assert.equal(await serves(build),false,'evicted '+build.id);
  for(const build of builds.slice(2))assert.equal(await serves(build),true,'retained '+build.id);
  // The live stylesheet of the inputs is not a build's to evict.
  assert.equal((await fetch(url+'/preview/inputs/'+'0'.repeat(64)+'/style.css')).status,200);
});

test('a shared module outlives the evicted build that first published it',async t=>{
  const f=fixture(t),model=path.join(f.root,'model.mts');
  fs.writeFileSync(model,'export const value = "shared";');
  const source=index=>`import {value} from "./model.mjs";\ncomponent App() {\n  ui {\n    h1 "${index}"\n    p value\n  }\n}\n`;
  const build=index=>{fs.writeFileSync(f.entry,source(index));return buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:path.join(f.root,'check'),hot:true});};
  const first=build(0);
  // A shorter history: the current build and the previous two.
  const {server,url}=await start(t,f,{previousBuilds:2});
  const sharedUrl=async built=>{const code=await (await fetch(url+'/'+built.entryOutput)).text();return code.match(/"(\/\.elnor\/dev\/modules\/[\w./-]+\.mjs)"/)[1];};
  const shared=await sharedUrl(first);
  for(let index=1;index<4;index++){build(index);await fetch(url);}
  assert.equal(server.stats().entries,3);
  assert.equal((await fetch(url+'/'+first.entryOutput)).status,404,'the first build is evicted');
  const last=build(4);await fetch(url);
  assert.equal(await sharedUrl(last),shared,'later builds use the same shared module');
  assert.equal((await fetch(url+shared)).status,200,'the module retained builds import still serves');
});

test('a build no page polled within the lease leaves the history',async t=>{
  const f=fixture(t);let clock=0;
  // A development preview with one previous build and a one-second lease.
  const {server,url}=await start(t,f,{autoReload:()=>true,expectedBuildId:()=>f.manifest().buildId,statusText:()=>'',
    previousBuilds:1,leaseMs:1000,clock:()=>clock});
  const poll=(build,opened)=>fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build,...(opened?{opened}:{})})).then(response=>response.json());
  const serves=async built=>(await fetch(url+'/'+built.entryOutput)).status;
  const edit=index=>{fs.writeFileSync(f.entry,`component DifferentName(label: string) { ui { h1 "build ${index}" } }`);return f.build();};
  const a=f.manifest();await fetch(url);
  // An open page on build A polls: A is leased until 1000.
  assert.equal((await poll(a.buildId)).reload,false);
  edit(1);await fetch(url);const c=edit(2);await fetch(url);
  // A is outside the current build and the previous one, but leased.
  assert.equal(server.stats().entries,3);assert.equal(await serves(a),200);
  // A page that names A as the build it opened with renews the lease.
  clock=900;assert.equal((await poll(c.buildId,a.buildId)).reload,false);
  clock=1500;assert.equal((await poll(c.buildId)).reload,false);
  assert.equal(server.stats().entries,3);assert.equal(await serves(a),200);
  // No poll names A for longer than the lease: A goes.
  clock=1901;assert.equal((await poll(c.buildId)).reload,false);
  assert.equal(server.stats().entries,2);assert.equal(await serves(a),404);
  const late=await poll(c.buildId,a.buildId);
  assert.equal(late.reload,true);
  // Naming a forgotten build leases nothing: only C's lease is held.
  assert.deepEqual({entries:server.stats().entries,leases:server.stats().leases},{entries:2,leases:1});
});

test('a polled build is kept for five minutes by default',async t=>{
  const f=fixture(t);let clock=0;
  // Only the current build is recent, so only the lease keeps A.
  const {server,url}=await start(t,f,{autoReload:()=>true,expectedBuildId:()=>f.manifest().buildId,statusText:()=>'',
    previousBuilds:0,clock:()=>clock});
  const poll=build=>fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build})).then(response=>response.json());
  const a=f.manifest();await fetch(url);
  assert.equal((await poll(a.buildId)).reload,false);
  fs.writeFileSync(f.entry,'component DifferentName(label: string) { ui { h1 "b" } }');
  const b=f.build();await fetch(url);
  // A hidden tab's timers may run about once a minute, so its polls are
  // that far apart; the lease outlasts several of them.
  clock=5*60*1000-1;assert.equal((await poll(b.buildId)).reload,false);
  assert.equal(server.stats().entries,2);
  clock=5*60*1000;assert.equal((await poll(b.buildId)).reload,false);
  assert.equal(server.stats().entries,1);
});

test('a poll that publishes a build keeps the build the page opened with',async t=>{
  const f=fixture(t);let clock=0;
  fs.writeFileSync(path.join(f.root,'package.json'),'{"private":true,"type":"module"}');
  fs.writeFileSync(f.entry,'import "./app.css";\ncomponent App(label: string) { ui { h1 label } }');
  const edit=marker=>{fs.writeFileSync(path.join(f.root,'app.css'),`h1 { --marker: ${marker}; }\n`);return f.build();};
  const a=edit('a');
  const {server,url}=await start(t,f,{autoReload:()=>true,expectedBuildId:()=>f.manifest().buildId,statusText:()=>'',
    previousBuilds:1,leaseMs:1000,clock:()=>clock});
  const poll=(build,opened)=>fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build,opened})).then(response=>response.json());
  await fetch(url);
  // The page opened with A and moved its stylesheets to B.
  assert.equal((await poll(a.buildId,a.buildId)).reload,false);
  const b=edit('b');await fetch(url);
  assert.equal((await poll(a.buildId,a.buildId)).stylesheets.build,b.buildId);
  // It sleeps past A's lease while A is still recent, and C is built.
  clock=5000;const c=edit('c');
  // Its next poll publishes C, which leaves A outside the recent builds.
  // The poll renewed A's lease first, so A stays while the page moves on.
  const update=await poll(b.buildId,a.buildId);
  assert.equal(update.reload,false);assert.equal(update.stylesheets.build,c.buildId);
  assert.equal((await fetch(url+'/'+a.entryOutput)).status,200,'the modules the page runs still serve');
  assert.equal(server.stats().entries,3);
});
