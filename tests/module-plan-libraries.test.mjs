import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createModulePlanner} from '../src/module-plan.mjs';
import {projectHash,projectPath,libraryFileName} from '../src/source-identity.mjs';
import {kitProject} from './package-fixtures.mjs';

const real=file=>fs.realpathSync.native(file);

test('a library import resolves to the library\'s index as a local module',t=>{
  const f=kitProject(t),dir=f.kit(),planner=createModulePlanner(undefined,{root:f.app});
  assert.deepEqual(planner.resolve('my-kit',f.entry),{file:real(path.join(dir,'src/index.ts'))});
  assert.deepEqual(planner.resolve('my-kit/forms',f.entry),{file:real(path.join(dir,'src/forms/index.ts'))});
  // An ordinary package keeps its path.
  assert.equal(planner.resolve('fake-esm',f.entry).package,true);
});

test('a library classification error is the planner\'s error at the import',t=>{
  const f=kitProject(t);f.kit({manifest:{peerDependencies:{elnor:'^0.0.0-never'}}});
  const planner=createModulePlanner(undefined,{root:f.app});
  const resolved=planner.resolve('my-kit',f.entry);
  assert.equal(resolved.code,'ELN-LIBRARY-VERSION');assert.match(resolved.message,/my-kit/);
  const included=planner.include('my-kit',f.entry,{line:1,start:21,length:8});
  assert.deepEqual(included.errors.map(error=>[error.code,error.line]),[['ELN-LIBRARY-VERSION',1]]);
  f.kit({manifest:{exports:{'.':{import:'./src/index.ts',elnor:'./src/index.ts'}}}});
  assert.equal(createModulePlanner(undefined,{root:f.app}).resolve('my-kit',f.entry).code,'ELN-LIBRARY-ENTRY');
});

test('a library module is planned with the local rules and named by its package',t=>{
  const f=kitProject(t),dir=f.kit({files:{
    'src/index.ts':'import {greet} from "fake-esm";\nexport {default as Button} from "./Button.eln";\nexport {Field} from "./forms/index.ts";\nexport const welcome = greet("kit");\n'}});
  const planner=createModulePlanner(undefined,{root:f.app});
  const included=planner.include('my-kit',f.entry);
  assert.deepEqual(included.errors,[]);
  const files=planner.files(),index=real(path.join(dir,'src/index.ts'));
  assert.equal(files.size,1,[...files.keys()].join('\n'));
  const [[name,code]]=[...files];
  // The library's own bare import is a package import from the library's directory.
  const [record]=planner.packages();
  assert.equal(record.specifier,'fake-esm');assert.equal(path.resolve(record.resolveDir),path.dirname(index));
  assert.ok(code.includes(JSON.stringify('elnor-package:'+record.id)),code);
  // Its re-exported components are markers that name them by package.
  assert.match(code,/"my-kit\/src\/Button\.eln"/);assert.match(code,/"my-kit\/src\/forms\/Field\.eln"/);
  assert.doesNotMatch(code,/node_modules/);
  assert.equal(included.path,'./'+name);
  assert.notEqual(path.basename(name,'.mjs'),projectHash(index,f.app),'A library file is not named by its place in the project');
});

test('a .js or .mjs module reached inside a library is ELN-LIBRARY-ENTRY',t=>{
  for(const extension of ['js','mjs']){
    const f=kitProject(t);
    f.kit({files:{'src/index.ts':`export {helper} from "./util.${extension}";\n`,[`src/util.${extension}`]:'export const helper = "h";\n'}});
    const errors=createModulePlanner(undefined,{root:f.app}).include('my-kit',f.entry).errors;
    assert.deepEqual(errors.map(error=>[error.code,path.basename(error.file),error.line]),[['ELN-LIBRARY-ENTRY','index.ts',1]]);
    assert.match(errors[0].message,new RegExp(`util\\.${extension}`));
  }
  // A .js specifier TypeScript resolves to a .ts module is a TypeScript module.
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {helper} from "./util.js";\n','src/util.ts':'export const helper = "h";\n'}});
  assert.deepEqual(createModulePlanner(undefined,{root:f.app}).include('my-kit',f.entry).errors,[]);
});

test('a library reached from two importers is one module',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export const kitName = "my-kit";\n'}});
  f.write('app/lib.ts','export {kitName} from "my-kit";\n');
  const planner=createModulePlanner(undefined,{root:f.app});
  const direct=planner.include('my-kit',f.entry),through=planner.include('./lib.ts',f.entry);
  assert.deepEqual([...direct.errors,...through.errors],[]);
  const files=planner.files();
  assert.equal(files.size,2);
  const reexport=files.get(through.path.slice(2));
  assert.ok(reexport.includes(JSON.stringify('./'+path.posix.basename(direct.path))),reexport);
});

test('the copy a bare import resolves to from the root is plain, every other has its version and place',t=>{
  const f=kitProject(t),top=f.kit(),nested=f.kit({at:'app/node_modules/other/node_modules/my-kit'});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\nexport const other = 1;\n'}});
  const libraries=new Map(),planner=createModulePlanner(undefined,{root:f.app,libraries});
  assert.deepEqual([...planner.include('my-kit',f.entry).errors,...planner.include('other',f.entry).errors],[]);
  const hash=place=>createHash('sha256').update(place).digest('hex').slice(0,8);
  assert.deepEqual([top,nested].map(dir=>projectPath(real(path.join(dir,'src/Button.eln')),f.app,{libraries})),
    ['my-kit/src/Button.eln',`my-kit@1.0.0+${hash('node_modules/other/node_modules/my-kit')}/src/Button.eln`]);
  // A name never hashes where the project lives: without a root there is none.
  assert.throws(()=>libraryFileName(real(path.join(top,'src/Button.eln')),{libraries}),/root/);
});

test('a version that is not semver-like is left out of a copy\'s name',t=>{
  const hash=place=>createHash('sha256').update(place).digest('hex').slice(0,8);
  for(const [first,second] of [['1.0.0/evil','2.0.0'],['*/x','1.0.0']]){
    const f=kitProject(t),top=f.kit({version:first}),nested=f.kit({at:'app/node_modules/other/node_modules/my-kit',version:second});
    f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\nexport const other = 1;\n'}});
    const libraries=new Map(),planner=createModulePlanner(undefined,{root:f.app,libraries});
    assert.deepEqual([...planner.include('my-kit',f.entry).errors,...planner.include('other',f.entry).errors],[]);
    assert.deepEqual([top,nested].map(dir=>projectPath(real(path.join(dir,'src/Button.eln')),f.app,{libraries})),
      ['my-kit/src/Button.eln',`my-kit@${second}+${hash('node_modules/other/node_modules/my-kit')}/src/Button.eln`]);
    // A nested copy whose version is not semver-like has its place alone.
    const odd=kitProject(t),plain=odd.kit(),inner=odd.kit({at:'app/node_modules/other/node_modules/my-kit',version:first});
    odd.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\nexport const other = 1;\n'}});
    const cache=new Map(),own=createModulePlanner(undefined,{root:odd.app,libraries:cache});
    assert.deepEqual([...own.include('my-kit',odd.entry).errors,...own.include('other',odd.entry).errors],[]);
    assert.deepEqual([plain,inner].map(dir=>projectPath(real(path.join(dir,'src/Button.eln')),odd.app,{libraries:cache})),
      ['my-kit/src/Button.eln',`my-kit+${hash('node_modules/other/node_modules/my-kit')}/src/Button.eln`]);
  }
});

test('two copies of a library are named apart by version and place',t=>{
  const hash=place=>createHash('sha256').update(place).digest('hex').slice(0,8);
  const f=kitProject(t),top=f.kit(),nested=f.kit({at:'app/node_modules/other/node_modules/my-kit',version:'2.0.0'});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\nexport const other = 1;\n'}});
  const libraries=new Map(),planner=createModulePlanner(undefined,{root:f.app,libraries});
  const first=planner.include('my-kit',f.entry),second=planner.include('other',f.entry);
  assert.deepEqual([...first.errors,...second.errors],[]);
  const files=[top,nested].map(dir=>real(path.join(dir,'src/Button.eln')));
  assert.deepEqual(files.map(file=>projectPath(file,f.app,{libraries})),['my-kit/src/Button.eln',`my-kit@2.0.0+${hash('node_modules/other/node_modules/my-kit')}/src/Button.eln`]);
  // A package the run holds one copy of keeps its plain name.
  assert.equal(projectPath(real(path.join(f.app,'node_modules/other/src/index.ts')),f.app,{libraries}),'other/src/index.ts');
  assert.notEqual(projectHash(files[0],f.app,{libraries}),projectHash(files[1],f.app,{libraries}));
  // Files of no library keep their names.
  assert.equal(projectPath(f.entry,f.app,{libraries}),'App.eln');
  assert.equal(projectHash(f.entry,f.app,{libraries}),projectHash(f.entry,f.app));
  assert.equal(projectPath(files[0],f.app),'node_modules/my-kit/src/Button.eln','Without the run\'s libraries a file is named by its place');
});
