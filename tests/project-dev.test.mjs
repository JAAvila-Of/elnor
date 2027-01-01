import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createProjectDev} from '../src/project-dev.mjs';
import {hotReloadNotice,hotReloadReason} from '../src/hot-contract.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {packageProject,kitProject} from './package-fixtures.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import {pathToFileURL} from 'node:url';
import {setupDOM,FakeNode} from './fake-dom.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-dev-')),project=path.join(root,'source & spaces');fs.mkdirSync(project);
  const links=[];
  t.after(()=>{
    for(const link of links)if(fs.lstatSync(link,{throwIfNoEntry:false}))fs.unlinkSync(link);
    assert.ok(path.resolve(root).startsWith(path.resolve(fs.realpathSync.native(os.tmpdir()))+path.sep)&&path.basename(root).startsWith('elnor-project-dev-'));
    fs.rmSync(root,{recursive:true,force:true});
  });
  const entry=path.join(project,'App.eln');fs.writeFileSync(entry,'component App() { ui { h1 "first" } }');
  return {root,project,entry,outputDir:path.join(project,'generated'),checkOutputDir:path.join(project,'scratch'),
    write:(name,text)=>fs.writeFileSync(path.join(project,name),text),
    link(file,target,type='file'){fs.symlinkSync(target,file,type);links.push(file);}};
}
function session(t,f,options={}){
  const dev=createProjectDev({...f,...options});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  return dev;
}
const manifest=f=>fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8');
const settle=dev=>{dev.poll();return dev.poll();};
// The server and the test's fetch share one event loop, and a build
// (dev.poll) blocks it. Where one takes longer than Node's five seconds
// of keep-alive (a loaded machine), the server's timer closes the idle
// connection just as fetch reuses it, and the request fails with
// ECONNRESET. The test's server keeps its connections for the whole test;
// session() closes them all at its end. The product's server is not
// changed: a browser is another process, and asks again.
async function listen(dev){
  dev.server.keepAliveTimeout=10*60_000;
  await new Promise(resolve=>dev.server.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+dev.server.address().port;
}

test('dev builds once, detects saved content after settling and ignores generated output',t=>{
  const f=fixture(t),dev=session(t,f);assert.equal(dev.status().state,'ready');const first=manifest(f);
  assert.equal(dev.poll(),false);assert.equal(manifest(f),first);
  f.write('App.eln','component App() { ui { h1 "second" } }');
  assert.equal(dev.poll(),false);assert.equal(dev.status().state,'pending');assert.equal(manifest(f),first);
  assert.equal(dev.poll(),true);assert.equal(dev.status().state,'ready');assert.notEqual(manifest(f),first);
  assert.equal(dev.poll(),false);assert.equal(dev.poll(),false);
  assert.equal(fs.readFileSync(f.entry,'utf8'),'component App() { ui { h1 "second" } }');
});

test('dev keeps a successful build on errors and recovers when a missing import is created',async t=>{
  const f=fixture(t),dev=session(t,f),url=await listen(dev),first=manifest(f);
  f.write('App.eln','import Child from "./Child.eln";\ncomponent App() { ui { Child } }');settle(dev);
  assert.equal(dev.status().state,'error');assert.equal(manifest(f),first);
  const failed=await fetch(url),html=await failed.text();assert.equal(failed.status,200);
  assert.match(html,/Build failed/);assert.match(html,/last successful build/i);assert.match(html,/project-dev-status/);
  f.write('Child.eln','component Child() { ui { h2 "created" } }');assert.equal(settle(dev),true);
  assert.equal(dev.status().state,'ready');assert.notEqual(manifest(f),first);assert.doesNotMatch(await (await fetch(url)).text(),/Build failed/);
});

test('dev stays available after an initial error and publishes after saving the fix',async t=>{
  const f=fixture(t);f.write('App.eln','component App( {');const events=[],dev=session(t,f,{onStatus:status=>events.push(status)}),url=await listen(dev);
  assert.equal(dev.status().state,'error');assert.equal((await fetch(url)).status,503);
  assert.match(await (await fetch(url)).text(),/No successful build/);assert.ok(events[0].error.diagnostics.length);
  f.write('App.eln','component Fixed() { ui { h1 "fixed" } }');settle(dev);
  assert.equal((await fetch(url)).status,200);assert.equal(dev.status().state,'ready');
});

test('dev detects transitive ESM edits, atomic saves, deletions and recreation by content',t=>{
  const f=fixture(t);f.write('App.eln','import {label} from "./value.mjs";\ncomponent App() { ui { h1 label } }');
  f.write('value.mts','export {label} from "./leaf.mjs";');f.write('leaf.mts','export const label="one";');
  const dev=session(t,f),first=manifest(f),leaf=path.join(f.project,'leaf.mts'),time=fs.statSync(leaf).mtime;
  f.write('leaf.mts','export const label="two";');fs.utimesSync(leaf,time,time);settle(dev);assert.notEqual(manifest(f),first);
  const second=manifest(f);f.write('temporary-save','export const label="new";');
  fs.renameSync(path.join(f.project,'temporary-save'),leaf);settle(dev);assert.notEqual(manifest(f),second);
  const third=manifest(f);fs.unlinkSync(leaf);settle(dev);assert.equal(dev.status().state,'error');assert.equal(manifest(f),third);
  f.write('leaf.mts','export const label="back";');settle(dev);assert.equal(dev.status().state,'ready');
});

test('dev reports watch failures without following links and resumes after their removal',t=>{
  const f=fixture(t),dev=session(t,f),first=manifest(f),external=path.join(f.root,'outside.mts');fs.writeFileSync(external,'keep');
  const link=path.join(f.project,'linked.mts');f.link(link,external);dev.poll();assert.equal(dev.status().state,'scan-error');assert.equal(manifest(f),first);
  fs.unlinkSync(link);dev.poll();assert.equal(dev.status().state,'ready');assert.equal(fs.readFileSync(external,'utf8'),'keep');
});

test('dev limits its watch scope, excludes dependency metadata and requires safe configuration',t=>{
  const f=fixture(t),dev=session(t,f),first=manifest(f);
  fs.mkdirSync(path.join(f.project,'node_modules'));f.write('node_modules/ignored.mts','changed');f.write('notes.txt','not input');
  f.write('props.json','{"label":"restart required"}');f.write('style.css','h1 {color:red}');
  assert.equal(settle(dev),false);assert.equal(manifest(f),first);
  f.write('package.json','{"type":"module"}');assert.equal(settle(dev),true);
  assert.throws(()=>createProjectDev({...f,watchDir:path.join(f.root,'other')}));
  assert.throws(()=>createProjectDev({...f,intervalMs:0}),/interval/);
  assert.throws(()=>createProjectDev({entry:f.entry,outputDir:f.outputDir}),/explicit/i);
});

test('dev page escapes watch scope/status text and retains preview CSP',async t=>{
  const f=fixture(t),dev=session(t,f),url=await listen(dev),response=await fetch(url),html=await response.text();
  assert.match(response.headers.get('content-security-policy'),/connect-src 'self'/);assert.match(html,/Watch scope:/);
  assert.match(html,/source &amp; spaces/);assert.doesNotMatch(html,/source & spaces/);
  f.write('App.eln','component App() { ui { h1 missing } }');settle(dev);
  assert.match(await (await fetch(url)).text(),/Build failed/);assert.equal(dev.status().error.diagnostics[0].file,f.entry);
});

test('live preview requests reload only after a verified new build',async t=>{
  const f=fixture(t),dev=session(t,f),url=await listen(dev);
  const current=dev.status().lastBuild.buildId;
  const live=build=>fetch(url+'/.elnor/dev/status?build='+build).then(response=>response.json());
  const html=await (await fetch(url)).text();
  assert.match(html,/id="project-dev-reload".*data-build=/);
  assert.equal((await fetch(url+'/.elnor/dev/status?build=invalid')).status,400);
  assert.equal((await live(current)).reload,false);
  f.write('App.eln','component App() { ui { h1 missing } }');
  settle(dev);
  const failed=await live(current);
  assert.equal(failed.reload,false);
  assert.match(failed.message,/Build failed/);
  f.write('App.eln','component App() { ui { h1 "fixed" } }');
  settle(dev);
  assert.equal((await live(current)).reload,true);
  assert.equal((await live(dev.status().lastBuild.buildId)).reload,false);
});

test('experimental preview keeps CSS changes compatible and reports why state changes reload',async t=>{
  const f=fixture(t),cssFile=path.join(f.root,'chosen.css');
  fs.writeFileSync(cssFile,'h1 { color: red; }');
  const counter='component Counter() {\n state count = 0;\n ui {\n section {\n h1 "Counter"\n p count\n }\n }\n}';
  fs.writeFileSync(f.entry,'component Counter(');
  const dev=session(t,f,{hot:true,cssFile}),url=await listen(dev);
  async function mounted(){
    const html=await (await fetch(url)).text();
    const inputs=html.match(/data-hot-revision="([a-f0-9]{64})"/)?.[1];
    assert.ok(inputs);
    return {build:dev.status().lastBuild.buildId,hot:inputs};
  }
  const poll=query=>fetch(url+'/.elnor/dev/status?'+new URLSearchParams(query)).then(response=>response.json());
  assert.equal((await fetch(url)).status,503);
  fs.writeFileSync(f.entry,counter);settle(dev);
  const recovered=await poll({build:''});
  assert.equal(recovered.reload,true);
  assert.equal(recovered.reloadNotice.reason,'first-build');
  assert.equal(recovered.reloadNotice.message,'The preview opened with the first valid build.');
  const first=await mounted();
  const renamed=counter.replace('"Counter"','"Updated"');
  fs.writeFileSync(f.entry,renamed);settle(dev);
  const compatible=await poll(first);
  assert.equal(compatible.reload,false);
  assert.equal(compatible.replacement.build,dev.status().lastBuild.buildId);
  assert.equal(compatible.reloadNotice,undefined);

  const second=await mounted();
  fs.writeFileSync(cssFile,'h1 { color: blue; }');
  fs.writeFileSync(f.entry,counter);settle(dev);
  const mixed=await poll(second);
  assert.equal(mixed.reload,false);
  assert.equal(mixed.replacement.build,dev.status().lastBuild.buildId);
  assert.equal(mixed.reloadNotice,undefined);
  assert.equal(await (await fetch(url+mixed.css)).text(),'h1 { color: blue; }');

  const third=await mounted();
  fs.writeFileSync(f.entry,counter.replace('count = 0','count = 10'));settle(dev);
  const reset=await poll(third);
  assert.equal(reset.reload,true);
  assert.equal(reset.reloadNotice.build,dev.status().lastBuild.buildId);
  assert.equal(reset.reloadNotice.reason,'state');
});

test('only experimental root text controls emit a focus binding marker',t=>{
  const f=fixture(t);
  fs.writeFileSync(f.entry,'component Form() {\n state draft = "";\n state notes = "";\n ui {\n section {\n input "Draft" <-> draft\n textarea "Notes" <-> notes\n }\n }\n}');
  const read=hot=>{
    const build=buildSurfaceProject(f.entry,{...f,hot});
    return fs.readFileSync(path.join(f.outputDir,build.entryOutput),'utf8');
  };
  assert.doesNotMatch(read(false),/data-elnor-hot-field/);
  const experimental=read(true);
  assert.match(experimental,/setAttribute\('data-elnor-hot-field', "draft"\)/);
  assert.match(experimental,/setAttribute\('data-elnor-hot-field', "notes"\)/);
});

test('dev timer starts once and stops with the server',async t=>{
  const f=fixture(t),dev=session(t,f,{intervalMs:25});await listen(dev);dev.start();dev.start();
  const first=manifest(f);f.write('App.eln','component App() { ui { h1 "timer" } }');
  const deadline=Date.now()+10000;while(manifest(f)===first&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,30));
  assert.notEqual(manifest(f),first);await new Promise(resolve=>dev.server.close(resolve));const stopped=manifest(f);
  f.write('App.eln','component App() { ui { h1 "after stop" } }');await new Promise(resolve=>setTimeout(resolve,100));assert.equal(manifest(f),stopped);
});

test('an explicit broader watch directory detects imports beside the entry directory',t=>{
  const f=fixture(t),nested=path.join(f.project,'nested');fs.mkdirSync(nested);
  const relocated=path.join(nested,'App.eln');fs.renameSync(f.entry,relocated);f.entry=relocated;
  fs.writeFileSync(f.entry,'import {label} from "../shared.mjs";\ncomponent App() { ui { h1 label } }');
  f.write('shared.mts','export const label="one";');
  const watchDir=process.platform==='win32'
    ? path.join(os.tmpdir(),path.relative(fs.realpathSync.native(os.tmpdir()),f.project))
    : f.project;
  const dev=session(t,f,{watchDir}),first=manifest(f);
  f.write('shared.mts','export const label="two";');assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);
});

test('dev refuses a foreign output before serving or altering its files',t=>{
  const f=fixture(t);fs.mkdirSync(f.outputDir);fs.writeFileSync(path.join(f.outputDir,'keep.txt'),'foreign');
  assert.throws(()=>createProjectDev(f),/without project ownership/);
  assert.deepEqual(fs.readdirSync(f.outputDir),['keep.txt']);assert.equal(fs.readFileSync(path.join(f.outputDir,'keep.txt'),'utf8'),'foreign');
});

const script=fileURLToPath(new URL('../scripts/dev-project.mjs',import.meta.url));

const inputBoot=html=>html.match(/src="([^"]+entry\.mjs)"/)[1];
const inputStyle=html=>html.match(/href="([^"]+style\.css)"/)[1];
function inputFixture(t){
  const f=fixture(t);f.write('App.eln','component App(label: string) { ui { h1 label } }');
  f.propsFile=path.join(f.root,'props.json');f.cssFile=path.join(f.root,'chosen.css');
  fs.writeFileSync(f.propsFile,'{"label":"first"}');fs.writeFileSync(f.cssFile,'h1 {color:red}');return f;
}

test('live CSS uses the current props revision and keeps the last valid stylesheet',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),first=manifest(f);
  const html=await (await fetch(url)).text();
  const revision=html.match(/data-props="([a-f0-9]{64})"/)?.[1];
  assert.ok(revision);
  const live=()=>fetch(`${url}/.elnor/dev/status?build=${JSON.parse(first).buildId}&props=${revision}`).then(response=>response.json());
  fs.writeFileSync(f.cssFile,'h1 {color:blue}');
  const updated=await live();assert.equal(updated.reload,false);
  assert.equal(await (await fetch(url+updated.css)).text(),'h1 {color:blue}');
  assert.equal(await (await fetch(url+inputStyle(html))).text(),'h1 {color:red}');
  assert.equal(manifest(f),first);

  fs.writeFileSync(f.propsFile,'{"label":"second"}');fs.writeFileSync(f.cssFile,'h1 {color:green}');
  assert.equal((await live()).css,undefined);
  fs.writeFileSync(f.propsFile,'{');
  const invalid=await live();assert.equal(invalid.css,undefined);assert.match(invalid.message,/Preview inputs failed/);
  fs.writeFileSync(f.propsFile,'{"label":"first"}');
  const recovered=await live();assert.equal(await (await fetch(url+recovered.css)).text(),'h1 {color:green}');
});

test('preview inputs refresh props and CSS together on navigation without rebuilding Surface',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),before=manifest(f),first=await (await fetch(url)).text();
  const boot=inputBoot(first),css=inputStyle(first),oldBoot=await (await fetch(url+boot)).text();
  assert.match(oldBoot,/first/);fs.writeFileSync(f.propsFile,'{"label":"second"}');fs.writeFileSync(f.cssFile,'h1 {color:blue}');
  const second=await (await fetch(url)).text();assert.notEqual(inputBoot(second),boot);assert.notEqual(inputStyle(second),css);
  assert.match(await (await fetch(url+inputBoot(second))).text(),/second/);assert.equal(await (await fetch(url+inputStyle(second))).text(),'h1 {color:blue}');
  assert.equal(await (await fetch(url+boot)).text(),oldBoot);assert.equal(await (await fetch(url+css)).text(),'h1 {color:red}');assert.equal(manifest(f),before);
});

test('preview inputs reject malformed JSON as a pair, retain old bytes and recover on reload',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),first=await (await fetch(url)).text();
  fs.writeFileSync(f.propsFile,'{');fs.writeFileSync(f.cssFile,'h1 {color:green}');
  const failure=await fetch(url),html=await failure.text();assert.equal(failure.status,200);assert.equal(inputBoot(html),inputBoot(first));assert.equal(inputStyle(html),inputStyle(first));
  assert.match(html,/Preview inputs failed/);assert.equal(dev.status().previewInputs.state,'error');
  fs.writeFileSync(f.propsFile,'{"label":"recovered"}');const recovered=await (await fetch(url)).text();
  assert.doesNotMatch(recovered,/Preview inputs failed/);assert.match(await (await fetch(url+inputBoot(recovered))).text(),/recovered/);
  assert.equal(await (await fetch(url+inputStyle(recovered))).text(),'h1 {color:green}');
});

test('preview inputs recover after initial invalid props without restarting the server',async t=>{
  const f=inputFixture(t);fs.writeFileSync(f.propsFile,'[]');const dev=session(t,f),url=await listen(dev);
  const failure=await fetch(url);assert.equal(failure.status,503);assert.match(await failure.text(),/No valid props\/CSS revision/);
  fs.writeFileSync(f.propsFile,'{"label":"valid"}');assert.equal((await fetch(url)).status,200);assert.equal(dev.status().previewInputs.state,'ready');
});

test('preview inputs retain the last pair on missing or linked files and refuse raw input routes',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),first=await (await fetch(url)).text(),oldStyle=inputStyle(first);
  fs.unlinkSync(f.cssFile);assert.match(await (await fetch(url)).text(),/Preview inputs failed/);assert.equal(await (await fetch(url+oldStyle)).text(),'h1 {color:red}');
  const target=path.join(f.root,'external.css');fs.writeFileSync(target,'keep');f.link(f.cssFile,target);
  assert.match(await (await fetch(url)).text(),/Preview inputs failed/);assert.equal(fs.readFileSync(target,'utf8'),'keep');
  fs.unlinkSync(f.cssFile);fs.writeFileSync(f.cssFile,'h1 {color:purple}');assert.doesNotMatch(await (await fetch(url)).text(),/Preview inputs failed/);
  for(const route of ['/props.json','/chosen.css','/preview/style.css'])assert.equal((await fetch(url+route)).status,404);
});

test('preview inputs preserve JSON keys, escaped error text and stable revisions for identical content',async t=>{
  const f=inputFixture(t);f.write('App.eln','component App(label: string, __proto__?: {x: number}) { ui { h1 label } }');fs.writeFileSync(f.propsFile,'{"label":"</script>","__proto__":{"x":1}}');
  const dev=session(t,f),url=await listen(dev),first=await (await fetch(url)).text(),boot=await (await fetch(url+inputBoot(first))).text();
  assert.match(boot,/JSON\.parse/);assert.match(boot,/__proto__/);assert.doesNotMatch(first,/<\/script>.*__proto__/);
  fs.writeFileSync(f.propsFile,'{ "label": "</script>", "__proto__": {"x":1} }');assert.equal(inputBoot(await (await fetch(url)).text()),inputBoot(first));
  fs.writeFileSync(f.propsFile,'{"<img onerror=bad>":');const error=await (await fetch(url)).text();assert.doesNotMatch(error,/<img onerror/);
  assert.match(error,/Preview inputs failed/);
});

test('typed preview props reject wrong, missing and extra fields while retaining the valid pair',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),first=await (await fetch(url)).text(),before=manifest(f);
  for(const props of [{label:123},{},{label:'valid',unexpected:true}]){
    fs.writeFileSync(f.propsFile,JSON.stringify(props));const html=await (await fetch(url)).text();
    assert.match(html,/Preview inputs failed/);assert.equal(inputBoot(html),inputBoot(first));
    assert.ok(dev.status().previewInputs.diagnostics.some(d=>d.code.startsWith('TS')&&d.file===f.propsFile));
  }
  assert.equal(manifest(f),before);fs.writeFileSync(f.propsFile,'{"label":"fixed"}');assert.doesNotMatch(await (await fetch(url)).text(),/Preview inputs failed/);
});

test('typed preview props check imported nested objects, arrays, literal unions and optional fields',async t=>{
  const f=inputFixture(t);f.write('types.mts','export interface Config { mode: "small" | "large"; tags: string[]; details: {active: boolean} }');
  f.write('App.eln','import type {Config} from "./types.mjs";\ncomponent App(config: Config, note?: string) { ui { h1 config.mode } }');
  const valid={config:{mode:'small',tags:['one'],details:{active:true}}};fs.writeFileSync(f.propsFile,JSON.stringify(valid));
  const dev=session(t,f),url=await listen(dev);assert.equal((await fetch(url)).status,200);
  for(const props of [
    {config:{...valid.config,mode:'other'}},
    {config:{...valid.config,tags:[1]}},
    {config:{...valid.config,details:{active:'yes'}}},
  ]){
    fs.writeFileSync(f.propsFile,JSON.stringify(props));assert.match(await (await fetch(url)).text(),/Preview inputs failed/);
    assert.ok(dev.status().previewInputs.diagnostics.some(d=>d.path.includes('config')));
  }
  fs.writeFileSync(f.propsFile,JSON.stringify({...valid,note:'optional'}));assert.doesNotMatch(await (await fetch(url)).text(),/Preview inputs failed/);
});

test('typed preview props return a recovery page when no candidate matches the initial contract',async t=>{
  const f=inputFixture(t);fs.writeFileSync(f.propsFile,'{}');const dev=session(t,f),url=await listen(dev),response=await fetch(url);
  assert.equal(response.status,503);assert.match(await response.text(),/label/);
  fs.writeFileSync(f.propsFile,'{"label":"now valid"}');assert.equal((await fetch(url)).status,200);
});

test('typed preview props use frozen imported types and reject incompatible fallback after a new build',async t=>{
  const f=inputFixture(t);f.write('types.mts','export interface Data { label: string }');
  const source='import type {Data} from "./types.mjs";\ncomponent App(data: Data) { ui { h1 data.label } }';f.write('App.eln',source);
  fs.writeFileSync(f.propsFile,'{"data":{"label":"old contract"}}');const dev=session(t,f),url=await listen(dev),first=await (await fetch(url)).text();
  const oldBuild=dev.status().lastBuild.buildId;
  const live=()=>fetch(url+'/.elnor/dev/status?build='+oldBuild).then(response=>response.json());
  const oldBoot=inputBoot(first),oldBytes=await (await fetch(url+oldBoot)).text();
  f.write('types.mts','export interface Data { label: number }');
  // No source poll/publication yet: validation must still use the served contract.
  assert.doesNotMatch(await (await fetch(url)).text(),/Preview inputs failed/);
  f.write('App.eln','component Broken( {');settle(dev);fs.writeFileSync(f.propsFile,'{"data":{"label":9}}');
  assert.equal(inputBoot(await (await fetch(url)).text()),oldBoot);
  f.write('App.eln',source);settle(dev);assert.equal(dev.status().previewInputs.state,'unread');fs.writeFileSync(f.propsFile,'{"data":{"label":"incompatible"}}');
  const blocked=await live();assert.equal(blocked.reload,false);assert.match(blocked.message,/Automatic reload is waiting/);
  assert.equal((await fetch(url)).status,503);assert.equal(await (await fetch(url+oldBoot)).text(),oldBytes);
  fs.writeFileSync(f.propsFile,'{"data":{"label":9}}');assert.equal((await live()).reload,true);
  const recovered=await fetch(url);assert.equal(recovered.status,200);assert.notEqual(inputBoot(await recovered.text()),oldBoot);
});

test('typed preview props never execute imports or JSON-looking code during validation',async t=>{
  const f=inputFixture(t);f.write('runtime.mts','(globalThis as any).__elnorPropsExecuted=true; export const suffix="suffix";');
  f.write('App.eln','import {suffix} from "./runtime.mjs";\ncomponent App(label: string) { ui { h1 label + suffix } }');
  fs.writeFileSync(f.propsFile,JSON.stringify({label:'";globalThis.__elnorPropsExecuted=true;//'}));
  const dev=session(t,f),url=await listen(dev);assert.equal((await fetch(url)).status,200);assert.equal(globalThis.__elnorPropsExecuted,undefined);
});

test('typed preview props validate programmatic inputs and reject JSON values for required callbacks',async t=>{
  const f=fixture(t);f.write('App.eln','component App(label: string) { ui { h1 label } }');
  const dev=session(t,f,{props:{label:42}}),url=await listen(dev);assert.equal((await fetch(url)).status,503);
  assert.ok(dev.status().previewInputs.diagnostics.some(d=>d.path.includes('label')));
  const g=inputFixture(t);g.write('App.eln','component App(callback: () => void) { ui { h1 "callback" } }');fs.writeFileSync(g.propsFile,'{"callback":null}');
  const other=session(t,g),otherURL=await listen(other);assert.equal((await fetch(otherURL)).status,503);
});

test('typed preview props reject undeclared special keys without mutating prototypes',async t=>{
  const f=inputFixture(t);fs.writeFileSync(f.propsFile,'{"label":"value","__proto__":{"polluted":true}}');
  const dev=session(t,f),url=await listen(dev);assert.equal((await fetch(url)).status,503);assert.equal({}.polluted,undefined);
});

test('typed preview props require a current-session contract before serving an earlier output',async t=>{
  const f=inputFixture(t),first=session(t,f);await listen(first);const before=manifest(f);
  f.write('App.eln','component Broken( {');const second=session(t,f),url=await listen(second);
  assert.equal((await fetch(url)).status,503);assert.equal(manifest(f),before);
  f.write('App.eln','component App(label: string) { ui { h1 label } }');settle(second);assert.equal((await fetch(url)).status,200);
});

test('typed preview props refuse another build writer rather than applying the wrong captured contract',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev);assert.equal((await fetch(url)).status,200);
  f.write('App.eln','component App(label: number) { ui { h1 label } }');
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:path.join(f.root,'other-check')});
  assert.equal((await fetch(url)).status,503);
  settle(dev);fs.writeFileSync(f.propsFile,'{"label":7}');assert.equal((await fetch(url)).status,200);
});

test('preview inputs keep the last pair across source errors and allow input fixes independently',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev),before=manifest(f);await fetch(url);
  f.write('App.eln','component App( {');settle(dev);fs.writeFileSync(f.propsFile,'{"label":"new props on last valid app"}');
  const html=await (await fetch(url)).text();assert.match(html,/Build failed/);assert.match(await (await fetch(url+inputBoot(html))).text(),/new props on last valid app/);assert.equal(manifest(f),before);
});

test('preview inputs reject changed entry metadata even when a new input revision is selected',async t=>{
  const f=inputFixture(t),dev=session(t,f),url=await listen(dev);await fetch(url);
  const data=JSON.parse(manifest(f));data.entryOutput=data.files.find(record=>record.file.endsWith('/runtime.mjs')).file;
  fs.writeFileSync(path.join(f.outputDir,'manifest.json'),JSON.stringify(data));fs.writeFileSync(f.propsFile,'{"label":"changed"}');
  assert.equal((await fetch(url)).status,503);
});

test('observed external Surface files rebuild on edits, deletion and recreation',t=>{
  const f=fixture(t),child=path.join(f.root,'Child.eln');
  fs.writeFileSync(child,'component Child() { ui { h2 "outside" } }');
  f.write('App.eln','import Child from "../Child.eln";\ncomponent App() { ui { Child } }');
  const dev=session(t,f),first=manifest(f);
  fs.writeFileSync(child,'component Child() { ui { h2 "changed" } }');assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);
  const second=manifest(f);fs.unlinkSync(child);settle(dev);assert.equal(dev.status().state,'error');assert.equal(manifest(f),second);
  fs.writeFileSync(child,'component Child() { ui { h2 "back" } }');settle(dev);assert.equal(dev.status().state,'ready');
});

test('observed external transitive ESM edits rebuild without recursively scanning its neighbors',t=>{
  const f=fixture(t),shared=path.join(f.root,'shared');fs.mkdirSync(shared);
  f.write('App.eln','import {label} from "../shared/value.mjs";\ncomponent App() { ui { h1 label } }');
  fs.writeFileSync(path.join(shared,'value.mts'),'export {label} from "./leaf.mjs";');
  const leaf=path.join(shared,'leaf.mts');fs.writeFileSync(leaf,'export const label="one";');
  const dev=session(t,f),first=manifest(f),time=fs.statSync(leaf).mtime;
  fs.writeFileSync(leaf,'export const label="two";');fs.utimesSync(leaf,time,time);assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);
  const second=manifest(f);fs.writeFileSync(path.join(shared,'unrelated.mts'),'not in graph');assert.equal(settle(dev),false);assert.equal(manifest(f),second);
  assert.ok(dev.status().dependencies.some(input=>input.file===leaf&&input.kind==='file'));
  assert.ok(dev.status().dependencies.every(input=>!input.file.includes('node_modules')));
});

test('observed missing external module directories recover when the imported file is created',t=>{
  const f=fixture(t);f.write('App.eln','import {label} from "../not-created/value.mjs";\ncomponent App() { ui { h1 label } }');
  const dev=session(t,f);assert.equal(dev.status().state,'error');
  const shared=path.join(f.root,'not-created');fs.mkdirSync(shared);fs.writeFileSync(path.join(shared,'value.mts'),'export const label="created";');
  assert.equal(settle(dev),true);assert.equal(dev.status().state,'ready');
});

test('observed external declarations and package context participate in rebuilds',t=>{
  const f=fixture(t),shared=path.join(f.root,'typed');fs.mkdirSync(shared);
  const declaration=path.join(shared,'types.d.mts');fs.writeFileSync(declaration,'export interface Data { label: string }');
  f.write('App.eln','import type {Data} from "../typed/types.mjs";\ncomponent App() { state data: Data = {label:"ok"}; ui { h1 data.label } }');
  const dev=session(t,f),first=manifest(f);fs.writeFileSync(declaration,'export interface Data { label: number }');
  settle(dev);assert.equal(dev.status().state,'error');assert.equal(manifest(f),first);
  fs.writeFileSync(declaration,'export interface Data { label: string }');settle(dev);assert.equal(dev.status().state,'ready');
});

test('observed package.json outside scope invalidates local JS module context',t=>{
  const f=fixture(t),shared=path.join(f.root,'context');fs.mkdirSync(shared);
  const packageFile=path.join(shared,'package.json');fs.writeFileSync(packageFile,'{"type":"module"}');
  fs.writeFileSync(path.join(shared,'value.ts'),'export const label="context";');
  f.write('App.eln','import {label} from "../context/value.js";\ncomponent App() { ui { h1 label } }');
  const dev=session(t,f),first=manifest(f);fs.writeFileSync(packageFile,'{"type":"commonjs"}');settle(dev);
  assert.equal(dev.status().state,'error');assert.equal(manifest(f),first);
  fs.writeFileSync(packageFile,'{"type":"module"}');settle(dev);assert.equal(dev.status().state,'ready');
});

test('observed failed resolution candidates detect higher priority source creation',t=>{
  const f=fixture(t),shared=path.join(f.root,'priority');fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared,'value.mjs'),'export const label="js";');
  f.write('App.eln','import {label} from "../priority/value.mjs";\ncomponent App() { ui { h1 label } }');
  const dev=session(t,f),first=manifest(f);fs.writeFileSync(path.join(shared,'value.mts'),'export const label="ts";');
  assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);
});

test('observed dependencies stay watched while the entry graph is broken',t=>{
  const f=fixture(t),leaf=path.join(f.root,'retained.mts');fs.writeFileSync(leaf,'export const label="old";');
  const original='import {label} from "../retained.mjs";\ncomponent App() { ui { h1 label } }';f.write('App.eln',original);
  const dev=session(t,f),first=manifest(f);f.write('App.eln','component Broken( {');settle(dev);
  fs.writeFileSync(leaf,'export const label="new";');assert.equal(settle(dev),true);assert.equal(manifest(f),first);
  assert.ok(dev.status().dependencies.some(input=>input.file===leaf));
  f.write('App.eln',original);settle(dev);assert.equal(dev.status().state,'ready');assert.notEqual(manifest(f),first);
});

test('observed external dependency links pause builds without following the linked file',t=>{
  const f=fixture(t),leaf=path.join(f.root,'plain.mts'),target=path.join(f.root,'target.mts');
  fs.writeFileSync(leaf,'export const label="plain";');fs.writeFileSync(target,'export const label="external";');
  f.write('App.eln','import {label} from "../plain.mjs";\ncomponent App() { ui { h1 label } }');
  const dev=session(t,f),first=manifest(f);fs.unlinkSync(leaf);f.link(leaf,target);dev.poll();
  assert.equal(dev.status().state,'scan-error');assert.equal(manifest(f),first);
  fs.unlinkSync(leaf);fs.writeFileSync(leaf,'export const label="regular again";');settle(dev);assert.equal(dev.status().state,'ready');
});

test('observed JS runtime remains watched when TypeScript uses a separate declaration contract',t=>{
  const f=fixture(t),runtime=path.join(f.root,'contract.mjs');
  fs.writeFileSync(runtime,'export const label="runtime one";');fs.writeFileSync(path.join(f.root,'contract.d.mts'),'export const label: string;');
  f.write('App.eln','import {label} from "../contract.mjs";\ncomponent App() { ui { h1 label } }');
  const dev=session(t,f),first=manifest(f);fs.writeFileSync(runtime,'export const label="runtime two";');
  assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);assert.equal(dev.status().state,'ready');
});

test('observed input baselines do not swallow edits made immediately after publication',t=>{
  const f=fixture(t),leaf=path.join(f.root,'during-build.mts');fs.writeFileSync(leaf,'export const label="before";');
  f.write('App.eln','import {label} from "../during-build.mjs";\ncomponent App() { ui { h1 label } }');
  let changed=false;
  const dev=session(t,f,{onStatus(status){if(status.state==='ready'&&!changed){changed=true;fs.writeFileSync(leaf,'export const label="after";');}}});
  const first=manifest(f);assert.equal(settle(dev),true);assert.notEqual(manifest(f),first);
  assert.equal(dev.poll(),false);
});

test('dev CLI rejects incomplete or duplicate arguments without launching apps',t=>{
  const f=fixture(t);
  for(const args of [[],[f.entry],[f.entry,'--out'],[f.entry,'--out',f.outputDir,'--port','bad'],[f.entry,'--out',f.outputDir,'--watch-dir'],
    [f.entry,'--out',f.outputDir,'--out',f.outputDir]]){
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(result.status,1);assert.match(result.stderr,/Usage:/);
  }
});

async function cli(t,f,args=[]){
  const child=spawn(process.execPath,[script,f.entry,'--out',f.outputDir,'--port','0',...args],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const end=new Promise(resolve=>child.once('exit',resolve));child.kill();await end;}});
  return await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('Dev CLI did not start')),15000);t.after(()=>clearTimeout(timeout));
    let output='';child.stdout.on('data',bytes=>{output+=bytes;const match=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(match){clearTimeout(timeout);resolve(match[0]);}});
    child.once('error',reject);child.once('exit',code=>reject(Error('Dev CLI exited: '+code)));
  });
}

test('preview inputs CLI stays available with invalid props and refreshes explicit files on navigation',async t=>{
  const f=inputFixture(t);fs.writeFileSync(f.propsFile,'invalid');const url=await cli(t,f,['--props',f.propsFile,'--css',f.cssFile]),before=manifest(f);
  assert.equal((await fetch(url)).status,503);fs.writeFileSync(f.propsFile,'{"label":"CLI input"}');
  const first=await (await fetch(url)).text();assert.match(await (await fetch(url+inputBoot(first))).text(),/CLI input/);
  fs.writeFileSync(f.cssFile,'h1 {color:orange}');const next=await (await fetch(url)).text();assert.notEqual(inputStyle(next),inputStyle(first));
  assert.equal(await (await fetch(url+inputStyle(next))).text(),'h1 {color:orange}');assert.equal(manifest(f),before);
});

test('dev CLI builds and serves, then rebuilds on save without another command',async t=>{
  const f=fixture(t),url=await cli(t,f);
  const first=manifest(f);assert.equal((await fetch(url)).status,200);f.write('App.eln','component App() { ui { h1 "CLI changed" } }');
  const deadline=Date.now()+15000;while(manifest(f)===first&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
  assert.notEqual(manifest(f),first);assert.equal((await fetch(url)).status,200);
});

test('dev rebuilds when elnor.json is created, changed or removed and the page carries the new policy',async t=>{
  const f=fixture(t);f.write('package.json','{"private":true}');
  const dev=session(t,f),url=await listen(dev),policy=async()=>(await fetch(url)).headers.get('content-security-policy');
  const builds=[dev.status().lastBuild.buildId];
  assert.match(await policy(),/img-src 'self';/);
  f.write('elnor.json',JSON.stringify({version:1,origins:{image:['https://a.example.com']}}));settle(dev);
  builds.push(dev.status().lastBuild.buildId);
  assert.match(await policy(),/img-src 'self' https:\/\/a\.example\.com;/);
  f.write('elnor.json',JSON.stringify({version:1,origins:{image:['https://b.example.com']}}));settle(dev);
  builds.push(dev.status().lastBuild.buildId);
  assert.match(await policy(),/img-src 'self' https:\/\/b\.example\.com;/);
  fs.rmSync(path.join(f.project,'elnor.json'));settle(dev);
  builds.push(dev.status().lastBuild.buildId);
  assert.match(await policy(),/img-src 'self';/);
  assert.equal(new Set(builds).size,4,'Each change publishes a new build');
});

test('dev keeps the last good build when elnor.json becomes invalid and reports ELN-PROJECT-CONFIG',t=>{
  const f=fixture(t);f.write('package.json','{"private":true}');
  f.write('elnor.json',JSON.stringify({version:1,origins:{font:['https://fonts.gstatic.com']}}));
  const dev=session(t,f),before=dev.status().lastBuild.buildId,published=manifest(f);
  f.write('elnor.json',JSON.stringify({version:1,origins:{font:['*']}}));settle(dev);
  assert.equal(dev.status().error.diagnostics[0].code,'ELN-PROJECT-CONFIG');
  assert.equal(dev.status().lastBuild.buildId,before);assert.equal(manifest(f),published);
  f.write('elnor.json',JSON.stringify({version:1}));settle(dev);
  assert.equal(dev.status().error,undefined);assert.notEqual(dev.status().lastBuild.buildId,before);
});

test('experimental preview reloads instead of replacing in place when elnor.json changes the policy',async t=>{
  const f=fixture(t);f.write('package.json','{"private":true}');
  fs.writeFileSync(f.entry,'component Counter() {\n state count = 0;\n ui {\n section {\n h1 "Counter"\n p count\n }\n }\n}');
  const dev=session(t,f,{hot:true}),url=await listen(dev);
  const html=await (await fetch(url)).text(),hot=html.match(/data-hot-revision="([a-f0-9]{64})"/)[1];
  const first=dev.status().lastBuild.buildId;
  f.write('elnor.json',JSON.stringify({version:1,origins:{image:['https://img.example.com']}}));settle(dev);
  assert.notEqual(dev.status().lastBuild.buildId,first);
  const result=await (await fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build:first,hot}))).json();
  assert.equal(result.reload,true);assert.equal(result.replacement,undefined);
  assert.equal(result.reloadNotice.reason,'policy');
  assert.match(result.reloadNotice.message,/elnor\.json/);
});

test('editing an index rebuilds and reloads',async t=>{
  const f=fixture(t);f.write('package.json','{"private":true,"type":"module"}');fs.mkdirSync(path.join(f.project,'ui'));
  f.write('ui/index.ts','export {default as Row} from "./Row.eln";\n');
  f.write('ui/Row.eln','component Row(label: string) {\n ui {\n li {\n span label\n }\n }\n}');
  f.write('ui/Other.eln','component Other(label: string) {\n ui {\n li {\n strong "other"\n }\n }\n}');
  fs.writeFileSync(f.entry,'import {Row} from "./ui/index.ts";\n\ncomponent App() {\n state items = [{id: "a"}, {id: "b"}];\n ui {\n ul {\n each item in items by item.id {\n Row label=item.id\n }\n }\n }\n}');
  const dev=session(t,f,{hot:true}),url=await listen(dev);
  assert.equal(dev.status().state,'ready');
  assert.ok(dev.status().lastBuild.hotContract,'a list of rows imported by name is in the replacement subset');
  assert.ok(dev.status().dependencies.some(input=>input.file===path.join(f.project,'ui','index.ts')));
  const html=await (await fetch(url)).text(),hot=html.match(/data-hot-revision="([a-f0-9]{64})"/)[1];
  const first=dev.status().lastBuild.buildId,sources=()=>JSON.parse(manifest(f)).components.map(component=>component.source).sort();
  assert.deepEqual(sources(),['App.eln','ui/Row.eln']);
  // Renders the entry of the published build into a fake document.
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  t.after(()=>previous?Object.defineProperty(globalThis,'document',previous):delete globalThis.document);
  const rendered=async()=>{
    const entry=JSON.parse(manifest(f)).entryOutput,{mount}=await import(pathToFileURL(path.join(f.outputDir,...entry.split('/'))).href);
    setupDOM();const root=new FakeNode('root');mount(root,{});return root.textContent;
  };
  assert.equal(await rendered(),'ab');
  // The name now refers to another file: a change of the component graph.
  f.write('ui/index.ts','export {default as Row} from "./Other.eln";\n');assert.equal(settle(dev),true);
  assert.equal(dev.status().state,'ready');assert.notEqual(dev.status().lastBuild.buildId,first);
  assert.deepEqual(sources(),['App.eln','ui/Other.eln']);
  assert.equal(await rendered(),'otherother');
  const result=await (await fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build:first,hot}))).json();
  assert.equal(result.reload,true);assert.equal(result.replacement,undefined);
  assert.equal(result.reloadNotice.reason,'components');
  // The change was a re-export, so the notice names re-exports.
  assert.equal(result.reloadNotice.message,'Page reloaded. A component entry, import, re-export or prop declaration changed. Component state restarted.');
});

function packageSession(t,{workspace=false}={}){
  const p=packageProject(t,'elnor-dev-packages-'),packageCache={runs:0};
  if(workspace){
    p.write('packages/ws-pkg/package.json',JSON.stringify({name:'ws-pkg',version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}}));
    p.write('packages/ws-pkg/index.js','export const label="first";');
    p.write('packages/ws-pkg/index.d.ts','export declare const label: string;');
    fs.symlinkSync(path.join(p.root,'packages/ws-pkg'),path.join(p.app,'node_modules/ws-pkg'),'junction');
    p.write('app/App.eln',fs.readFileSync(p.entry,'utf8').replace('import {greet} from "fake-esm";','import {greet} from "fake-esm";\nimport {label} from "ws-pkg";').replace('greet("Ada")','greet(label)'));
  }
  const dev=createProjectDev({entry:p.entry,outputDir:p.outputDir,checkOutputDir:p.checkOutputDir,packageCache});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().error,undefined,JSON.stringify(dev.status().error));
  return {...p,dev,packageCache};
}

test('a source save without new package imports reuses the package bundle',t=>{
  const s=packageSession(t);assert.equal(s.packageCache.runs,1);
  const first=s.dev.status().lastBuild.buildId;
  fs.writeFileSync(s.entry,fs.readFileSync(s.entry,'utf8').replace('p sum','h2 sum'));settle(s.dev);
  assert.notEqual(s.dev.status().lastBuild.buildId,first);assert.equal(s.packageCache.runs,1);
});

test('adding a package import rebuilds the bundle',t=>{
  const s=packageSession(t);
  s.pkg('fake-extra',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},{'index.js':'export const extra=1;','index.d.ts':'export declare const extra: number;'});
  fs.writeFileSync(s.entry,'import {extra} from "fake-extra";\n'+fs.readFileSync(s.entry,'utf8').replace('state sum: number = total();','state sum: number = total() + extra;'));settle(s.dev);
  assert.equal(s.dev.status().error,undefined);assert.equal(s.packageCache.runs,2);
});

test('each lockfile change rebuilds the package bundle',t=>{
  const s=packageSession(t);let runs=s.packageCache.runs;
  for(const name of ['package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb']){
    const file=path.join(s.app,name);
    fs.writeFileSync(file,name==='bun.lockb'?Buffer.from([0,1,2,runs]):'lock '+name);settle(s.dev);
    assert.equal(s.packageCache.runs,++runs,name+' created');
    fs.rmSync(file);settle(s.dev);runs=s.packageCache.runs;
  }
});

test('editing a workspace package source outside node_modules rebuilds',t=>{
  const s=packageSession(t,{workspace:true});const runs=s.packageCache.runs;
  fs.writeFileSync(path.join(s.root,'packages/ws-pkg/index.js'),'export const label="second";');settle(s.dev);
  assert.equal(s.packageCache.runs,runs+1);
  const manifest=JSON.parse(fs.readFileSync(path.join(s.outputDir,'manifest.json'),'utf8'));
  const code=manifest.files.filter(record=>record.file.includes('/.elnor-packages/')).map(record=>fs.readFileSync(path.join(s.outputDir,record.file),'utf8')).join('\n');
  assert.match(code,/second/);
});

test('a failing workspace package is observed, so fixing it recovers',t=>{
  const p=packageProject(t,'elnor-dev-recover-'),packageCache={runs:0};
  p.write('packages/ws-bad/package.json',JSON.stringify({name:'ws-bad',version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}}));
  p.write('packages/ws-bad/index.js','import fs from "fs";export const label=String(fs);');
  p.write('packages/ws-bad/index.d.ts','export declare const label: string;');
  fs.symlinkSync(path.join(p.root,'packages/ws-bad'),path.join(p.app,'node_modules/ws-bad'),'junction');
  fs.writeFileSync(p.entry,'import {label} from "ws-bad";\n'+fs.readFileSync(p.entry,'utf8').replace('greet("Ada")','greet(label)'));
  const dev=createProjectDev({entry:p.entry,outputDir:p.outputDir,checkOutputDir:p.checkOutputDir,packageCache});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().error.diagnostics[0].code,'ELN-PACKAGE-NODE');
  fs.writeFileSync(path.join(p.root,'packages/ws-bad/index.js'),'export const label="fixed";');settle(dev);
  assert.equal(dev.status().error,undefined);
});

test('changing a workspace package.json rebundles',t=>{
  const s=packageSession(t,{workspace:true});const runs=s.packageCache.runs;
  s.write('packages/ws-pkg/two.js','export const label="two";');
  s.write('packages/ws-pkg/package.json',JSON.stringify({name:'ws-pkg',version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./two.js'}}}));
  settle(s.dev);assert.equal(s.packageCache.runs,runs+1);
});

// Stylesheets, assets and the CDN lock (piece 2b).
const status=(url,build,query={})=>fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build,...query})).then(response=>response.json());
test('editing an imported stylesheet rebuilds and swaps it without reloading',async t=>{
  const f=fixture(t);f.write('app.css','h1 { --marker: first; }');
  f.write('App.eln','import "./app.css";\ncomponent App() { ui { h1 "first" } }');
  const dev=session(t,f),url=await listen(dev),before=dev.status().lastBuild.buildId;
  assert.match(await (await fetch(url)).text(),/<link rel="stylesheet" id="project-build-style-0" href="\/builds\/[^"]+\.css" integrity="sha384-[A-Za-z0-9+/]{64}">/);
  f.write('app.css','h1 { --marker: second; }');assert.equal(settle(dev),true);
  const after=dev.status().lastBuild.buildId;assert.notEqual(after,before);
  const update=await status(url,before);
  assert.equal(update.reload,false);assert.equal(update.stylesheets.build,after);
  const [segment]=update.stylesheets.segments;
  assert.equal(segment.index,0);
  assert.match(segment.href,new RegExp('^/builds/'+after+'/\.elnor-assets/app-[A-Za-z0-9]+\.css$'));
  assert.match(await (await fetch(url+segment.href)).text(),/marker: second/);
  assert.equal((await status(url,after)).stylesheets,undefined);
});

// Two stylesheets of the build's own around a pinned CDN one. The status
// answer names the swap as stylesheets: {build, segments: [{index, href,
// integrity}]}, where index is the segment's place among the build's own
// stylesheets. A swap moves every one of them to the current build, so the
// page never links a stylesheet of a build the preview may forget.
// The integrity the browser checks, computed here rather than with the
// preview's own helper, so a wrong helper cannot agree with itself.
const sri384=bytes=>'sha384-'+createHash('sha384').update(bytes).digest('base64');
function segmentedFixture(t){
  const f=fixture(t),theme='https://cdn.example.com/theme.css';
  f.write('package.json','{"private":true,"type":"module"}');
  f.write('elnor.json',JSON.stringify({version:1,origins:{style:['https://cdn.example.com']}}));
  f.write('elnor.lock.json',JSON.stringify({version:1,modules:{[theme]:{type:'style',integrity:'sha384-'+'A'.repeat(64),imports:[]}}}));
  f.write('a.css','h1 { --a: first; }');f.write('b.css','h1 { --b: first; }');
  f.write('App.eln',`import "./a.css";\nimport "${theme}";\nimport "./b.css";\ncomponent App() { ui { h1 "first" } }`);
  return {...f,theme};
}
// Expects a swap from the open build to the published one that moves every
// own segment, in order, each with the integrity of its bytes, and returns
// those bytes by segment.
async function expectSegments(url,open,published,markers){
  const update=await status(url,open);
  assert.equal(update.reload,false,JSON.stringify(update.reloadNotice));assert.equal(update.replacement,undefined);
  assert.equal(update.stylesheets.build,published);
  assert.deepEqual(update.stylesheets.segments.map(segment=>segment.index),markers.map((_,index)=>index));
  const sheets=[];
  for(const [index,segment] of update.stylesheets.segments.entries()){
    assert.match(segment.href,new RegExp('^/builds/'+published+'/\.elnor-assets/app-[A-Za-z0-9]+\.css$'));
    const bytes=Buffer.from(await (await fetch(url+segment.href)).arrayBuffer());
    assert.match(bytes.toString('utf8'),markers[index]);
    // The swapped link carries the integrity of the bytes it loads.
    assert.equal(segment.integrity,sri384(bytes));
    sheets.push(bytes);
  }
  return sheets;
}
const ownSheets=async url=>{
  const html=await (await fetch(url)).text();
  return Promise.all([...html.matchAll(/id="project-build-style-\d+" href="([^"]+)"/g)].map(async ([,href])=>Buffer.from(await (await fetch(url+href)).arrayBuffer())));
};
test('editing one segment moves every segment to the current build',async t=>{
  const f=segmentedFixture(t),dev=session(t,f),url=await listen(dev),first=dev.status().lastBuild.buildId;
  const links=[...(await (await fetch(url)).text()).matchAll(/<link [^>]*>/g)].map(match=>match[0]);
  assert.equal(links.length,3);
  assert.match(links[0],/^<link rel="stylesheet" id="project-build-style-0" href="\/builds\/[^"]+\.css" integrity="sha384-/);
  assert.match(links[1],/href="https:\/\/cdn\.example\.com\/theme\.css"/);
  assert.match(links[2],/^<link rel="stylesheet" id="project-build-style-1" href="\/builds\/[^"]+\.css" integrity="sha384-/);
  const [a]=await ownSheets(url);
  f.write('b.css','h1 { --b: second; }');assert.equal(settle(dev),true);
  const second=dev.status().lastBuild.buildId;assert.notEqual(second,first);
  const moved=await expectSegments(url,first,second,[/--a: first/,/--b: second/]);
  // The unchanged segment keeps its bytes under the new build's URL.
  assert.ok(moved[0].equals(a));
  f.write('a.css','h1 { --a: second; }');assert.equal(settle(dev),true);
  const third=dev.status().lastBuild.buildId;
  const again=await expectSegments(url,second,third,[/--a: second/,/--b: second/]);
  assert.ok(again[1].equals(moved[1]));
  // A page still on the first build moves the same way.
  await expectSegments(url,first,third,[/--a: second/,/--b: second/]);
  assert.equal((await status(url,third)).stylesheets,undefined);
});

test('adding a CDN stylesheet reloads the page because of its policy',async t=>{
  const f=segmentedFixture(t),dev=session(t,f,{hot:true}),url=await listen(dev),first=dev.status().lastBuild.buildId;
  await fetch(url);
  const extra='https://cdn.example.com/extra.css';
  f.write('elnor.lock.json',JSON.stringify({version:1,modules:{[f.theme]:{type:'style',integrity:'sha384-'+'A'.repeat(64),imports:[]},[extra]:{type:'style',integrity:'sha384-'+'B'.repeat(64),imports:[]}}}));
  f.write('App.eln',`import "./a.css";\nimport "${f.theme}";\nimport "${extra}";\nimport "./b.css";\ncomponent App() { ui { h1 "first" } }`);
  assert.equal(settle(dev),true);assert.notEqual(dev.status().lastBuild.buildId,first);
  const update=await status(url,first);
  assert.equal(update.reload,true);assert.equal(update.stylesheets,undefined);
  assert.equal(update.reloadNotice.reason,'policy');
});

// Hot sessions: CSS is linked, not imported, so it takes no part in the
// module revision, and a CSS edit leaves every shared module URL as it was.
// A page whose component imports a stylesheet is outside the replacement
// subset, so a status answer with neither reload nor replacement keeps the
// mounted view and its state.
const counter=imports=>imports+'component Counter() {\n state count = 0;\n ui {\n section {\n h1 title\n p count\n }\n }\n}';
const revisionOf=outputDir=>JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8')).moduleRevision;
test('a CSS-only edit with a local module and a package swaps the stylesheet without reloading',async t=>{
  const p=packageProject(t,'elnor-dev-hot-css-');
  p.write('app/app.css','p { --marker: first; }');
  fs.writeFileSync(p.entry,'import "./app.css";\n'+fs.readFileSync(p.entry,'utf8'));
  const dev=createProjectDev({entry:p.entry,outputDir:p.outputDir,checkOutputDir:p.checkOutputDir,hot:true});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().error,undefined,JSON.stringify(dev.status().error));
  const url=await listen(dev),first=dev.status().lastBuild.buildId,revision=revisionOf(p.outputDir);
  const manifest=JSON.parse(fs.readFileSync(path.join(p.outputDir,'manifest.json'),'utf8'));
  assert.ok(revision);
  assert.ok(manifest.files.some(record=>record.file.includes('/.elnor-modules/'))&&manifest.files.some(record=>record.file.includes('/.elnor-packages/')),'a local module and a package');
  await fetch(url);
  p.write('app/app.css','p { --marker: second; }');assert.equal(settle(dev),true);
  const second=dev.status().lastBuild.buildId;assert.notEqual(second,first);
  const update=await status(url,first);
  assert.equal(update.reload,false,JSON.stringify(update.reloadNotice));
  assert.equal(update.replacement,undefined);
  assert.equal(update.stylesheets.build,second);
  assert.deepEqual(update.stylesheets.segments.map(segment=>segment.index),[0]);
  assert.match(await (await fetch(url+update.stylesheets.segments[0].href)).text(),/marker: second/);
  assert.equal(revisionOf(p.outputDir),revision);
});

const hotSegmentedFixture=t=>{
  const f=segmentedFixture(t);
  f.write('title.ts','export const title: string = "Counter";\n');
  f.write('App.eln',counter(`import "./a.css";\nimport "${f.theme}";\nimport "./b.css";\nimport {title} from "./title.ts";\n`));
  return f;
};
test('a CSS-only edit to either segment of a hot page moves every segment and keeps state',async t=>{
  const f=hotSegmentedFixture(t);
  const dev=session(t,f,{hot:true}),url=await listen(dev),first=dev.status().lastBuild.buildId,revision=revisionOf(f.outputDir);
  assert.equal(dev.status().state,'ready');assert.ok(revision);
  const [a,b]=await ownSheets(url);
  // No reload and no replacement: the mounted view, and its state, stay.
  f.write('b.css','h1 { --b: second; }');assert.equal(settle(dev),true);
  const second=dev.status().lastBuild.buildId;
  const later=await expectSegments(url,first,second,[/--a: first/,/--b: second/]);
  assert.ok(later[0].equals(a));assert.ok(!later[1].equals(b));
  f.write('a.css','h1 { --a: second; }');assert.equal(settle(dev),true);
  const third=dev.status().lastBuild.buildId;
  const earlier=await expectSegments(url,second,third,[/--a: second/,/--b: second/]);
  assert.ok(earlier[1].equals(later[1]));
  assert.equal(revisionOf(f.outputDir),revision);
});

test('a page whose build left the preview history reloads',async t=>{
  const f=hotSegmentedFixture(t);
  // A shorter history: the current build and the previous two.
  const dev=session(t,f,{hot:true,previousBuilds:2}),url=await listen(dev),first=dev.status().lastBuild.buildId;
  await fetch(url);
  // Three CSS-only builds, each served as an open page would see it.
  const builds=[first];
  for(let index=0;index<3;index++){
    f.write('b.css','h1 { --b: build-'+index+'; }');assert.equal(settle(dev),true);
    builds.push(dev.status().lastBuild.buildId);await fetch(url);
  }
  const [,second]=builds,previous=builds.at(-2),current=builds.at(-1);
  // A page still on the first build, which the preview forgot.
  const stale=await status(url,first);
  assert.equal(stale.reload,true);assert.equal(stale.stylesheets,undefined);
  assert.equal(stale.reloadNotice.reason,'unknown-build');
  // A page that opened with the first build and followed every swap since
  // still runs the first build's modules.
  const followed=await status(url,previous,{opened:first});
  assert.equal(followed.reload,true);assert.equal(followed.stylesheets,undefined);
  assert.equal(followed.reloadNotice.reason,'unknown-build');
  // Pages on retained builds still swap.
  await expectSegments(url,second,current,[/--a: first/,/--b: build-2/]);
  const kept=await status(url,previous,{opened:second});
  assert.equal(kept.reload,false);assert.equal(kept.stylesheets.build,current);
  assert.equal((await fetch(url+'/.elnor/dev/status?'+new URLSearchParams({build:current,opened:'invalid'}))).status,400);
});

test('a page that keeps polling keeps the build it opened with through many CSS-only saves',async t=>{
  // A shorter history: the current build and the previous two.
  const f=segmentedFixture(t),dev=session(t,f,{previousBuilds:2}),url=await listen(dev),opened=dev.status().lastBuild.buildId;
  const entry=JSON.parse(manifest(f)).entryOutput;
  await fetch(url);
  // The page polls after each save and adopts the build its stylesheets
  // moved to, while its modules stay those of the build it opened with,
  // which falls out of the history after the third save.
  let build=opened;
  for(let index=0;index<5;index++){
    f.write('b.css','h1 { --b: save-'+index+'; }');assert.equal(settle(dev),true);
    const published=dev.status().lastBuild.buildId;
    const update=await status(url,build,{opened});
    assert.equal(update.reload,false,'save '+index+': '+JSON.stringify(update.reloadNotice));
    assert.equal(update.replacement,undefined);
    assert.equal(update.stylesheets.build,published);
    build=published;
  }
  assert.equal((await fetch(url+'/'+entry)).status,200,'the modules of the opened build still serve');
});

test('hot replacement refuses a page that links stylesheets of its own',()=>{
  // A replacement would leave those links on the previous build, so it
  // reloads with its own reason instead.
  const build={contract:{state:'s'},moduleRevision:'r',policy:'p',ownStylesheets:false};
  assert.equal(hotReloadReason(build,{...build},'x','x',false),undefined);
  assert.equal(hotReloadReason({...build,ownStylesheets:true},{...build,ownStylesheets:true},'x','x',false),'stylesheets');
  assert.equal(hotReloadReason(build,{...build,ownStylesheets:true},'x','x',false),'stylesheets');
  assert.equal(hotReloadReason({...build,ownStylesheets:true},build,'x','x',false),'stylesheets');
  assert.equal(hotReloadNotice('b','stylesheets').reason,'stylesheets');
  assert.match(hotReloadNotice('b','stylesheets').message,/^Page reloaded\. .*stylesheet/);
});

// A list derived through a read-only helper is in the replacement subset
// even when the helper's module imports a stylesheet, so a real build links
// stylesheets of its own and still has a replacement contract.
test('a replaceable page that links a stylesheet its helper imports reloads on a view edit',async t=>{
  const f=fixture(t);
  const catalog=title=>`import {visible as shown} from "./model.ts";\nimport Rows from "./Rows.eln";\ncomponent App(initial: {id: string}[]) {\n state rows = [...initial];\n state count = 0;\n calc current = shown(rows);\n action choose(id: string) { count = count + 1; }\n ui {\n h1 "${title}"\n Rows rows=current {\n on choice(id) => choose(id)\n }\n }\n}`;
  f.write('package.json','{"private":true,"type":"module"}');
  f.write('model.css','h1 { color: red; }');
  f.write('model.ts','import "./model.css";\nexport function visible(rows: {id: string}[]) { return rows; }\n');
  f.write('Rows.eln','component Rows(rows: {id: string}[]) {\n event choice(id: string)\n ui {\n ul {\n each row in rows by row.id {\n li {\n button row.id => emit.choice(row.id)\n }\n }\n }\n }\n}');
  f.write('App.eln',catalog('Catalog'));
  const dev=session(t,f,{hot:true,props:{initial:[{id:'a'}]}}),url=await listen(dev);
  assert.equal(dev.status().state,'ready',JSON.stringify(dev.status().error));
  assert.ok(dev.status().lastBuild.hotContract,'the page is in the replacement subset');
  assert.equal(JSON.parse(manifest(f)).stylesheets.filter(item=>item.file).length,1,'and links a stylesheet of its own');
  const html=await (await fetch(url)).text(),first={build:dev.status().lastBuild.buildId,hot:html.match(/data-hot-revision="([a-f0-9]{64})"/)[1]};
  f.write('App.eln',catalog('Shop'));assert.equal(settle(dev),true);
  const update=await status(url,first.build,{hot:first.hot});
  assert.equal(update.replacement,undefined);assert.equal(update.stylesheets,undefined);
  assert.equal(update.reload,true);assert.equal(update.reloadNotice.reason,'stylesheets');
});

test('a component and stylesheet edit saved together reloads a page outside the replacement subset',async t=>{
  const f=segmentedFixture(t);
  f.write('title.ts','export const title: string = "Counter";\n');
  const imports=`import "./a.css";\nimport "${f.theme}";\nimport "./b.css";\nimport {title} from "./title.ts";\n`;
  f.write('App.eln',counter(imports));
  const dev=session(t,f,{hot:true}),url=await listen(dev),first=dev.status().lastBuild.buildId,revision=revisionOf(f.outputDir);
  assert.equal(dev.status().lastBuild.hotContract,undefined,'a stylesheet import takes the page out of the replacement subset');
  await fetch(url);
  f.write('App.eln',counter(imports).replace('p count','strong count'));f.write('b.css','h1 { --b: second; }');assert.equal(settle(dev),true);
  // The module revision no longer changes with the CSS, so the reason is the
  // missing replacement contract, and no replacement keeps the old rules.
  assert.equal(revisionOf(f.outputDir),revision);
  const update=await status(url,first);
  assert.equal(update.reload,true);assert.equal(update.replacement,undefined);assert.equal(update.stylesheets,undefined);
  assert.equal(update.reloadNotice.reason,'unsupported');
});

test('editing an imported asset rebuilds',async t=>{
  const f=fixture(t);f.write('logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>');
  f.write('App.eln','import logo from "./logo.svg";\ncomponent App() { ui { h1 logo } }');
  const dev=session(t,f),before=dev.status().lastBuild.buildId;
  f.write('logo.svg','<svg xmlns="http://www.w3.org/2000/svg" width="2"/>');assert.equal(settle(dev),true);
  assert.notEqual(dev.status().lastBuild.buildId,before);
});

test('editing elnor.lock.json rebuilds and reloads',async t=>{
  const f=fixture(t),sri=fill=>'sha384-'+fill.repeat(64);
  f.write('package.json','{"private":true,"type":"module"}');
  f.write('elnor.json',JSON.stringify({version:1,origins:{script:['https://cdn.example.com']}}));
  f.write('elnor.lock.json',JSON.stringify({version:1,modules:{'https://cdn.example.com/x.js':{type:'script',integrity:sri('A')}}}));
  f.write('App.eln','import "https://cdn.example.com/x.js";\ncomponent App() { ui { h1 "first" } }');
  const dev=session(t,f),url=await listen(dev),before=dev.status().lastBuild.buildId;
  f.write('elnor.lock.json',JSON.stringify({version:1,modules:{'https://cdn.example.com/x.js':{type:'script',integrity:sri('B')}}}));
  assert.equal(settle(dev),true);
  const update=await status(url,before);assert.equal(update.reload,true);assert.equal(update.stylesheets,undefined);
});

test('editing a component next to a stylesheet still reloads',async t=>{
  const f=fixture(t);f.write('app.css','h1 { color: red; }');
  f.write('App.eln','import "./app.css";\ncomponent App() { ui { h1 "first" } }');
  const dev=session(t,f),url=await listen(dev),before=dev.status().lastBuild.buildId;
  f.write('App.eln','import "./app.css";\ncomponent App() { ui { h1 "second" } }');assert.equal(settle(dev),true);
  const update=await status(url,before);assert.equal(update.reload,true);assert.equal(update.stylesheets,undefined);
});

test('creating a missing imported stylesheet recovers the build',t=>{
  const f=fixture(t);f.write('App.eln','import "./app.css";\ncomponent App() { ui { h1 "first" } }');
  const dev=session(t,f);assert.equal(dev.status().state,'error');
  f.write('app.css','h1 { color: red; }');assert.equal(settle(dev),true);assert.equal(dev.status().state,'ready');
});

// Component libraries in development (docs/mvp/COMPONENT-LIBRARIES-DESIGN.md,
// "Development and links"): a library's files are source, installed or
// linked, so the server observes them as the application's own and a copy
// over them or an edit through a link rebuilds, with no lockfile change.
// Every manifest the classification reads is observed too, so an edit to
// one decides a library's refusal again.
function kitSession(t,{linked=false,page=['import {Button} from "my-kit";',['Button label=("Go")']]}={}){
  const f=kitProject(t);
  let kitDir;
  if(linked){
    kitDir=f.kit({at:'kits/my-kit'});
    fs.mkdirSync(path.join(f.app,'node_modules'),{recursive:true});
    fs.symlinkSync(kitDir,path.join(f.app,'node_modules','my-kit'),process.platform==='win32'?'junction':'dir');
  }else kitDir=f.kit();
  f.page(...page);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  return {...f,dev,kitDir};
}
// The served code of a library component, by its published name.
async function servedComponent(s,url,source='my-kit/src/Button.eln'){
  const built=JSON.parse(fs.readFileSync(path.join(s.outputDir,'manifest.json'),'utf8'));
  const record=built.components.find(item=>item.source===source);
  assert.ok(record,JSON.stringify(built.components.map(item=>item.source)));
  // The page publishes its build's files.
  assert.equal((await fetch(url)).status,200);
  const response=await fetch(url+'/'+record.file);assert.equal(response.status,200);
  return response.text();
}
const kitButton=label=>`component Button(label: string) {\n  ui {\n    div {\n      p (label)\n      span "${label}"\n    }\n  }\n}\n`;
const settleLibrary=s=>{s.dev.poll();return s.dev.poll();};

test('replacing an installed library\'s files rebuilds without a lockfile change',async t=>{
  const s=kitSession(t),url=await listen(s.dev);
  assert.equal(s.dev.status().state,'ready',s.dev.status().error?.message);
  const first=s.dev.status().lastBuild.buildId;
  assert.match(await servedComponent(s,url),/my-kit 1\.0\.0/);
  const button=path.join(s.kitDir,'src','Button.eln');
  assert.ok(s.dev.status().dependencies.some(input=>input.file===fs.realpathSync.native(button)),JSON.stringify(s.dev.status().dependencies.map(input=>input.file)));
  // A copy over the installed files, as a reinstall makes it.
  fs.writeFileSync(button,kitButton('replaced label'));
  assert.equal(settleLibrary(s),true);
  assert.equal(s.dev.status().state,'ready',s.dev.status().error?.message);
  assert.notEqual(s.dev.status().lastBuild.buildId,first);
  assert.match(await servedComponent(s,url),/replaced label/);
});

test('an edit through a linked library rebuilds',async t=>{
  const s=kitSession(t,{linked:true}),url=await listen(s.dev);
  assert.equal(s.dev.status().state,'ready',s.dev.status().error?.message);
  const first=s.dev.status().lastBuild.buildId;
  fs.writeFileSync(path.join(s.kitDir,'src','Button.eln'),kitButton('linked edit'));
  assert.equal(settleLibrary(s),true);
  assert.equal(s.dev.status().state,'ready',s.dev.status().error?.message);
  assert.notEqual(s.dev.status().lastBuild.buildId,first);
  assert.match(await servedComponent(s,url),/linked edit/);
  // And through the link's own path.
  fs.writeFileSync(path.join(s.app,'node_modules','my-kit','src','Button.eln'),kitButton('through the link'));
  assert.equal(settleLibrary(s),true);
  assert.match(await servedComponent(s,url),/through the link/);
});

test('an installed library\'s module and stylesheet are observed, an unrelated package file is not',t=>{
  const s=kitSession(t);
  const index=path.join(s.kitDir,'src','index.ts');
  fs.writeFileSync(index,'export {default as Button} from "./Button.eln";\nexport const unused: number = 1;\n');
  assert.equal(settleLibrary(s),true);
  fs.writeFileSync(index,'export {default as Button} from "./Button.eln";\nexport const unused: number = "a";\n');
  assert.equal(settleLibrary(s),true);
  assert.equal(s.dev.status().state,'error');
  assert.match(JSON.stringify(s.dev.status().error.diagnostics.map(d=>d.file)),/my-kit/);
  fs.writeFileSync(index,'export {default as Button} from "./Button.eln";\n');
  assert.equal(settleLibrary(s),true);assert.equal(s.dev.status().state,'ready');
  // A file no import reached: an ordinary package's, and one the library
  // does not import.
  fs.writeFileSync(path.join(s.app,'node_modules','fake-esm','index.js'),'export const greet=name=>"Changed "+name;');
  fs.writeFileSync(path.join(s.kitDir,'src','Unused.eln'),'component Unused() {\n  ui {\n    p "x"\n  }\n}\n');
  assert.equal(settleLibrary(s),false);
  assert.ok(s.dev.status().dependencies.every(input=>!/fake-esm[\\/]index\.js$/.test(input.file)));
});

// The refusals a library's or a package's manifest decides: each appears
// when the manifest is edited and goes when it is fixed, with no other edit.
test('editing a library manifest decides its refusal again in development',t=>{
  const s=kitSession(t),manifestFile=path.join(s.kitDir,'package.json'),good=fs.readFileSync(manifestFile,'utf8');
  const kit=JSON.parse(good);
  const broken={
    'ELN-LIBRARY-VERSION':{...kit,peerDependencies:{elnor:'^99.0.0'}},
    'ELN-LIBRARY-ENTRY':{...kit,exports:{'.':{elnor:'./src/missing.ts'},'./forms':{elnor:'./src/forms/index.ts'}}},
  };
  for(const [code,manifest] of Object.entries(broken)){
    fs.writeFileSync(manifestFile,JSON.stringify(manifest));
    assert.equal(settleLibrary(s),true,code);
    assert.equal(s.dev.status().state,'error',code);
    assert.deepEqual(s.dev.status().error.diagnostics.map(d=>d.code),[code]);
    fs.writeFileSync(manifestFile,good);
    assert.equal(settleLibrary(s),true,code);
    assert.equal(s.dev.status().state,'ready',code+' fixed: '+s.dev.status().error?.message);
  }
});

test('making an ordinary package with Surface files a library in its manifest builds in development',t=>{
  const f=kitProject(t);
  const plain={name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}};
  f.write('app/node_modules/plain-kit/package.json',JSON.stringify(plain));
  f.write('app/node_modules/plain-kit/src/index.ts','export {default as Badge} from "./Badge.eln";\n');
  f.write('app/node_modules/plain-kit/src/Badge.eln','component Badge(label: string) {\n  ui {\n    p ("badge " + label)\n  }\n}\n');
  f.page('import {Badge} from "plain-kit";',['Badge label=("Go")']);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.deepEqual(dev.status().error?.diagnostics?.map(d=>d.code),['ELN-PACKAGE-SURFACE']);
  f.write('app/node_modules/plain-kit/package.json',JSON.stringify({...plain,exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}}));
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  // And back: the Surface file is reached through the ordinary package again.
  f.write('app/node_modules/plain-kit/package.json',JSON.stringify(plain));
  dev.poll();assert.equal(dev.poll(),true);
  assert.deepEqual(dev.status().error?.diagnostics?.map(d=>d.code),['ELN-PACKAGE-SURFACE']);
});

test('fixing the module of an ordinary package that leads to a Surface file builds in development',t=>{
  const f=kitProject(t);
  f.write('app/node_modules/plain-kit/package.json',JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':{types:'./src/index.ts',default:'./src/index.js'}}}));
  f.write('app/node_modules/plain-kit/src/index.ts','export * from "./util.ts";\n');
  f.write('app/node_modules/plain-kit/src/util.ts','export {default as Badge} from "./Badge.eln";\nexport const size: number = 1;\n');
  f.write('app/node_modules/plain-kit/src/index.js','export const size = 1;\n');
  f.write('app/node_modules/plain-kit/src/Badge.eln','component Badge(label: string) {\n  ui {\n    p ("badge " + label)\n  }\n}\n');
  f.page('import {size} from "plain-kit";',['p ("size " + String(size))']);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.deepEqual(dev.status().error?.diagnostics?.map(d=>d.code),['ELN-PACKAGE-SURFACE']);
  f.write('app/node_modules/plain-kit/src/util.ts','export const size: number = 1;\n');
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
});

// A runtime file an ordinary import runs at (Elnor's entry resolver,
// package-entry.mjs) is what the classification read: deleting it refuses
// the import at the next build, and restoring it builds, with no other edit.
test('deleting and restoring the runtime file of an ordinary import rebuilds in development',t=>{
  const f=kitProject(t);
  f.write('app/node_modules/modal/package.json',JSON.stringify({name:'modal',version:'1.0.0',type:'module',main:'./index.js',types:'./index.d.ts'}));
  f.write('app/node_modules/modal/index.d.ts','export declare const value: number;\n');
  const runtime=f.write('app/node_modules/modal/index.js','export const value = 1;\n');
  f.page('import {value} from "modal";',['p (String(value))']);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  fs.unlinkSync(runtime);
  dev.poll();assert.equal(dev.poll(),true);
  assert.deepEqual(dev.status().error?.diagnostics?.map(d=>d.code),['ELN-PACKAGE-RESOLVE']);
  fs.writeFileSync(runtime,'export const value = 2;\n');
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
});

// What is a package's file is asked from the project, whose root is never
// inside a package: an application kept under some node_modules path is
// watched and rebuilt as the same application elsewhere. Its stylesheet,
// its modules, a module of the package that holds it and its Surface files
// are its own inputs, and each edit reaches the next build's output, while
// the packages it installs stay unwatched.
for(const place of ['plain/app','node_modules/host/app','node_modules/@scope/host/app'])test(`an application at ${place} rebuilds on an edit to its stylesheet, its modules and its Surface file`,t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-project-dev-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const app=path.join(root,...place.split('/')),write=(name,text)=>{const file=path.resolve(app,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}\n');
  write('node_modules/dep/package.json','{"name":"dep","version":"1.0.0","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}\n');
  write('node_modules/dep/index.d.ts','export declare const size: number;\n');
  write('node_modules/dep/index.js','export {size} from "./size.js";\n');
  const installed=write('node_modules/dep/size.js','export const size = 1;\n');
  write('app.css','h1 { --marker: first; }');
  write('../package.json','{"name":"host","version":"1.0.0","type":"module"}\n');
  write('../shared.ts','export const shared = "shared first";\n');
  write('kit.ts','import {size} from "dep";\nexport const label = "kit first " + String(size);\n');
  const entry=write('App.eln','import "./app.css";\nimport {label} from "./kit.ts";\nimport {shared} from "../shared.ts";\ncomponent App() {\n  ui {\n    h1 (label + shared + "view first")\n  }\n}\n');
  const outputDir=path.join(root,'out'),dev=createProjectDev({entry,outputDir,checkOutputDir:path.join(root,'check'),watchDir:path.dirname(app)});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().state,'ready',JSON.stringify(dev.status().error?.diagnostics??dev.status().error?.message));
  const output=()=>{
    const found=[];
    const visit=directory=>{for(const item of fs.readdirSync(directory,{withFileTypes:true})){const file=path.join(directory,item.name);if(item.isDirectory())visit(file);else if(/\.(?:m?js|css)$/.test(item.name))found.push(fs.readFileSync(file,'utf8'));}};
    visit(path.join(outputDir,'builds',dev.status().lastBuild.buildId));
    return found.join('\n');
  };
  assert.match(output(),/marker: ?first/);
  for(const [name,text,marker] of [['app.css','h1 { --marker: second; }',/marker: ?second/],
    ['kit.ts','import {size} from "dep";\nexport const label = "kit second " + String(size);\n',/kit second/],
    ['../shared.ts','export const shared = "shared second";\n',/shared second/],
    ['App.eln','import "./app.css";\nimport {label} from "./kit.ts";\nimport {shared} from "../shared.ts";\ncomponent App() {\n  ui {\n    h1 (label + shared + "view second")\n  }\n}\n',/view second/]]){
    write(name,text);
    assert.equal(settle(dev),true,`an edit to ${name} rebuilds`);
    assert.equal(dev.status().state,'ready',dev.status().error?.message);
    assert.match(output(),marker,`the build after an edit to ${name} holds it`);
  }
  assert.doesNotMatch(output(),/marker: ?first|kit first|shared first|view first/);
  // A module inside a package the application installs is no input of
  // its own: the lockfile says when the packages change.
  fs.writeFileSync(installed,'export const size = 2;\n');
  assert.equal(settle(dev),false);
  assert.ok(dev.status().dependencies.every(input=>!/dep[\\/]size\.js$/.test(input.file)));
});
