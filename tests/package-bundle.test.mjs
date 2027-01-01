import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundlePackages} from '../src/package-bundle.mjs';

// Fixture packages are written per test; bundled output is the only code that runs.
function project(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-package-bundle-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  const pkg=(name,manifest,files,base='')=>{
    write(path.join(base,'node_modules',name,'package.json'),JSON.stringify({name,version:'1.0.0',...manifest}));
    for(const [file,text] of Object.entries(files))write(path.join(base,'node_modules',name,file),text);
  };
  write('package.json','{"private":true,"type":"module"}');
  const importer=write('App.eln','component App() { ui { p "ok" } }');
  let next=0;
  const imp=(specifier,resolveDir=root)=>({id:'i'+(next++),specifier,resolveDir,importer,line:3,start:10,length:specifier.length});
  const outdir=path.join(root,'out');
  const bundle=(imports,mode='production',order)=>bundlePackages(imports,{outdir,mode,order});
  const load=(result,record)=>import(pathToFileURL(path.join(outdir,result.entries.get(record.id))).href);
  return {root,write,pkg,imp,bundle,load,outdir};
}

test('a package worker timeout reports the import and a subsequent bundle can run', t => {
  const p = project(t);
  p.pkg('fast', {main: 'index.js'}, {'index.js': 'exports.value = 1;'});
  const record = p.imp('fast');
  const failed = bundlePackages([record], {outdir: p.outdir, timeoutMs: 1});
  assert.equal(failed.errors.length, 1);
  const [error] = failed.errors;
  assert.equal(error.code, 'ELN-PACKAGE-BUNDLE');
  assert.match(error.message, /timed out after 1 ms/);
  assert.equal(error.file, record.importer);
  assert.equal(error.line, record.line);
  assert.equal(error.start, record.start);
  assert.equal(error.length, record.length);
  assert.deepEqual(p.bundle([record]).errors, []);
});

test('an ESM package and its subpath share one instance',async t=>{
  const p=project(t);
  p.pkg('fake-esm',{type:'module',exports:{'.':'./index.js','./extra':'./extra.js'}},{
    'index.js':'export const counter={n:0};export const bump=()=>++counter.n;',
    'extra.js':'import {counter} from "./index.js";export const read=()=>counter.n;'});
  const main=p.imp('fake-esm'),extra=p.imp('fake-esm/extra'),result=p.bundle([main,extra]);
  assert.deepEqual(result.errors,[]);
  for(const file of result.files)assert.match(file,/^\.elnor-packages\/[A-Za-z0-9_.-]+\.mjs$/);
  (await p.load(result,main)).bump();
  assert.equal((await p.load(result,extra)).read(),1);
});

test('CommonJS named exports work as in Node',async t=>{
  const p=project(t);p.pkg('fake-cjs',{main:'index.js'},{'index.js':'exports.add=(a,b)=>a+b;exports.version="1.0.0";'});
  const record=p.imp('fake-cjs'),result=p.bundle([record]),module=await p.load(result,record);
  assert.deepEqual(result.errors,[]);assert.equal(module.add(2,3),5);assert.equal(module.version,'1.0.0');
  assert.equal(module.default.add(1,1),2);
});

test('CommonJS reexports preserve Unicode and quoted export names', async t => {
  const p = project(t);
  p.pkg('named', {main: 'index.js'}, {
    'index.js': 'module.exports = require("./impl.js");',
    'impl.js': 'exports["café"] = 1; exports["x-y"] = 2; exports["a\\"b"] = 3; exports.default = 4;'
  });
  const record = p.imp('named');
  const result = p.bundle([record]);
  assert.deepEqual(result.errors, []);
  const ns = await p.load(result, record);
  assert.equal(ns.café, 1);
  assert.equal(ns['x-y'], 2);
  assert.equal(ns['a"b'], 3);
  assert.equal(ns.default.default, 4);
});

test('CommonJS reexports are followed',async t=>{
  const p=project(t);p.pkg('cjs-re',{main:'index.js'},{'index.js':'module.exports=require("./impl.js");','impl.js':'exports.x=7;'});
  const record=p.imp('cjs-re'),result=p.bundle([record]);
  assert.equal((await p.load(result,record)).x,7);
});

test('__esModule CommonJS keeps module.exports as default',async t=>{
  const p=project(t);p.pkg('esm-flag',{main:'index.js'},{'index.js':'Object.defineProperty(exports,"__esModule",{value:true});exports.default=()=>"inner";exports.named=42;'});
  const record=p.imp('esm-flag'),module=await p.load(p.bundle([record]),record);
  assert.equal(module.default.default(),'inner');assert.equal(module.named,42);
});

test('the browser condition is chosen over the default',async t=>{
  const p=project(t);p.pkg('split',{type:'module',exports:{'.':{browser:'./b.js',default:'./n.js'}}},{'b.js':'export const where="browser";','n.js':'export const where="node";'});
  const record=p.imp('split');assert.equal((await p.load(p.bundle([record]),record)).where,'browser');
});

test('two installed versions resolve to two modules and one file is shared',async t=>{
  const p=project(t);
  p.pkg('dep',{type:'module',exports:'./index.js'},{'index.js':'export const v=1;export const state={n:0};'});
  p.pkg('dep',{type:'module',exports:'./index.js'},{'index.js':'export const v=2;'},'sub');
  p.write('other/placeholder.txt','');
  const one=p.imp('dep'),two=p.imp('dep',path.join(p.root,'sub')),same=p.imp('dep',path.join(p.root,'other'));
  const result=p.bundle([one,two,same]);
  assert.equal((await p.load(result,one)).v,1);assert.equal((await p.load(result,two)).v,2);
  assert.equal(result.entries.get(one.id),result.entries.get(same.id));
});

test('a Node built-in deep in a package names the package and the import',t=>{
  const p=project(t);
  p.pkg('pkg-a',{type:'module',exports:'./index.js'},{'index.js':'export {read} from "pkg-b";'});
  p.pkg('pkg-b',{type:'module',exports:'./index.js'},{'index.js':'import fs from "fs";export const read=()=>fs.readFileSync;'});
  const record=p.imp('pkg-a'),result=p.bundle([record]);
  assert.equal(result.errors.length,1);const [error]=result.errors;
  assert.equal(error.code,'ELN-PACKAGE-NODE');assert.match(error.message,/pkg-b/);assert.match(error.message,/"fs"/);
  assert.equal(error.file,record.importer);assert.deepEqual([error.line,error.start,error.length],[3,10,5]);
});

// Plain stylesheets inside packages are bundled since piece 2b (package-assets.test.mjs).
test('a package importing a preprocessor stylesheet fails with ELN-PACKAGE-ASSET',t=>{
  const p=project(t);p.pkg('pkg-css',{type:'module',exports:'./index.js'},{'index.js':'import "./style.scss";export const x=1;','style.scss':'p{}'});
  const result=p.bundle([p.imp('pkg-css')]);
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-PACKAGE-ASSET']);
  assert.match(result.errors[0].message,/pkg-css/);assert.match(result.errors[0].message,/style\.scss/);
});

test('an unresolvable package import fails with ELN-PACKAGE-RESOLVE',t=>{
  const p=project(t),result=p.bundle([p.imp('absent-pkg')]);
  assert.deepEqual(result.errors.map(error=>error.code),['ELN-PACKAGE-RESOLVE']);assert.match(result.errors[0].message,/absent-pkg/);
});

test('a dual package reached by import and require warns ELN-PACKAGE-DUAL',t=>{
  const p=project(t);
  p.pkg('pkg-dual',{exports:{'.':{import:'./m.mjs',require:'./c.cjs'}}},{'m.mjs':'export const n=1;','c.cjs':'exports.n=1;'});
  p.pkg('needs-dual',{main:'index.js'},{'index.js':'exports.read=()=>require("pkg-dual").n;'});
  const result=p.bundle([p.imp('pkg-dual'),p.imp('needs-dual')]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.warnings.map(warning=>warning.code),['ELN-PACKAGE-DUAL']);assert.match(result.warnings[0].message,/pkg-dual/);
});

test('a pnpm-style linked layout bundles',async t=>{
  const p=project(t);
  p.write('node_modules/.pnpm/linked@1.0.0/node_modules/linked/package.json','{"name":"linked","version":"1.0.0","type":"module","exports":"./index.js"}');
  p.write('node_modules/.pnpm/linked@1.0.0/node_modules/linked/index.js','export const linked=true;');
  fs.symlinkSync(path.join(p.root,'node_modules/.pnpm/linked@1.0.0/node_modules/linked'),path.join(p.root,'node_modules/linked'),'junction');
  const record=p.imp('linked'),result=p.bundle([record]);
  assert.deepEqual(result.errors,[]);assert.equal((await p.load(result,record)).linked,true);
});

test('process.env.NODE_ENV follows the mode',async t=>{
  const p=project(t);p.pkg('pkg-env',{type:'module',exports:'./index.js'},{'index.js':'export const env=process.env.NODE_ENV;'});
  const record=p.imp('pkg-env');
  assert.equal((await p.load(p.bundle([record],'development'),record)).env,'development');
});

test('bundling never evaluates package sources and reports what it read',t=>{
  const p=project(t);p.pkg('pkg-side',{type:'module',exports:'./index.js'},{'index.js':'globalThis.__elnorEvaluated=true;export const x=1;'});
  const result=p.bundle([p.imp('pkg-side')]);
  assert.equal(globalThis.__elnorEvaluated,undefined);
  assert.ok(result.inputs.some(file=>path.resolve(file)===path.join(p.root,'node_modules','pkg-side','index.js')));
});

test('a browser field that disables a Node module bundles an empty replacement',async t=>{
  const p=project(t);
  p.pkg('pkg-disabled',{main:'index.js',browser:{fs:false}},{'index.js':'const fs=require("fs");exports.hasFs=()=>Object.keys(fs).length>0;'});
  const record=p.imp('pkg-disabled'),result=p.bundle([record]);
  assert.deepEqual(result.errors,[]);assert.equal((await p.load(result,record)).hasFs(),false);
});

test('an ESM file chosen by the module field keeps the CommonJS shape the checker types',async t=>{
  const p=project(t);
  p.pkg('dual-main',{main:'cjs.js',module:'esm.js',types:'index.d.ts'},{
    'cjs.js':'Object.defineProperty(exports,"__esModule",{value:true});exports.default=()=>"cjs";exports.named=1;',
    'esm.js':'export default function f(){return "esm";}\nexport const named=1;',
    'index.d.ts':'export default function f(): string;\nexport declare const named: number;'});
  const record=p.imp('dual-main'),module=await p.load(p.bundle([record]),record);
  assert.equal(typeof module.default.default,'function','default is the module object, as TypeScript types a CommonJS package');
  assert.equal(module.named,1);
});

test('a require of a missing or Node module inside try/catch is tolerated',async t=>{
  const p=project(t);
  p.pkg('pkg-optional',{main:'index.js'},{'index.js':'let c=null,o=null;try{c=require("crypto")}catch{}try{o=require("optional-missing")}catch{}exports.found=()=>[c,o].filter(Boolean).length;'});
  const record=p.imp('pkg-optional'),result=p.bundle([record]);
  // Browsers and Node have no require in ESM, so both requires fail and are
  // caught. Bun provides require in ESM, where crypto then resolves.
  assert.deepEqual(result.errors,[]);assert.equal((await p.load(result,record)).found(),process.versions.bun?1:0);
});

test('bundling does not run package code, which would leave a marker file',t=>{
  const p=project(t),marker=path.join(p.root,'evaluated.txt');
  p.pkg('pkg-marker',{type:'module',exports:'./index.js'},{'index.js':`globalThis.process?.getBuiltinModule?.("fs")?.writeFileSync(${JSON.stringify(marker)},"ran");export const x=1;`});
  const result=p.bundle([p.imp('pkg-marker')]);
  assert.deepEqual(result.errors,[]);assert.equal(fs.existsSync(marker),false);
});

// Stylesheets imported from application code, as the build plans them.
const sheet=(p,name)=>({...p.imp('./'+name+'.css'),binding:'none',kind:'asset-candidate',local:true});
const markers=(p,file)=>[...fs.readFileSync(path.join(p.outdir,file),'utf8').matchAll(/--marker: ([a-z]+)/g)].map(match=>match[1]);
const css=name=>`.${name} { --marker: ${name}; }\n`;

test('a stylesheet imported from code and by @import keeps its last position within a segment',t=>{
  const p=project(t);
  p.write('a.css',css('a'));p.write('c.css',css('c'));p.write('b.css','@import "./a.css";\n'+css('b'));
  const [a,c,b]=['a','c','b'].map(name=>sheet(p,name));
  const result=p.bundle([a,c,b],'production',[a,c,b].map(record=>({id:record.id})));
  assert.deepEqual(result.errors,[]);
  assert.equal(result.stylesheets.length,1);
  // The segment holds a's rules once, at its later import, inside b.
  assert.deepEqual(markers(p,result.stylesheets[0].file),['c','a','b']);
});

test('a nested @import reached from two segments is bundled into both',t=>{
  const p=project(t),theme='https://cdn.example.com/theme.css';
  p.write('shared.css',css('shared'));
  p.write('x.css','@import "./shared.css";\n'+css('x'));p.write('y.css','@import "./shared.css";\n'+css('y'));
  const [x,y]=['x','y'].map(name=>sheet(p,name));
  const result=p.bundle([x,y],'production',[{id:x.id},{url:theme},{id:y.id}]);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.stylesheets.map(item=>item.url??markers(p,item.file)),[['shared','x'],theme,['shared','y']]);
});

test('two segments that copy one url() file under a name the preview cannot serve share its renamed copy',t=>{
  const p=project(t),theme='https://cdn.example.com/theme.css';
  p.write('my logo.svg','<svg xmlns="http://www.w3.org/2000/svg"/>');
  p.write('x.css','.x { background: url("./my logo.svg"); }\n');p.write('y.css','.y { background: url("./my logo.svg"); }\n');
  const [x,y]=['x','y'].map(name=>sheet(p,name));
  const result=p.bundle([x,y],'production',[{id:x.id},{url:theme},{id:y.id}]);
  assert.deepEqual(result.errors,[]);
  // One copy under a safe name: the second segment reuses the first one's.
  const logos=fs.readdirSync(path.join(p.outdir,'.elnor-assets')).filter(name=>name.endsWith('.svg'));
  assert.equal(logos.length,1,logos.join(', '));
  assert.match(logos[0],/^my_logo-[A-Za-z0-9]+\.svg$/);
  const segments=result.stylesheets.filter(item=>item.file);
  assert.equal(segments.length,2);
  for(const segment of segments)assert.match(fs.readFileSync(path.join(p.outdir,segment.file),'utf8'),new RegExp('url\\("?\\./'+logos[0].replace('.','\\.')+'"?\\)'));
  assert.deepEqual(result.files.filter(file=>file.endsWith('.svg')),['.elnor-assets/'+logos[0]]);
});

test('a stylesheet the evaluation order does not place is an internal error',t=>{
  const p=project(t);
  p.write('a.css',css('a'));p.write('b.css',css('b'));
  const [a,b]=['a','b'].map(name=>sheet(p,name));
  const result=p.bundle([a,b],'production',[{id:a.id}]);
  assert.deepEqual(result.errors.map(error=>[error.code,error.line]),[['ELN-STYLESHEET-ORDER',3]]);
  assert.match(result.errors[0].message,/b\.css/);
});
