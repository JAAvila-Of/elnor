import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {parseSurface} from '../src/parser.mjs';
import {componentContract} from '../src/component-contract.mjs';

const component='\ncomponent Box(label: string, size?: number) {\n event pick(id: string)\n ui {\n div {\n slot\n }\n }\n}';
const names=header=>parseSurface(header+component,'Box.eln').imports[0].names;
const local=(source,text)=>({start:source.indexOf(text),length:text.length});

test('import records list each binding',()=>{
  const source='import Panel, {Button as Primary, type Tone, formatDate} from "./ui/index.ts";';
  const at=text=>local(source,text);
  assert.deepEqual(names(source),[
    {imported:'default',local:'Panel',typeOnly:false,nameSpan:at('Panel')},
    {imported:'Button',local:'Primary',typeOnly:false,nameSpan:at('Primary')},
    {imported:'Tone',local:'Tone',typeOnly:true,nameSpan:at('Tone')},
    {imported:'formatDate',local:'formatDate',typeOnly:false,nameSpan:at('formatDate')}]);
  const typeOnly='import type {A, B as C} from "x";';
  assert.deepEqual(names(typeOnly).map(n=>[n.imported,n.local,n.typeOnly]),[['A','A',true],['B','C',true]]);
  const namespace='import * as ui from "x";';
  assert.deepEqual(names(namespace),[{imported:'*',local:'ui',typeOnly:false,nameSpan:local(namespace,'ui')}]);
  assert.deepEqual(names('import "./side.ts";'),[]);
});

test('the contract text is unchanged',()=>{
  assert.equal(componentContract(parseSurface(component.trimStart(),'Box.eln')),
    'export default function __contract(props: { readonly label: string; readonly size?: number }, events?: { pick?: (id: string) => void }, slots?: { default?: () => void }): void { void props; void events; void slots; }');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readSurfaceGraph} from '../src/project-check.mjs';

const project=files=>{
  const root=temporaryDirectory(path.join(os.tmpdir(),'elnor-discovery-'));
  for(const [name,text] of Object.entries(files)){const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);}
  return root;
};
const box=name=>`component ${name}() {\n ui {\n div {\n }\n }\n}`;
const app=specifier=>`import {Button} from "${specifier}";\n\ncomponent App() {\n ui {\n Button {\n }\n }\n}`;
const graphNames=(root,graph)=>[...graph.keys()].map(file=>path.relative(fs.realpathSync.native(root),file).replaceAll(String.fromCharCode(92),'/')).sort();

test('discovery follows re-exports, export * chains and imports of local modules',()=>{
  const root=project({
    'App.eln':app('./ui/index.ts'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./forms/index.ts";\n',
    'ui/Button.eln':box('Button'),
    'ui/forms/index.ts':'import Field from "./Field.eln";\nexport {Field};\n',
    'ui/forms/Field.eln':box('Field')});
  const result=readSurfaceGraph(path.join(root,'App.eln'));
  assert.deepEqual(result.diagnostics,[]);
  assert.deepEqual(graphNames(root,result.graph),['App.eln','ui/Button.eln','ui/forms/Field.eln']);
});

test('discovery observes a missing TypeScript sibling before it replaces JavaScript',()=>{
  const root=project({
    'App.eln':app('./index.mjs'),
    'index.mjs':'export {default as Button} from "./Old.eln";\n',
    'Old.eln':box('Old'),'New.eln':box('New')
  });
  const seen=new Set();
  const names=()=>graphNames(root,readSurfaceGraph(path.join(root,'App.eln'),{
    onDependency:({file})=>seen.add(path.basename(file))
  }).graph);
  assert.deepEqual(names(),['App.eln','Old.eln']);
  assert.ok(seen.has('index.mts'));
  fs.writeFileSync(path.join(root,'index.mts'),'export {default as Button} from "./New.eln";\n');
  assert.deepEqual(names(),['App.eln','New.eln']);
});

test('a declaration beside JavaScript keeps both type and runtime Surface dependencies',()=>{
  const root=project({
    'App.eln':app('./index.ts'),
    'index.ts':'export * from "./widget.js";\n',
    'widget.d.ts':'export {default as Button} from "./Contract.eln";\n',
    'widget.js':'export {default as Button} from "./Implementation.eln";\n',
    'Contract.eln':box('Contract'),'Implementation.eln':box('Implementation')
  });
  const result=readSurfaceGraph(path.join(root,'App.eln'));
  assert.deepEqual(graphNames(root,result.graph),['App.eln','Contract.eln','Implementation.eln']);
});

test('discovery terminates on an export * cycle',()=>{
  const root=project({
    'App.eln':app('./a.ts'),
    'a.ts':'export * from "./b.ts";\n',
    'b.ts':'export * from "./a.ts";\nexport {default as X} from "./X.eln";\n',
    'X.eln':box('X')});
  const result=readSurfaceGraph(path.join(root,'App.eln'));
  assert.deepEqual(graphNames(root,result.graph),['App.eln','X.eln']);
});

test('discovery ignores package specifiers and missing local modules',()=>{
  const root=project({
    'App.eln':app('./index.ts'),
    'index.ts':'import {x} from "lodash-es";\nexport {y} from "https://example.com/y.js";\nexport * from "./missing.ts";\nexport {default as B} from "./B.eln";\n',
    'B.eln':box('B')});
  const result=readSurfaceGraph(path.join(root,'App.eln'));
  assert.deepEqual(graphNames(root,result.graph),['App.eln','B.eln']);
});

test('onDependency observes each index file',()=>{
  const root=project({
    'App.eln':app('./ui/index.ts'),
    'ui/index.ts':'export * from "./more.ts";\n',
    'ui/more.ts':'export {default as Button} from "./Button.eln";\n',
    'ui/Button.eln':box('Button')});
  const seen=[];
  readSurfaceGraph(path.join(root,'App.eln'),{onDependency:dep=>seen.push(path.basename(dep.file))});
  assert.ok(seen.includes('index.ts')&&seen.includes('more.ts'));
});

test('onDependency reports a missing local module so a watcher sees it appear',()=>{
  const root=project({'App.eln':app('./ui/index.ts'),'ui/index.ts':'export * from "./later.ts";\n'});
  const seen=[];
  readSurfaceGraph(path.join(root,'App.eln'),{onDependency:dep=>seen.push(path.basename(dep.file))});
  assert.ok(seen.includes('later.ts'));
});

import {checkSurfaceProject} from '../src/project-check.mjs';
import {removeLink,temporaryDirectory,removeTemporaryDirectories} from './file-system-fixture.mjs';
import {sourcePath} from '../src/source-identity.mjs';

const esm='{"type":"module"}';
const checked=(root,entry='App.eln')=>{
  const outputDir=temporaryDirectory(path.join(os.tmpdir(),'elnor-resolution-check-'));
  return checkSurfaceProject(path.join(root,entry),{outputDir});
};
// An App whose header and UI are given; the UI lines sit inside a div.
const page=(header,ui)=>`${header}\n\ncomponent App() {\n ui {\n div {\n${ui}\n }\n }\n}`;
const appIr=(result,root,entry='App.eln')=>result.graph.get(sourcePath(path.join(root,entry)));
const recordOf=(ir,local)=>ir.imports.find(imp=>imp.component&&imp.local===local);
const at=(source,diagnostic)=>source.slice(diagnostic.start,diagnostic.start+diagnostic.length);

test('named components resolve through aliases, export {default}, re-exported imports and export * chains',()=>{
  const app=page('import {Button, Button as Primary, Field, Card, formatDate} from "./ui/index.ts";',' Button\n Primary\n Field\n Card\n p (formatDate())');
  const root=project({'package.json':esm,'App.eln':app,
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./forms/index.ts";\nimport Card from "./Card.eln";\nexport {Card};\nexport {formatDate} from "./format.ts";\n',
    'ui/forms/index.ts':'export {default as Field} from "./Field.eln";\n',
    'ui/format.ts':'export function formatDate(): string {return "today";}\n',
    'ui/Button.eln':box('Button'),'ui/Card.eln':box('Card'),'ui/forms/Field.eln':box('Field')});
  const result=checked(root);
  assert.deepEqual(result.diagnostics,[]);
  const ir=appIr(result,root);
  const file=name=>sourcePath(path.join(root,name));
  for(const [name,target] of [['Button','ui/Button.eln'],['Primary','ui/Button.eln'],['Field','ui/forms/Field.eln'],['Card','ui/Card.eln']]){
    const record=recordOf(ir,name);
    assert.ok(record,`${name} is a component record`);
    assert.ok(path.isAbsolute(record.path));
    assert.equal(record.path,file(target));
    assert.deepEqual({...record,path:undefined},{path:undefined,local:name,typeOnly:false,defaultOnly:true,binding:'default',component:true,via:'./ui/index.ts',nameSpan:local(app,name),pathSpan:local(app,name)});
  }
  // The records follow the statement they came from; the value is not a component.
  assert.deepEqual(ir.imports.map(imp=>imp.component?imp.local:imp.path),['./ui/index.ts','Button','Primary','Field','Card']);
  assert.deepEqual([...ir.componentNames].sort(),['Button','Card','Field','Primary']);
  assert.equal(recordOf(ir,'formatDate'),undefined);
});

test('a local export shadows a star export',()=>{
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
    'ui/index.ts':'export * from "./a.ts";\nexport {default as Button} from "./Button.eln";\n',
    'ui/a.ts':'export const Button = 1;\n','ui/Button.eln':box('Button')});
  const result=checked(root);
  assert.deepEqual(result.diagnostics,[]);
  assert.equal(recordOf(appIr(result,root),'Button').path,sourcePath(path.join(root,'ui/Button.eln')));
});

// TypeScript reports an ambiguous star export where the stars conflict (TS2308
// at the index), not at the import, and resolves the name to the first star.
// The check fails, and Elnor's record agrees with TypeScript's resolution.
test('an ambiguous star export fails the check as TypeScript defines it',()=>{
  const app=page('import {Button} from "./ui/index.ts";',' Button');
  const root=project({'package.json':esm,'App.eln':app,
    'ui/index.ts':'export * from "./a.ts";\nexport * from "./b.ts";\n',
    'ui/a.ts':'export {default as Button} from "./Button.eln";\n','ui/b.ts':'export {default as Button} from "./Other.eln";\n',
    'ui/Button.eln':box('Button'),'ui/Other.eln':box('Other')});
  const result=checked(root);
  const index=sourcePath(path.join(root,'ui/index.ts'));
  const ambiguity=result.diagnostics.find(d=>d.code==='TS2308');
  assert.ok(ambiguity,JSON.stringify(result.diagnostics));
  assert.equal(sourcePath(ambiguity.file),index);
  assert.equal(ambiguity.line,2);
  assert.match(ambiguity.message,/'Button'/);
  assert.equal(recordOf(appIr(result,root),'Button').path,sourcePath(path.join(root,'ui/Button.eln')));
});

test('a value or a type imported by name cannot be a tag',()=>{
  const app=page('import {Label, Tone} from "./ui/index.ts";',' Label\n Tone');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export const Label = "x";\nexport type Tone = "a" | "b";\n'});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[
    ['Label',`'Label' from './ui/index.ts' is a value, not a component`],
    ['Tone',`'Tone' from './ui/index.ts' is only a type`]]);
});

test('import {type X} of a value says it was imported with type',()=>{
  const app=page('import {type Label, type Tone} from "./ui/index.ts";',' Label\n Tone');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export const Label = "x";\nexport interface Tone { a: string }\n'});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[
    ['Label',`'Label' from './ui/index.ts' is a value imported with 'type', not a component`],
    ['Tone',`'Tone' from './ui/index.ts' is only a type`]]);
});

test('a name the module does not export is TypeScript\'s error at the import and ELN-COMPONENT-IMPORT at the tag',()=>{
  const app=page('import {Missing} from "./ui/index.ts";',' Missing');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
  const result=checked(root);
  const file=sourcePath(path.join(root,'App.eln'));
  assert.ok(result.diagnostics.some(d=>d.code==='TS2305'&&sourcePath(d.file)===file&&d.line===1),JSON.stringify(result.diagnostics));
  const errors=result.diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[['Missing',`'Missing' from './ui/index.ts' does not resolve to a component; see the error at the import`]]);
});

test('a name an index re-exports without a source is ELN-COMPONENT-IMPORT pointing at the index',()=>{
  const app=page('import {Missing} from "./ui/index.ts";',' Missing');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export const x = 1;\nexport {Missing} from "./more.ts";\n','ui/more.ts':'export const y = 2;\n'});
  const result=checked(root);
  assert.ok(result.diagnostics.some(d=>d.code==='TS2305'&&sourcePath(d.file)===sourcePath(path.join(root,'ui','index.ts'))&&d.line===2),JSON.stringify(result.diagnostics));
  const errors=result.diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[['Missing',`'Missing' from './ui/index.ts' does not resolve to a component; see the error at './more.ts' in ui/index.ts`]]);
});
// A project below a linked directory, as macOS's temporary directory sits
// below /var: the index is named from the Surface file all the same.
test('an index a project below a linked directory re-exports without a source is named from the Surface file',t=>{
  const app=page('import {Missing} from "./ui/index.ts";',' Missing');
  const real=project({'app/package.json':esm,'app/App.eln':app,'app/ui/index.ts':'export const x = 1;\nexport {Missing} from "./more.ts";\n','app/ui/more.ts':'export const y = 2;\n'});
  const linked=path.join(temporaryDirectory(path.join(os.tmpdir(),'elnor-discovery-link-')),'linked');
  fs.symlinkSync(real,linked,process.platform==='win32'?'junction':'dir');
  t.after(()=>removeLink(linked));
  const errors=checked(path.join(linked,'app')).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[['Missing',`'Missing' from './ui/index.ts' does not resolve to a component; see the error at './more.ts' in ui/index.ts`]]);
});

test('a namespace binding cannot be a tag',()=>{
  const app=page('import * as Ui from "./ui/index.ts";',' Ui');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[['Ui',`'Ui' is a namespace import; import the component by name: import {Ui} from './ui/index.ts'`]]);
});

test('an untouched name keeps ELN-COMPONENT-IMPORT with the named form in the message',()=>{
  const app=page('',' Missing');
  const root=project({'package.json':esm,'App.eln':app});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-IMPORT');
  assert.deepEqual(errors.map(d=>[at(app,d),d.message]),[['Missing','Missing must be imported from a .eln file, or by name from a module that re-exports one']]);
});

test('a type-only component import keeps ELN-IMPORT-TYPE',()=>{
  for(const header of ['import {type Button} from "./ui/index.ts";','import type {Button} from "./ui/index.ts";']){
    const app=page(header,' Button');
    const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
    const result=checked(root);
    const error=result.diagnostics.find(d=>d.code==='ELN-IMPORT-TYPE');
    assert.ok(error,JSON.stringify(result.diagnostics));
    assert.equal(at(app,error),'Button');
    assert.equal(result.diagnostics.some(d=>d.code==='ELN-COMPONENT-IMPORT'),false);
  }
});

test('a component imported by name and used outside a tag is ELN-IMPORT-USAGE',()=>{
  const app=page('import {Button} from "./ui/index.ts";',' Button\n p (String(Button))');
  const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-IMPORT-USAGE');
  assert.equal(errors.length,1);
  assert.equal(at(app,errors[0]),'Button');
  assert.equal(errors[0].start,app.lastIndexOf('Button'));
});

test('props, events and slots of a named component are checked',()=>{
  const child='component Button(label: string) {\n event pick()\n ui {\n div {\n slot\n }\n }\n}';
  // One error per tag: TypeScript stops at the first argument that fails.
  const ui=' Button label=(1)\n Button label=("a") {\n on missing() => 1\n }\n Button label=("b") {\n fill nowhere {\n span "x"\n }\n }';
  const run=header=>{
    const app=page(header,ui);
    const root=project({'package.json':esm,'App.eln':app,'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':child});
    return checked(root).diagnostics.map(d=>[d.code,d.line,d.message,d.start===undefined?undefined:at(app,d)]);
  };
  const named=run('import {Button} from "./ui/index.ts";');
  assert.deepEqual(named,run('import Button from "./ui/Button.eln";'));
  for(const code of ['TS2322','ELN-SLOT-UNKNOWN'])assert.ok(named.some(d=>d[0]===code),`${code} in ${JSON.stringify(named)}`);
  assert.ok(named.some(d=>d[0].startsWith('TS')&&/missing/.test(d[2])),JSON.stringify(named));
});

test('a component referenced in a TypeScript module is ELN-COMPONENT-USE',()=>{
  const uses='import {Button} from "./index.ts";\nexport const x = Button;\nexport type P = typeof Button;\n';
  const allowed='export {default as Button} from "./Button.eln";\nimport B from "./Button.eln";\nexport {B};\n';
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";\nimport {x} from "./ui/uses.ts";',' Button\n p (String(x))'),
    'ui/index.ts':allowed,'ui/uses.ts':uses,'ui/Button.eln':box('Button')});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE');
  const file=sourcePath(path.join(root,'ui/uses.ts'));
  assert.deepEqual(errors.map(d=>[sourcePath(d.file),d.line,at(uses,d)]),[[file,2,'Button'],[file,3,'Button']]);
  assert.equal(errors[0].start,uses.indexOf('= Button')+2);
  assert.equal(errors[1].start,uses.lastIndexOf('Button'));
  assert.equal(errors[0].message,`'Button' is the Surface component ./Button.eln; it can only be re-exported here and rendered as a tag in a .eln file`);
});

test('a component reached through a namespace or an import type is ELN-COMPONENT-USE',()=>{
  const uses='import * as ui from "./index.ts";\nexport const y = ui.Button;\nexport type Q = typeof import("./index.ts").Button;\n';
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";\nimport {y} from "./ui/uses.ts";',' Button\n p (String(y))'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/uses.ts':uses,'ui/Button.eln':box('Button')});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE');
  assert.deepEqual(errors.map(d=>[d.line,d.start]),[[2,uses.indexOf('ui.Button')+3],[3,uses.lastIndexOf('Button')]]);
});

// A member read by a literal key or a destructuring names the component as
// `lib.Named` does, at the key.
test('a component read from a namespace by a literal key or a destructuring is ELN-COMPONENT-USE',()=>{
  const lib='export {default} from "./Button.eln";\nexport {default as Named} from "./Button.eln";\nexport const helper = 1;\n';
  for(const [statement,at] of [
    ['export const B = lib["Named"];','"Named"'],
    ['export const {Named} = lib;','Named'],
    ['export const {"Named": B} = lib;','"Named"'],
    ['export const {["Named"]: B} = lib;','"Named"'],
    ['export type B = (typeof lib)["Named"];','"Named"'],
    ['export type B = (typeof import("./lib.ts"))["default"];','"default"'],
    ['export const load = () => import("./lib.ts").then(m => m["default"]);','"default"'],
    // A destructuring assignment reads the member as a declaration does.
    ['let Named: unknown; ({Named} = lib);','Named} = lib'],
    ['let x: unknown; ({Named: x} = lib);','Named'],
    ['let x: unknown; ({"Named": x} = lib);','"Named"'],
    ['let x: unknown; ({["Named"]: x} = lib);','"Named"'],
    ['let x: unknown; ({a: {"Named": x}} = {a: lib});','"Named"'],
    ['let x: unknown; ({"helper": x, ["helper"]: x} = lib);',undefined],
    // Reads of other members stay clean, and so does a rest element, whatever
    // its name: it reads no member by that name.
    ['export const h = lib["helper"];\nexport const {helper} = lib;\nexport type H = (typeof lib)["helper"];',undefined],
    ['export const {...Named} = lib;',undefined],
    ['export const {helper, ...Named} = lib;',undefined],
    ['let Named: unknown; ({...Named} = lib);',undefined],
    // An ordinary object literal is no destructuring, whatever its keys.
    ['export const o = {Named: 1, helper: lib.helper};',undefined],
    ['let Named: unknown; for ({Named} of [lib]);','Named} of'],
  ]){
    const uses=`import * as lib from "./lib.ts";\nexport const n = 1;\n${statement}\n`;
    const root=project({'package.json':esm,'App.eln':page('import {n} from "./ui/uses.ts";',' p (String(n))'),
      'ui/uses.ts':uses,'ui/lib.ts':lib,'ui/Button.eln':box('Button')});
    const found=checked(root).diagnostics.filter(d=>d.code!=='ELN-MODULE-DYNAMIC');
    assert.deepEqual(found.map(d=>[d.code,d.line,at===undefined?undefined:sourceAt(uses,d)]),at===undefined?[]:[['ELN-COMPONENT-USE',3,at.replace(/} (= lib|of)$/,'')]],statement);
    if(/} (= lib|of)$/.test(at??''))assert.equal(found[0].start,uses.indexOf(at),statement);
  }
});
const sourceAt=(source,diagnostic)=>source.slice(diagnostic.start,diagnostic.start+diagnostic.length);

// TypeScript's destructuring-assignment query asserts on a target reached
// through a spread; such a target is read from its type, like the declaration
// forms, and the check never fails on valid code without any component.
test('a destructuring assignment through a spread never fails the check',()=>{
  const lib='export {default as Named} from "./Button.eln";\nexport const helper = 1;\n';
  for(const extension of ['ts','js']){
    const declare=name=>extension==='ts'?`let ${name}: unknown;`:`let ${name};`;
    for(const [statement,at] of [
      ['let length = 0; [...{length}] = [lib];',undefined],
      [declare('Named')+' [...[{Named}]] = [lib];','Named}]] ='],
      // The rest here holds the inner array, which has no such member.
      [declare('Named')+' [...[{Named}]] = [[lib]];',undefined],
      [declare('x')+' [first, ...[{"Named": x}]] = [1, lib];','"Named"'],
      // An object target of a rest reads by a numeric key the element that many
      // places after the rest, as the declaration form does.
      [declare('Named')+' [...{0: {Named}}] = [lib];','Named}}] = [lib]'],
      [declare('Named')+' [first, ...{0: {Named}}] = [1, lib];','Named}}] = [1'],
      [declare('Named')+' const arr = [lib, lib]; [first, ...{0: {Named}}] = arr;','Named}}] = arr'],
      [declare('Named')+' const arr = [lib, lib]; [first, ...{10: {Named}}] = arr;','Named}}] = arr'],
      [declare('a')+' [first, ...{0: {"Named": a}}] = [1, lib];','"Named"'],
      [declare('Named')+' [first, ...{1: {Named}}] = [1, lib];',undefined],
      [declare('Named')+' [first, ...{"1": {Named}}] = [1, lib];',undefined],
      // The declaration forms read the same elements.
      ['const [x1, ...{0: {Named}}] = [1, lib];','Named}}] = [1'],
      ['const [x1, ...{1: {Named}}] = [1, lib];',undefined],
      // Past the end of a tuple there is no element to read.
      [declare('x')+' [first, {"Named": x}] = [lib];',undefined],
      // JavaScript's grammar rejects an object rest target; nothing is read.
      [declare('Named')+' ({...{Named}} = lib);',undefined],
    ]){
      const uses=`import * as lib from "./lib.ts";
export const n = 1;
let first;
${statement}
`;
      const root=project({'package.json':esm,'App.eln':page(`import {n} from "./ui/uses.${extension}";`,' p (String(n))'),
        ['ui/uses.'+extension]:uses,'ui/lib.ts':lib,'ui/Button.eln':box('Button')});
      const found=checked(root).diagnostics.filter(d=>d.code.startsWith('ELN-'));
      assert.deepEqual(found.map(d=>[d.code,d.line,d.start]),at===undefined?[]:[['ELN-COMPONENT-USE',4,uses.indexOf(at)]],`${extension}: ${statement}`);
    }
  }
});

// A destructuring default is read when the element's value is undefined, so
// the members read from a nested pattern come from the value or the default:
// either one holding a component is a use, in declarations and assignments.
test('a destructuring default that holds a component is a use, in declarations and assignments',()=>{
  const lib='export {default as Named} from "./Button.eln";\nexport const helper = 1;\n';
  for(const extension of ['ts','js']){
    const declare=name=>extension==='ts'?`let ${name}: unknown;`:`let ${name};`;
    for(const [statement,at] of [
      // Declarations: TypeScript types an element of `[]` as any, the default
      // still holds the component.
      ['const [...[{Named} = lib]] = [];','Named} = lib'],
      ['const [{Named} = lib] = [];','Named} = lib'],
      ['const {a: {Named} = lib} = {};','Named} = lib'],
      ['const {a: [{"Named": b} = lib]} = {a: []};','"Named"'],
      ['const [{Named} = {}] = [lib];','Named} = {}'],
      // Assignments: the value as well as the default.
      [declare('Named')+' [...[{Named} = lib]] = [];','Named} = lib'],
      [declare('Named')+' [{Named} = {}] = [lib];','Named} = {}'],
      [declare('Named')+' ({a: {Named} = lib} = {});','Named} = lib'],
      [declare('Named')+' ({a: {Named} = {}} = {a: lib});','Named} = {}'],
      [declare('b')+' ({a: [{"Named": b} = lib]} = {a: []});','"Named"'],
      // A default that holds no component.
      ['const [{Named} = {Named: 1}] = [];',undefined],
      [declare('Named')+' [{Named} = {Named: 1}] = [{Named: 2}];',undefined],
      [declare('Named')+' ({a: {Named} = {Named: 1}} = {});',undefined],
    ]){
      const uses=`import * as lib from "./lib.ts";\nexport const n = 1;\nlet first;\n${statement}\n`;
      const root=project({'package.json':esm,'App.eln':page(`import {n} from "./ui/uses.${extension}";`,' p (String(n))'),
        ['ui/uses.'+extension]:uses,'ui/lib.ts':lib,'ui/Button.eln':box('Button')});
      const found=checked(root).diagnostics.filter(d=>d.code.startsWith('ELN-'));
      assert.deepEqual(found.map(d=>[d.code,d.line,d.start]),at===undefined?[]:[['ELN-COMPONENT-USE',4,uses.indexOf(at)]],`${extension}: ${statement}`);
    }
  }
});

import ts from 'typescript';
import {componentUseDiagnostics} from '../src/component-imports.mjs';
// A failure of TypeScript's destructuring query is read past from the types
// the target destructures; when typing fails as well, that read is left
// unreported, and the other uses in the module are still found.
test('a TypeScript failure on one destructuring read does not abort the component-use check',()=>{
  const root=project({'lib.ts':'export const lib: {Named: number} = {Named: 1};\n','uses.ts':'import {lib} from "./lib.ts";\nlet Named: unknown;\n({Named} = lib);\nexport const y = lib.Named;\n'});
  const file=path.join(root,'uses.ts').split(path.sep).join('/'),program=ts.createProgram([file],{noEmit:true,allowImportingTsExtensions:true}),checker=program.getTypeChecker();
  const fail=names=>new Proxy(checker,{get:(target,key)=>names.includes(key)?()=>{throw Error('Debug Failure.');}:target[key]});
  const source=program.getSourceFile(file),isComponent=symbol=>symbol.escapedName==='Named'&&symbol.flags&ts.SymbolFlags.Property?path.join(root,'Named.eln'):undefined;
  const both=[source.text.indexOf('{Named} =')+1,source.text.lastIndexOf('Named')];
  const uses=checker=>componentUseDiagnostics(ts,{getTypeChecker:()=>checker},source,isComponent).map(d=>d.start);
  assert.deepEqual(uses(checker),both);
  assert.deepEqual(uses(fail(['getPropertySymbolOfDestructuringAssignment'])),both);
  assert.deepEqual(uses(fail(['getPropertySymbolOfDestructuringAssignment','getTypeAtLocation'])),[source.text.lastIndexOf('Named')]);
});

// import() and import types load a module as static imports do: the Surface
// files and modules they name are discovered, and naming a Surface file there
// is a use of its component outside a re-export.
test('a Surface file or module named by import() or an import type is discovered, and the component use reported',()=>{
  const more='import B from "./Button.eln";\nexport const c = B;\n';
  for(const {name='index.ts',index,where=name,at:text,line=2}of [
    {index:'export const load = () => import("./Button.eln");\n',at:'"./Button.eln"'},
    {index:'export type P = typeof import("./Button.eln").default;\n',at:'"./Button.eln"'},
    {index:'export type M = typeof import("./Button.eln");\n',at:'"./Button.eln"'},
    // A module reached only through import() or an import type.
    {index:'export const load = () => import("./more.ts");\n',where:'more.ts',at:'B;'},
    {index:'export type M = typeof import("./more.ts");\n',where:'more.ts',at:'B;'},
    // A JSDoc import type in a JavaScript module.
    {name:'index.js',index:'/** @type {import("./Button.eln").default | null} */\nexport const p = null;\n',at:'"./Button.eln"'},
    // A JSDoc @import is an import declaration: the use is where its binding is named.
    {name:'index.js',index:'/** @import Button from "./Button.eln" */\n/** @type {typeof Button | null} */\nexport const p = null;\n',at:'Button |',line:3},
  ]){
    const source='export const x = 1;\n'+index;
    const root=project({'package.json':esm,'App.eln':page(`import {x} from "./ui/${name}";`,' p (String(x))'),
      ['ui/'+name]:source,'ui/more.ts':more,'ui/Button.eln':box('Button')});
    // A dynamic import stays refused where the module is loaded, as before.
    const found=checked(root).diagnostics.filter(d=>d.code!=='ELN-MODULE-DYNAMIC');
    const written=where==='more.ts'?more:source;
    assert.deepEqual(found.map(d=>[d.code,sourcePath(d.file),d.line,d.start]),
      [['ELN-COMPONENT-USE',sourcePath(path.join(root,'ui',where)),line,written.indexOf(text)]],index);
    assert.equal(at(written,found[0]),text.replace(/;$| \|$/,''),index);
  }
});

// import() and import types of an ordinary module are not uses because the
// module's default export is a component: only what is read from it can be.
test('import() and import types of a module that re-exports a component report only the component they read',()=>{
  const lib='export {default} from "./Button.eln";\nexport type Helper = number;\nexport const helper = 1;\n';
  for(const [index,expected] of [
    ['export const n: import("./lib.ts").Helper = 1;\n',[]],
    ['export type H = typeof import("./lib.ts").helper;\n',[]],
    ['export const load = () => import("./lib.ts").then(m => m.helper);\n',[]],
    // As `import * as lib`, the module itself is no use of its component.
    ['export type L = typeof import("./lib.ts");\n',[]],
    ['export type B = typeof import("./lib.ts").default;\n',['default']],
    ['export const load = () => import("./lib.ts").then(m => m.default);\n',['default']],
  ]){
    const source='export const x = 1;\n'+index;
    const root=project({'package.json':esm,'App.eln':page('import {x} from "./ui/index.ts";',' p (String(x))'),
      'ui/index.ts':source,'ui/lib.ts':lib,'ui/Button.eln':box('Button')});
    const found=checked(root).diagnostics.filter(d=>d.code!=='ELN-MODULE-DYNAMIC');
    assert.deepEqual(found.map(d=>[d.code,d.line,at(source,d)]),expected.map(text=>['ELN-COMPONENT-USE',2,text]),index);
  }
});

test('a component named in a JSDoc type of a JavaScript module is ELN-COMPONENT-USE',()=>{
  const uses='import {Button} from "./index.js";\n/** @type {typeof Button | null} */\nexport const z = null;\n';
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.js";\nimport {z} from "./ui/uses.js";',' Button\n p (String(z))'),
    'ui/index.js':'export {default as Button} from "./Button.eln";\n','ui/uses.js':uses,'ui/Button.eln':box('Button')});
  const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-COMPONENT-USE');
  assert.deepEqual(errors.map(d=>[d.line,d.start]),[[2,uses.lastIndexOf('Button')]]);
});

test('a bare or namespace import of a .eln file in a local module stays an error',()=>{
  for(const statement of ['import "./Button.eln";','export * from "./Button.eln";']){
    const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
      'ui/index.ts':statement+'\nexport {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
    assert.ok(checked(root).diagnostics.some(d=>d.code==='ELN-MODULE-PATH'),statement);
  }
});

test('an index above the project root and a .js index resolve',()=>{
  const root=project({'package.json':esm,'app/package.json':esm,
    'app/App.eln':page('import {Button} from "../shared/index.ts";\nimport {Card} from "./ui/index.js";',' Button\n Card'),
    'shared/index.ts':'export {default as Button} from "./Button.eln";\n','shared/Button.eln':box('Button'),
    'app/ui/index.js':'export {default as Card} from "./Card.eln";\n','app/ui/Card.eln':box('Card')});
  const result=checked(root,'app/App.eln');
  assert.deepEqual(result.diagnostics,[]);
  const ir=appIr(result,root,'app/App.eln');
  assert.equal(recordOf(ir,'Button').path,sourcePath(path.join(root,'shared/Button.eln')));
  assert.equal(recordOf(ir,'Card').path,sourcePath(path.join(root,'app/ui/Card.eln')));
});

test('projects without indexes keep their graph and gain only componentNames',()=>{
  const root=project({'package.json':esm,'App.eln':page('import Button from "./Button.eln";',' Button'),'Button.eln':box('Button')});
  const result=checked(root);
  assert.deepEqual(result.diagnostics,[]);
  const ir=appIr(result,root);
  assert.deepEqual(ir.imports.map(imp=>imp.path),['./Button.eln']);
  assert.deepEqual([...ir.componentNames],['Button']);
});

test('an ambiguous star export in a JavaScript index fails the check as in TypeScript',()=>{
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.js";',' Button'),
    'ui/index.js':'export * from "./a.js";\nexport * from "./b.js";\n',
    'ui/a.js':'export {default as Button} from "./Button.eln";\n','ui/b.js':'export {default as Button} from "./Other.eln";\n',
    'ui/Button.eln':box('Button'),'ui/Other.eln':box('Other')});
  const ambiguity=checked(root).diagnostics.find(d=>d.code==='TS2308');
  assert.ok(ambiguity);
  assert.equal(sourcePath(ambiguity.file),sourcePath(path.join(root,'ui/index.js')));
  assert.equal(ambiguity.line,2);
});

test('ordinary JavaScript modules stay unchecked beyond their re-exports',()=>{
  const root=project({'package.json':esm,'App.eln':page('import {Button, n} from "./ui/index.js";',' Button\n p (String(n))'),
    'ui/index.js':'export {default as Button} from "./Button.eln";\nexport {n} from "./value.js";\n',
    'ui/value.js':'export const n = 1;\nn.missing();\n','ui/Button.eln':box('Button')});
  assert.deepEqual(checked(root).diagnostics,[]);
});

test('a local module may name a .eln file only to re-export its default',()=>{
  const allowed='export {default} from "./Button.eln";\nexport {default as Primary} from "./Button.eln";\nimport B from "./Button.eln";\nimport {default as C} from "./Button.eln";\nexport {B, C};\n';
  const fine=project({'package.json':esm,'App.eln':page('import Button, {Primary, B, C} from "./ui/index.js";',' Button\n Primary\n B\n C'),
    'ui/index.js':allowed,'ui/Button.eln':box('Button')});
  assert.deepEqual(checked(fine).diagnostics,[]);
  const message="A local module may name a Surface file only to re-export its component: export {default as X} from './Button.eln', or import X from './Button.eln' and export {X}";
  for(const [index,header,ui] of [
    ['export {Nope} from "./Button.eln";\n','import {Nope} from "./ui/index.js";',' Nope'],
    ['export {default as Button} from "./Button.eln";\n','import {Button} from "./ui/index.js";\nimport {y} from "./ui/use.js";',' Button\n p (y)']]){
    const root=project({'package.json':esm,'App.eln':page(header,ui),'ui/index.js':index,
      'ui/use.js':'import {Nope} from "./Button.eln";\nexport const y = String(Nope);\n','ui/Button.eln':box('Button')});
    const errors=checked(root).diagnostics.filter(d=>d.code==='ELN-MODULE-PATH');
    assert.equal(errors.length,1,JSON.stringify(checked(root).diagnostics));
    assert.ok(errors[0].message.startsWith(message),errors[0].message);
  }
});

test('export default of an imported component is a re-export, like export {B as default}',()=>{
  const root=project({'package.json':esm,'App.eln':page('import {B} from "./ui/index.ts";\nimport C from "./ui/c.ts";',' B\n C'),
    'ui/index.ts':'export {default as B} from "./b.ts";\n',
    'ui/b.ts':'import B from "./B.eln";\nexport default B;\n','ui/c.ts':'import B from "./B.eln";\nexport {B as default};\n','ui/B.eln':box('B')});
  const result=checked(root);
  assert.deepEqual(result.diagnostics,[]);
  const ir=appIr(result,root),target=sourcePath(path.join(root,'ui/B.eln'));
  assert.equal(recordOf(ir,'B').path,target);
  assert.equal(recordOf(ir,'C').path,target);
});

test('a missing .eln file named by an index is ELN-IMPORT at the index',()=>{
  for(const name of ['index.js','index.ts']){
    const index='export const x = 1;\nexport {default as Nope} from "./Nope.eln";\n';
    const root=project({'package.json':esm,'App.eln':page(`import {Nope} from "./ui/${name}";`,' Nope'),['ui/'+name]:index});
    const {diagnostics}=checked(root);
    assert.deepEqual(diagnostics.map(d=>[d.code,sourcePath(d.file),d.line,at(index,d),d.message]),
      [['ELN-IMPORT',sourcePath(path.join(root,'ui',name)),2,'./Nope.eln','missing component import ./Nope.eln']]);
  }
});

// A module that cannot be read for another reason than being missing.
const locked=(t,name)=>{
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',function(file,...rest){
    if(String(file).endsWith(name))throw Object.assign(Error(`EACCES: permission denied, open '${file}'`),{code:'EACCES'});
    return read.call(this,file,...rest);
  });
};
test('an unreadable local module is a diagnostic where it is imported',t=>{
  const module='export {default as Button} from "./Button.eln";\n';
  locked(t,'locked.ts');
  const direct=page('import {Button} from "./ui/locked.ts";',' Button');
  const root=project({'package.json':esm,'App.eln':direct,'ui/locked.ts':module,'ui/Button.eln':box('Button')});
  const found=checked(root).diagnostics;
  assert.deepEqual(found.map(d=>[d.code,sourcePath(d.file),d.line,at(direct,d)]),[['ELN-MODULE-RESOLVE',sourcePath(path.join(root,'App.eln')),1,'./ui/locked.ts']]);
  assert.match(found[0].message,/^Cannot read local module '\.\/ui\/locked\.ts': EACCES/);
  const index='export const x = 1;\nexport * from "./locked.ts";\n';
  const nested=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),'ui/index.ts':index,'ui/locked.ts':module,'ui/Button.eln':box('Button')});
  assert.deepEqual(checked(nested).diagnostics.map(d=>[d.code,sourcePath(d.file),d.line,at(index,d)]),[['ELN-MODULE-RESOLVE',sourcePath(path.join(nested,'ui','index.ts')),2,'./locked.ts']]);
  // Reported once however many Surface files reach it.
  const shared=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";\nimport Panel from "./Panel.eln";',' Panel'),
    'Panel.eln':page('import {Button} from "./ui/index.ts";',' Button').replace('App()','Panel()'),'ui/index.ts':index,'ui/locked.ts':module,'ui/Button.eln':box('Button')});
  assert.deepEqual(checked(shared).diagnostics.map(d=>[d.code,sourcePath(d.file),d.line]),[['ELN-MODULE-RESOLVE',sourcePath(path.join(shared,'ui','index.ts')),2]]);
});

import {pathToFileURL,fileURLToPath} from 'node:url';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {readSurfaceGraph as readGraph} from '../src/project-check.mjs';
import {emitGraph} from '../src/compiler.mjs';
import {projectHash} from '../src/source-identity.mjs';

// A built project: every output file by its path under the build, the
// manifest, and the generated module of a Surface or local module source.
const build=(files,entry='App.eln',options={})=>{
  const root=project({'package.json':'{"private":true,"type":"module"}',...files});
  const outputDir=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-named-build-'));
  const checkOutputDir=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-named-check-'));
  const built=buildSurfaceProject(path.join(root,entry),{outputDir,checkOutputDir,...options});
  const manifest=JSON.parse(fs.readFileSync(path.join(outputDir,'manifest.json'),'utf8'));
  const output=new Map(manifest.files.map(record=>[record.file,fs.readFileSync(path.join(outputDir,...record.file.split('/')),'utf8')]));
  const prefix=`builds/${manifest.buildId}/`;
  const component=name=>{const record=manifest.components.find(item=>item.source===name);return record&&output.get(record.file);};
  const module=name=>`${prefix}.elnor-modules/${projectHash(path.join(root,name),root)}.mjs`;
  // The build's own stylesheets, in order; these projects import no CDN stylesheet.
  const stylesheet=()=>manifest.stylesheets.map(item=>fs.readFileSync(path.join(outputDir,...item.file.split('/')),'utf8')).join('');
  return {root,outputDir,manifest,output,prefix,component,module,stylesheet,built};
};
const scripts=result=>[...result.output].filter(([file])=>file.endsWith('.mjs'));
const css=name=>`.${name} { --marker: ${name}; }\n`;

test('component discovery follows ESM names in headers and re-exports',()=>{
  const result=build({
    'App.eln':page('import {Button} from "./ui/index.js";',' Button'),
    'ui/index.ts':'export * from "./more.mjs";\n',
    'ui/more.mts':'export {default as Button} from "./Button.eln";\n',
    'ui/more.mjs':'export {default as Wrong} from "./Missing.eln";\n',
    'ui/Button.eln':box('Button')
  });
  assert.ok(result.component('ui/Button.eln'));
  assert.equal(result.manifest.components.length,2);
});

test('named and default imports emit the same component modules',()=>{
  const shared={'ui/Button.eln':box('Button'),'ui/Card.eln':'import Badge from "./Badge.eln";\n\ncomponent Card() {\n ui {\n Badge\n }\n}','ui/Badge.eln':box('Badge')};
  const named=build({...shared,'App.eln':page('import {Button as Primary, Card} from "./ui/index.ts";',' Primary\n Card'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\n',
    'ui/more.ts':'export {default as Card} from "./Card.eln";\nexport {default as Unused} from "./Unused.eln";\n','ui/Unused.eln':box('Unused')});
  const plain=build({...shared,'App.eln':page('import Primary from "./ui/Button.eln";\nimport Card from "./ui/Card.eln";',' Primary\n Card')});
  const components=result=>scripts(result).filter(([file])=>file.startsWith(result.prefix+'.elnor-components/')).map(([file,code])=>[file.slice(result.prefix.length),code]).sort();
  assert.equal(components(named).length,4);
  assert.deepEqual(components(named),components(plain));
});

test('an index of components only is absent from the build',()=>{
  const result=build({'App.eln':page('import {Button, Card} from "./ui/index.ts";',' Button\n Card'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\n',
    'ui/more.ts':'import Card from "./Card.eln";\nexport {Card};\n','ui/Button.eln':box('Button'),'ui/Card.eln':box('Card')});
  assert.equal(result.output.has(result.module('ui/index.ts')),false);
  assert.equal(result.output.has(result.module('ui/more.ts')),false);
  assert.deepEqual(scripts(result).filter(([file])=>file.includes('.elnor-modules/')),[]);
  assert.doesNotMatch(result.component('App.eln'),/elnor-modules/);
});

// A namespace binding is a value only where the generated code reads it, as
// a named value is; an unread one is no reason to emit its module.
test('an unread namespace import of a side-effect-free index emits no index module',()=>{
  const index='export {default as Button} from "./Button.eln";\n',header='import * as ui from "./ui/index.ts";\nimport {Button} from "./ui/index.ts";';
  const unread=build({'ui/index.ts':index,'ui/Button.eln':box('Button'),'App.eln':page(header,' Button')});
  assert.deepEqual(scripts(unread).filter(([file])=>file.includes('.elnor-modules/')).map(([file])=>file),[]);
  assert.doesNotMatch(unread.component('App.eln'),/elnor-modules/);
  // Read, the namespace keeps its binding and its module.
  const read=build({'ui/index.ts':index+'export const helper = "h";\n','ui/Button.eln':box('Button'),'App.eln':page(header,' Button\n p (ui.helper)')});
  assert.ok(read.output.has(read.module('ui/index.ts')),[...read.output.keys()].join('\n'));
  assert.match(read.component('App.eln'),/import \* as ui from "[^"]*elnor-modules[^"]*";/);
  // Unread, a module with code is still evaluated, once, for its effects.
  const effectful=build({'ui/index.ts':index+'export const helper = "h";\n','ui/Button.eln':box('Button'),'App.eln':page(header,' Button')});
  assert.deepEqual(effectful.component('App.eln').match(/^import .*elnor-modules.*$/gm),[`import "../.elnor-modules/${effectful.module('ui/index.ts').split('/').pop()}";`]);
});

// A named value binding the generated code never reads is elided by
// TypeScript, as an unread namespace is: it is no reason to evaluate a module
// without side effects, and a module with them is evaluated once, bare.
test('an unread named value import of a side-effect-free index emits no index module',()=>{
  const pure='export {default as Button} from "./Button.eln";\nexport type Tone = "warm";\n';
  const unread=build({'ui/index.ts':pure,'ui/Button.eln':box('Button'),'App.eln':page('import {Button, Tone} from "./ui/index.ts";',' Button')});
  assert.deepEqual(scripts(unread).filter(([file])=>file.includes('.elnor-modules/')).map(([file])=>file),[]);
  assert.doesNotMatch(unread.component('App.eln'),/elnor-modules/);
  // Read only in a type, a name is not read either.
  const typed=build({'ui/index.ts':pure,'ui/Button.eln':box('Button'),
    'App.eln':page('import {Button, Tone} from "./ui/index.ts";',' Button\n p (tone)').replace(' ui {',' state tone: Tone = "warm";\n ui {')});
  assert.deepEqual(scripts(typed).filter(([file])=>file.includes('.elnor-modules/')).map(([file])=>file),[]);
  // Read, a value keeps its binding and its module.
  const effectful='export {default as Button} from "./Button.eln";\nexport const helper = "h";\n';
  const read=build({'ui/index.ts':effectful,'ui/Button.eln':box('Button'),'App.eln':page('import {Button, helper} from "./ui/index.ts";',' Button\n p (helper)')});
  assert.match(read.component('App.eln'),/import \{\s*helper\s*\} from "[^"]*elnor-modules[^"]*";/);
  // Unread, a module with code is still evaluated, once, for its effects.
  const bare=build({'ui/index.ts':effectful,'ui/Button.eln':box('Button'),'App.eln':page('import {Button, helper} from "./ui/index.ts";',' Button')});
  assert.deepEqual(bare.component('App.eln').match(/^import .*elnor-modules.*$/gm),[`import "../.elnor-modules/${bare.module('ui/index.ts').split('/').pop()}";`]);
});

test('an index that also exports a value is emitted without .eln re-exports',async()=>{
  const result=build({'App.eln':page('import {Button, C, More, tone} from "./ui/index.ts";',' Button\n C\n More\n p (tone)'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nimport C from "./Card.eln";\nexport {C};\nexport {More, size} from "./more.js";\nexport const tone = "warm";\n',
    'ui/more.js':'import M from "./Card.eln";\nexport {M as More};\nexport default M;\nexport const size = 2;\n',
    'ui/Button.eln':box('Button'),'ui/Card.eln':box('Card')});
  const index=result.output.get(result.module('ui/index.ts'));
  assert.ok(index,[...result.output.keys()].join('\n'));
  // No module names a Surface file; a marker stands for each component.
  for(const [file,code] of scripts(result))assert.doesNotMatch(code,/(?:\bfrom\s*|\bimport\s*)"[^"]*\.eln"/,file);
  assert.match(result.component('App.eln'),/import \{ tone \} from "[^"]+";/);
  const module=await import(pathToFileURL(path.join(result.outputDir,...result.module('ui/index.ts').split('/'))).href);
  assert.deepEqual(Object.keys(module).sort(),['Button','C','More','size','tone']);
  for(const [name,source] of [['Button','ui/Button.eln'],['C','ui/Card.eln'],['More','ui/Card.eln']])
    assert.throws(()=>module[name](),{message:`ELN-COMPONENT-USE: ${name} is the Surface component ${source}; it can only be rendered as a tag in a .eln file`});
});

test('a component imported by name but never rendered contributes nothing',()=>{
  for(const kit of ['','import "./kit.css";\n']){
    const result=build({'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
      'ui/index.ts':kit+'export {default as Card} from "./Card.eln";\nexport {default as Button} from "./Button.eln";\n',
      'ui/kit.css':css('kit'),'ui/card.css':css('card'),'ui/button.css':css('button'),
      'ui/Button.eln':'import "./button.css";\n'+box('Button'),'ui/Card.eln':'import "./card.css";\n'+box('Card')});
    assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','ui/Button.eln']);
    assert.match(result.stylesheet(),/marker: button/);
    assert.doesNotMatch(result.stylesheet(),/marker: card/);
  }
});

test('a component imported by name but not rendered contributes nothing',()=>{
  const result=build({'App.eln':page('import {Button, Card} from "./ui/index.ts";',' Button'),
    'ui/index.ts':'export {default as Card} from "./Card.eln";\nexport {default as Button} from "./Button.eln";\n',
    'ui/card.css':css('card'),'ui/button.css':css('button'),
    'ui/Button.eln':'import "./button.css";\n'+box('Button'),'ui/Card.eln':'import "./card.css";\n'+box('Card')});
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','ui/Button.eln']);
  assert.match(result.stylesheet(),/marker: button/);
  assert.doesNotMatch(result.stylesheet(),/marker: card/);
  assert.doesNotMatch(result.component('App.eln'),/Card/);
});

test('an index with a stylesheet import is evaluated in ES order',()=>{
  const files=index=>({'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),'ui/index.ts':index,
    'ui/kit.css':css('kit'),'ui/button.css':css('button'),'ui/Button.eln':'import "./button.css";\n'+box('Button')});
  const first=build(files('import "./kit.css";\nexport {default as Button} from "./Button.eln";\n'));
  const sheet=first.stylesheet();
  assert.ok(sheet.indexOf('marker: kit')>=0&&sheet.indexOf('marker: kit')<sheet.indexOf('marker: button'),sheet);
  const index=first.module('ui/index.ts').split('/').at(-1);
  assert.match(first.component('App.eln'),new RegExp(`import "[^"]*${index}";`));
  // The component re-exported first is evaluated first, as if the index imported it.
  const second=build(files('export {default as Button} from "./Button.eln";\nimport "./kit.css";\n')).stylesheet();
  assert.ok(second.indexOf('marker: button')>=0&&second.indexOf('marker: button')<second.indexOf('marker: kit'),second);
});

test('stylesheet order does not depend on how a components-only sub-index is re-exported',()=>{
  const files=reexport=>({'App.eln':page('import {Button, Field} from "./ui/index.ts";',' Button\n Field'),
    'ui/index.ts':`import "./kit.css";\n${reexport}\nexport {default as Button} from "./Button.eln";\n`,
    'ui/forms/index.ts':'export {default as Field} from "./Field.eln";\n',
    'ui/kit.css':css('kit'),'ui/button.css':css('button'),'ui/field.css':css('field'),
    'ui/Button.eln':'import "./button.css";\n'+box('Button'),'ui/forms/Field.eln':'import "../field.css";\n'+box('Field')});
  const order=sheet=>[...sheet.matchAll(/marker: (\w+)/g)].map(match=>match[1]);
  for(const reexport of ['export * from "./forms/index.ts";','export {Field} from "./forms/index.ts";',
    'import {Field} from "./forms/index.ts";\nexport {Field};','export {default as Field} from "./forms/Field.eln";'])
    assert.deepEqual(order(build(files(reexport)).stylesheet()),['kit','field','button'],reexport);
});

test('a re-export of only components evaluates a sub-index with side effects',()=>{
  const files=reexport=>({'App.eln':page('import {Button, Field} from "./ui/index.ts";',' Button\n Field'),
    'ui/index.ts':`${reexport}\nexport {default as Button} from "./Button.eln";\n`,
    'ui/forms/index.ts':'import "./forms.css";\nexport {default as Field} from "./Field.eln";\n','ui/forms/forms.css':css('forms'),
    'ui/button.css':css('button'),'ui/Button.eln':'import "./button.css";\n'+box('Button'),'ui/forms/Field.eln':box('Field')});
  const order=sheet=>[...sheet.matchAll(/marker: (\w+)/g)].map(match=>match[1]);
  for(const reexport of ['export * from "./forms/index.ts";','export {Field} from "./forms/index.ts";','import {Field} from "./forms/index.ts";\nexport {Field};'])
    assert.deepEqual(order(build(files(reexport)).stylesheet()),['forms','button'],reexport);
});

test('a re-exported TypeScript module with top-level code is evaluated',async()=>{
  const result=build({'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
    'ui/index.ts':'export * from "./setup.ts";\nexport {default as Button} from "./Button.eln";\n',
    'ui/setup.ts':'export const log: string[] = [];\nlog.push("setup");\n','ui/Button.eln':box('Button')});
  const index=result.module('ui/index.ts');
  assert.match(result.component('App.eln'),new RegExp(`import "[^"]*${index.split('/').at(-1)}";`));
  const module=await import(pathToFileURL(path.join(result.outputDir,...index.split('/'))).href);
  assert.deepEqual(module.log,['setup']);
});

test('one component under a default import and a named alias renders through one module',()=>{
  const result=build({'App.eln':page('import Button from "./ui/Button.eln";\nimport {Button as Primary} from "./ui/index.ts";',' Button\n Primary'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','ui/Button.eln']);
  const button=result.manifest.components.find(item=>item.source==='ui/Button.eln').file.split('/').at(-1);
  const imports=[...result.component('App.eln').matchAll(/import \{ renderOwned as (\w+) \} from "([^"]+)";/g)];
  assert.equal(imports.length,2);
  assert.ok(imports.every(([,,specifier])=>specifier.endsWith(button)),JSON.stringify(imports));
  assert.notEqual(imports[0][1],imports[1][1]);
});

test('emitGraph refuses an unresolved graph',()=>{
  const root=project({'package.json':esm,'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\n','ui/Button.eln':box('Button')});
  const {graph}=readGraph(path.join(root,'App.eln'));
  const out=temporaryDirectory(path.join(os.tmpdir(),'elnor-unresolved-'));
  assert.throws(()=>emitGraph(graph,out),error=>{
    assert.equal(error.message,`ELN-COMPONENT-UNRESOLVED: ${sourcePath(path.join(root,'App.eln'))} imports names from ./ui/index.ts that were never resolved; check the graph with typecheckGraph first`);
    return true;
  });
});

import {setupDOM,FakeNode} from './fake-dom.mjs';
import {createModulePlanner} from '../src/module-plan.mjs';

const said=name=>`component ${name}() {\n ui {\n span "${name}"\n }\n}`;
// Loads the built application and renders its entry into a fake document.
const rendered=async result=>{
  const record=result.manifest.components.find(item=>item.source==='App.eln');
  const module=await import(pathToFileURL(path.join(result.outputDir,...record.file.split('/'))).href);
  setupDOM();const root=new FakeNode('root');module.mount(root,{});
  return root.textContent;
};

test('a JavaScript index re-exporting a component imported from a local module links',async()=>{
  const result=build({'App.eln':page('import {Card} from "./ui/index.js";',' Card'),
    'ui/index.js':'import {Card} from "./more.js";\nexport {Card};\nexport const tone = "warm";\n',
    'ui/more.js':'export {default as Card} from "./Card.eln";\n','ui/Card.eln':said('Card')});
  for(const [file,code] of scripts(result))assert.doesNotMatch(code,/\bCard\b.*from/,file);
  const index=await import(pathToFileURL(path.join(result.outputDir,...result.module('ui/index.js').split('/'))).href);
  assert.deepEqual(Object.keys(index),['Card','tone']);
  assert.throws(()=>index.Card(),{message:'ELN-COMPONENT-USE: Card is the Surface component ui/Card.eln; it can only be rendered as a tag in a .eln file'});
  assert.equal(await rendered(result),'Card');
});

test('an effectful index is evaluated when its value names are only types',()=>{
  for(const [header,params] of [['import {Button, Tone} from "./ui/index.ts";',''],['import {Button, Tone} from "./ui/index.ts";','tone?: Tone']]){
    const result=build({'App.eln':page(header,' Button').replace('App()',`App(${params})`),
      'ui/index.ts':'export * from "./setup.ts";\nexport {default as Button} from "./Button.eln";\nexport type Tone = "a" | "b";\n',
      'ui/setup.ts':'export const log: string[] = [];\nlog.push("setup");\n','ui/Button.eln':box('Button')});
    const index=result.module('ui/index.ts').split('/').at(-1);
    assert.match(result.component('App.eln'),new RegExp(`import "[^"]*${index}";`),params);
  }
});

test('an index orders a component before a later re-export of a module whose earlier import was elided',()=>{
  const result=build({'App.eln':page('import {Button} from "./ui/index.ts";',' Button'),
    'ui/index.ts':'import {a} from "./x.ts";\nexport {default as Button} from "./Button.eln";\nexport {b} from "./x.ts";\n',
    'ui/x.ts':'import "./x.css";\nexport const a = 1;\nexport const b = 2;\n','ui/x.css':css('x'),'ui/button.css':css('button'),
    'ui/Button.eln':'import "./button.css";\n'+box('Button')});
  const sheet=result.stylesheet();
  assert.ok(sheet.indexOf('marker: button')>=0&&sheet.indexOf('marker: button')<sheet.indexOf('marker: x'),sheet);
});

test('a package or URL re-export makes an index effectful',()=>{
  const root=project({'package.json':esm,
    'node_modules/kit/package.json':'{"name":"kit","version":"1.0.0","type":"module","exports":"./index.js"}','node_modules/kit/index.js':'export const v = 1;\n',
    'pure.ts':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\n','more.ts':'export {default as Card} from "./Card.eln";\n',
    'package.ts':'export {default as Button} from "./Button.eln";\nexport {v} from "kit";\n',
    'url.ts':'export {default as Button} from "./Button.eln";\nexport {u} from "https://example.com/u.js";\n',
    'chained.ts':'export * from "./url.ts";\n'});
  const planner=createModulePlanner();
  const free=name=>planner.sideEffectFree(sourcePath(path.join(root,name)));
  assert.deepEqual(['pure.ts','package.ts','url.ts','chained.ts'].map(free),[true,false,false,false]);
});

test('a TypeScript index whose default export is an imported component renders it',async()=>{
  const result=build({'App.eln':page('import B from "./ui/b.ts";',' B'),
    'ui/b.ts':'import B from "./B.eln";\nexport default B;\n','ui/B.eln':said('B')});
  for(const [file,code] of scripts(result))assert.doesNotMatch(code,/\.eln\b/,file);
  assert.equal(result.output.has(result.module('ui/b.ts')),false);
  assert.equal(await rendered(result),'B');
});

test('an import of components alone keeps evaluating a module with side effects',async()=>{
  for(const extension of ['js','ts']){
    const flag=`__elnorMore_${extension}`;
    const result=build({'App.eln':page(`import {Card} from "./ui/index.${extension}";`,' Card'),
      [`ui/index.${extension}`]:`import {Card} from "./more.${extension}";\nexport {Card};\n`,
      [`ui/more.${extension}`]:`import "./more.css";\nReflect.set(globalThis, "${flag}", true);\nexport {default as Card} from "./Card.eln";\n`,
      'ui/more.css':css('more'),'ui/Card.eln':said('Card')});
    assert.match(result.stylesheet(),/marker: more/,extension);
    for(const [file,code] of scripts(result))assert.doesNotMatch(code,/\bCard\b.*from/,file);
    assert.equal(await rendered(result),'Card');
    assert.equal(globalThis[flag],true,extension);
  }
});

// The same application written with a default import of each component and
// with named imports through an index.
const rowsApp=header=>`${header}\n\ncomponent App() {\n state items = [{id: "a"}, {id: "b"}];\n ui {\n ul {\n each item in items by item.id {\n Row label=item.id\n }\n }\n }\n}`;
const row='component Row(label: string) {\n ui {\n li {\n span label\n }\n }\n}';
// Source spans reach the output, so the default spelling is padded to the
// named one's length.
const padded=(named,plain)=>plain.padEnd(named.length);
const componentModules=result=>scripts(result).filter(([file])=>file.startsWith(result.prefix+'.elnor-components/')).map(([file,code])=>[file.slice(result.prefix.length),code]).sort();
const ownedChild='component Child(value: number) {\n event changed(value: number)\n ui {\n div {\n button String(value) => emit.changed(value+1)\n }\n }\n}';
const ownedApp=header=>`${header}\ncomponent App() {\n state value=1;\n action record(next:number){value=next;}\n ui {\n section {\n Child value=value {\n on changed(next) => record(next)\n }\n }\n }\n}`;

test('the region backend finds a child imported by name',()=>{
  const options={regionBackend:true};
  // A list of rows flattened into its parent's region.
  const named=build({'App.eln':rowsApp('import {Row} from "./ui/index.ts";'),'ui/index.ts':'export {default as Row} from "./Row.eln";\n','ui/Row.eln':row},'App.eln',options);
  const plain=build({'App.eln':rowsApp(padded('import {Row} from "./ui/index.ts";','import Row from "./ui/Row.eln";')),'ui/Row.eln':row},'App.eln',options);
  assert.match(plain.component('App.eln'),/defineRegion/);
  assert.deepEqual(componentModules(named),componentModules(plain));
  // A child with events rendered through the owned-region path.
  const ownedNamed=build({'App.eln':ownedApp('import {Child} from "./ui/index.ts";'),'ui/index.ts':'export {default as Child} from "./Child.eln";\n','ui/Child.eln':ownedChild},'App.eln',options);
  const ownedPlain=build({'App.eln':ownedApp(padded('import {Child} from "./ui/index.ts";','import Child from "./ui/Child.eln";')),'ui/Child.eln':ownedChild},'App.eln',options);
  assert.match(ownedPlain.component('ui/Child.eln'),/renderNativeRegionOwned/);
  assert.match(ownedPlain.component('App.eln'),/__elnor_childRegion/);
  assert.deepEqual(componentModules(ownedNamed),componentModules(ownedPlain));
});

test('an index evaluated for values or effects is an ordinary import to the region backend',()=>{
  // The mode of the entry's region: blueprint flattens the rows into the
  // parent, which an import evaluated at runtime must prevent.
  const options={regionBackend:true},regions=result=>result.component('App.eln').match(/defineRegion\(\{[^]*?mode:"(\w+)"/)?.[1]??'general';
  const valued=build({'App.eln':rowsApp('import {Row, tone} from "./ui/index.ts";'),'ui/index.ts':'export {default as Row} from "./Row.eln";\nexport const tone = "warm";\n','ui/Row.eln':row},'App.eln',options);
  const plainValued=build({'App.eln':rowsApp('import Row from "./ui/Row.eln";\nimport {tone} from "./ui/tone.ts";'),'ui/tone.ts':'export const tone = "warm";\n','ui/Row.eln':row},'App.eln',options);
  assert.notEqual(regions(plainValued),'blueprint');
  assert.equal(regions(valued),regions(plainValued));
  const effectful=build({'App.eln':rowsApp('import {Row} from "./ui/index.ts";'),'ui/index.ts':'Reflect.set(globalThis, "__elnorRegionIndex", true);\nexport {default as Row} from "./Row.eln";\n','ui/Row.eln':row},'App.eln',options);
  const plainEffectful=build({'App.eln':rowsApp('import "./ui/effects.ts";\nimport Row from "./ui/Row.eln";'),'ui/effects.ts':'Reflect.set(globalThis, "__elnorRegionIndex", true);\n','ui/Row.eln':row},'App.eln',options);
  assert.notEqual(regions(plainEffectful),'blueprint');
  assert.equal(regions(effectful),regions(plainEffectful));
});

// Contracts hash the component's file and header, which differ between the two
// spellings; every other part must agree.
const sameProof=(named,plain)=>{
  assert.ok(plain,'the default-import application has a hot contract');
  assert.ok(named,'the named-import application has a hot contract');
  const {components:_,...rest}=named,{components:__,...plainRest}=plain;
  assert.deepEqual(Object.keys(named).sort(),Object.keys(plain).sort());
  assert.deepEqual(rest,plainRest);
};

// A list derived through a read-only helper, in the replacement subset of the
// derived-list proof.
const catalog=header=>`${header}\ncomponent App(initial: {id: string}[]) {\n state rows = [...initial];\n state count = 0;\n calc current = shown(rows);\n action choose(id: string) { count = count + 1; }\n ui {\n h1 "Catalog"\n Rows rows=current {\n on choice(id) => choose(id)\n }\n }\n}`;
const rows='component Rows(rows: {id: string}[]) {\n event choice(id: string)\n ui {\n ul {\n each row in rows by row.id {\n li {\n button row.id => emit.choice(row.id)\n }\n }\n }\n }\n}';
const model='export function visible(rows: {id: string}[]) { return rows; }\n';

test('hot proofs treat a named child like a default child',()=>{
  const hot={hot:true};
  const named=build({'App.eln':rowsApp('import {Row} from "./ui/index.ts";'),'ui/index.ts':'export {default as Row} from "./Row.eln";\n','ui/Row.eln':row},'App.eln',hot);
  const plain=build({'App.eln':rowsApp('import Row from "./ui/Row.eln";'),'ui/Row.eln':row},'App.eln',hot);
  sameProof(named.built.hotContract,plain.built.hotContract);
  // The helper beside the component in the same index or imported on its own.
  const derived=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport Rows from "./ui/Rows.eln";'),'ui/model.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  const apart=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport {Rows} from "./ui/index.ts";'),'ui/index.ts':'export {default as Rows} from "./Rows.eln";\n','ui/model.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  sameProof(apart.built.hotContract,derived.built.hotContract);
  const together=build({'App.eln':catalog('import {visible as shown, Rows} from "./ui/index.ts";'),'ui/index.ts':model+'export {default as Rows} from "./Rows.eln";\n','ui/Rows.eln':rows},'App.eln',hot);
  const plainTogether=build({'App.eln':catalog('import {visible as shown} from "./ui/index.ts";\nimport Rows from "./ui/Rows.eln";'),'ui/index.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  sameProof(together.built.hotContract,plainTogether.built.hotContract);
});

test('a component imported by name but not rendered is not a child to hot and region proofs',()=>{
  const index='export {default as Row} from "./Row.eln";\nexport {default as Card} from "./Card.eln";\n',card=box('Card');
  const hot={hot:true};
  const named=build({'App.eln':rowsApp('import {Row, Card} from "./ui/index.ts";'),'ui/index.ts':index,'ui/Row.eln':row,'ui/Card.eln':card},'App.eln',hot);
  const plain=build({'App.eln':rowsApp('import Row from "./ui/Row.eln";'),'ui/Row.eln':row},'App.eln',hot);
  sameProof(named.built.hotContract,plain.built.hotContract);
  const apart=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport {Rows, Card} from "./ui/index.ts";'),'ui/index.ts':'export {default as Rows} from "./Rows.eln";\nexport {default as Card} from "./Card.eln";\n','ui/model.ts':model,'ui/Rows.eln':rows,'ui/Card.eln':card},'App.eln',hot);
  const derived=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport Rows from "./ui/Rows.eln";'),'ui/model.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  sameProof(apart.built.hotContract,derived.built.hotContract);
  const options={regionBackend:true};
  const region=build({'App.eln':rowsApp('import {Row, Card} from "./ui/index.ts";'),'ui/index.ts':index,'ui/Row.eln':row,'ui/Card.eln':card},'App.eln',options);
  const plainRegion=build({'App.eln':rowsApp(padded('import {Row, Card} from "./ui/index.ts";','import Row from "./ui/Row.eln";')),'ui/Row.eln':row},'App.eln',options);
  assert.deepEqual(componentModules(region),componentModules(plainRegion));
});

test('an index evaluated for its effects keeps a named child out of the hot subset, as a bare import does',()=>{
  const hot={hot:true},effects='Reflect.set(globalThis, "__elnorHotIndex", true);\n';
  // A list of rows: the hot experiment counts the evaluated index as an import.
  const named=build({'App.eln':rowsApp('import {Row} from "./ui/index.ts";'),'ui/index.ts':effects+'export {default as Row} from "./Row.eln";\n','ui/Row.eln':row},'App.eln',hot);
  const plain=build({'App.eln':rowsApp('import "./ui/effects.ts";\nimport Row from "./ui/Row.eln";'),'ui/effects.ts':effects,'ui/Row.eln':row},'App.eln',hot);
  assert.equal(plain.built.hotContract,undefined);
  assert.equal(named.built.hotContract,undefined);
  // A derived list: the helper proof rejects the evaluated index.
  const derivedNamed=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport {Rows} from "./ui/index.ts";'),'ui/index.ts':effects+'export {default as Rows} from "./Rows.eln";\n','ui/model.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  const derivedPlain=build({'App.eln':catalog('import {visible as shown} from "./ui/model.ts";\nimport "./ui/effects.ts";\nimport Rows from "./ui/Rows.eln";'),'ui/effects.ts':effects,'ui/model.ts':model,'ui/Rows.eln':rows},'App.eln',hot);
  assert.equal(derivedPlain.built.hotContract,undefined);
  assert.equal(derivedNamed.built.hotContract,undefined);
});

test('an index that evaluates does not emit a components-only module it re-exports with export *',()=>{
  const result=build({'App.eln':page('import {Button, Card, tone} from "./ui/index.ts";',' Button\n Card\n p (tone)'),
    'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport * from "./more.ts";\nexport const tone = "warm";\n',
    'ui/more.ts':'export {default as Card} from "./Card.eln";\n','ui/Button.eln':box('Button'),'ui/Card.eln':box('Card')});
  assert.equal(result.output.has(result.module('ui/more.ts')),false);
  const index=result.output.get(result.module('ui/index.ts'));
  assert.ok(index);assert.doesNotMatch(index,/export \*/);
  assert.equal(scripts(result).filter(([file])=>file.includes('.elnor-modules/')).length,1);
});

// An emitted index exports, in place of each component it exports, a marker
// that fails loudly when used: a use the static check misses is never a
// silent undefined. The index carries a value, so it is emitted; its
// components come directly, through `export *` of a components-only sub-index,
// and through an imported binding re-exported by name and as the default.
const markerMessage=(name,source)=>`ELN-COMPONENT-USE: ${name} is the Surface component ${source}; it can only be rendered as a tag in a .eln file`;
let markerBuild;
const markedIndex=()=>markerBuild??=build({
  'App.eln':page('import {Button, tone} from "./ui/index.ts";\nimport {run} from "./ui/helper.ts";',' Button\n p (tone)\n p (typeof run)'),
  'ui/index.ts':'export {default as Button} from "./Button.eln";\nexport {default as Named} from "./Named.eln";\nexport * from "./forms/index.ts";\nimport B from "./B.eln";\nexport {B};\nexport default B;\nexport const tone = "warm";\n',
  'ui/forms/index.ts':'export {default as Field} from "./Field.eln";\n',
  // TypeScript types the array as a wide union, which the static check does not read.
  'ui/helper.ts':'import * as lib from "./index.ts";\nexport function run(): unknown {\n  // @ts-expect-error: the element is a union\n  const [...[x1, {Named}]] = [1, lib];\n  void x1;\n  return Named({});\n}\n',
  'ui/button.css':css('button'),'ui/named.css':css('named'),'ui/b.css':css('b'),'ui/forms/field.css':css('field'),
  'ui/Button.eln':'import "./button.css";\n'+box('Button'),'ui/Named.eln':'import "./named.css";\n'+box('Named'),
  'ui/B.eln':'import "./b.css";\n'+box('B'),'ui/forms/Field.eln':'import "./field.css";\n'+box('Field')});
const load=(result,name)=>import(pathToFileURL(path.join(result.outputDir,...result.module(name).split('/'))).href);

test('an emitted index exports a marker in place of each component, and any use of it fails',async()=>{
  const result=markedIndex();
  assert.equal(result.output.has(result.module('ui/forms/index.ts')),false);
  const index=await load(result,'ui/index.ts');
  assert.deepEqual(Object.keys(index).sort(),['B','Button','Field','Named','default','tone']);
  assert.equal(index.tone,'warm');
  for(const [name,source] of [['Button','ui/Button.eln'],['Named','ui/Named.eln'],['Field','ui/forms/Field.eln'],['B','ui/B.eln'],['default','ui/B.eln']]){
    const marker=index[name],expected={message:markerMessage(name,source)};
    assert.notEqual(marker,undefined,name);
    assert.equal(typeof marker,'function',name);
    for(const use of [()=>marker({}),()=>new marker(),()=>marker.name,()=>{marker.x=1;},()=>'x' in marker,()=>Object.keys(marker),
      ()=>Object.getPrototypeOf(marker),()=>Object.defineProperty(marker,'x',{value:1}),()=>`${marker}`,()=>marker instanceof Function])
      assert.throws(use,expected,`${name}: ${use}`);
  }
  // The use the static check misses fails with the marker's error.
  const helper=await load(result,'ui/helper.ts');
  assert.throws(()=>helper.run(),{message:markerMessage('Named','ui/Named.eln')});
});

test('a marker loads neither the component module nor its stylesheet',()=>{
  const result=markedIndex();
  const index=result.output.get(result.module('ui/index.ts'));
  assert.match(index,/\/\* @__PURE__ \*\//);
  const specifiers=[...index.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)"([^"]+)"/g)].map(match=>match[1]);
  assert.deepEqual(specifiers,[]);
  assert.deepEqual(result.manifest.components.map(item=>item.source).sort(),['App.eln','ui/Button.eln']);
  const sheet=result.stylesheet();
  assert.match(sheet,/marker: button/);
  for(const name of ['named','b','field'])assert.doesNotMatch(sheet,new RegExp(`marker: ${name}\\b`),name);
});

test('a marker never duplicates an export name, and a local export shadows a star export',async()=>{
  const flag='__elnorMarkerEffects';
  const result=build({'App.eln':page('import {Field, tone} from "./ui/index.ts";',' Field\n p (tone)'),
    'ui/index.ts':'export * from "./forms/index.ts";\nexport {default as Field} from "./forms/Field.eln";\nexport * from "./effects.ts";\nexport {default as Card} from "./Card.eln";\nexport * from "./shadow.ts";\nexport const Badge = "value";\nexport const tone = "warm";\n',
    'ui/forms/index.ts':'export {default as Field} from "./Field.eln";\n',
    'ui/effects.ts':`Reflect.set(globalThis, "${flag}", true);\nexport {default as Card} from "./Card.eln";\n`,
    'ui/shadow.ts':'export {default as Badge} from "./Badge.eln";\n',
    'ui/forms/Field.eln':box('Field'),'ui/Card.eln':box('Card'),'ui/Badge.eln':box('Badge')});
  // Node refuses to link a module that exports a name twice.
  const index=await load(result,'ui/index.ts');
  assert.deepEqual(Object.keys(index).sort(),['Badge','Card','Field','tone']);
  assert.equal(index.Badge,'value');
  assert.throws(()=>index.Card(),{message:markerMessage('Card','ui/Card.eln')});
  assert.throws(()=>index.Field(),{message:markerMessage('Field','ui/forms/Field.eln')});
  const effects=await load(result,'ui/effects.ts');
  assert.deepEqual(Object.keys(effects),['Card']);
  assert.throws(()=>effects.Card(),{message:markerMessage('Card','ui/Card.eln')});
  assert.equal(globalThis[flag],true);
});

test('a name exported only as a type has no marker',()=>{
  const root=project({'package.json':esm,'App.eln':box('App'),
    'index.ts':'import type B from "./B.eln";\nexport {B};\nexport type {default as C} from "./B.eln";\nexport {type default as D} from "./B.eln";\nexport type * from "./forms.ts";\nimport E from "./B.eln";\nexport {E as "kit-e"};\nexport const t = 1;\n',
    'forms.ts':'export {default as Field} from "./Field.eln";\nexport const v = 1;\n','B.eln':box('B'),'Field.eln':box('Field')});
  const planner=createModulePlanner(undefined,{root});
  const included=planner.include('./index.ts',path.join(root,'App.eln'));
  assert.deepEqual(included.errors,[]);
  const files=planner.files();
  assert.equal(files.size,1);
  const [code]=files.values();
  const exported=[...code.matchAll(/^export \{([^}]*)\}/gm)].flatMap(match=>match[1].split(',').map(item=>item.trim().split(' as ').at(-1)));
  assert.deepEqual(exported,['"kit-e"']);
  assert.match(code,/\("kit-e", "B\.eln"\)/);
});

// TypeScript's resolution, step by step: an import reaches a name only if the
// module it names exports that name at runtime, and a type-only star exports
// none.
test('a component reached through an import of a type-only star export has no marker',()=>{
  const root=project({'package.json':esm,'App.eln':box('App'),
    'index.ts':'import {Field} from "./forms.ts";\nexport {Field};\nimport {Card} from "./cards.ts";\nexport {Card};\nexport const t = 1;\n',
    'forms.ts':'export type * from "./fields.ts";\nexport const v = 1;\n','fields.ts':'export {default as Field} from "./Field.eln";\n',
    'cards.ts':'export * from "./more.ts";\n','more.ts':'export {default as Card} from "./Card.eln";\n',
    'Field.eln':box('Field'),'Card.eln':box('Card')});
  const planner=createModulePlanner(undefined,{root});
  assert.deepEqual(planner.include('./index.ts',path.join(root,'App.eln')).errors,[]);
  const index=planner.files().get('.elnor-modules/'+projectHash(path.join(root,'index.ts'),root)+'.mjs');
  assert.ok(index,[...planner.files().keys()].join('\n'));
  const exported=[...index.matchAll(/^export \{([^}]*)\}/gm)].flatMap(match=>match[1].split(',').map(item=>item.trim().split(' as ').at(-1)));
  assert.deepEqual(exported.sort(),['Card']);
});

// The markers come first, so top-level code of the module that reaches one
// through an import cycle meets the marker, not an uninitialized binding.
test('a marker is initialized before the module code that reaches it through an import cycle',async()=>{
  const result=build({'App.eln':page('import {Button, tone} from "./ui/index.ts";',' Button\n p (tone)'),
    'ui/index.ts':'import {setup} from "./helper.ts";\nexport {default as Button} from "./Button.eln";\nexport {default as Named} from "./Named.eln";\nexport const tone: string = setup();\n',
    'ui/helper.ts':'import * as lib from "./index.ts";\nexport function setup(): string {\n  try {\n    // @ts-expect-error: the element is a union\n    const [...[x1, {Named}]] = [1, lib];\n    void x1;\n    Named({});\n  } catch (error) {\n    return (error as Error).message;\n  }\n  return "unreachable";\n}\n',
    'ui/Button.eln':box('Button'),'ui/Named.eln':box('Named')});
  const index=await load(result,'ui/index.ts');
  assert.equal(index.tone,markerMessage('Named','ui/Named.eln'));
});

// Star exports that form a cycle: every module of the cycle exports what the
// others reach, as ES links them, so each carries the marker. In the second
// cycle the local re-export is read while its own module is still being read.
test('modules whose star exports form a cycle each export the marker of a component they reach',async()=>{
  const result=build({'App.eln':page('import {results} from "./ui/helper.ts";',' p (String(results().length))'),
    'ui/a.ts':'export * from "./b.ts";\nexport {default as Named} from "./Named.eln";\nexport const a = 1;\n',
    'ui/b.ts':'export * from "./a.ts";\nexport const b = 2;\n',
    'ui/c.ts':'export {Named as Alias} from "./d.ts";\nexport * from "./w.ts";\nexport const c = 3;\n',
    'ui/d.ts':'export * from "./c.ts";\nexport const d = 4;\n',
    'ui/w.ts':'export {default as Named} from "./Named.eln";\n',
    // A computed key, which the static check does not read.
    'ui/helper.ts':'import * as a from "./a.ts";\nimport * as b from "./b.ts";\nimport * as c from "./c.ts";\nimport * as d from "./d.ts";\n'+
      'const read = (lib: object, name: string): string => {\n  const value = (lib as Record<string, unknown>)[name];\n  if (value === undefined) return `${name} is undefined`;\n  try { (value as () => void)(); } catch (error) { return (error as Error).message; }\n  return "called";\n};\n'+
      'export const results = (): string[] => [read(a, "Named"), read(b, "Named"), read(c, "Named"), read(c, "Alias"), read(d, "Named"), read(d, "Alias")];\n',
    'ui/Named.eln':box('Named')});
  const helper=await load(result,'ui/helper.ts');
  assert.deepEqual(helper.results(),['Named','Named','Named','Alias','Named','Alias'].map(name=>markerMessage(name,'ui/Named.eln')));
});

// Every file of an example directory, by its path under it.
const readTree=(directory,prefix='')=>Object.fromEntries(fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>
  entry.isDirectory()?Object.entries(readTree(path.join(directory,entry.name),prefix+entry.name+'/')):[[prefix+entry.name,fs.readFileSync(path.join(directory,entry.name),'utf8')]]));

test('the component-imports example builds the same component modules as default imports',()=>{
  const files=readTree(fileURLToPath(new URL('../examples/component-imports',import.meta.url)));
  const header='import {Button as Primary, Field, formatCount} from "./ui/index.ts";';
  assert.ok(files['App.eln'].includes(header),'the example imports through the index');
  const plain=build({...files,'App.eln':files['App.eln'].replace(header,
    'import Primary from "./ui/Button.eln";\nimport Field from "./ui/forms/Field.eln";\nimport {formatCount} from "./ui/format.ts";')});
  const named=build(files);
  for(const source of ['ui/Button.eln','ui/forms/Field.eln']){
    assert.ok(named.component(source),source+' is built');
    assert.equal(named.component(source),plain.component(source),source);
  }
});

// Whatever temporary directory a test above made and did not remove.
after(removeTemporaryDirectories);
