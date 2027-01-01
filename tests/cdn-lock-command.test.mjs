import {skipForEnvironment} from './runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {lockProject} from '../src/lock-project.mjs';

const script=fileURLToPath(new URL('../scripts/lock-project.mjs',import.meta.url));
const sri=text=>'sha384-'+createHash('sha384').update(text).digest('base64');
const js='text/javascript; charset=utf-8';

// A local CDN: each route answers with a status, a content type and a body.
async function cdn(t,routes){
  const server=http.createServer((req,res)=>{
    const route=routes[req.url];
    if(!route){res.writeHead(404);res.end();return;}
    res.writeHead(route.status??200,{'Content-Type':route.type??js,...route.headers});res.end(route.body??'');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  // fetch keeps connections alive; close them so the server can stop.
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return 'http://127.0.0.1:'+server.address().port;
}
function project(t,origin){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-lock-command-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('package.json','{"private":true,"type":"module"}');
  write('elnor.json',JSON.stringify({version:1,origins:{script:[origin],style:[origin]}}));
  // Side-effect imports, which emission always keeps.
  const entry=(name,urls)=>write(name+'.eln',urls.map(url=>`import ${JSON.stringify(url)};\n`).join('')+`component ${name}() {\n  ui {\n    p "ok"\n  }\n}\n`);
  const lockFile=path.join(root,'elnor.lock.json');
  const lock=()=>JSON.parse(fs.readFileSync(lockFile,'utf8'));
  return {root,write,entry,lockFile,lock};
}

test('lock records each URL import and its transitive imports',async t=>{
  const routes={'/x@1/+esm':{body:'import dep from "/dep@1/+esm";\nimport "./side.js";\nexport default dep;'},'/dep@1/+esm':{body:'export default 1;'},'/x@1/side.js':{body:'globalThis.s=1;'}};
  const origin=await cdn(t,routes),p=project(t,origin),app=p.entry('App',[origin+'/x@1/+esm']);
  const result=await lockProject([app]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(p.lock(),{version:1,modules:{
    [origin+'/dep@1/+esm']:{type:'script',integrity:sri(routes['/dep@1/+esm'].body)},
    [origin+'/x@1/+esm']:{type:'script',integrity:sri(routes['/x@1/+esm'].body),imports:[origin+'/dep@1/+esm',origin+'/x@1/side.js']},
    [origin+'/x@1/side.js']:{type:'script',integrity:sri(routes['/x@1/side.js'].body)}}});
});

test('redirects, non-2xx and wrong content types are refused',async t=>{
  const routes={'/moved.js':{status:302,headers:{Location:'/x.js'}},'/gone.js':{status:404},'/html.js':{type:'text/html',body:'<p>'},'/a.css':{type:js,body:'p{}'}};
  const origin=await cdn(t,routes),p=project(t,origin);
  for(const url of ['/moved.js','/gone.js','/html.js','/a.css']){
    const result=await lockProject([p.entry('App',[origin+url])]);
    assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-FETCH'],url);
    assert.equal(fs.existsSync(p.lockFile),false);
  }
});

test('a bare specifier inside a CDN module is refused',async t=>{
  const origin=await cdn(t,{'/x.js':{body:'import "react";'}}),p=project(t,origin);
  const result=await lockProject([p.entry('App',[origin+'/x.js'])]);
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-FETCH']);assert.match(result.errors[0].message,/react/);
});

test('a CDN import on an undeclared origin is refused',async t=>{
  const origin=await cdn(t,{'/x.js':{body:'import "https://elsewhere.example.com/y.js";'}}),p=project(t,origin);
  const result=await lockProject([p.entry('App',[origin+'/x.js'])]);
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-ORIGIN']);
});

test('a changed file is refused without --update and the lock is unchanged',async t=>{
  const routes={'/x.js':{body:'export default 1;'}},origin=await cdn(t,routes),p=project(t,origin),app=p.entry('App',[origin+'/x.js']);
  await lockProject([app]);const before=fs.readFileSync(p.lockFile,'utf8');
  routes['/x.js'].body='export default 2;';
  const result=await lockProject([app]);
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-CHANGED']);
  assert.equal(fs.readFileSync(p.lockFile,'utf8'),before);
});

test('--update accepts the new bytes for that URL only',async t=>{
  const routes={'/x.js':{body:'export default 1;'},'/y.js':{body:'export default 1;'}},origin=await cdn(t,routes),p=project(t,origin);
  const app=p.entry('App',[origin+'/x.js',origin+'/y.js']);
  await lockProject([app]);
  routes['/x.js'].body='export default 2;';routes['/y.js'].body='export default 2;';
  assert.deepEqual((await lockProject([app],{update:[origin+'/x.js']})).errors.map(error=>error.code),['ELN-CDN-CHANGED']);
  routes['/y.js'].body='export default 1;';
  const result=await lockProject([app],{update:[origin+'/x.js']});
  assert.deepEqual(result.errors,[]);
  assert.equal(p.lock().modules[origin+'/x.js'].integrity,sri('export default 2;'));
});

test('a second entry does not drop the first entry\'s modules',async t=>{
  const origin=await cdn(t,{'/a.js':{body:'export default 1;'},'/b.js':{body:'export default 2;'}}),p=project(t,origin);
  await lockProject([p.entry('App',[origin+'/a.js'])]);
  await lockProject([p.entry('Admin',[origin+'/b.js'])]);
  assert.deepEqual(Object.keys(p.lock().modules),[origin+'/a.js',origin+'/b.js']);
});

test('--prune removes modules the named entries do not reach',async t=>{
  const origin=await cdn(t,{'/a.js':{body:'export default 1;'},'/b.js':{body:'export default 2;'}}),p=project(t,origin);
  await lockProject([p.entry('App',[origin+'/a.js'])]);
  const result=await lockProject([p.entry('Admin',[origin+'/b.js'])],{prune:true});
  assert.deepEqual(result.removed,[origin+'/a.js']);
  assert.deepEqual(Object.keys(p.lock().modules),[origin+'/b.js']);
});

test('non-literal dynamic imports warn ELN-CDN-DYNAMIC',async t=>{
  const origin=await cdn(t,{'/x.js':{body:'export const load = name => import(name);\nexport const fixed = () => import("./y.js");'},'/y.js':{body:'export default 1;'}}),p=project(t,origin);
  const result=await lockProject([p.entry('App',[origin+'/x.js'])]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.warnings.map(warning=>warning.code),['ELN-CDN-DYNAMIC']);
  assert.ok(p.lock().modules[origin+'/y.js']);
});

test('stylesheet URLs are locked as styles',async t=>{
  const origin=await cdn(t,{'/a.css':{type:'text/css',body:'p{}'}}),p=project(t,origin);
  await lockProject([p.entry('App',[origin+'/a.css'])]);
  assert.deepEqual(p.lock().modules[origin+'/a.css'],{type:'style',integrity:sri('p{}')});
});

test('equal graphs write byte-identical locks',async t=>{
  const origin=await cdn(t,{'/a.js':{body:'import "./b.js";'},'/b.js':{body:'export {};'}}),p=project(t,origin),app=p.entry('App',[origin+'/a.js']);
  await lockProject([app]);const first=fs.readFileSync(p.lockFile,'utf8');
  fs.rmSync(p.lockFile);await lockProject([app]);
  assert.equal(fs.readFileSync(p.lockFile,'utf8'),first);assert.ok(first.endsWith('}\n'));
});

test('the CLI exits 1 and prints the codes on errors',async t=>{
  const origin=await cdn(t,{}),p=project(t,origin),app=p.entry('App',[origin+'/missing.js']);
  // Asynchronous, so this process keeps serving the local CDN meanwhile.
  const run=await new Promise(resolve=>{
    const child=spawn(process.execPath,[script,app]);let stderr='';
    child.stderr.on('data',chunk=>{stderr+=chunk;});child.on('close',status=>resolve({status,stderr}));
  });
  assert.equal(run.status,1);assert.match(run.stderr,/ELN-CDN-FETCH/);
  const usage=spawnSync(process.execPath,[script],{encoding:'utf8'});
  assert.equal(usage.status,1);assert.match(usage.stderr,/Usage/);
});

test('a CDN request that exceeds the timeout fails with ELN-CDN-FETCH naming the URL',async t=>{
  const origin='http://127.0.0.1:9',p=project(t,origin),url=origin+'/slow.js';
  const hang=(_url,init)=>new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason)));
  const result=await lockProject([p.entry('App',[url])],{fetch:hang,timeout:50});
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-FETCH']);
  assert.ok(result.errors[0].message.includes(url));
  assert.match(result.errors[0].message,/timed out after 50 ms/);
});

test('content types are compared by media type, not by substring',async t=>{
  const origin=await cdn(t,{
    '/ok.css':{type:'text/css; charset=utf-8',body:'p{}'},
    '/bad.css':{type:'text/css-x',body:'p{}'},
    '/bad.js':{type:'application/x-javascript-foo',body:'export default 1;'},
    '/ok.js':{type:'text/javascript;charset=utf-8',body:'export default 1;'}}),p=project(t,origin);
  for(const [url,expected] of [['/ok.css',[]],['/bad.css',['ELN-CDN-FETCH']],['/bad.js',['ELN-CDN-FETCH']],['/ok.js',[]]]){
    const result=await lockProject([p.entry('App',[origin+url])]);
    assert.deepEqual(result.errors.map(error=>error.code),expected,url);
  }
});

test('--update of a URL the project does not import is an error and writes nothing',async t=>{
  const origin=await cdn(t,{'/a.js':{body:'export default 1;'}}),p=project(t,origin),app=p.entry('App',[origin+'/a.js']);
  await lockProject([app]);const before=fs.readFileSync(p.lockFile,'utf8');
  const stray=origin+'/other.js';
  const result=await lockProject([app],{update:[stray]});
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-LOCK']);
  assert.ok(result.errors[0].message.includes(stray));
  assert.match(result.errors[0].message,/the project does not import it/);
  assert.equal(fs.readFileSync(p.lockFile,'utf8'),before);
});

// No package.json above the entry: the project root is the entry's directory.
// A package.json in an ancestor (one in the home directory, for one) would
// become the root and the lock would land there, so such a run is skipped
// before anything is written. ELNOR_TEST_FALLBACK_DIR picks another base.
test('lockProject falls back to the entry directory without a package.json above',async t=>{
  const base=fs.realpathSync.native(process.env.ELNOR_TEST_FALLBACK_DIR||os.tmpdir());
  for(let current=base;;current=path.dirname(current)){
    if(fs.existsSync(path.join(current,'package.json'))){skipForEnvironment(t,import.meta.url,'an ancestor of the temporary directory has a package.json');return;}
    if(path.dirname(current)===current)break;
  }
  const container=fs.mkdtempSync(path.join(base,'elnor-lock-fallback-'));
  t.after(()=>fs.rmSync(container,{recursive:true,force:true}));
  const fixture=path.join(container,'app'),entry=path.join(fixture,'App.eln');
  fs.mkdirSync(fixture);
  fs.writeFileSync(entry,'component App() {\n  ui {\n    p "ok"\n  }\n}\n');
  const result=await lockProject([entry]);
  assert.deepEqual(result.errors,[]);
  assert.equal(fs.existsSync(path.join(fixture,'elnor.lock.json')),true,'the lock is written beside the entry');
  assert.deepEqual(fs.readdirSync(container),['app'],'nothing is written above the entry directory');
});

// A URL that only a module that failed to load could import was never
// discovered, but the project may import it: --update of it cannot be
// checked, and the error says so instead of saying the project does not
// import it. A module refused by its origin is not loaded either.
test('--update of a URL that only a module that failed to load may import says it cannot be checked',async t=>{
  const routes={'/broken.js':{status:500},'/x.js':{body:'import "https://elsewhere.example.com/y.js";'}};
  const origin=await cdn(t,routes),p=project(t,origin);
  for(const [imports,failed] of [[[origin+'/broken.js'],origin+'/broken.js'],[[origin+'/x.js'],'https://elsewhere.example.com/y.js']]){
    const wanted=origin+'/maybe.js';
    const result=await lockProject([p.entry('App',imports)],{update:[wanted]});
    const lockErrors=result.errors.filter(error=>error.code==='ELN-CDN-LOCK');
    assert.equal(lockErrors.length,1,failed);
    assert.doesNotMatch(lockErrors[0].message,/does not import it/,failed);
    assert.ok(lockErrors[0].message.includes(wanted),failed);
    assert.ok(lockErrors[0].message.includes(failed),failed);
    assert.match(lockErrors[0].message,/cannot be checked/,failed);
    assert.equal(fs.existsSync(p.lockFile),false);
  }
});

// A URL that the project imports but that could not be locked has its own
// error: a failed fetch, a refused content type, an undeclared origin. It is
// not also one "the project does not import".
test('--update of an imported URL that fails reports only why it failed',async t=>{
  const routes={'/gone.js':{status:404},'/html.js':{type:'text/html',body:'<p>'},'/x.js':{body:'import "https://elsewhere.example.com/y.js";'}};
  const origin=await cdn(t,routes),p=project(t,origin);
  for(const [url,update,code] of [['/gone.js',origin+'/gone.js','ELN-CDN-FETCH'],['/html.js',origin+'/html.js','ELN-CDN-FETCH'],['/x.js','https://elsewhere.example.com/y.js','ELN-CDN-ORIGIN']]){
    const result=await lockProject([p.entry('App',[origin+url])],{update:[update]});
    assert.deepEqual(result.errors.map(error=>error.code),[code],url);
    assert.equal(fs.existsSync(p.lockFile),false);
  }
});

// The timeout covers the whole response: a server that sends its headers and
// then stalls the body fails as one that never answers.
test('a CDN body that stalls past the timeout fails with ELN-CDN-FETCH naming the URL',async t=>{
  const server=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':js});res.write('export default ');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const origin='http://127.0.0.1:'+server.address().port,p=project(t,origin),url=origin+'/slow.js';
  const result=await lockProject([p.entry('App',[url])],{timeout:300});
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-CDN-FETCH']);
  assert.ok(result.errors[0].message.includes(url));
  assert.match(result.errors[0].message,/timed out after 300 ms/);
  assert.equal(fs.existsSync(p.lockFile),false);
});

// The JavaScript MIME types of the WHATWG MIME Sniffing standard, compared
// without regard to case; any other media type is refused.
test('every WHATWG JavaScript MIME type is accepted for a script, in any case',async t=>{
  const types=['application/ecmascript','application/javascript','application/x-ecmascript','application/x-javascript',
    'text/ecmascript','text/javascript','text/javascript1.0','text/javascript1.1','text/javascript1.2','text/javascript1.3',
    'text/javascript1.4','text/javascript1.5','text/jscript','text/livescript','text/x-ecmascript','text/x-javascript'];
  const routes={};
  for(const [i,type] of [...types,'TEXT/JavaScript; Charset=UTF-8','Application/X-JavaScript'].entries())routes[`/m${i}.js`]={type,body:`export default ${i};`};
  routes['/json.js']={type:'application/json',body:'export default 1;'};
  const origin=await cdn(t,routes),p=project(t,origin);
  for(const url of Object.keys(routes)){
    const result=await lockProject([p.entry('App',[origin+url])]);
    assert.deepEqual(result.errors.map(error=>error.code),url==='/json.js'?['ELN-CDN-FETCH']:[],`${url} ${routes[url].type}`);
  }
});

// import.defer() loads its module as import() does: a literal specifier is
// pinned, a computed one warns.
test('a CDN module\'s deferred imports are pinned, or warned about when computed',async t=>{
  const origin=await cdn(t,{'/x.js':{body:'export const later = () => import.defer("./y.js");\nexport const load = name => import.defer(name);'},'/y.js':{body:'export default 1;'}}),p=project(t,origin);
  const result=await lockProject([p.entry('App',[origin+'/x.js'])]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.warnings.map(warning=>warning.code),['ELN-CDN-DYNAMIC']);
  assert.deepEqual(p.lock().modules[origin+'/x.js'].imports,[origin+'/y.js']);
  assert.ok(p.lock().modules[origin+'/y.js']);
});
