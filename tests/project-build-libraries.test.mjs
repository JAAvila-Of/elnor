import {skipForEnvironment} from './runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import os from 'node:os';
import {buildSurfaceProject,libraryFailure} from '../src/project-build.mjs';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import {classifySpecifier} from '../src/component-library.mjs';
import {setupDOM,FakeNode} from './fake-dom.mjs';
import {kitProject} from './package-fixtures.mjs';
import {removeLink} from './file-system-fixture.mjs';

// Builds the kit project's application: the manifest, every output file by
// its path inside the build, and the build's own modules (.elnor-modules) and
// package files (.elnor-packages).
function build(f){
  const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8')),prefix=`builds/${manifest.buildId}/`;
  const output=new Map(manifest.files.map(record=>[record.file.slice(prefix.length),fs.readFileSync(path.join(f.outputDir,...record.file.split('/')),'utf8')]));
  const under=directory=>[...output].filter(([file])=>file.startsWith(directory)&&file.endsWith('.mjs'));
  const component=source=>{const record=manifest.components.find(item=>item.source===source);return record&&{...record,code:output.get(record.file.slice(prefix.length))};};
  return {built,manifest,prefix,output,modules:under('.elnor-modules/'),packages:under('.elnor-packages/'),component};
}
// The text the built application renders.
async function rendered(f,built){
  const {mount}=await import(pathToFileURL(path.join(f.outputDir,built.entryOutput)).href);
  setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
  const text=target.textContent;dispose();
  return text;
}
// The build's failure: its diagnostics.
function failure(f){
  try{buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});}
  catch(error){if(error.diagnostics)return error.diagnostics;throw error;}
  assert.fail('The build succeeded');
}
const importsOf=code=>[...code.matchAll(/^import .* from "([^"]+)";$/gm)].map(match=>match[1]);

test('a library\'s components render through a named import',async t=>{
  const f=kitProject(t);f.kit();
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const result=build(f);
  const button=result.component('my-kit/src/Button.eln');
  assert.ok(button,JSON.stringify(result.manifest.components));
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','my-kit/src/Button.eln']);
  // The library is the application's own source: nothing of it is pre-bundled.
  assert.deepEqual(result.packages,[]);
  assert.equal(result.manifest.files.some(record=>/my-kit/.test(record.file)),false);
  // An index of components only is absent, as a local one: the entry imports
  // the component's module directly.
  assert.deepEqual(result.modules,[]);
  const app=result.component('App.eln');
  assert.ok(importsOf(app.code).includes('./'+path.posix.basename(button.file)),app.code);
  assert.doesNotMatch(app.code,/my-kit|elnor-modules/);
  const text=await rendered(f,result.built);
  assert.match(text,/Go/);assert.match(text,/my-kit 1\.0\.0/);
});

// A library's source stays inside its package directory: a relative path
// that leaves it is refused where it is written, in check:project and in
// the build, which would otherwise compile a module of another package that
// check:project never reviews (its error would pass).
test('a library module that names another package\'s module by a relative path is refused, in check and in the build',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {inner} from "../../other/inner.ts";\n'}});
  f.pkg('other',{type:'module'},{'inner.ts':'export const inner: number = "wrong";\n'});
  f.page('import {Button, inner} from "my-kit";',['Button label=(String(inner))']);
  const message='my-kit is an Elnor library, and its source stays inside its package: \'../../other/inner.ts\' leaves it (it names ../other/inner.ts, outside the package\'s directory); import another package by its name';
  const expected=[{code:'ELN-LIBRARY-ENTRY',file:'my-kit/src/index.ts',line:2,message}];
  const told=list=>list.map(({code,file,line,message})=>({code,file,line,message}));
  assert.deepEqual(told(checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics),expected);
  assert.deepEqual(told(failure(f)),expected);
});

// The escape is decided from the file a reference resolves, by its real
// path: a link inside the library that leads out of the package is refused
// whether the path names the file (x.ts) or TypeScript's name for its
// output (x.js), which reads as the library's own path. Without that the
// build would compile, as the library's source, a module of the
// application or of another package through the link.
for(const [target,led] of [['app/shared','the application'],['app/node_modules/other','another package']])for(const extension of ['js','ts'])
  test(`a library module that reaches ${led} through a link inside the library, written .${extension}, is refused in check and in every build`,t=>{
    const f=kitProject(t);
    f.kit({files:{'src/index.ts':`export {default as Button} from "./Button.eln";\nexport {inner} from "./out/inner.${extension}";\n`}});
    f.pkg('other',{type:'module'},{'inner.ts':'export const inner: number = 1;\n'});
    f.write('app/shared/inner.ts','export const inner: number = 1;\n');
    const link=path.join(f.app,'node_modules','my-kit','src','out');
    try{fs.symlinkSync(path.join(f.root,target),link,process.platform==='win32'?'junction':'dir');}
    catch(error){skipForEnvironment(t,import.meta.url,`this platform does not create the link: ${error.code}`);return;}
    // The link only, before the project is removed.
    try{
      f.page('import {Button, inner} from "my-kit";',['Button label=(String(inner))']);
      const message=`my-kit is an Elnor library, and its source stays inside its package: './out/inner.${extension}' leaves it (it names src/out/inner.${extension}, where src/out is a link to ${path.join(fs.realpathSync.native(f.root),target)}, outside the package's directory); import another package by its name`;
      const expected=[{code:'ELN-LIBRARY-ENTRY',file:'my-kit/src/index.ts',line:2,message}];
      const told=list=>list.map(({code,file,line,message})=>({code,file,line,message}));
      assert.deepEqual(told(checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics),expected);
      for(const mode of ['development','production']){
        let failed;
        try{buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});}catch(error){if(!error.diagnostics)throw error;failed=error.diagnostics;}
        assert.deepEqual(failed&&told(failed),expected,mode);
      }
    }finally{removeLink(link);}
  });

test('a library subpath import builds',async t=>{
  const f=kitProject(t);f.kit();
  f.page('import {Field} from "my-kit/forms";',['Field name=("Email")']);
  const result=build(f);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','my-kit/src/forms/Field.eln']);
  assert.deepEqual(result.packages,[]);
  assert.match(await rendered(f,result.built),/Email.*my-kit 1\.0\.0 field/);
});

test('a library imported from Surface and from a module is one module',async t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport const kitName = "my-kit";\n'}});
  f.write('app/lib.ts','import {kitName} from "my-kit";\nexport const shout = (): string => kitName.toUpperCase();\n');
  f.page('import {Button, kitName} from "my-kit";\nimport {shout} from "./lib.ts";',['Button label=("Go")','p (kitName)','p (shout())']);
  const result=build(f);
  const index=result.modules.filter(([,code])=>code.includes('kitName = "my-kit"'));
  assert.equal(index.length,1,result.modules.map(([file,code])=>file+'\n'+code).join('\n'));
  const name=path.posix.basename(index[0][0]);
  const lib=result.modules.find(([,code])=>code.includes('toUpperCase'));
  assert.deepEqual(importsOf(lib[1]),['./'+name]);
  assert.ok(importsOf(result.component('App.eln').code).includes('../.elnor-modules/'+name));
  assert.match(await rendered(f,result.built),/my-kit.*MY-KIT/);
});

test('an ordinary dependency shared by app and library is bundled once',async t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'import {greet} from "fake-esm";\nexport {default as Button} from "./Button.eln";\nexport const welcome = greet("kit");\n'}});
  f.page('import {greet} from "fake-esm";\nimport {Button, welcome} from "my-kit";',['Button label=("Go")','p (welcome)','p (greet("app"))']);
  const result=build(f);
  assert.equal(result.packages.length,1,result.packages.map(([file])=>file).join('\n'));
  const [file]=result.packages[0],name=path.posix.basename(file);
  const index=result.modules.find(([,code])=>code.includes('welcome'));
  assert.deepEqual(importsOf(index[1]),['../.elnor-packages/'+name]);
  assert.ok(importsOf(result.component('App.eln').code).includes('../.elnor-packages/'+name));
  const text=await rendered(f,result.built);
  assert.match(text,/Hello kit/);assert.match(text,/Hello app/);
});

test('two copies of a library at different depths stay apart',async t=>{
  const f=kitProject(t);
  const index=version=>`export {default as Button} from "./Button.eln";\nexport const kitVersion = "${version}";\n`;
  f.kit({files:{'src/index.ts':index('1.0.0')}});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',version:'2.0.0',files:{'src/index.ts':index('2.0.0')}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton, kitVersion as otherVersion} from "my-kit";\n'}});
  f.page('import {Button, kitVersion} from "my-kit";\nimport {OtherButton, otherVersion} from "other";',
    ['Button label=("one")','OtherButton label=("two")','p (kitVersion)','p (otherVersion)']);
  const result=build(f);
  const nested=`my-kit@2.0.0+${createHash('sha256').update('node_modules/other/node_modules/my-kit').digest('hex').slice(0,8)}/src/Button.eln`;
  const buttons=['my-kit/src/Button.eln',nested].map(source=>result.manifest.components.find(item=>item.source===source));
  assert.ok(buttons.every(Boolean),JSON.stringify(result.manifest.components));
  assert.notEqual(buttons[0].file,buttons[1].file);
  const indexes=['1.0.0','2.0.0'].map(version=>result.modules.filter(([,code])=>code.includes(`kitVersion = "${version}"`)));
  assert.deepEqual(indexes.map(found=>found.length),[1,1]);
  assert.notEqual(indexes[0][0][0],indexes[1][0][0]);
  const text=await rendered(f,result.built);
  assert.match(text,/one.*my-kit 1\.0\.0.*two.*my-kit 2\.0\.0.*1\.0\.0.*2\.0\.0/);
});

// TypeScript takes two installed copies with one name and version for one
// package; each copy of a library is compiled, and its components resolved,
// from its own files all the same.
test('two copies of one library version render their own components',async t=>{
  const f=kitProject(t);
  const button=word=>`component Button(label: string) {\n  ui {\n    p ("${word} " + label)\n  }\n}\n`;
  f.kit({files:{'src/Button.eln':button('first')}});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',files:{'src/Button.eln':button('nested')}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'}});
  f.page('import {Button} from "my-kit";\nimport {OtherButton} from "other";',['Button label=("one")','OtherButton label=("two")']);
  const result=build(f);
  const nested=`my-kit@1.0.0+${createHash('sha256').update('node_modules/other/node_modules/my-kit').digest('hex').slice(0,8)}/src/Button.eln`;
  assert.deepEqual(result.manifest.components.map(item=>item.source).filter(source=>source.startsWith('my-kit')).sort(),['my-kit/src/Button.eln',nested].sort());
  assert.match(await rendered(f,result.built),/first one.*nested two/);
});

test('a scoped library names its files by package',async t=>{
  const f=kitProject(t);f.kit({at:'app/node_modules/@acme/kit',name:'@acme/kit'});
  f.page('import {Field} from "@acme/kit/forms";',['Field name=("Email")']);
  const result=build(f);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['@acme/kit/src/forms/Field.eln','App.eln']);
  assert.match(await rendered(f,result.built),/@acme\/kit 1\.0\.0 field/);
});

test('a library in a pnpm layout builds',async t=>{
  const f=kitProject(t);
  const store=f.kit({at:'app/node_modules/.pnpm/my-kit@1.0.0/node_modules/my-kit'});
  fs.symlinkSync(store,path.join(f.app,'node_modules/my-kit'),'junction');
  f.page('import {Button} from "my-kit";\nimport {Field} from "my-kit/forms";',['Button label=("Go")','Field name=("Email")']);
  const result=build(f);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','my-kit/src/Button.eln','my-kit/src/forms/Field.eln']);
  assert.deepEqual(result.packages,[]);
  assert.match(await rendered(f,result.built),/Go.*my-kit 1\.0\.0.*Email/);
});

// bun install (1.4.5, the pinned Bun) copies a package into node_modules/<name>,
// with no link and no store directory, a file: dependency included.
test('a library in a Bun layout builds',async t=>{
  const f=kitProject(t);f.kit();
  f.page('import {Button} from "my-kit";\nimport {Field} from "my-kit/forms";',['Button label=("Go")','Field name=("Email")']);
  const result=build(f);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','my-kit/src/Button.eln','my-kit/src/forms/Field.eln']);
  assert.match(await rendered(f,result.built),/Go.*my-kit 1\.0\.0.*Email/);
});

test('a .js module inside a library is ELN-LIBRARY-ENTRY',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'}});
  f.page('import {Button, helper} from "my-kit";',['Button label=("Go")','p (helper)']);
  const diagnostics=failure(f);
  const found=diagnostics.find(d=>d.code==='ELN-LIBRARY-ENTRY');
  assert.ok(found,JSON.stringify(diagnostics));
  // Where its specifier is, in the library's index, named by its package, as
  // check:project, the editor and Elnor's plugin report a library's error.
  assert.equal(found.file,'my-kit/src/index.ts');assert.equal(found.line,2);
  assert.match(found.message,/my-kit\/src\/util\.js/);assert.match(found.message,/TypeScript/);
  assert.doesNotMatch(JSON.stringify(diagnostics),/node_modules/);
});

test('a library error is reported in the library file',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {default as Broken} from "./Broken.eln";\n',
    'src/Broken.eln':'component Broken() {\n  ui {\n    Nope(\n  }\n}\n'}});
  f.page('import {Broken} from "my-kit";',['Broken']);
  const diagnostics=failure(f);
  assert.ok(diagnostics.length,'The build fails');
  assert.deepEqual([...new Set(diagnostics.map(d=>d.file))],['my-kit/src/Broken.eln'],JSON.stringify(diagnostics));
  // A TypeScript error in a library's Surface file too.
  f.kit({files:{'src/index.ts':'export {default as Typed} from "./Typed.eln";\n',
    'src/Typed.eln':'component Typed() {\n  state count: number = "many";\n  ui {\n    p (count)\n  }\n}\n'}});
  f.page('import {Typed} from "my-kit";',['Typed']);
  const typed=failure(f);
  assert.deepEqual(typed.map(d=>[d.code,d.file,d.line]),[['TS2322','my-kit/src/Typed.eln',2]]);
});

// A library's files are source wherever they live: the package bundle, which
// holds the stylesheets, is not reused when one changes, lockfile or not.
test('a library stylesheet that changes is bundled again',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/Button.eln':'import "./button.css";\n\ncomponent Button(label: string) {\n  ui {\n    p class=("kit-button") (label)\n  }\n}\n','src/button.css':'.kit-button { color: red; }\n'}});
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const packageCache={runs:0};
  const stylesheet=()=>{
    buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,packageCache});
    const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
    return manifest.stylesheets.map(item=>fs.readFileSync(path.join(f.outputDir,...item.file.split('/')),'utf8')).join('');
  };
  const first=stylesheet();
  assert.match(first,/color: red/);
  // Named by its package, as every published name of a library file is.
  assert.match(first,/\/\* my-kit\/src\/button\.css \*\//);
  f.write('app/node_modules/my-kit/src/button.css','.kit-button { color: blue; }\n');
  assert.match(stylesheet(),/color: blue/);
  assert.equal(packageCache.runs,2);
});

test('two copies of a library with errors each report their own source',t=>{
  const f=kitProject(t);
  const broken={'1.0.0':'component Broken() {\n  ui {\n    Nope(\n  }\n}\n','2.0.0':'component Broken() {\n  state a = 1;\n  ui {\n    Oops(\n  }\n}\n'};
  const index='export {default as Broken} from "./Broken.eln";\n';
  f.kit({files:{'src/index.ts':index,'src/Broken.eln':broken['1.0.0']}});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',version:'2.0.0',files:{'src/index.ts':index,'src/Broken.eln':broken['2.0.0']}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Broken as OtherBroken} from "my-kit";\n'}});
  f.page('import {Broken} from "my-kit";\nimport {OtherBroken} from "other";',['Broken','OtherBroken']);
  let failed;
  try{buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});}catch(error){failed=error;}
  assert.ok(failed?.diagnostics,'The build fails');
  const nested=`my-kit@2.0.0+${createHash('sha256').update('node_modules/other/node_modules/my-kit').digest('hex').slice(0,8)}/src/Broken.eln`;
  assert.deepEqual(failed.diagnostics.map(d=>d.file).sort(),['my-kit/src/Broken.eln',nested].sort());
  assert.equal(failed.sources.get('my-kit/src/Broken.eln'),broken['1.0.0']);
  assert.equal(failed.sources.get(nested),broken['2.0.0']);
});

test('an ordinary package that imports a library fails the build at the application import',t=>{
  for(const exports of [{'.':{elnor:'./src/index.ts',import:'./dist/index.js'}},{'.':{elnor:'./src/index.ts'}}]){
    const f=kitProject(t);
    f.kit({manifest:{exports},files:{'src/index.ts':'export const kitName = "source";\n','dist/index.js':'export const kitName = "dist";\n'}});
    f.pkg('uses-kit',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},
      {'index.js':'export {kitName as used} from "my-kit";\n','index.d.ts':'export declare const used: string;\n'});
    f.page('import {used} from "uses-kit";',['p (used)']);
    const diagnostics=failure(f);
    assert.deepEqual(diagnostics.map(d=>[d.code,d.file,d.line]),[['ELN-LIBRARY-ENTRY',f.entry,1]],JSON.stringify(diagnostics));
    const [{message}]=diagnostics;
    assert.match(message,/'uses-kit'/);assert.match(message,/'my-kit'/);
    assert.match(message,/an ordinary package cannot import an Elnor library/);assert.match(message,/the application must import it/);
  }
});

test('a failure names library files by package in its messages too',t=>{
  const f=kitProject(t),dir=f.kit(),libraries=new Map();
  assert.equal(classifySpecifier('my-kit',f.entry,{cache:libraries}).kind,'library');
  const button=fs.realpathSync.native(path.join(dir,'src/Button.eln')),posix=button.replaceAll('\\','/');
  // A thrown error without diagnostics, as emitGraph's own checks throw.
  const thrown=libraryFailure(Error(`ELN-COMPONENT-UNRESOLVED: ${button} imports names from ./x.ts`),undefined,libraries,f.app);
  assert.equal(thrown.message,'ELN-COMPONENT-UNRESOLVED: my-kit/src/Button.eln imports names from ./x.ts');
  const diagnosed=libraryFailure(Object.assign(Error(`TS2307: ${posix}`),{diagnostics:[{code:'TS2307',file:f.entry,line:1,message:`Cannot find '${posix}' (${button}:3)`}]}),new Map(),libraries,f.app);
  assert.equal(diagnosed.message,'TS2307: my-kit/src/Button.eln');
  assert.deepEqual(diagnosed.diagnostics,[{code:'TS2307',file:f.entry,line:1,message:'Cannot find \'my-kit/src/Button.eln\' (my-kit/src/Button.eln:3)'}]);
  // A path of no library is left as it is.
  const own=libraryFailure(Error(`ELN-X: ${f.entry}`),undefined,libraries,f.app);
  assert.equal(own.message,`ELN-X: ${f.entry}`);
});

// Every place a failed build names a library file, each copy has one name,
// the manifest's, which depends on the project alone.
test('each copy of a library has one name across a failed build',t=>{
  const hash=place=>createHash('sha256').update(place).digest('hex').slice(0,8);
  const scenarios=[['2.0.0',['my-kit',`my-kit@2.0.0+${hash('node_modules/other/node_modules/my-kit')}`]],
    ['1.0.0',['my-kit',`my-kit@1.0.0+${hash('node_modules/other/node_modules/my-kit')}`]]];
  for(const [version,names] of scenarios){
    const f=kitProject(t);
    const files={'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'};
    f.kit({files});
    f.kit({at:'app/node_modules/other/node_modules/my-kit',version,files});
    f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {helper as otherHelper} from "my-kit";\n'}});
    f.page('import {Button, helper} from "my-kit";\nimport {otherHelper} from "other";',['Button label=("Go")','p (helper)','p (otherHelper)']);
    const diagnostics=failure(f).filter(d=>d.code==='ELN-LIBRARY-ENTRY');
    assert.equal(diagnostics.length,2,JSON.stringify(diagnostics));
    // Each is in one copy's index.ts and names that copy's util.js, by that
    // copy's name.
    const named=diagnostics.map(({file,message})=>{
      const copy=file.match(/^(my-kit[^/]*)\/src\/index\.ts$/)?.[1];
      assert.ok(copy,file);
      assert.deepEqual([...message.matchAll(/(my-kit[^/\s'"()]*)\/src\/util\.js/g)].map(match=>match[1]),[copy],message);
      return copy;
    });
    assert.deepEqual(named.sort(),[...names].sort());
    assert.doesNotMatch(JSON.stringify(diagnostics),/node_modules/);
  }
});

// A cached package bundle names a library's files as the build does: a copy's
// name does not change when the build reaches another copy.
test('a cached package bundle keeps a copy\'s name when another copy is reached',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/Button.eln':'import "./button.css";\n\ncomponent Button(label: string) {\n  ui {\n    p class=("kit-button") (label)\n  }\n}\n','src/button.css':'.kit-button { color: red; }\n'}});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',version:'2.0.0',files:{'src/index.ts':'export const kitVersion = "2.0.0";\n'}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {kitVersion as otherVersion} from "my-kit";\n'}});
  const packageCache={runs:0};
  const built=()=>{
    buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,packageCache});
    const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
    return {sources:manifest.components.map(item=>item.source).sort(),
      stylesheet:manifest.stylesheets.map(item=>fs.readFileSync(path.join(f.outputDir,...item.file.split('/')),'utf8')).join('')};
  };
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const one=built();
  assert.deepEqual(one.sources,['App.eln','my-kit/src/Button.eln']);
  assert.match(one.stylesheet,/\/\* my-kit\/src\/button\.css \*\//);
  f.page('import {Button} from "my-kit";\nimport {otherVersion} from "other";',['Button label=("Go")','p (otherVersion)']);
  const two=built();
  assert.deepEqual(two.sources,['App.eln','my-kit/src/Button.eln']);
  assert.match(two.stylesheet,/\/\* my-kit\/src\/button\.css \*\//);
});

// An ordinary package that leads to a Surface file is ELN-PACKAGE-SURFACE in
// the check with bundling and in the build, as in the check without it; a
// package with none builds as before: pre-bundled, its component-free values
// rendered.
test('an ordinary package that leads to a Surface file fails the build as it fails the check, and one with none builds',async t=>{
  const kit=JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}});
  const index='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n';
  const badge='component Badge(label: string) {\n  ui {\n    p ("badge " + label)\n  }\n}\n';
  const surfacePage='import {Badge} from "plain-kit";\n\ncomponent App() {\n  ui {\n    div {\n      Badge label=("Go")\n    }\n  }\n}\n';
  const sizePage='import {size} from "plain-kit";\n\ncomponent App() {\n  ui {\n    div {\n      p ("size " + String(size))\n    }\n  }\n}\n';
  const layouts={
    'an example app inside the package':{entry:'playground/App.eln',links:[['playground/node_modules/plain-kit','.']],surface:true,
      files:{'package.json':kit,'src/index.ts':index,'src/Badge.eln':badge,'playground/package.json':'{"name":"playground","type":"module"}','playground/App.eln':surfacePage}},
    'a linked package with a package.json of its own in src':{links:[['node_modules/plain-kit','packages/plain-kit']],surface:true,
      files:{'package.json':'{"type":"module"}','packages/plain-kit/package.json':kit,'packages/plain-kit/src/package.json':'{"type":"module"}',
        'packages/plain-kit/src/index.ts':index,'packages/plain-kit/src/Badge.eln':badge,'App.eln':surfacePage}},
    'a package that names itself through its exports':{surface:true,files:{'package.json':kit,'src/index.ts':index,'src/Badge.eln':badge,'App.eln':surfacePage}},
    'a linked package':{links:[['node_modules/plain-kit','packages/plain-kit']],surface:true,
      files:{'package.json':'{"type":"module"}','packages/plain-kit/package.json':kit,'packages/plain-kit/src/index.ts':index,'packages/plain-kit/src/Badge.eln':badge,'App.eln':surfacePage}},
    'an installed package':{surface:true,files:{'package.json':'{"type":"module"}','node_modules/plain-kit/package.json':kit,'node_modules/plain-kit/src/index.ts':index,
      'node_modules/plain-kit/src/Badge.eln':badge,'App.eln':surfacePage}},
    'an installed package whose Surface file a relative import inside it reaches':{surface:true,files:{'package.json':'{"type":"module"}','node_modules/plain-kit/package.json':kit,
      'node_modules/plain-kit/src/index.ts':'export * from "./util.ts";\n','node_modules/plain-kit/src/util.ts':index,'node_modules/plain-kit/src/Badge.eln':badge,'App.eln':surfacePage}},
    'an example app inside a package with no Surface file':{entry:'playground/App.eln',links:[['playground/node_modules/plain-kit','.']],
      files:{'package.json':kit,'src/index.ts':'export const size = 2;\n','playground/package.json':'{"name":"playground","type":"module"}','playground/App.eln':sizePage}},
    'a linked TypeScript-only package':{links:[['node_modules/plain-kit','packages/plain-kit']],
      files:{'package.json':'{"type":"module"}','packages/plain-kit/package.json':kit,'packages/plain-kit/src/index.ts':'export const size = 2;\n','App.eln':sizePage}},
  };
  for(const [name,{entry='App.eln',links=[],files,surface=false}] of Object.entries(layouts)){
    const root=fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-package-surface-')));
    const made=[];
    t.after(()=>{for(const link of made)fs.rmSync(link,{force:true,recursive:false});fs.rmSync(root,{recursive:true,force:true});});
    for(const [file,text] of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),text);}
    for(const [link,target] of links){
      fs.mkdirSync(path.dirname(path.join(root,link)),{recursive:true});
      fs.symlinkSync(path.join(root,target),path.join(root,link),process.platform==='win32'?'junction':'dir');made.push(path.join(root,link));
    }
    const at=path.join(root,entry),outputDir=path.join(root,'.out');
    const codes=list=>list.map(d=>d.code);
    const checked=checkSurfaceProject(at,{outputDir:path.join(root,'.check'),bundle:true}).diagnostics;
    if(surface){
      assert.deepEqual(codes(checked),['ELN-PACKAGE-SURFACE'],`${name}: ${JSON.stringify(checked)}`);
      let failed;
      try{buildSurfaceProject(at,{outputDir,checkOutputDir:path.join(root,'.check-build')});}catch(error){failed=error.diagnostics;}
      assert.deepEqual(codes(failed??[]),['ELN-PACKAGE-SURFACE'],name);
      continue;
    }
    assert.deepEqual(checked,[],name);
    const built=buildSurfaceProject(at,{outputDir,checkOutputDir:path.join(root,'.check-build')});
    const manifest=JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
    assert.ok(manifest.files.some(record=>record.file.includes('.elnor-packages/')),`${name}: the package is pre-bundled`);
    const {mount}=await import(pathToFileURL(path.join(outputDir,built.entryOutput)).href);
    setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
    const text=target.textContent;dispose();
    assert.match(text,/size 2/,name);
  }
});

// A library that imports itself by its name, through its own elnor
// condition, is a library import: check:project, the check with bundling and
// the build compile its index and Surface files as the application's source,
// and its component renders. With a peer range that leaves this Elnor out,
// all three report ELN-LIBRARY-VERSION at the import.
test('a library that imports itself by its name checks, bundles and builds',async t=>{
  const manifest=peer=>JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:peer}});
  const files={'src/index.ts':'export {default as Button} from "./Button.eln";\n','src/Button.eln':'component Button(label: string) {\n  ui {\n    p ("button " + label)\n  }\n}\n',
    'kit.ts':'export {Button} from "my-kit";\n','App.eln':'import {Button} from "./kit.ts";\nimport Same from "./src/Button.eln";\n\ncomponent App() {\n  ui {\n    div {\n      Button label=("Go")\n      Same label=("Too")\n    }\n  }\n}\n'};
  for(const [peer,code] of [[`^${elnorVersion()}`,undefined],['^99.0.0','ELN-LIBRARY-VERSION']]){
    const root=fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-self-library-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    for(const [file,text] of Object.entries({...files,'package.json':manifest(peer)})){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),text);}
    const at=path.join(root,'App.eln'),outputDir=path.join(root,'.out'),codes=list=>list.map(d=>d.code);
    assert.deepEqual(codes(checkSurfaceProject(at,{outputDir:path.join(root,'.check')}).diagnostics),code?[code]:[],peer);
    assert.deepEqual(codes(checkSurfaceProject(at,{outputDir:path.join(root,'.check'),bundle:true}).diagnostics),code?[code]:[],peer);
    if(code){
      let failed;
      try{buildSurfaceProject(at,{outputDir,checkOutputDir:path.join(root,'.check-build')});}catch(error){failed=error.diagnostics;}
      assert.deepEqual(codes(failed??[]),[code]);
      continue;
    }
    const built=buildSurfaceProject(at,{outputDir,checkOutputDir:path.join(root,'.check-build')});
    // The library is the application: Button, reached by its name and by a
    // relative path, is one module, under the application's own name.
    const output=JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
    assert.deepEqual(output.components.map(item=>item.source).sort(),['App.eln','src/Button.eln']);
    const {mount}=await import(pathToFileURL(path.join(outputDir,built.entryOutput)).href);
    setupDOM();const target=new FakeNode('root'),dispose=mount(target,{});
    const text=target.textContent;dispose();
    assert.match(text,/button Go.*button Too/);
  }
});

// A package scope names itself only through its exports, as Node and
// TypeScript find it: an application whose package.json has an installed
// library's name and no exports imports the installed library, which
// checks and builds as a library.
test('an application named like an installed library, with no exports, builds the library',async t=>{
  const f=kitProject(t);f.kit();
  f.write('app/package.json','{"name":"my-kit","private":true,"type":"module"}');
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  assert.deepEqual(checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics.map(d=>d.code),[]);
  const result=build(f);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','my-kit/src/Button.eln']);
  const text=await rendered(f,result.built);
  assert.match(text,/Go/);assert.match(text,/my-kit 1\.0\.0/);
});

// With exports that do not list the subpath imported, Node refuses the
// import of the application's own name and never reaches node_modules: the
// check and the build refuse it with the planner's error for a package it
// cannot resolve.
test('an application named like an installed library, whose exports lack the subpath, fails the build',t=>{
  const f=kitProject(t);f.kit();
  f.write('app/package.json','{"name":"my-kit","private":true,"type":"module","exports":{"./other":"./other.ts"}}');
  f.write('app/other.ts','export const o = 1;\n');
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const expected=[{code:'ELN-PACKAGE-RESOLVE',message:`Cannot resolve package 'my-kit' from ${f.app}; is it installed?`}];
  const brief=list=>list.map(({code,message})=>({code,message}));
  assert.deepEqual(brief(checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics),expected);
  assert.deepEqual(brief(failure(f)),expected);
});

// So is a self-name whose exports list the subpath but give it no target
// for the build's conditions, or that Node refuses as invalid: check:project
// reports what the build reports, for an import of a value alone.
for(const [how,exports] of [['a null target',{'.':null,'./other':'./other.ts'}],['conditions that match none of the build\'s',{'.':{nomatch:'./other.ts'},'./other':'./other.ts'}],
  ['exports that mix subpaths and conditions',{'./other':'./other.ts',import:'./other.ts'}]])
  test(`an application named like an installed library, whose exports give the subpath ${how}, fails the check and the build`,t=>{
    const f=kitProject(t);f.kit({files:{'src/index.ts':'export const label = (n: number): string => "kit " + n;\n'}});
    f.write('app/package.json',JSON.stringify({name:'my-kit',private:true,type:'module',exports}));
    f.write('app/other.ts','export const o = 1;\n');
    f.page('import {label} from "my-kit";',['span (label(1))']);
    const expected=[{code:'ELN-PACKAGE-RESOLVE',message:`Cannot resolve package 'my-kit' from ${f.app}; is it installed?`}];
    const brief=list=>list.map(({code,message})=>({code,message}));
    assert.deepEqual(brief(checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir}).diagnostics),expected);
    assert.deepEqual(brief(failure(f)),expected);
  });
