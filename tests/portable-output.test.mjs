import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {projectPath,projectHash,sourceHash} from '../src/source-identity.mjs';

// A project whose directories carry unique markers. Nothing in the output may
// name them: the build must not publish where the author keeps the project.
const tag=prefix=>prefix+randomBytes(4).toString('hex');
function fixture(t,markers={outer:tag('elnor-leak-outer-'),root:tag('elnor-leak-root-'),sibling:tag('elnor-leak-sibling-')}){
  const top=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-portable-'));
  t.after(()=>fs.rmSync(top,{recursive:true,force:true}));
  const outer=path.join(top,markers.outer),root=path.join(outer,markers.root),sibling=path.join(outer,markers.sibling);
  const write=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write(path.join(root,'package.json'),'{"private":true,"type":"module"}');
  write(path.join(root,'Local.ts'),'export const greeting: string = "Hello";\n');
  // A package hoisted above the project, as in a monorepo, with a stylesheet.
  const pkg=path.join(outer,'node_modules','elnor-leak-pkg');
  write(path.join(pkg,'package.json'),JSON.stringify({name:'elnor-leak-pkg',version:'1.0.0',type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'},'./style.css':'./style.css'}}));
  write(path.join(pkg,'index.js'),'export const shout = text => text.toUpperCase();\n');
  write(path.join(pkg,'index.d.ts'),'export declare const shout: (text: string) => string;\n');
  write(path.join(pkg,'style.css'),'.leak-pkg { color: rgb(1, 2, 3); }\n');
  write(path.join(root,'app.css'),'.leak-app { color: rgb(3, 2, 1); }\n');
  // A hoisted CommonJS package: esbuild keys its module wrapper by path.
  const cjs=path.join(outer,'node_modules','elnor-leak-cjs');
  write(path.join(cjs,'package.json'),JSON.stringify({name:'elnor-leak-cjs',version:'1.0.0',main:'./index.js',types:'./index.d.ts'}));
  write(path.join(cjs,'index.js'),'exports.whisper = function (text) { return text.toLowerCase(); };\n');
  write(path.join(cjs,'index.d.ts'),'export declare const whisper: (text: string) => string;\n');
  // An unpinned vendor script: its warning names elnor.json.
  write(path.join(root,'elnor.json'),JSON.stringify({version:1,origins:{script:['https://js.example.com']},
    unpinned:[{url:'https://js.example.com/v3/',type:'script',reason:'The vendor publishes no versioned files'}]}));
  write(path.join(sibling,'Shared.eln'),'component Shared(label: string) {\n  ui {\n    p label\n  }\n}\n');
  const entry=write(path.join(root,'App.eln'),`import {greeting} from "./Local.ts";
import {shout} from "elnor-leak-pkg";
import {whisper} from "elnor-leak-cjs";
import "elnor-leak-pkg/style.css";
import "./app.css";
import Shared from "../${markers.sibling}/Shared.eln";

component App() {
  state count: number = 0;

  action add() {
    count = count + 1;
  }

  ui {
    main {
      p greeting
      p shout("loud")
      p whisper("QUIET")
      Shared label=("shared")
      button "Add" => add()
      p count
    }
  }
}
`);
  return {top,outer,root,sibling,markers,write,entry,outputDir:path.join(outer,'out'),checkOutputDir:path.join(top,'check')};
}
function filesUnder(directory){
  const found=[];
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    const file=path.join(directory,entry.name);
    if(entry.isDirectory())found.push(...filesUnder(file));else found.push(file);
  }
  return found;
}
// Every spelling a path can take in a text file.
function spellings(value){
  const forward=value.replaceAll('\\','/');
  return [...new Set([value,forward,value.replaceAll('\\','\\\\'),forward.toLowerCase(),value.toLowerCase()])];
}
function assertPortable(f,{skip=[],markers=true}={}){
  const forbidden=[...(markers?Object.values(f.markers):[]),...spellings(fs.realpathSync.native(os.tmpdir())),...spellings(os.homedir()),
    sourceHash(f.entry),sourceHash(path.join(f.root,'Local.ts'))];
  for(const file of filesUnder(f.outputDir)){
    if(skip.includes(path.basename(file)))continue;
    const text=fs.readFileSync(file,'utf8').toLowerCase();
    for(const value of forbidden)
      assert.ok(!text.includes(value.toLowerCase()),path.relative(f.outputDir,file)+' names '+value);
    // A relative way out of the project names its surroundings too.
    assert.ok(!text.includes('../node_modules'),path.relative(f.outputDir,file)+' names a path outside the project');
  }
}

test('no build output names a path outside the project',t=>{
  const f=fixture(t);
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  assertPortable(f);
  const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
  for(const source of [manifest.entrySource,...manifest.components.map(component=>component.source)])
    assert.ok(!path.isAbsolute(source)&&!source.split('/').includes('..')&&!source.includes('\\'),source);
  assert.equal(manifest.entrySource,'App.eln');
});

test('two locations produce the same file names',t=>{
  const markers={outer:tag('elnor-leak-outer-'),root:tag('elnor-leak-root-'),sibling:tag('elnor-leak-sibling-')};
  const names=()=>{
    const f=fixture(t,markers);
    buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
    return filesUnder(f.outputDir).map(file=>path.relative(f.outputDir,file).replaceAll('\\','/').replace(/^builds\/[^/]+\//,'builds/ID/')).sort();
  };
  // Same layout under two different temporary parents.
  assert.deepEqual(names(),names());
});

test('projectPath names files inside, under node_modules and elsewhere',t=>{
  const f=fixture(t);
  assert.equal(projectPath(path.join(f.root,'a','B.eln'),f.root),'a/B.eln');
  assert.equal(projectPath(path.join(f.outer,'node_modules','left-pad','index.js'),f.root),'left-pad/index.js');
  assert.equal(projectPath(path.join(f.outer,'node_modules','@scope','pkg','x.js'),f.root),'@scope/pkg/x.js');
  assert.match(projectPath(path.join(f.sibling,'Shared.eln'),f.root),/^external\/[0-9a-f]{16}\/Shared\.eln$/);
  assert.equal(projectHash(path.join(f.root,'a','B.eln'),f.root),projectHash(path.join(f.root,'a','B.eln'),f.root));
  assert.match(projectHash(path.join(f.root,'App.eln'),f.root),/^[0-9a-f]{64}$/);
});

test('a project without package.json uses the entry directory as its root',t=>{
  const f=fixture(t);
  fs.rmSync(path.join(f.root,'package.json'));
  // A local TypeScript module needs an ESM package context, so this project has none.
  // A package.json above the temporary directory (one in the home directory)
  // makes that directory the project root, and names under it are relative
  // to it by design; absolute paths must still never appear.
  let above=false;
  for(let current=f.top;!above&&path.dirname(current)!==current;current=path.dirname(current))above=fs.existsSync(path.join(path.dirname(current),'package.json'));
  fs.writeFileSync(f.entry,fs.readFileSync(f.entry,'utf8').replace('import {greeting} from "./Local.ts";\n','').replace('      p greeting\n',''));
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  assertPortable(f,{markers:!above});
});

test('on Windows a root spelled in another case still contains its files',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t);
  assert.equal(projectPath(path.join(f.root,'App.eln'),f.root.toUpperCase()),'App.eln');
});

// Neutral names are for reading; the hash behind a file name must still tell
// every file apart, or one module would silently replace another.
test('files inside and outside the root never share a hashed name',t=>{
  const f=fixture(t);
  const inside=path.join(f.root,'left-pad','index.js');
  const hoisted=path.join(f.outer,'node_modules','left-pad','index.js');
  const nested=path.join(f.outer,'vendor','node_modules','left-pad','index.js');
  assert.equal(projectPath(inside,f.root),projectPath(hoisted,f.root));
  assert.notEqual(projectHash(inside,f.root),projectHash(hoisted,f.root));
  assert.notEqual(projectHash(hoisted,f.root),projectHash(nested,f.root));
});
