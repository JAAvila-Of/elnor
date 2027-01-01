import {skipForEnvironment} from './runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {getTs} from '../src/typescript.mjs';
import {sameRealPaths} from '../src/source-identity.mjs';
import {classifySpecifier,exportsTarget,isLibraryPackage,libraryOf,libraryPortableName,surfaceWalkCount,classificationCount,shareSurfaceWalks,classificationInputs,inputsChanged,libraryEscape} from '../src/component-library.mjs';
import {libraryProject} from './package-fixtures.mjs';
import {removeLink} from './file-system-fixture.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';

const ts=getTs();
const real=file=>fs.realpathSync.native(file);
// One cache per run, as every consumer keeps one per program.
const classify=(f,specifier,options={})=>classifySpecifier(specifier,f.importer,{host:ts.sys,cache:new Map(),...options});
function assertError(result,code,...fragments){
  assert.equal(result.kind,'error',JSON.stringify(result));
  assert.equal(result.code,code,result.message);
  for(const fragment of fragments)assert.ok(result.message.includes(fragment),`${JSON.stringify(fragment)} in: ${result.message}`);
}

// exportsTarget gives the target and the conditions on the path that won,
// outermost first; "default" always matches, as in Node.
test('exportsTarget follows Node\'s exports algorithm for the given conditions',()=>{
  const manifest=exports=>({exports});
  assert.deepEqual(exportsTarget(manifest({elnor:'./src/index.ts'}),'.',['elnor']),{target:'./src/index.ts',conditions:['elnor']});
  assert.deepEqual(exportsTarget(manifest('./index.js'),'.',['elnor']),{target:'./index.js',conditions:[]});
  assert.deepEqual(exportsTarget(manifest({'.':{types:'./a.d.ts',elnor:'./a.ts'}}),'.',['elnor']),{target:'./a.ts',conditions:['elnor']});
  assert.deepEqual(exportsTarget(manifest({'.':{default:'./a.js',elnor:'./a.ts'}}),'.',['elnor']),{target:'./a.js',conditions:['default']});
  assert.deepEqual(exportsTarget(manifest({'.':{import:{elnor:'./a.ts'},default:'./a.js'}}),'.',['elnor','import']),{target:'./a.ts',conditions:['import','elnor']});
  assert.deepEqual(exportsTarget(manifest({'.':{elnor:{node:'./a.js'},default:'./b.js'}}),'.',['elnor']),{target:'./b.js',conditions:['default']});
  assert.deepEqual(exportsTarget(manifest({'.':{elnor:'./a.ts'}}),'./other',['elnor']),{absent:true});
  assert.deepEqual(exportsTarget(manifest({'.':{node:'./a.js'}}),'.',['elnor']),{absent:true});
  assert.deepEqual(exportsTarget(manifest({'.':{elnor:null,default:'./a.ts'}}),'.',['elnor']),{absent:true});
  // The longest prefix wins, with the trailer after it.
  const patterns=manifest({'./*':{elnor:'./src/*.ts'},'./widgets/*':{elnor:'./src/widgets/*/index.ts'},'./widgets/*.css':'./css/*.css'});
  assert.deepEqual(exportsTarget(patterns,'./widgets/card',['elnor']),{target:'./src/widgets/card/index.ts',conditions:['elnor']});
  assert.deepEqual(exportsTarget(patterns,'./forms',['elnor']),{target:'./src/forms.ts',conditions:['elnor']});
  assert.deepEqual(exportsTarget(patterns,'./widgets/card.css',['elnor']),{target:'./css/card.css',conditions:[]});
  // Arrays: the first valid target, skipping invalid ones and conditions that do not match.
  assert.deepEqual(exportsTarget(manifest({'.':['lib/a.ts',{types:'./a.d.ts'},{elnor:'./a.ts'}]}),'.',['elnor']),{target:'./a.ts',conditions:['elnor']});
  for(const target of ['src/a.ts','./src/../../a.ts','./node_modules/x/a.ts','../a.ts','./src//a.ts'])
    assert.ok('invalid' in exportsTarget(manifest({'.':{elnor:target}}),'.',['elnor']),target);
  assert.ok('invalid' in exportsTarget(manifest({'./*':{elnor:'./src/*.ts'}}),'./a/../b',['elnor']));
  assert.ok('invalid' in exportsTarget(manifest({'.':'./a.js',elnor:'./a.ts'}),'.',['elnor']),'subpaths mixed with conditions');
});

test('isLibraryPackage looks for the elnor condition anywhere in exports',()=>{
  assert.equal(isLibraryPackage({exports:{'.':{types:'./a.d.ts',default:'./a.js'}}}),false);
  assert.equal(isLibraryPackage({main:'index.js'}),false);
  assert.equal(isLibraryPackage({exports:{elnor:'./a.ts'}}),true);
  assert.equal(isLibraryPackage({exports:{'.':'./a.js','./forms':[{import:{elnor:'./forms.ts'}}]}}),true);
});

test('an ordinary package classifies as package',t=>{
  const f=libraryProject(t);
  f.library('plain',{exports:{'.':{types:'./index.d.ts',default:'./index.js'}},peerDependencies:undefined},{'index.js':'export const a=1;','index.d.ts':'export declare const a: number;'});
  // With where the build runs it in each mode (package-entry.mjs).
  const index=path.join(real(f.app),'node_modules','plain','index.js');
  assert.deepEqual(classify(f,'plain'),{kind:'package',entries:{development:index,production:index}});
  // A name nothing provides is ELN-PACKAGE-RESOLVE flagged runtime and
  // absent: the planner refuses it only where TypeScript reports nothing.
  const absent=classify(f,'not-installed');
  assert.deepEqual([absent.kind,absent.code,absent.runtime,absent.absent],['error','ELN-PACKAGE-RESOLVE',true,true]);
  assert.match(absent.message,/in development and production: not-installed is not installed$/);
});

test('a package specifier with a query or hash suffix is ELN-MODULE-PATH, flagged runtime, whether the file without the suffix is there or not',t=>{
  const f=libraryProject(t);
  f.library('plain',{exports:undefined,main:'./index.js',peerDependencies:undefined},{'index.js':'export const a=1;','a.css':'p{}','a#b.js':'export const b=1;'});
  for(const specifier of ['plain/a.css?inline','plain/index.js?v=1','plain/index.js#top','plain/a#c.js','plain/a#b.js#top','plain?x','fs/promises?x','not-installed/a.css?inline']){
    const found=classify(f,specifier);
    assert.deepEqual([found.kind,found.code,found.runtime,found.message],['error','ELN-MODULE-PATH',true,`Only package paths without a query or hash suffix are packaged: '${specifier}'`],specifier);
  }
});
test('a package specifier with a "#" that names a file of that very name is that file, not a suffix',t=>{
  const f=libraryProject(t);
  f.library('plain',{exports:undefined,main:'./index.js',peerDependencies:undefined},{'index.js':'export const a=1;','a#b.js':'export const b=1;'});
  f.library('mapped',{exports:{'./*':'./lib/*'},peerDependencies:undefined},{'lib/c#d.js':'export const d=1;'});
  const named=path.join(real(f.app),'node_modules','plain','a#b.js'),mapped=path.join(real(f.app),'node_modules','mapped','lib','c#d.js');
  assert.deepEqual(classify(f,'plain/a#b.js'),{kind:'package',entries:{development:named,production:named}});
  assert.deepEqual(classify(f,'plain/a#b'),{kind:'package',entries:{development:named,production:named}});
  assert.deepEqual(classify(f,'mapped/c#d.js'),{kind:'package',entries:{development:mapped,production:mapped}});
  // A "?" too, where a file name may hold one.
  if(process.platform!=='win32'){
    const asked=path.join(real(f.app),'node_modules','plain','e?f.js');
    fs.writeFileSync(asked,'export const f=1;');
    assert.deepEqual(classify(f,'plain/e?f.js'),{kind:'package',entries:{development:asked,production:asked}});
  }
});

test('a library root import classifies as library',t=>{
  const f=libraryProject(t),dir=f.library('my-kit');
  assert.deepEqual(classify(f,'my-kit'),{kind:'library',file:path.join(real(dir),'src','index.ts'),packageDir:real(dir),packageName:'my-kit',subpath:'.'});
});

test('a library subpath and a pattern subpath classify as library',t=>{
  const f=libraryProject(t),dir=f.library('my-kit',{exports:{'.':{elnor:'./src/index.ts'},'./forms':{elnor:'./src/forms/index.ts'},'./widgets/*':{elnor:'./src/widgets/*/index.ts'}}},
    {'src/index.ts':'export {};\n','src/forms/index.ts':'export {};\n','src/widgets/card/index.ts':'export {};\n'});
  const forms=classify(f,'my-kit/forms'),card=classify(f,'my-kit/widgets/card');
  assert.equal(forms.kind,'library',JSON.stringify(forms));assert.equal(forms.file,path.join(real(dir),'src','forms','index.ts'));assert.equal(forms.subpath,'./forms');
  assert.equal(card.kind,'library',JSON.stringify(card));assert.equal(card.file,path.join(real(dir),'src','widgets','card','index.ts'));assert.equal(card.subpath,'./widgets/card');
});

test('a scoped library subpath classifies as library',t=>{
  const f=libraryProject(t),dir=f.library('@acme/kit',{exports:{'./forms':{elnor:'./src/forms.mts'}},type:undefined},{'src/forms.mts':'export {};\n'});
  assert.deepEqual(classify(f,'@acme/kit/forms'),{kind:'library',file:path.join(real(dir),'src','forms.mts'),packageDir:real(dir),packageName:'@acme/kit',subpath:'./forms'});
});

test('elnor listed after types is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{exports:{'.':{types:'./src/index.d.ts',elnor:'./src/index.ts'}}},{'src/index.ts':'export {};\n','src/index.d.ts':'export {};\n'});
  assertError(classify(f,'my-kit'),'ELN-LIBRARY-ENTRY','my-kit','"elnor" first','types');
});

test('an elnor target that is a .eln file is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{exports:{'.':{elnor:'./src/index.ts'},'./Button':{elnor:'./src/Button.eln'}}},{'src/index.ts':'export {};\n','src/Button.eln':'component Button() {\n  ui { p "b" }\n}\n'});
  assertError(classify(f,'my-kit/Button'),'ELN-LIBRARY-ENTRY','my-kit','./Button','export {default as Button} from "./Button.eln"');
});

// Told by the extension in any case: index.JS is a JavaScript file too.
test('a .js, .mjs, .cts or .d.ts elnor target is ELN-LIBRARY-ENTRY',async t=>{
  for(const file of ['src/index.js','src/index.mjs','src/index.cts','src/index.d.ts','src/index.JS','src/index.CTS'])await t.test(file,t=>{
    const f=libraryProject(t);
    f.library('my-kit',{exports:{'.':{elnor:'./'+file}}},{[file]:'export {};\n'});
    const wording={'src/index.js':'a JavaScript file','src/index.mjs':'a JavaScript file','src/index.cts':'a CommonJS module','src/index.d.ts':'a declaration file',
      'src/index.JS':'a JavaScript file','src/index.CTS':'a CommonJS module'}[file];
    assertError(classify(f,'my-kit'),'ELN-LIBRARY-ENTRY','my-kit','./'+file,wording);
  });
});

test('a missing or directory elnor target is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t);
  f.library('missing-kit',{exports:{'.':{elnor:'./src/gone.ts'}}});
  assertError(classify(f,'missing-kit'),'ELN-LIBRARY-ENTRY','missing-kit','./src/gone.ts','does not exist');
  f.library('folder-kit',{exports:{'.':{elnor:'./src/index.ts'}}},{'src/index.ts/inner.ts':'export {};\n'});
  assertError(classify(f,'folder-kit'),'ELN-LIBRARY-ENTRY','folder-kit','./src/index.ts','directory');
  // A host that cannot tell a directory says only that the target is no file.
  const {directoryExists,...files}=ts.sys,host={...files};
  for(const name of ['missing-kit','folder-kit']){
    const result=classify(f,name,{host});
    assertError(result,'ELN-LIBRARY-ENTRY',name,'is not a file');
    assert.doesNotMatch(result.message,/directory|does not exist/);
  }
});

// Node's algorithm with the profile's runtime conditions (elnor, browser,
// import, and default, which always matches) must take the elnor branch: a
// condition listed before it wins whatever files the package holds.
test('a runtime condition listed before elnor is ELN-LIBRARY-ENTRY',async t=>{
  const cases=[['default',{default:'./dist/index.js',elnor:'./src/index.ts'},false],['default',{default:'./dist/index.js',elnor:'./src/index.ts'},true],
    ['import',{import:'./dist/index.js',elnor:'./src/index.ts'},false],['browser',{browser:'./dist/index.js',elnor:'./src/index.ts'},false]];
  for(const [won,entry,declarations] of cases)await t.test(`${won} first${declarations?', with dist/index.d.ts':''}`,t=>{
    const f=libraryProject(t);
    f.library('my-kit',{exports:{'.':entry}},{'src/index.ts':'export {};\n','dist/index.js':'export {};\n',...(declarations?{'dist/index.d.ts':'export {};\n'}:{})});
    assertError(classify(f,'my-kit'),'ELN-LIBRARY-ENTRY','my-kit',`"${won}"`,'./dist/index.js','"elnor" first');
  });
});

test('elnor nested under or around a runtime condition classifies as library',async t=>{
  for(const entry of [{elnor:{default:'./src/index.ts'}},{import:{elnor:'./src/index.ts'}},{browser:{elnor:'./src/index.ts'}}])
    await t.test(JSON.stringify(entry),t=>{
      const f=libraryProject(t),dir=f.library('my-kit',{exports:{'.':entry}});
      const result=classify(f,'my-kit');
      assert.equal(result.kind,'library',JSON.stringify(result));assert.equal(result.file,path.join(real(dir),'src','index.ts'));
    });
});

test('a specifier that is not bare is not classified',t=>{
  const f=libraryProject(t);
  for(const specifier of ['./lib.ts','../x.ts','/abs.ts','#internal','node:fs','https://example.com/x.js','C:/x.ts'])
    assert.equal(classify(f,specifier),undefined,specifier);
});

test('a .ts index in a package without type module is refused',t=>{
  const f=libraryProject(t);
  f.library('cjs-kit',{type:undefined});
  assertError(classify(f,'cjs-kit'),'ELN-LIBRARY-ENTRY','cjs-kit','"type": "module"');
  f.library('mts-kit',{type:undefined,exports:{'.':{elnor:'./src/index.mts'}}},{'src/index.mts':'export {};\n'});
  assert.equal(classify(f,'mts-kit').kind,'library');
});

test('a subpath without elnor in a library package is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{exports:{'.':{elnor:'./src/index.ts'},'./legacy':{default:'./dist/legacy.js'}}},{'src/index.ts':'export {};\n','dist/legacy.js':'export {};\n'});
  assertError(classify(f,'my-kit/legacy'),'ELN-LIBRARY-ENTRY','my-kit','./legacy','elnor');
  assertError(classify(f,'my-kit/internal'),'ELN-LIBRARY-ENTRY','my-kit','./internal');
});

test('elnor nested under a condition Elnor does not use is ELN-LIBRARY-ENTRY naming it',t=>{
  const f=libraryProject(t);
  f.library('node-kit',{exports:{'.':{node:{elnor:'./src/index.ts'}}}});
  assertError(classify(f,'node-kit'),'ELN-LIBRARY-ENTRY','node-kit','nested under "node"','a condition Elnor does not use');
  f.library('null-kit',{exports:{'.':{elnor:null}}});
  const refused=classify(f,'null-kit');
  assertError(refused,'ELN-LIBRARY-ENTRY','null-kit','leads to no file');
  assert.doesNotMatch(refused.message,/nested under/);
});

// TypeScript reads package.json leniently (comments, trailing commas); Node
// refuses it. A library's manifest TypeScript reads must therefore be strict
// JSON, or types and runtime would split; an ordinary package keeps its path.
test('a library package.json that is not strict JSON is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t);
  const manifest=name=>JSON.stringify({name,version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}},null,2);
  const comma=f.library('comma-kit');
  fs.writeFileSync(path.join(comma,'package.json'),manifest('comma-kit').replace(/\n}$/,',\n}'));
  assertError(classify(f,'comma-kit'),'ELN-LIBRARY-ENTRY','comma-kit','package.json is not valid JSON','line 12, column 4');
  const commented=f.library('comment-kit');
  fs.writeFileSync(path.join(commented,'package.json'),'// a library\n'+manifest('comment-kit'));
  assertError(classify(f,'comment-kit'),'ELN-LIBRARY-ENTRY','comment-kit','package.json is not valid JSON','line 1, column 1');
  // An ordinary package with the same flaw, or a manifest nothing can read,
  // is no library; the build cannot read it either (esbuild refuses a
  // package.json that is not JSON), so its import is ELN-PACKAGE-RESOLVE.
  const plain=f.library('plain',{exports:'./index.js',peerDependencies:undefined},{'index.js':''});
  fs.writeFileSync(path.join(plain,'package.json'),'{"name": "plain", "exports": "./index.js",}');
  assertError(classify(f,'plain'),'ELN-PACKAGE-RESOLVE','in development and production: its package.json is not valid JSON');
  const broken=f.library('broken',{},{});
  fs.writeFileSync(path.join(broken,'package.json'),'{"name": "broken", "exports": {"elnor": ');
  assertError(classify(f,'broken'),'ELN-PACKAGE-RESOLVE','its package.json is not valid JSON');
});

test('a missing elnor peer is ELN-LIBRARY-VERSION',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{peerDependencies:{react:'*'}});
  assertError(classify(f,'my-kit'),'ELN-LIBRARY-VERSION','my-kit','peerDependencies','elnor');
});

test('an optional elnor peer counts',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{peerDependenciesMeta:{elnor:{optional:true}}});
  assert.equal(classify(f,'my-kit').kind,'library');
});

test('an unsatisfied range is ELN-LIBRARY-VERSION naming range and version',t=>{
  const f=libraryProject(t,{peer:'^9.0.0'});
  f.library('my-kit');
  assertError(classify(f,'my-kit',{version:'0.0.4'}),'ELN-LIBRARY-VERSION','my-kit','^9.0.0','0.0.4');
});

test('an invalid range is ELN-LIBRARY-VERSION quoting it',t=>{
  const f=libraryProject(t,{peer:'workspace:^'});
  f.library('my-kit');
  assertError(classify(f,'my-kit'),'ELN-LIBRARY-VERSION','my-kit','"workspace:^"');
});

test('a prerelease Elnor satisfies a range that includes it',t=>{
  const f=libraryProject(t,{peer:'>=0.0.4'});
  f.library('my-kit');
  assert.equal(classify(f,'my-kit',{version:'0.1.0-beta.1'}).kind,'library');
  assertError(classify(f,'my-kit',{version:'0.0.4-beta.1'}),'ELN-LIBRARY-VERSION','0.0.4-beta.1');
});

test('the version verdict is cached per package directory for the run',t=>{
  const f=libraryProject(t);
  const dir=f.library('my-kit',{exports:{'.':{elnor:'./src/index.ts'},'./forms':{elnor:'./src/forms.ts'}}},{'src/index.ts':'export {};\n','src/forms.ts':'export {};\n'});
  const cache=new Map();
  assert.equal(classifySpecifier('my-kit',f.importer,{host:ts.sys,cache}).kind,'library');
  // A manifest changed during the run is not read again (TypeScript still
  // reads its exports, which do not change here).
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({...manifest,peerDependencies:{elnor:'^99.0.0'}}));
  assert.equal(classifySpecifier('my-kit/forms',f.importer,{host:ts.sys,cache}).kind,'library');
  assert.deepEqual([...cache.keys()],[real(dir)]);
});

// A package may name itself through its exports, so the classifier reads
// the importer's package scope's manifest, as Node does, to know its name:
// once a run for a scope, whatever the specifiers and the importers' own
// directories in it, and it records the scope in the run's cache only where
// the name is its own.
test('the importer\'s package scope is read once a run, and recorded only for its own name',t=>{
  const f=libraryProject(t);
  const dir=f.library('my-kit');
  const deep=f.write('app/deep/main.ts','export {};\n'),reads=[],cache=new Map();
  const host={...ts.sys,readFile:file=>{reads.push(path.resolve(file));return ts.sys.readFile(file);}};
  // Names no package installs: only the scope's own manifest is read, once.
  for(const [specifier,importer] of [['missing',f.importer],['other-missing',f.importer],['missing',deep],['third',deep]])
    assert.equal(classifySpecifier(specifier,importer,{host,cache}).absent,true);
  assert.deepEqual(reads,[path.join(f.app,'package.json')]);
  classifySpecifier('my-kit',f.importer,{host,cache});classifySpecifier('my-kit',deep,{host,cache});
  assert.deepEqual([...cache.keys()],[real(dir)]);
});

// TypeScript takes the first array element whose file exists, with its own
// conditions (types among them); Node, and Elnor's reader, the first that
// resolves for the conditions asked. A types-only element ahead of the elnor
// one makes them name two files.
test('TypeScript and the exports reader must agree',t=>{
  const f=libraryProject(t);
  f.library('split-kit',{exports:{'.':[{types:'./src/index.d.ts'},{elnor:'./src/index.ts'}]}},{'src/index.ts':'export {};\n','src/index.d.ts':'export {};\n'});
  assertError(classify(f,'split-kit'),'ELN-LIBRARY-ENTRY','split-kit','index.d.ts','./src/index.ts');
  // Where both read the same file: a pattern, an array and nested conditions.
  const dir=f.library('kit',{exports:{
    '.':{elnor:'./src/index.ts',types:'./src/index.d.ts',default:'./dist/index.js'},
    './list':[{elnor:'./src/list.ts'},'./dist/list.js'],
    './parts/*':{elnor:'./src/parts/*.ts'},
  }},{'src/index.ts':'export {};\n','src/index.d.ts':'export {};\n','src/list.ts':'export {};\n','src/parts/a.ts':'export {};\n','dist/index.js':'','dist/list.js':''});
  for(const [specifier,file] of [['kit','src/index.ts'],['kit/list','src/list.ts'],['kit/parts/a','src/parts/a.ts']]){
    const result=classify(f,specifier);
    assert.equal(result.kind,'library',JSON.stringify(result));assert.equal(result.file,path.join(real(dir),...file.split('/')));
  }
});

test('a linked library classifies by its real path',t=>{
  const f=libraryProject(t),source=f.library('my-kit',{},undefined,'workspace/my-kit');
  const link=path.join(f.app,'node_modules','my-kit');
  fs.mkdirSync(path.dirname(link),{recursive:true});
  try{fs.symlinkSync(source,link,process.platform==='win32'?'junction':'dir');}
  catch(error){skipForEnvironment(t,import.meta.url,`this platform does not create the link: ${error.code}`);return;}
  const cache=new Map(),result=classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
  assert.deepEqual(result,{kind:'library',file:path.join(real(source),'src','index.ts'),packageDir:real(source),packageName:'my-kit',subpath:'.'});
  assert.deepEqual(libraryOf(result.file,{cache}),{packageDir:real(source),packageName:'my-kit'});
});

// A library's source stays inside its package directory: an index that a
// link inside the package leads out of it is refused, naming the link, and
// so is a relative path a library's file writes that leaves the package,
// to another package, to a package installed inside it, or anywhere else.
test('a library index behind a link that leaves the package is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t),dir=f.library('my-kit',{},{});
  f.write('outside/index.ts','export const value = 1;\n');
  const link=path.join(dir,'src');
  try{fs.symlinkSync(path.join(f.root,'outside'),link,process.platform==='win32'?'junction':'dir');}
  catch(error){skipForEnvironment(t,import.meta.url,`this platform does not create the link: ${error.code}`);return;}
  // The link only, before the project is removed.
  try{
    const cache=new Map(),result=classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
    assertError(result,'ELN-LIBRARY-ENTRY','leaves my-kit',`it names src/index.ts, where src is a link to ${path.join(real(f.root),'outside')}, outside the package's directory`);
    assert.equal(libraryOf(path.join(real(f.root),'outside','index.ts'),{cache}),undefined);
  }finally{removeLink(link);}
});
test('a relative path a library\'s file writes that leaves its package is ELN-LIBRARY-ENTRY',t=>{
  const f=libraryProject(t),dir=real(f.library('my-kit',{},{'src/index.ts':'export {};\n','src/deep/a.ts':'export {};\n','node_modules/dep/index.ts':'export {};\n'}));
  const cache=new Map(),index=path.join(dir,'src','index.ts');
  assert.equal(libraryEscape('../../other/inner.ts',index,{cache}),undefined,'no library of the run yet');
  classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
  for(const inside of ['./deep/a.ts','./Button.eln','../package.json'])assert.equal(libraryEscape(inside,index,{cache}),undefined,inside);
  assert.equal(libraryEscape('my-kit/other',index,{cache}),undefined,'a bare name is no path');
  assert.equal(libraryEscape('../../other/inner.ts',f.importer,{cache}),undefined,'the application is no library');
  assertError({kind:'error',...libraryEscape('../../other/inner.ts',index,{cache})},'ELN-LIBRARY-ENTRY','my-kit',"'../../other/inner.ts' leaves it (it names ../other/inner.ts, outside the package's directory)",'import another package by its name');
  assertError({kind:'error',...libraryEscape('../../../Own.eln',index,{cache})},'ELN-LIBRARY-ENTRY','it names ../../Own.eln');
  assertError({kind:'error',...libraryEscape('../node_modules/dep/index.ts',index,{cache})},'ELN-LIBRARY-ENTRY','it names node_modules/dep/index.ts, a file of a package installed inside it');
});

// One test decides: the file a reference resolves, by its real path. A link
// inside the library that leads out of the package is an escape whether the
// path names the file or TypeScript's name for its output, and whether a
// directory or the file itself is the link; a triple-slash reference is
// held as an import is; and a path that only reads as leaving the package
// and leads back into it is inside.
test('a library\'s escape is decided from the file a reference resolves',t=>{
  const f=libraryProject(t),dir=real(f.library('my-kit',{},{'src/index.ts':'export {};\n','src/own.ts':'export {};\n','lib/deep.ts':'export {};\n','src/globals.d.ts':'export {};\n'}));
  f.write('app/node_modules/other/inner.ts','export const inner = 1;\n');f.write('app/node_modules/other/glob.d.ts','type Glob = string;\n');
  const links=[];
  const link=(target,at,type=process.platform==='win32'?'junction':'dir')=>{fs.symlinkSync(target,at,type);links.push(at);};
  try{
    link(path.join(f.app,'node_modules','other'),path.join(dir,'src','out'));
    link(path.join(dir,'lib'),path.join(dir,'src','alias'));
  }catch(error){for(const made of links)removeLink(made);skipForEnvironment(t,import.meta.url,`this platform does not create the link: ${error.code}`);return;}
  try{
    const cache=new Map(),index=path.join(dir,'src','index.ts');
    classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
    const outside=`where src/out is a link to ${path.join(real(f.app),'node_modules','other')}, outside the package's directory`;
    for(const written of ['./out/inner.ts','./out/inner.js','./out/missing.js'])
      assertError({kind:'error',...libraryEscape(written,index,{cache})},'ELN-LIBRARY-ENTRY',`'${written}' leaves it (it names src/${written.slice(2)}, ${outside})`);
    for(const inside of ['./own.js','./own.ts','./alias/deep.js','./alias/deep.ts','../../my-kit/src/own.ts'])assert.equal(libraryEscape(inside,index,{cache}),undefined,inside);
    // A reference path, written with or without ./ before it.
    for(const written of ['./out/glob.d.ts','out/glob.d.ts','../../other/glob.d.ts'])
      assertError({kind:'error',...libraryEscape(written,index,{cache,reference:true})},'ELN-LIBRARY-ENTRY',`'${written}' leaves it`);
    for(const inside of ['./globals.d.ts','globals.d.ts'])assert.equal(libraryEscape(inside,index,{cache,reference:true}),undefined,inside);
    assert.equal(libraryEscape('out/glob.d.ts',index,{cache}),undefined,'a bare name is no path of an import');
  }finally{for(const made of links)removeLink(made);}
});

// The references held are those the library's own package answers for: a
// path, a name its "imports" map, and its own name for a subpath of
// itself. Another package's name is that package's to answer.
test('a library\'s escape holds a name of its "imports", an absolute path and its own name, and no other package\'s name',t=>{
  const f=libraryProject(t);
  const dir=real(f.library('my-kit',{imports:{'#in':'./src/out/inner.ts','#own':'./src/own.ts','#dep':'other','#inside':'dep'},exports:{'.':{elnor:'./src/index.ts'},'./sub':{elnor:'./src/out/inner.ts'},'./own':{elnor:'./src/own.ts'}}},
    {'src/index.ts':'export {};\n','src/own.ts':'export {};\n'}));
  f.write('app/node_modules/other/package.json','{"name":"other","version":"1.0.0","type":"module","exports":{".":"./inner.ts"}}\n');
  const outer=f.write('app/node_modules/other/inner.ts','export const inner = 1;\n');
  const link=path.join(dir,'src','out');
  try{fs.symlinkSync(path.join(f.app,'node_modules','other'),link,process.platform==='win32'?'junction':'dir');}
  catch(error){skipForEnvironment(t,import.meta.url,`this platform does not create the link: ${error.code}`);return;}
  try{
    const cache=new Map(),index=path.join(dir,'src','index.ts');
    classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
    const outside=`it names src/out/inner.ts, where src/out is a link to ${path.join(real(f.app),'node_modules','other')}, outside the package's directory`;
    for(const written of ['#in','my-kit/sub'])assertError({kind:'error',...libraryEscape(written,index,{cache})},'ELN-LIBRARY-ENTRY',`'${written}' leaves it (${outside})`);
    const absolute=real(outer).split(path.sep).join('/');
    assertError({kind:'error',...libraryEscape(absolute,index,{cache})},'ELN-LIBRARY-ENTRY',`'${absolute}' leaves it`,"outside the package's directory");
    for(const inside of ['#own','my-kit/own','my-kit',path.join(dir,'src','own.ts').split(path.sep).join('/')])assert.equal(libraryEscape(inside,index,{cache}),undefined,inside);
    for(const named of ['other','other/inner.ts','#missing','node:fs','https://example.com/x.js'])assert.equal(libraryEscape(named,index,{cache}),undefined,named);
    // A name "imports" map to another package's name is that package's,
    // installed beside the library or inside it.
    f.write('app/node_modules/my-kit/node_modules/dep/package.json','{"name":"dep","version":"1.0.0","type":"module","exports":{".":"./index.ts"}}\n');
    f.write('app/node_modules/my-kit/node_modules/dep/index.ts','export const dep = 1;\n');
    for(const named of ['#dep','#inside'])assert.equal(libraryEscape(named,index,{cache}),undefined,named);
    assert.equal(libraryEscape('#in',f.importer,{cache}),undefined,'the application is no library');
  }finally{removeLink(link);}
});

test('libraryOf answers from the run\'s library imports',t=>{
  const f=libraryProject(t);
  const kit=f.library('my-kit',{},{'src/index.ts':'export {};\n','src/Button.eln':'','node_modules/dep/index.js':''});
  const plain=f.library('plain',{exports:'./index.js',peerDependencies:undefined},{'index.js':''});
  const inner=f.library('inner',{},undefined,'app/node_modules/my-kit/node_modules/inner');
  const cache=new Map();
  assert.equal(libraryOf(path.join(real(kit),'src','Button.eln'),{cache}),undefined,'nothing classified yet');
  classifySpecifier('my-kit',f.importer,{host:ts.sys,cache});
  classifySpecifier('plain',f.importer,{host:ts.sys,cache});
  assert.deepEqual(libraryOf(path.join(real(kit),'src','Button.eln'),{cache}),{packageDir:real(kit),packageName:'my-kit'});
  assert.equal(libraryOf(path.join(real(plain),'index.js'),{cache}),undefined,'an ordinary package');
  assert.equal(libraryOf(path.join(real(kit),'node_modules','dep','index.js'),{cache}),undefined,'a dependency inside the library');
  assert.equal(libraryOf(path.join(f.app,'main.ts'),{cache}),undefined);
  // A library its library imports, from the library's own directory.
  const nested=classifySpecifier('inner',path.join(real(kit),'src','index.ts'),{host:ts.sys,cache});
  assert.equal(nested.kind,'library',JSON.stringify(nested));assert.equal(nested.packageDir,real(inner));
  assert.deepEqual(libraryOf(path.join(real(inner),'src','index.ts'),{cache}),{packageDir:real(inner),packageName:'inner'});
});

test('libraryPortableName names a library file by its package',()=>{
  const packageDir=path.resolve('/x/node_modules/@acme/kit');
  assert.equal(libraryPortableName(path.join(packageDir,'src','forms','Field.eln'),{packageDir,packageName:'@acme/kit'}),'@acme/kit/src/forms/Field.eln');
});

// An ordinary package whose module, the one a bare import resolves to, leads
// to a Surface file of its own, written there or through the relative imports
// it writes inside the package, is ELN-PACKAGE-SURFACE at the import, naming
// the first .eln specifier found depth first in source order by package.
// So is a package that names itself through its exports. A package with no
// Surface file stays a package.
test('an ordinary package that leads to a Surface file is ELN-PACKAGE-SURFACE',t=>{
  const f=libraryProject(t);
  const plain={exports:{'.':'./src/index.ts'},peerDependencies:undefined};
  f.library('plain-kit',plain,{'src/index.ts':'export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n','src/Badge.eln':'component Badge() {\n  ui {\n    span "b"\n  }\n}\n'});
  const surfaced=classify(f,'plain-kit');
  assert.equal(surfaced.kind,'error');
  assert.equal(surfaced.code,'ELN-PACKAGE-SURFACE');
  assert.equal(surfaced.message,'plain-kit contains Surface components (plain-kit/src/Badge.eln) but is not an Elnor library; add an "elnor" condition to its exports and elnor to its peerDependencies');
  f.library('deep-kit',plain,{'src/index.ts':'import "./side.ts";\nexport {helper} from "./util.ts";\n','src/side.ts':'export const side = 1;\n',
    'src/util.ts':'export {default as First} from "./widgets/First.eln";\nexport {default as Second} from "../Second.eln";\nexport const helper = 1;\n'});
  assertError(classify(f,'deep-kit'),'ELN-PACKAGE-SURFACE','(deep-kit/src/widgets/First.eln)');
  f.library('ts-kit',plain,{'src/index.ts':'export const size = 1;\n'});
  assert.equal(classify(f,'ts-kit').kind,'package');
  // Through its own exports, with no link: the application is the package.
  f.write('app/package.json',JSON.stringify({name:'self-kit',type:'module',exports:{'.':'./src/index.ts'}}));
  f.write('app/src/index.ts','export {default as Badge} from "./Badge.eln";\n');
  assertError(classify(f,'self-kit'),'ELN-PACKAGE-SURFACE','self-kit contains Surface components (self-kit/src/Badge.eln)');
});

// A file under a node_modules directory inside the package belongs to
// another package: the walk neither names it nor goes through it.
test('the walk for Surface files stays out of the package\'s own node_modules',t=>{
  const f=libraryProject(t);
  const plain={exports:{'.':'./src/index.ts'},peerDependencies:undefined},badge='component Badge() {\n  ui {\n    span "b"\n  }\n}\n';
  f.library('nest-kit',plain,{'src/index.ts':'export {default as Badge} from "../node_modules/inner/Badge.eln";\nexport {inner} from "../node_modules/inner/index.ts";\nexport const size = 1;\n',
    'node_modules/inner/index.ts':'export {default as Deep} from "./Deep.eln";\nexport const inner = 1;\n','node_modules/inner/Badge.eln':badge,'node_modules/inner/Deep.eln':badge});
  assert.equal(classify(f,'nest-kit').kind,'package');
});

// A package scope names itself only through its exports, as Node and
// TypeScript find it: with no exports, an installed package of the scope's
// name is the one imported.
test('a package scope with no exports does not name itself',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{},{'src/index.ts':'export {default as Button} from "./Button.eln";\n','src/Button.eln':'component Button() {\n  ui {\n    span "b"\n  }\n}\n'});
  f.write('app/package.json','{"name":"my-kit","type":"module"}');
  f.write('app/src/Button.eln','component Button() {\n  ui {\n    span "own"\n  }\n}\n');
  const result=classify(f,'my-kit');
  assert.equal(result.kind,'library',JSON.stringify(result));
  assert.ok(!result.own);
  assert.equal(result.packageDir,real(path.join(f.app,'node_modules/my-kit')));
});

// A scope whose exports do not list the subpath imported refuses its own
// name, as Node does (ERR_PACKAGE_PATH_NOT_EXPORTED), with the planner's
// error for a package it cannot resolve; a subpath it lists is its own.
test('a package scope whose exports lack the subpath refuses its own name',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{},{'src/index.ts':'export {default as Button} from "./Button.eln";\n','src/Button.eln':'component Button() {\n  ui {\n    span "b"\n  }\n}\n'});
  f.write('app/package.json','{"name":"my-kit","type":"module","exports":{"./other":"./other.ts"}}');
  f.write('app/other.ts','export const o = 1;\n');
  const result=classify(f,'my-kit');
  assertError(result,'ELN-PACKAGE-RESOLVE');
  assert.equal(result.message,`Cannot resolve package 'my-kit' from ${real(f.app)}; is it installed?`);
  const other=path.join(real(f.app),'other.ts');
  assert.deepEqual(classify(f,'my-kit/other'),{kind:'package',entries:{development:other,production:other}});
});

// The walk is the classifier's, kept in the run's cache by package
// directory: a second import of the package, from another directory, walks
// nothing again in that run; a new cache, a new run, walks again.
test('the walk for Surface files is done once a package directory and run',t=>{
  const f=libraryProject(t);
  f.library('plain-kit',{exports:{'.':'./src/index.ts'},peerDependencies:undefined},{'src/index.ts':'export {default as Badge} from "./Badge.eln";\n'});
  const other=f.write('app/deep/main.ts','export {};\n'),cache=new Map();
  const before=surfaceWalkCount();
  classifySpecifier('plain-kit',f.importer,{host:ts.sys,cache});
  classifySpecifier('plain-kit',other,{host:ts.sys,cache});
  assert.equal(surfaceWalkCount()-before,1);
  classifySpecifier('plain-kit',f.importer,{host:ts.sys,cache:new Map()});
  assert.equal(surfaceWalkCount()-before,2);
});

test('an editor query samples package walk timestamps and classification state together',t=>{
  const f=libraryProject(t);
  f.library('plain',{exports:{'.':{types:'./index.d.ts',default:'./index.js'}},peerDependencies:undefined},{
    'index.d.ts':'export declare const x: number;', 'index.js':'export const x = 1;'
  });
  const dir=path.join(real(f.app),'node_modules','plain');
  const manifest=path.join(dir,'package.json'),types=path.join(dir,'index.d.ts');
  const view={store:new Map(),checked:true},cache=shareSurfaceWalks(new Map(),view);
  // Keep the host's own existence checks separate from the classifier's stats.
  const stat=fs.statSync,host={...ts.sys,fileExists:file=>stat(file,{throwIfNoEntry:false})?.isFile()??false};
  const seen=[];
  t.mock.method(fs,'statSync',function(file,...args){
    if(file===manifest||file===types)seen.push(file);
    return stat(file,...args);
  });
  assert.equal(sameRealPaths(()=>classifySpecifier('plain',f.importer,{host,cache})).kind,'package');
  assert.deepEqual(seen.sort(),[manifest,types].sort());
  fs.writeFileSync(types,'export {default} from "./Badge.eln";');
  assert.equal(sameRealPaths(()=>inputsChanged(view)),true);
});

// What an import classifies as is a fact of the disk, kept in the view the
// run's caches share: a second cache of the view, such as an editor's next
// revision, decides nothing again, and records its own libraries. A view
// that is checked tells when a path a classification read changed.
test('caches that share a view of the disk classify an import once',t=>{
  const f=libraryProject(t);
  f.library('my-kit',{},{'src/index.ts':'export const a = 1;\n'});
  f.library('plain',{exports:{'.':'./index.js'},peerDependencies:undefined},{'index.js':'export const b = 1;\n'});
  const view={store:new Map(),checked:true},first=shareSurfaceWalks(new Map(),view),second=shareSurfaceWalks(new Map(),view);
  const before=classificationCount();
  assert.equal(classifySpecifier('my-kit',f.importer,{host:ts.sys,cache:first}).kind,'library');
  assert.equal(classifySpecifier('plain',f.importer,{host:ts.sys,cache:first}).kind,'package');
  const decided=classificationCount()-before;
  assert.ok(decided>0);
  assert.equal(classifySpecifier('plain',f.importer,{host:ts.sys,cache:second}).kind,'package');
  assert.equal(classificationCount()-before,decided);
  // The library is the first cache's until the second classifies it.
  const index=path.join(real(f.app),'node_modules','my-kit','src','index.ts');
  assert.equal(libraryOf(index,{cache:second}),undefined);
  assert.equal(classifySpecifier('my-kit',f.importer,{host:ts.sys,cache:second}).kind,'library');
  assert.equal(libraryOf(index,{cache:second}).packageName,'my-kit');
  assert.equal(classificationCount()-before,decided);
  assert.equal(inputsChanged(view),false);
  fs.writeFileSync(path.join(f.app,'node_modules','plain','package.json'),JSON.stringify({name:'plain',version:'1.0.0',exports:{'.':'./gone.js'}}));
  assert.equal(inputsChanged(view),true);
});

// The candidates of a resolution name many paths below a directory that is
// not there. A checked view records the highest directory that is missing
// in their place: nothing appears below it before it does.
test('a checked view records a missing directory for the paths looked for below it',t=>{
  const f=libraryProject(t);
  const view={store:new Map(),checked:true},cache=shareSurfaceWalks(new Map(),view);
  assert.equal(classifySpecifier('absent/deep/file.js',f.importer,{host:ts.sys,cache}).code,'ELN-PACKAGE-RESOLVE');
  const modules=path.join(real(f.app),'node_modules'),inputs=classificationInputs(cache);
  assert.equal(fs.existsSync(modules),false);
  assert.deepEqual(inputs.filter(({file})=>file.startsWith(modules)).map(({file,kind})=>[file,kind]),[[modules,'directory']]);
  assert.equal(inputsChanged(view),false);
  fs.mkdirSync(path.join(modules,'absent'),{recursive:true});
  assert.equal(inputsChanged(view),true);
});
