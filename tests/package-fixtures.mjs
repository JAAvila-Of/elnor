// Shared npm package fixtures for build, check and preview tests. Packages are
// written into a temporary project; only bundled output ever runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {elnorVersion} from '../src/elnor-version.mjs';

export function packageProject(t,prefix='elnor-packages-'){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),prefix));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  const pkg=(name,manifest,files)=>{
    write(path.join('app/node_modules',name,'package.json'),JSON.stringify({name,version:'1.0.0',...manifest}));
    for(const [file,text] of Object.entries(files))write(path.join('app/node_modules',name,file),text);
  };
  write('app/package.json','{"private":true,"type":"module"}');
  pkg('fake-esm',{type:'module',exports:{'.':{types:'./index.d.ts',default:'./index.js'}}},{
    'index.js':'export const greet=name=>"Hello "+name;','index.d.ts':'export declare function greet(name: string): string;'});
  pkg('fake-cjs',{main:'index.js',types:'index.d.ts'},{
    'index.js':'exports.add=(a,b)=>a+b;','index.d.ts':'export declare function add(a: number, b: number): number;'});
  write('app/lib.ts','import {add} from "fake-cjs";\nexport const total = (): number => add(2, 3);\n');
  const entry=write('app/App.eln',['import {greet} from "fake-esm";','import {total} from "./lib.ts";','component App() {',
    '  state message: string = greet("Ada");','  state sum: number = total();','  ui {','    p message','    p sum','  }','}',''].join('\n'));
  return {root,app:path.join(root,'app'),entry,write,pkg,outputDir:path.join(root,'out'),checkOutputDir:path.join(root,'check')};
}
// A project that installs Elnor libraries: library() writes a package under
// app/node_modules (or at `at`, outside any node_modules, for a linked one)
// with an elnor root export, "type": "module" and a peer range on this Elnor
// unless the manifest overrides them.
export function libraryProject(t,{peer=`^${elnorVersion()}`}={}){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-libraries-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('app/package.json','{"private":true,"type":"module"}');
  const importer=write('app/main.ts','export {};\n');
  const library=(name,manifest={},files={'src/index.ts':'export const value = 1;\n'},at=path.join('app/node_modules',name))=>{
    write(path.join(at,'package.json'),JSON.stringify({name,version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},
      peerDependencies:{elnor:peer},...manifest}));
    for(const [file,text] of Object.entries(files))write(path.join(at,file),text);
    return path.join(root,at);
  };
  return {root,app:path.join(root,'app'),importer,write,library};
}
// An application that installs the Elnor library my-kit, beside packageProject's
// ordinary packages. kit() writes a copy of a library at `at` (my-kit under
// app/node_modules by default): a root export and a "./forms" subpath, each
// naming a TypeScript index of components only (Button, Field), "type":
// "module" and a peer range on this Elnor. Each component shows the
// library's version. files replace or add files (undefined leaves one out);
// manifest replaces fields of package.json.
export function kitProject(t){
  const f=packageProject(t,'elnor-kit-');
  const kit=({at='app/node_modules/my-kit',name='my-kit',version='1.0.0',manifest={},files={}}={})=>{
    f.write(path.join(at,'package.json'),JSON.stringify({name,version,type:'module',
      exports:{'.':{elnor:'./src/index.ts'},'./forms':{elnor:'./src/forms/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`},...manifest}));
    const defaults={
      'src/index.ts':'export {default as Button} from "./Button.eln";\n',
      'src/Button.eln':`component Button(label: string) {\n  ui {\n    div {\n      p (label)\n      span "${name} ${version}"\n    }\n  }\n}\n`,
      'src/forms/index.ts':'export {default as Field} from "./Field.eln";\n',
      'src/forms/Field.eln':`component Field(name: string) {\n  ui {\n    div {\n      p (name)\n      span "${name} ${version} field"\n    }\n  }\n}\n`};
    for(const [file,text] of Object.entries({...defaults,...files}))if(text!==undefined)f.write(path.join(at,file),text);
    return path.join(f.root,at);
  };
  // The application's entry, from its header and the lines inside ui { div { … } }.
  const page=(header,body,file='app/App.eln')=>f.write(file,`${header}\n\ncomponent App() {\n  ui {\n    div {\n${body.map(line=>'      '+line+'\n').join('')}    }\n  }\n}\n`);
  return {...f,kit,page};
}
