import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkSurfaceProject} from '../src/project-check.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {classifySpecifier} from '../src/component-library.mjs';
import {libraryFileName} from '../src/source-identity.mjs';
import {kitProject} from './package-fixtures.mjs';
import {heedsCase} from './file-system-fixture.mjs';
import {getTs} from '../src/typescript.mjs';

// Elnor's TypeScript, the one the language service checks with.
const ts=getTs();

const real=file=>fs.realpathSync.native(file);
const check=(f,options={})=>checkSurfaceProject(f.entry,{outputDir:f.checkOutputDir,...options});
// What the Surface language service reports in a Surface file of the project,
// opened as the editor opens it.
function editor(t,f,file=f.entry){
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(file,fs.readFileSync(file,'utf8'));
  return service.diagnostics(file);
}
// What two tools agree on: code, place and message. TypeScript errors carry
// no offsets in check:project, only a line.
const place=d=>d.code.startsWith('TS')?{code:d.code,line:d.line,message:d.message}
  :{code:d.code,line:d.line,start:d.start,length:d.length,message:d.message};
const places=list=>list.map(place).sort((a,b)=>a.line-b.line||a.code.localeCompare(b.code));
const at=(text,part)=>({start:text.indexOf(part),length:part.length});
const hash=place=>createHash('sha256').update(place).digest('hex').slice(0,8);
// A library whose peer range leaves this Elnor out, and one whose index is
// listed after "types", each imported by name in the application.
const invalid={
  version:f=>f.kit({manifest:{peerDependencies:{elnor:'^99.0.0'}}}),
  entry:f=>f.kit({manifest:{exports:{'.':{types:'./src/index.d.ts',elnor:'./src/index.ts'}}},files:{'src/index.d.ts':'export declare const Button: any;\n'}}),
};

test('check:project types a library component\'s props',t=>{
  const f=kitProject(t);f.kit();
  const page=f.page('import {Button} from "my-kit";',['Button label=(1)']);
  const library=check(f).diagnostics;
  // The same component behind a local index.
  f.write('app/ui/index.ts','export {default as Button} from "./Button.eln";\n');
  f.write('app/ui/Button.eln',fs.readFileSync(path.join(f.app,'node_modules/my-kit/src/Button.eln'),'utf8'));
  fs.writeFileSync(page,fs.readFileSync(page,'utf8').replace('"my-kit"','"./ui/index.ts"'));
  const local=check(f).diagnostics;
  assert.deepEqual(places(library),places(local));
  assert.deepEqual(library.map(d=>[d.code,d.file,d.line]),[['TS2322',f.entry,6]]);
});

test('check:project reports a TypeScript error inside the library',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nconst x: number = "a";\nexport {x};\n'}});
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const {diagnostics}=check(f);
  assert.deepEqual(diagnostics.map(d=>[d.code,d.file,d.line]),[['TS2322','my-kit/src/index.ts',2]]);
  assert.doesNotMatch(JSON.stringify(diagnostics),/node_modules/);
});

// A tag that names a refused import's binding, with an event handler whose
// parameter the component's events would type.
const handled=['Button label=("Go") {','  on pressed(detail) => console.log(detail)','}'];
test('check:project reports ELN-LIBRARY-VERSION at the import',t=>{
  const f=kitProject(t);invalid.version(f);
  const text=fs.readFileSync(f.page('import {Button} from "my-kit";',handled),'utf8');
  const {diagnostics}=check(f);
  // Only the library's error: nothing follows from the import it refuses,
  // at the tag or in its handler.
  assert.deepEqual(diagnostics.map(d=>({code:d.code,file:d.file,line:d.line,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-VERSION',file:f.entry,line:1,...at(text,'my-kit')}]);
  assert.equal(diagnostics[0].message,classifySpecifier('my-kit',f.entry).message);
});

test('check:project reports ELN-LIBRARY-ENTRY at the import',t=>{
  const f=kitProject(t);invalid.entry(f);
  const text=fs.readFileSync(f.page('import {Button} from "my-kit";',handled),'utf8');
  const {diagnostics}=check(f);
  assert.deepEqual(diagnostics.map(d=>({code:d.code,file:d.file,line:d.line,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-ENTRY',file:f.entry,line:1,...at(text,'my-kit')}]);
  assert.match(diagnostics[0].message,/"types" is listed before "elnor"/);
});

test('the language service reports what check:project reports for a library',t=>{
  const cases={
    props:f=>{f.kit();f.page('import {Button} from "my-kit";',['Button label=(1)']);},
    version:f=>{invalid.version(f);f.page('import {Button} from "my-kit";',handled);},
    entry:f=>{invalid.entry(f);f.page('import {Button} from "my-kit";',handled);},
  };
  for(const [name,setup] of Object.entries(cases)){
    const f=kitProject(t);setup(f);
    const checked=check(f).diagnostics;
    assert.equal(checked.length,1,name+': '+JSON.stringify(checked));
    assert.deepEqual(places(editor(t,f)),places(checked),name);
  }
  // A TypeScript error in a library's Surface file: check:project names the
  // file by its package, the editor shows it where the file is.
  const f=kitProject(t);
  const dir=f.kit({files:{'src/index.ts':'export {default as Typed} from "./Typed.eln";\n',
    'src/Typed.eln':'component Typed() {\n  state count: number = "many";\n  ui {\n    p (count)\n  }\n}\n'}});
  f.page('import {Typed} from "my-kit";',['Typed']);
  const checked=check(f).diagnostics;
  assert.deepEqual(checked.map(d=>[d.code,d.file,d.line]),[['TS2322','my-kit/src/Typed.eln',2]]);
  const typed=real(path.join(dir,'src/Typed.eln')),service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
  assert.deepEqual(places(service.diagnostics(typed).filter(d=>d.code.startsWith('TS'))),places(checked));
});

// One rule for every import that resolves to no module: a package that is
// not installed and a local module that is missing are told at the import,
// by Elnor and by TypeScript, and nothing follows at the tag or in its
// handler, as for a library Elnor refuses.
test('nothing follows from an import that resolves to no module, in check:project and in the editor',t=>{
  for(const [specifier,code] of [['nokit','ELN-PACKAGE-RESOLVE'],['./missing.ts','ELN-MODULE-RESOLVE']]){
    const f=kitProject(t);
    f.page(`import {Button} from "${specifier}";`,handled);
    const checked=check(f).diagnostics;
    assert.deepEqual(checked.map(d=>[d.code,d.line]).sort(),[[code,1],['TS2307',1]],specifier);
    assert.deepEqual(places(editor(t,f)),places(checked),specifier);
  }
});

test('an ordinary package\'s files stay out of local checks',t=>{
  const f=kitProject(t);f.kit();
  // An ordinary package whose types are a TypeScript source that uses a
  // library's component as a value: in a library's module, or the
  // application's, that is ELN-COMPONENT-USE (see the next test); in an
  // ordinary package's file, which the application does not compile, it is
  // nothing to report. The run holds a library.
  f.pkg('uses-kit',{type:'module',exports:{'.':{types:'./index.ts',default:'./index.js'}}},{'index.js':'export const size = 1;\n',
    'index.ts':'import {Button} from "my-kit";\nexport const held = Button;\nexport const size: number = 1;\n'});
  f.page('import {Button} from "my-kit";\nimport {size} from "uses-kit";',['Button label=("Go")','p (size)']);
  const libraries=new Map();
  assert.deepEqual(check(f,{libraries}).diagnostics,[]);
  assert.equal(libraries.size>0&&[...libraries.values()].some(entry=>entry.library),true);
});

test('a library\'s modules are checked as the application\'s own',t=>{
  const f=kitProject(t);
  // A component used as a value, and a relative path in another case than
  // the disk's, in the library's index.
  f.kit({files:{'src/index.ts':'import Button from "./Button.eln";\nexport {Button};\nexport const used = Button;\nexport {helper} from "./Helper.ts";\n',
    'src/helper.ts':'export const helper = 1;\n'}});
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const {diagnostics}=check(f);
  // Where the file system heeds case (heedsCase), the path names another
  // file, which is missing: TypeScript's TS2307 where it is written, and
  // packaging's error at the application's import that reaches it, as of
  // any missing module of a library.
  if(heedsCase()){
    assert.deepEqual(diagnostics.map(d=>[d.code,d.file,d.line]).sort(),
      [['ELN-COMPONENT-USE','my-kit/src/index.ts',3],['ELN-MODULE-RESOLVE',f.entry,1],['TS2307','my-kit/src/index.ts',4]]);
    assert.equal(diagnostics.find(d=>d.code==='ELN-MODULE-RESOLVE').message,"Cannot resolve executable local module './Helper.ts' (my-kit/src/index.ts:4)");
    return;
  }
  assert.deepEqual(diagnostics.map(d=>[d.code,d.file,d.line]).sort(),
    [['ELN-COMPONENT-USE','my-kit/src/index.ts',3],['ELN-MODULE-RESOLVE','my-kit/src/index.ts',4]]);
  assert.match(diagnostics.find(d=>d.code==='ELN-MODULE-RESOLVE').message,/'\.\/helper\.ts'/);
});

test('an invalid library import in a local module is reported at its specifier, alone',t=>{
  for(const setup of Object.values(invalid)){
    const f=kitProject(t);setup(f);
    const lib=f.write('app/kit.ts','export {Button} from "my-kit";\n');
    f.page('import {Button} from "./kit.ts";',['Button label=("Go")']);
    const {diagnostics}=check(f);
    const text=fs.readFileSync(lib,'utf8');
    assert.deepEqual(diagnostics.map(d=>({file:path.resolve(d.file),line:d.line,start:d.start,length:d.length})),
      [{file:real(lib),line:1,...at(text,'my-kit')}],JSON.stringify(diagnostics));
    assert.match(diagnostics[0].code,/^ELN-LIBRARY-(VERSION|ENTRY)$/);
    assert.doesNotMatch(diagnostics[0].message,/\(.*:\d+\)$/);
  }
});

test('a .js module inside a library is reported at its specifier, named by package',t=>{
  const f=kitProject(t);
  const files={'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'};
  f.kit({files});
  f.page('import {Button, helper} from "my-kit";',['Button label=("Go")','p (helper)']);
  const {diagnostics}=check(f);
  const start=files['src/index.ts'].indexOf('./util.js');
  assert.deepEqual(diagnostics.map(d=>({code:d.code,file:d.file,line:d.line,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-ENTRY',file:'my-kit/src/index.ts',line:2,start,length:'./util.js'.length}]);
  assert.match(diagnostics[0].message,/the JavaScript file my-kit\/src\/util\.js;/);
  assert.doesNotMatch(JSON.stringify(diagnostics),/node_modules/);
});

test('an elnor target spelled in another case than the file is ELN-LIBRARY-ENTRY on every platform',t=>{
  const f=kitProject(t);
  f.kit({manifest:{exports:{'.':{elnor:'./src/Index.ts'}}}});
  const text=fs.readFileSync(f.page('import {Button} from "my-kit";',['Button label=("Go")']),'utf8');
  const {diagnostics}=check(f);
  assert.deepEqual(diagnostics.map(d=>({code:d.code,file:d.file,line:d.line,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-ENTRY',file:f.entry,line:1,...at(text,'my-kit')}]);
  assert.match(diagnostics[0].message,/\.\/src\/Index\.ts.*differs in case from the file on disk: \.\/src\/index\.ts/);
  assert.deepEqual(places(editor(t,f)),places(diagnostics));
});

test('two copies of one library version are checked apart',t=>{
  const f=kitProject(t);
  const button=type=>`component Button(label: ${type}) {\n  ui {\n    p (label)\n  }\n}\n`;
  f.kit({files:{'src/Button.eln':button('string')}});
  // The nested copy has the same name and version, another Button and an
  // error of its own: TypeScript would take it for the first copy.
  f.kit({at:'app/node_modules/other/node_modules/my-kit',files:{'src/Button.eln':button('number'),
    'src/index.ts':'export {default as Button} from "./Button.eln";\nconst x: number = "a";\nexport {x};\n'}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'}});
  f.page('import {Button} from "my-kit";\nimport {OtherButton} from "other";',['Button label=("one")','OtherButton label=(2)']);
  const {diagnostics}=check(f);
  assert.deepEqual(diagnostics.map(d=>[d.code,d.file,d.line]),
    [['TS2322',`my-kit@1.0.0+${hash('node_modules/other/node_modules/my-kit')}/src/index.ts`,2]],JSON.stringify(diagnostics));
});

test('check:project classifies each library once in a run',t=>{
  const f=kitProject(t),dir=f.kit();
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  // The run's cache read the manifest first: a change during the run is not
  // read again, by discovery or by any planner of the check.
  const libraries=new Map();
  assert.equal(classifySpecifier('my-kit',f.entry,{cache:libraries}).kind,'library');
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({...manifest,peerDependencies:{elnor:'^99.0.0'}}));
  assert.deepEqual(check(f,{libraries}).diagnostics,[]);
  assert.deepEqual(check(f).diagnostics.map(d=>d.code),['ELN-LIBRARY-VERSION']);
});

// A library's Surface file, opened in the editor beside the application.
function opened(t,f,file){
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
  return service.diagnostics(file);
}

test('the language service names a library\'s module by its package, as check:project does',t=>{
  const f=kitProject(t);
  f.kit({files:{'src/index.ts':'export {Nope as Button} from "./helper.ts";\n','src/helper.ts':'export const helper = 1;\n'}});
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const checked=check(f).diagnostics;
  const tag=checked.find(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.equal(tag?.message,'\'Button\' from \'my-kit\' does not resolve to a component; see the error at \'./helper.ts\' in my-kit/src/index.ts',JSON.stringify(checked));
  assert.deepEqual(checked.filter(d=>d.code.startsWith('TS')).map(d=>[d.code,d.file,d.line]),[['TS2305','my-kit/src/index.ts',1]]);
  assert.deepEqual(places(editor(t,f)),places(checked.filter(d=>d.file===f.entry)));
});

test('the language service checks two copies of one library version apart, as check:project does',t=>{
  const f=kitProject(t);
  const button=type=>`component Button(label: ${type}) {\n  ui {\n    p (label)\n  }\n}\n`;
  f.kit({files:{'src/Button.eln':button('string')}});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',files:{'src/Button.eln':button('number')}});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'}});
  f.page('import {Button} from "my-kit";\nimport {OtherButton} from "other";',['Button label=("one")','OtherButton label=(2)','OtherButton label=("three")']);
  const checked=check(f).diagnostics;
  assert.deepEqual(checked.map(d=>[d.code,d.line]),[['TS2322',9]]);
  assert.deepEqual(places(editor(t,f)),places(checked));
});

test('a library\'s Surface file reports a path in another case in the editor as in check:project',t=>{
  const f=kitProject(t);
  const dir=f.kit({files:{'src/helper.ts':'export const prefix = ">";\n',
    'src/Button.eln':'import {prefix} from "./Helper.ts";\n\ncomponent Button(label: string) {\n  ui {\n    p (prefix + label)\n  }\n}\n'}});
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const checked=check(f).diagnostics;
  // Where the file system heeds case (heedsCase), the path names another
  // file, which is missing, and TypeScript says so too.
  assert.deepEqual(checked.map(d=>[d.code,d.file,d.line]),[['ELN-MODULE-RESOLVE','my-kit/src/Button.eln',1],
    ...heedsCase()?[['TS2307','my-kit/src/Button.eln',1]]:[]]);
  assert.deepEqual(places(opened(t,f,real(path.join(dir,'src/Button.eln')))),places(checked));
});

test('an invalid library import TypeScript cannot resolve reports the library error alone, in both tools',t=>{
  const f=kitProject(t);
  f.kit({manifest:{exports:{'.':{elnor:'./src/missing.ts'}}}});
  const text=fs.readFileSync(f.page('import {Button} from "my-kit";',['Button label=("Go")']),'utf8');
  const checked=check(f).diagnostics;
  assert.deepEqual(checked.map(d=>({code:d.code,line:d.line,start:d.start,length:d.length})),[{code:'ELN-LIBRARY-ENTRY',line:1,...at(text,'my-kit')}]);
  assert.match(checked[0].message,/which does not exist/);
  assert.deepEqual(places(editor(t,f)),places(checked));
});

// Fix round 1.

// The messages of a run, with no place on the machine that ran it: no
// node_modules, and none of the project's directory, with either separator.
function portable(f,diagnostics){
  const places=[f.root,real(f.root)].flatMap(place=>[place,place.replaceAll('\\','/')]);
  for(const {message} of diagnostics){
    assert.doesNotMatch(message,/node_modules/,message);
    for(const place of places)assert.equal(message.includes(place),false,message);
  }
}
// Two copies of my-kit 1.0.0, the nested one reached through `other`, each
// with a broken re-export in its index that a tag of `file` names.
const brokenIndex={'src/index.ts':'export {Nope as Button} from "./helper.ts";\n','src/helper.ts':'export const helper = 1;\n'};
function copies(f,{file='app/App.eln',header='import {Button} from "my-kit";\nimport {OtherButton} from "other";',body=['Button label=("one")','OtherButton label=("two")']}={}){
  f.kit({files:brokenIndex});
  f.kit({at:'app/node_modules/other/node_modules/my-kit',files:brokenIndex});
  f.kit({at:'app/node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'}});
  return f.page(header,body,file);
}
const nestedName=`my-kit@1.0.0+${hash('node_modules/other/node_modules/my-kit')}`;

test('the language service names copies from the project root when the workspace is above it',t=>{
  const f=kitProject(t);copies(f);
  const checked=check(f).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(checked.map(d=>d.message.replace(/.* in /,'')).sort(),['my-kit/src/index.ts',`${nestedName}/src/index.ts`].sort(),JSON.stringify(checked));
  // A monorepo opened at its top: the workspace is the project's parent.
  const service=createSurfaceLanguageService({root:f.root});
  t.after(()=>service.dispose());
  service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
  assert.deepEqual(places(service.diagnostics(f.entry).filter(d=>d.code==='ELN-COMPONENT-IMPORT')),places(checked));
});

test('the language service names copies from the entry that reaches a document, open or not',t=>{
  const f=kitProject(t);
  const card=copies(f,{file:'app/Card.eln',header:'import {OtherButton} from "other";',body:['OtherButton label=("two")']});
  f.page('import Card from "./Card.eln";\nimport {Button} from "my-kit";',['Card','Button label=("one")']);
  const checked=check(f).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT'&&d.file===card);
  assert.equal(checked.length,1,JSON.stringify(checked));
  assert.ok(checked[0].message.endsWith(` in ${nestedName}/src/index.ts`),checked[0].message);
  // Only the Card is open: App.eln, its entry, is not.
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(card,fs.readFileSync(card,'utf8'));
  assert.deepEqual(places(service.diagnostics(card).filter(d=>d.code==='ELN-COMPONENT-IMPORT')),places(checked));
});

test('no message of a library case names a place on the machine',t=>{
  const cases={
    missing:f=>{f.kit({manifest:{exports:{'.':{elnor:'./src/missing.ts'}}}});f.page('import {Button} from "my-kit";',['Button label=("Go")']);},
    directory:f=>{f.kit({manifest:{exports:{'.':{elnor:'./src/forms.ts'}}},files:{'src/forms.ts/keep.txt':'x'}});f.page('import {Button} from "my-kit";',['Button label=("Go")']);},
    use:f=>{f.kit();f.write('app/held.ts','import {Button} from "my-kit";\nexport const held = Button;\n');
      f.page('import {held} from "./held.ts";',['p (String(held))']);},
    broken:f=>{f.kit({files:{'src/index.ts':'export {Nope as Button} from "./helper.ts";\n','src/helper.ts':'export const helper = 1;\n'}});
      f.page('import {Button} from "my-kit";',['Button label=("Go")']);},
    javascript:f=>{f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'}});
      f.page('import {Button, helper} from "my-kit";',['Button label=("Go")','p (helper)']);},
  };
  for(const [name,setup] of Object.entries(cases)){
    const f=kitProject(t);setup(f);
    const checked=check(f).diagnostics;
    assert.ok(checked.length,name);
    portable(f,checked);
    portable(f,editor(t,f));
  }
  // The use of a component as a value in the application's module names the
  // component by its package.
  const f=kitProject(t);cases.use(f);
  assert.deepEqual(check(f).diagnostics.map(d=>[d.code,path.basename(d.file),d.message]),
    [['ELN-COMPONENT-USE','held.ts','\'Button\' is the Surface component my-kit/src/Button.eln; it can only be re-exported here and rendered as a tag in a .eln file']]);
});

test('a file reached only through a refused subpath is not the application\'s source',t=>{
  const f=kitProject(t);
  f.kit({manifest:{exports:{'.':{elnor:'./src/index.ts'},'./utils':{import:'./src/utils.ts'}}},
    files:{'src/utils.ts':'import Button from "./Button.eln";\nexport const helper: number = "not a number";\nexport const held = Button;\n'}});
  const text=fs.readFileSync(f.page('import {Button} from "my-kit";\nimport {helper} from "my-kit/utils";',['Button label=("Go")','p (helper)']),'utf8');
  const checked=check(f).diagnostics;
  const second=text.indexOf('"my-kit/utils"')+1;
  assert.deepEqual(checked.map(d=>({code:d.code,file:d.file,line:d.line,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-ENTRY',file:f.entry,line:2,start:second,length:'my-kit/utils'.length}],JSON.stringify(checked));
  assert.deepEqual(places(editor(t,f)),places(checked));
});

test('the language service reads a library\'s changed manifest at its next revision',t=>{
  const f=kitProject(t);
  const dir=f.kit({files:{'src/values.ts':'export const Button = 1;\n'}});
  f.write('app/other.ts','export const other = 1;\n');
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
  service.open(path.join(f.app,'other.ts'),'export const other = 1;\n');
  assert.deepEqual(service.diagnostics(f.entry),[]);
  // The library now names another index, where Button is a value.
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({...manifest,exports:{...manifest.exports,'.':{elnor:'./src/values.ts'}}}));
  const checked=check(f).diagnostics;
  assert.ok(checked.some(d=>d.code==='ELN-COMPONENT-IMPORT'),JSON.stringify(checked));
  // A new revision that leaves the application's document as it was.
  service.open(path.join(f.app,'other.ts'),'export const other = 2;\n');
  assert.deepEqual(places(service.diagnostics(f.entry)),places(checked));
});

// TypeScript asks whether a file's resolutions are stale by the path it
// holds the file by, which is in lower case where it takes the file system
// to ignore case; the language service must keep its record by that path.
// A record kept by Elnor's own key missed on macOS alone, where TypeScript
// ignores case and Elnor's key keeps it, so the test above could fail only
// there. This one makes macOS's condition on every platform, around the
// language service's calls: TypeScript is told the file system ignores
// case, and Elnor's key keeps case (it lowers it on Windows only). The
// module that must resolve again is App.eln's, whose path has a capital.
test('the language service resolves a library again by the path TypeScript asks with, on every platform',t=>{
  const asMacOS=run=>{
    const sensitive=ts.sys.useCaseSensitiveFileNames,platform=Object.getOwnPropertyDescriptor(process,'platform');
    ts.sys.useCaseSensitiveFileNames=false;
    if(process.platform==='win32')Object.defineProperty(process,'platform',{...platform,value:'darwin'});
    try{return run();}finally{ts.sys.useCaseSensitiveFileNames=sensitive;Object.defineProperty(process,'platform',platform);}
  };
  const f=kitProject(t);
  const dir=f.kit({files:{'src/values.ts':'export const Button = 1;\n'}});
  f.write('app/other.ts','export const other = 1;\n');
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  assert.match(path.basename(f.entry),/[A-Z]/);
  const service=asMacOS(()=>createSurfaceLanguageService({root:f.app}));
  t.after(()=>service.dispose());
  asMacOS(()=>{
    service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
    service.open(path.join(f.app,'other.ts'),'export const other = 1;\n');
    assert.deepEqual(service.diagnostics(f.entry),[]);
  });
  // The library now names another index, where Button is a value.
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({...manifest,exports:{...manifest.exports,'.':{elnor:'./src/values.ts'}}}));
  const checked=check(f).diagnostics;
  assert.ok(checked.some(d=>d.code==='ELN-COMPONENT-IMPORT'),JSON.stringify(checked));
  // A new revision that leaves the application's document as it was.
  const shown=asMacOS(()=>{service.open(path.join(f.app,'other.ts'),'export const other = 2;\n');return service.diagnostics(f.entry);});
  assert.deepEqual(places(shown),places(checked));
});

test('a library error in an escaped specifier spans the specifier as written',t=>{
  const f=kitProject(t);invalid.version(f);
  const kit=f.write('app/kit.ts','export {Button} from "my-\\u006bit";\n');
  f.page('import {Button} from "./kit.ts";',['Button label=("Go")']);
  const written='my-\\u006bit',text=fs.readFileSync(kit,'utf8');
  assert.deepEqual(check(f).diagnostics.map(d=>({code:d.code,start:d.start,length:d.length})),
    [{code:'ELN-LIBRARY-VERSION',...at(text,written)}]);
});

test('the language service agrees with check:project on library errors check:project reports elsewhere',t=>{
  const cases={
    // An invalid library import in a local module: check:project reports it
    // there, and nothing at the application's tag.
    module:f=>{invalid.version(f);f.write('app/kit.ts','export {Button} from "my-kit";\n');f.page('import {Button} from "./kit.ts";',['Button label=("Go")']);},
    // A .js module inside a library: reported in the library's index.
    javascript:f=>{f.kit({files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'}});
      f.page('import {Button, helper} from "my-kit";',['Button label=("Go")','p (helper)']);},
    // A subpath without the elnor condition: at the import.
    subpath:f=>{f.kit({manifest:{exports:{'.':{elnor:'./src/index.ts'},'./plain':{import:'./src/plain.ts'}}},files:{'src/plain.ts':'export const plain = 1;\n'}});
      f.page('import {Button} from "my-kit";\nimport {plain} from "my-kit/plain";',['Button label=("Go")','p (plain)']);},
  };
  for(const [name,setup] of Object.entries(cases)){
    const f=kitProject(t);setup(f);
    const checked=check(f).diagnostics;
    assert.ok(checked.length,name);
    assert.deepEqual(places(editor(t,f)),places(checked.filter(d=>d.file===f.entry)),name);
  }
});

// Fix round 2.

// The diagnostics of one file, as places, from check:project run from entry.
const checkedAt=(f,entry,file)=>checkSurfaceProject(entry,{outputDir:f.checkOutputDir}).diagnostics.filter(d=>d.file===file);

test('a library file has one name whichever entry reaches it, in check:project and the editor',t=>{
  const f=kitProject(t);
  // Card uses the nested copy. One entry also reaches the top copy, the other
  // reaches the nested copy alone.
  const card=copies(f,{file:'app/Card.eln',header:'import {OtherButton} from "other";',body:['OtherButton label=("two")']});
  const both=f.page('import Card from "./Card.eln";\nimport {Button} from "my-kit";',['Card','Button label=("one")'],'app/Both.eln');
  const alone=f.page('import Card from "./Card.eln";',['Card'],'app/Alone.eln');
  const fromBoth=checkedAt(f,both,card),fromAlone=checkedAt(f,alone,card);
  assert.equal(fromBoth.length,1,JSON.stringify(fromBoth));
  assert.ok(fromBoth[0].message.endsWith(` in ${nestedName}/src/index.ts`),fromBoth[0].message);
  assert.deepEqual(places(fromAlone),places(fromBoth));
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(card,fs.readFileSync(card,'utf8'));
  assert.deepEqual(places(service.diagnostics(card).filter(d=>d.code==='ELN-COMPONENT-IMPORT')),places(fromBoth));
});

test('two projects of a monorepo name a hoisted library alike',t=>{
  const f=kitProject(t);
  // The library is hoisted above both projects; project a also reaches a
  // nested copy through `other`, project b does not.
  f.kit({at:'node_modules/my-kit',files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nconst wrong: number = "a";\nexport {wrong};\n'}});
  f.kit({at:'node_modules/other/node_modules/my-kit',version:'2.0.0'});
  f.kit({at:'node_modules/other',name:'other',files:{'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'}});
  f.write('b/package.json','{"private":true,"type":"module"}');
  const a=f.page('import {Button} from "my-kit";\nimport {OtherButton} from "other";',['Button label=("one")','OtherButton label=("two")']);
  const b=f.page('import {Button} from "my-kit";',['Button label=("one")'],'b/App.eln');
  const run=entry=>checkSurfaceProject(entry,{outputDir:f.checkOutputDir}).diagnostics.map(d=>[d.code,d.file,d.line]);
  assert.deepEqual(run(a),[['TS2322','my-kit/src/index.ts',2]]);
  assert.deepEqual(run(b),run(a));
});

test('a library the entry does not import is no source of its documents',t=>{
  const f=kitProject(t);
  // my-kit reaches the application only through an ordinary package; another
  // Surface file of the workspace, which the entry does not reach, imports it.
  f.kit({files:brokenIndex});
  f.pkg('uses-kit',{type:'module',exports:{'.':{types:'./index.ts',default:'./index.js'}}},{'index.js':'export const Held = 1;\n',
    'index.ts':'export {Button as Held} from "my-kit";\n'});
  f.page('import {Button} from "my-kit";',['Button label=("Go")'],'app/Other.eln');
  f.page('import {Held} from "uses-kit";',['Held']);
  const checked=check(f).diagnostics.filter(d=>d.file===f.entry);
  assert.ok(checked.some(d=>d.code==='ELN-COMPONENT-IMPORT'),JSON.stringify(checked));
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(f.entry,fs.readFileSync(f.entry,'utf8'));
  service.open(path.join(f.app,'Other.eln'),fs.readFileSync(path.join(f.app,'Other.eln'),'utf8'));
  assert.deepEqual(places(service.diagnostics(f.entry)),places(checked));
});

test('a Surface file created on disk is read at the next revision',t=>{
  const f=kitProject(t);
  f.kit({files:brokenIndex});
  f.pkg('uses-kit',{type:'module',exports:{'.':{types:'./index.ts',default:'./index.js'}}},{'index.js':'export const Held = 1;\n',
    'index.ts':'export {Button as Held} from "my-kit";\n'});
  const card=f.page('import {Held} from "uses-kit";',['Held'],'app/Card.eln');
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(card,fs.readFileSync(card,'utf8'));
  assert.deepEqual(places(service.diagnostics(card)),places(checkedAt(f,card,card)));
  // An entry that reaches the card and imports the library appears on disk.
  const entry=f.page('import Card from "./Card.eln";\nimport {Button} from "my-kit";',['Card','Button label=("one")']);
  service.invalidateDisk(entry);
  assert.deepEqual(places(service.diagnostics(card)),places(checkedAt(f,entry,card)));
});

test('a refused import TypeScript resolves through a link names no place on the machine',t=>{
  const f=kitProject(t);
  const dir=f.kit({manifest:{exports:{'.':{types:'./types/index.d.ts',elnor:'./src/index.ts'}}}});
  // The declarations live outside the package, behind a directory link.
  f.write('shared-types/index.d.ts','export declare const Button: any;\n');
  fs.symlinkSync(path.join(f.root,'shared-types'),path.join(dir,'types'),'junction');
  f.page('import {Button} from "my-kit";',['Button label=("Go")']);
  const checked=check(f).diagnostics;
  assert.deepEqual(checked.map(d=>d.code),['ELN-LIBRARY-ENTRY']);
  portable(f,checked);
});

test('a triple-slash reference in a file only a refused import reaches adds nothing to check',t=>{
  const f=kitProject(t);
  f.kit({manifest:{exports:{'.':{elnor:'./src/index.ts'},'./utils':{import:'./src/utils.ts'}}},
    files:{'src/utils.ts':'/// <reference path="./Extra.ts" />\nexport const helper = 1;\n','src/extra.ts':'export const wrong: number = "a";\n'}});
  f.page('import {Button} from "my-kit";\nimport {helper} from "my-kit/utils";',['Button label=("Go")','p (helper)']);
  assert.deepEqual(check(f).diagnostics.map(d=>d.code),['ELN-LIBRARY-ENTRY']);
});

// Fix round 3.

test('a refused library import leaves its bindings unresolved, in both tools',t=>{
  const cases={
    // The declarations TypeScript would read for the refused import.
    entry:f=>f.kit({manifest:{exports:{'.':{types:'./src/index.d.ts',elnor:'./src/index.ts'}}},
      files:{'src/index.d.ts':'export declare const Button: unknown;\nexport declare const size: number;\n'}}),
    version:f=>f.kit({manifest:{peerDependencies:{elnor:'^99.0.0'}},
      files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport const size: number = 1;\n'}}),
  };
  for(const [name,setup] of Object.entries(cases)){
    const f=kitProject(t);setup(f);
    // A binding used as a tag and as a value, in the Surface file and in a module.
    f.write('app/kit.ts','import {size} from "my-kit";\nexport const text: string = size;\n');
    const page=f.write('app/App.eln',['import {Button, size} from "my-kit";','import {text} from "./kit.ts";','','component App() {',
      '  state label: string = size;','  ui {','    div {','      Button label=(label)','      p (text)','    }','  }','}',''].join('\n'));
    const checked=check(f).diagnostics;
    assert.deepEqual(checked.map(d=>[d.code,path.basename(d.file),d.line]).sort(),
      [[name==='entry'?'ELN-LIBRARY-ENTRY':'ELN-LIBRARY-VERSION','App.eln',1],[name==='entry'?'ELN-LIBRARY-ENTRY':'ELN-LIBRARY-VERSION','kit.ts',1]].sort(),name+': '+JSON.stringify(checked));
    assert.deepEqual(places(editor(t,f,page)),places(checked.filter(d=>d.file===page)),name);
  }
});

test('the project root\'s copy is found through the host a tool gives, once a run',t=>{
  const f=kitProject(t),dir=f.kit(),libraries=new Map();
  assert.equal(classifySpecifier('my-kit',f.entry,{cache:libraries}).kind,'library');
  const button=real(path.join(dir,'src/Button.eln')),index=real(path.join(dir,'src/index.ts'));
  assert.equal(libraryFileName(button,{libraries,root:f.app}),'my-kit/src/Button.eln');
  // A host that finds no package: the copy is not the root's.
  const asked=[];
  const host={fileExists:file=>{asked.push(file);return false;},realpath:file=>file};
  const other=new Map(libraries);
  const named=[button,index].map(file=>libraryFileName(file,{libraries:other,root:f.app,host}));
  assert.deepEqual(named.map(name=>name.replace(/\+[0-9a-f]{8}/,'+<hash>')),['my-kit@1.0.0+<hash>/src/Button.eln','my-kit@1.0.0+<hash>/src/index.ts']);
  // Asked once for the run and the package, however many files it names.
  const looked=asked.length;
  assert.ok(looked>0);
  libraryFileName(button,{libraries:other,root:f.app,host});
  assert.equal(asked.length,looked);
});

test('a Surface file changed on disk, not open, is read again at the next disk revision',t=>{
  const f=kitProject(t);
  f.kit({files:brokenIndex});
  f.pkg('uses-kit',{type:'module',exports:{'.':{types:'./index.ts',default:'./index.js'}}},{'index.js':'export const Held = 1;\n',
    'index.ts':'export {Button as Held} from "my-kit";\n'});
  const card=f.page('import {Held} from "uses-kit";',['Held'],'app/Card.eln');
  // The entry, on disk and not open, does not import the library yet.
  const entry=f.page('import Card from "./Card.eln";',['Card']);
  const service=createSurfaceLanguageService({root:f.app});
  t.after(()=>service.dispose());
  service.open(card,fs.readFileSync(card,'utf8'));
  assert.deepEqual(places(service.diagnostics(card)),places(checkedAt(f,entry,card)));
  f.page('import Card from "./Card.eln";\nimport {Button} from "my-kit";',['Card','Button label=("one")']);
  service.invalidateDisk(entry);
  const checked=checkedAt(f,entry,card);
  assert.ok(checked.some(d=>d.message.endsWith(' in my-kit/src/index.ts')),JSON.stringify(checked));
  assert.deepEqual(places(service.diagnostics(card)),places(checked));
});

// Fix round 4.

// A Surface file's module re-exports its component from a literal at a fixed
// place ("./X.eln" starts at 23). A refused specifier of the Surface file
// that starts there too is no reason for that re-export to resolve to
// nothing: every importer of the Surface file keeps its own errors.
test('a refused library import at the place of the re-export leaves the Surface file\'s importers typed, in both tools',t=>{
  const seen=new Map();
  for(const header of ['import {Button} from "my-kit";','import {Button } from "my-kit";']){
    const f=kitProject(t);invalid.version(f);
    const card=f.write('app/Card.eln',[header,'','component Card(title: string) {','  ui {','    div {',
      '      Button label=(title)','    }','  }','}',''].join('\n'));
    f.write('app/use.ts','import Card from "./Card.eln";\nexport const n: number = Card;\n');
    // Card given a prop of the wrong type in the entry, which only its
    // resolved module can tell.
    const page=f.page('import Card from "./Card.eln";\nimport {n} from "./use.ts";',['Card title=(n)']);
    const checked=check(f).diagnostics;
    const found=checked.map(d=>[d.code,path.basename(d.file),d.line]).sort();
    for(const want of [['ELN-COMPONENT-USE','use.ts',2],['TS2322','use.ts',2],['TS2322','App.eln',7]])
      assert.ok(found.some(d=>JSON.stringify(d)===JSON.stringify(want)),JSON.stringify(header)+' lacks '+want+': '+JSON.stringify(checked));
    seen.set(header,found);
    // The editor reports in each Surface file what check:project reports there.
    for(const file of [card,page])assert.deepEqual(places(editor(t,f,file)),places(checked.filter(d=>d.file===file)),JSON.stringify(header)+' '+path.basename(file));
  }
  const [plain,colliding]=[...seen.values()];
  assert.deepEqual(colliding,plain);
});
