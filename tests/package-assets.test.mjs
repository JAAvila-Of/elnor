import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {createProjectPreview} from '../src/project-preview.mjs';

// Stylesheets, fonts and images from the application and from fixture packages.
function project(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-assets-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,'app',name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  const pkg=(name,manifest,files)=>{
    write(path.join('node_modules',name,'package.json'),JSON.stringify({name,version:'1.0.0',...manifest}));
    for(const [file,text] of Object.entries(files))write(path.join('node_modules',name,file),text);
  };
  write('package.json','{"private":true,"type":"module"}');
  const component=(name,header,body='p "ok"')=>write(name+'.eln',header+`component ${name}() {\n  ui {\n    ${body}\n  }\n}\n`);
  const outputDir=path.join(root,'out'),checkOutputDir=path.join(root,'check');
  const build=entry=>buildSurfaceProject(entry,{outputDir,checkOutputDir});
  const manifest=()=>JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
  const file=name=>path.join(outputDir,...name.split('/'));
  // These projects import no CDN stylesheet: the build has one stylesheet.
  const stylesheetFile=()=>{const list=manifest().stylesheets;assert.equal(list.length,1,JSON.stringify(list));return list[0].file;};
  const stylesheet=()=>fs.readFileSync(file(stylesheetFile()),'utf8');
  return {root,write,pkg,component,build,manifest,file,stylesheetFile,stylesheet,outputDir,checkOutputDir};
}
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

test('stylesheets follow ES evaluation order and appear once',t=>{
  const p=project(t);
  p.write('a.css','.a { --marker: a; }\n');p.write('b.css','.b { --marker: b; }\n');
  p.write('B.ts','import "./b.css";\nimport "./a.css";\nexport const b = 1;\n');
  const entry=p.component('App','import "./a.css";\nimport {b} from "./B.ts";\n','p b');
  p.build(entry);
  const css=p.stylesheet();
  assert.ok(css.indexOf('marker: a')<css.indexOf('marker: b'),css);
  assert.equal(css.split('marker: a').length,2,css);
  assert.match(p.stylesheetFile(),/^builds\/[^/]+\/\.elnor-assets\/[A-Za-z0-9_.-]+\.css$/);
});

test('a package that imports its CSS and an SVG builds',async t=>{
  const p=project(t);
  p.pkg('widget',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},{
    'index.js':'import "./widget.css";\nimport icon from "./icon.svg";\nexport const iconUrl = icon;\n',
    'index.d.ts':'export declare const iconUrl: string;','widget.css':'.widget { --marker: widget; }','icon.svg':svg});
  const entry=p.component('App','import {iconUrl} from "widget";\n','p iconUrl');
  p.build(entry);
  const files=p.manifest().files.map(record=>record.file);
  assert.ok(files.some(name=>/\/\.elnor-assets\/icon-[A-Za-z0-9]+\.svg$/.test(name)),files.join('\n'));
  assert.match(p.stylesheet(),/marker: widget/);
  const entryFile=files.find(name=>/\/\.elnor-packages\/e\d+-widget-/.test(name));
  const {iconUrl}=await import(pathToFileURL(p.file(entryFile)).href);
  assert.match(iconUrl,/\.svg$/);assert.equal(fs.readFileSync(fileURLToPath(iconUrl),'utf8'),svg);
});

test('url() fonts are copied with hashes and listed with checksums',t=>{
  const p=project(t);
  p.pkg('font-pkg',{main:'index.css'},{'index.css':'@font-face { font-family: F; src: url(./f.woff2) format("woff2"); }','f.woff2':'font-bytes'});
  const entry=p.component('App','import "font-pkg";\n');
  p.build(entry);
  const record=p.manifest().files.find(item=>/\/\.elnor-assets\/f-[A-Za-z0-9]+\.woff2$/.test(item.file));
  assert.ok(record,JSON.stringify(p.manifest().files));
  assert.match(record.sha256,/^[a-f0-9]{64}$/);
  assert.ok(p.stylesheet().includes('url("./'+path.posix.basename(record.file)+'")'),p.stylesheet());
});

test('@import of a package honors the style condition',t=>{
  const p=project(t);
  p.pkg('styled-pkg',{exports:{'.':{style:'./s.css',default:'./index.js'}}},{'s.css':'.styled { --marker: styled; }','index.js':'export {};'});
  p.write('app.css','@import "styled-pkg";\n.app { --marker: app; }\n');
  const entry=p.component('App','import "./app.css";\n');
  p.build(entry);
  assert.match(p.stylesheet(),/marker: styled[\s\S]*marker: app/);
});

test('a relocated build resolves asset URLs from JS and CSS',async t=>{
  const p=project(t);
  p.write('logo.svg',svg);p.write('f.woff2','font-bytes');
  p.write('app.css','@font-face { font-family: F; src: url(./f.woff2); }\n');
  p.write('logo.ts','import logo from "./logo.svg";\nexport const logoUrl = logo;\n');
  const entry=p.component('App','import "./app.css";\nimport {logoUrl} from "./logo.ts";\n','p logoUrl');
  const built=p.build(entry),generation=p.file('builds/'+built.buildId);
  const moved=path.join(p.root,'elsewhere','app');fs.mkdirSync(path.dirname(moved),{recursive:true});
  fs.cpSync(generation,moved,{recursive:true});
  const urlModule=p.manifest().files.map(item=>item.file).find(name=>/\/\.elnor-assets\/logo-[A-Za-z0-9]+\.svg\.mjs$/.test(name));
  const {default:url}=await import(pathToFileURL(path.join(moved,urlModule.split('/').slice(2).join('/'))).href);
  assert.ok(fileURLToPath(url).startsWith(moved),url);assert.equal(fs.readFileSync(fileURLToPath(url),'utf8'),svg);
  const css=p.stylesheetFile().split('/').slice(2).join('/'),font=/url\("?([^)"]+)"?\)/.exec(fs.readFileSync(path.join(moved,css),'utf8'))[1];
  assert.ok(fs.existsSync(path.join(moved,path.dirname(css),font)),font);
});

// An extension counts in any case, from code and from a stylesheet: the
// files are typed, checked and bundled as their lower-case kinds are, and
// written with a lower-case extension, which the preview serves.
test('a stylesheet, an asset and a font whose extensions are in upper case check and build',t=>{
  const p=project(t);
  p.write('Logo.SVG',svg);p.write('Font.WOFF2','font-bytes');
  p.write('App.CSS','@font-face { font-family: F; src: url(./Font.WOFF2); }\n.app { --marker: app; }\n');
  p.write('logo.ts','import logo from "./Logo.SVG";\nexport const logoUrl: string = logo;\n');
  const entry=p.component('App','import "./App.CSS";\nimport logo from "./Logo.SVG";\nimport {logoUrl} from "./logo.ts";\n','p (logo + logoUrl)');
  assert.deepEqual(checkSurfaceProject(entry,{outputDir:p.checkOutputDir,bundle:true}).diagnostics,[]);
  p.build(entry);
  const files=p.manifest().files.map(record=>record.file);
  assert.ok(files.some(name=>/\/\.elnor-assets\/Logo-[A-Za-z0-9]+\.svg$/.test(name)),files.join('\n'));
  assert.ok(files.some(name=>/\/\.elnor-assets\/Font-[A-Za-z0-9]+\.woff2$/.test(name)),files.join('\n'));
  assert.deepEqual(files.filter(name=>/\.[A-Za-z0-9]*[A-Z][A-Za-z0-9]*$/.test(name)),[]);
  assert.match(p.stylesheet(),/marker: app/);
  const font=/url\("?([^)"]+)"?\)/.exec(p.stylesheet())[1];
  assert.ok(fs.existsSync(path.join(path.dirname(p.file(p.stylesheetFile())),font)),font);
});

test('data: URLs in a stylesheet need data: declared',t=>{
  const p=project(t);
  p.write('app.css','.check { background-image: url("data:image/svg+xml,%3csvg/%3e"); }\n');
  const entry=p.component('App','import "./app.css";\n');
  assert.throws(()=>p.build(entry),error=>error.diagnostics?.some(d=>d.code==='ELN-ASSET-DATA'&&/origins\.image/.test(d.message)&&/app\.css/.test(d.message)));
  const checked=checkSurfaceProject(entry,{outputDir:p.checkOutputDir,bundle:true});
  assert.deepEqual(checked.diagnostics.map(d=>d.code),['ELN-ASSET-DATA']);
  p.write('elnor.json',JSON.stringify({version:1,origins:{image:['data:']}}));
  p.build(entry);
});

test('stylesheet imports leave no CSS specifier in emitted JS',t=>{
  const p=project(t);
  p.write('a.css','.a{}');p.write('m.ts','import "./a.css";\nexport const m = 1;\n');
  const entry=p.component('App','import "./a.css";\nimport {m} from "./m.ts";\n','p m');
  p.build(entry);
  for(const record of p.manifest().files.filter(item=>item.file.endsWith('.mjs')))
    assert.doesNotMatch(fs.readFileSync(p.file(record.file),'utf8'),/\.css["']|elnor-package:/,record.file);
});

test('preprocessor files inside packages keep ELN-PACKAGE-ASSET',t=>{
  const p=project(t);
  p.pkg('sassy',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},{'index.js':'import "./theme.scss";\nexport const x = 1;','index.d.ts':'export declare const x: number;','theme.scss':'$a: 1;'});
  const entry=p.component('App','import {x} from "sassy";\n','p x');
  assert.throws(()=>p.build(entry),error=>error.diagnostics?.some(d=>d.code==='ELN-PACKAGE-ASSET'));
});

test('a binding import of a package that resolves to CSS is refused',t=>{
  const p=project(t);
  p.pkg('css-only-pkg',{main:'index.css'},{'index.css':'body{}'});
  p.write('m.ts','import styles from "css-only-pkg";\nexport const s = styles;\n');
  p.write('types.d.ts','declare module "css-only-pkg" { const x: string; export default x; }\n');
  p.write('elnor.json',JSON.stringify({version:1,types:['./types.d.ts']}));
  const entry=p.component('App','import {s} from "./m.ts";\n','p s');
  assert.throws(()=>p.build(entry),error=>error.diagnostics?.some(d=>d.code==='ELN-ASSET-IMPORT'&&d.line===1&&/m\.ts$/.test(d.file)));
});

test('a named import of a package SVG is refused',t=>{
  const p=project(t);
  p.pkg('icons-pkg',{},{'x.svg':svg});
  // Used in the UI, so emission keeps the import.
  const entry=p.component('App','import {a} from "icons-pkg/x.svg";\n','p a');
  const checked=checkSurfaceProject(entry,{outputDir:p.checkOutputDir,bundle:true});
  assert.ok(checked.diagnostics.some(d=>d.code==='ELN-ASSET-IMPORT'),JSON.stringify(checked.diagnostics));
});

test('the preview serves v3 assets with their content types',async t=>{
  const p=project(t);
  p.write('logo.svg',svg);p.write('app.css','.a{}');
  const entry=p.component('App','import "./app.css";\nimport logo from "./logo.svg";\n','p logo');
  p.build(entry);
  assert.equal(p.manifest().kind,'elnor-project-build-v5');
  const server=createProjectPreview({outputDir:p.outputDir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const page=await (await fetch(base+'/')).text();
  assert.ok(page.includes('href="/'+p.stylesheetFile()+'"'),page);
  const types=new Map();
  for(const record of p.manifest().files){const response=await fetch(base+'/'+record.file);types.set(path.extname(record.file),response.headers.get('content-type'));}
  assert.equal(types.get('.css'),'text/css; charset=utf-8');assert.equal(types.get('.svg'),'image/svg+xml');
  assert.equal(types.get('.mjs'),'text/javascript; charset=utf-8');
});

test('a remote @import inside a stylesheet is refused',t=>{
  const p=project(t);
  p.write('elnor.json',JSON.stringify({version:1,origins:{style:['https://fonts.googleapis.com']}}));
  p.write('app.css','@import "https://fonts.googleapis.com/css2?family=Inter";\nbody { margin: 0; }\n');
  const entry=p.component('App','import "./app.css";\n');
  assert.throws(()=>p.build(entry),error=>error.diagnostics?.some(d=>d.code==='ELN-ASSET-REMOTE'&&/fonts\.googleapis\.com/.test(d.message)&&/unpinned/.test(d.message)));
});

test('remote url() in a stylesheet needs its origin declared for its kind',t=>{
  const p=project(t);
  p.write('app.css','.hero { background: url(https://img.example.com/hero.png); }\n@font-face { font-family: F; src: url(//fonts.example.com/f.woff2); }\n');
  const entry=p.component('App','import "./app.css";\n');
  assert.throws(()=>p.build(entry),error=>{
    const codes=(error.diagnostics??[]).filter(d=>d.code==='ELN-ASSET-REMOTE').map(d=>d.message);
    return codes.length===2&&codes.some(m=>/origins\.image/.test(m))&&codes.some(m=>/origins\.font/.test(m));
  });
  p.write('elnor.json',JSON.stringify({version:1,origins:{image:['https://img.example.com'],font:['https://fonts.example.com']}}));
  p.build(entry);
});

test('assets with unusual names referenced from CSS are served',async t=>{
  const p=project(t);
  p.write('logo@2x.png','png-bytes');p.write('ícono +1.svg',svg);
  p.write('app.css','.a { background: url("./logo@2x.png"); }\n.b { background: url("./ícono +1.svg"); }\n');
  const entry=p.component('App','import "./app.css";\n');
  p.build(entry);
  const names=p.manifest().files.map(record=>path.posix.basename(record.file));
  assert.ok(names.every(name=>/^[A-Za-z0-9_.-]+$/.test(name)),names.join(', '));
  const css=p.stylesheet();
  for(const reference of css.match(/url\("?\.\/[^)"]+"?\)/g))assert.ok(fs.existsSync(path.join(path.dirname(p.file(p.stylesheetFile())),/\.\/([^)"]+)/.exec(reference)[1])),reference);
  const server=createProjectPreview({outputDir:p.outputDir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  assert.equal((await fetch('http://127.0.0.1:'+server.address().port+'/')).status,200);
});
