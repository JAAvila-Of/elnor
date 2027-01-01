import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {FakeNode,setupDOM} from './fake-dom.mjs';
import {refusedLink} from '../src/link-policy.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {createProjectPreview,createPreviewInputs} from '../src/project-preview.mjs';
import {createProjectDev} from '../src/project-dev.mjs';

// A directory link, as each platform makes one without privileges: a
// junction on Windows, a symbolic link elsewhere.
const linkDirectory=(target,link)=>fs.symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
// Removes a link alone, never what it leads to.
const removeLink=link=>{if(!fs.lstatSync(link,{throwIfNoEntry:false}))return;try{fs.unlinkSync(link);}catch{fs.rmdirSync(link);}};
// A temporary directory whose links are removed before the tree, so that
// removing it never follows one.
function scratch(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-link-policy-')),links=[];
  t.after(()=>{
    for(const link of links.reverse())removeLink(link);
    fs.rmSync(root,{recursive:true,force:true});
  });
  const directory=name=>{const file=path.join(root,name);fs.mkdirSync(file,{recursive:true});return file;};
  const link=(target,name)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});linkDirectory(path.join(root,target),file);links.push(file);return file;};
  return {root,directory,link};
}

test('a link above the root is accepted, as macOS links /var and /tmp',t=>{
  const s=scratch(t);s.directory('real/project/out');s.link('real','linked');
  const project=path.join(s.root,'linked','project');
  assert.equal(refusedLink(path.join(project,'out'),{root:project}),undefined);
  assert.equal(refusedLink(path.join(project,'out','builds','missing.mjs'),{root:path.join(project,'out')}),undefined);
});

test('a link at the root or below it is refused, the first one from the top',t=>{
  const s=scratch(t);s.directory('elsewhere/deeper');s.directory('project');
  const root=path.join(s.root,'project');
  const first=s.link('elsewhere','project/linked');
  assert.equal(refusedLink(path.join(first,'deeper','file.mjs'),{root}),first);
  // The root itself being a link is refused too: what it holds is the root's.
  const linkedRoot=s.link('elsewhere','linked-root');
  assert.equal(refusedLink(path.join(linkedRoot,'deeper'),{root:linkedRoot}),linkedRoot);
});

test('links a package manager makes inside node_modules are accepted where packages are read, node_modules itself is not',t=>{
  const s=scratch(t);s.directory('packages/kit/src');s.directory('project/node_modules/@scope');s.directory('store/pnpm-kit');
  const root=path.join(s.root,'project');
  s.link('packages/kit','project/node_modules/kit');
  s.link('packages/kit','project/node_modules/@scope/kit');
  s.directory('project/node_modules/.pnpm');s.link('store/pnpm-kit','project/node_modules/.pnpm/pnpm-kit');
  // Accepted where packages are read (the watched directory, observed
  // inputs: packageLinks), refused below a root Elnor writes (the output and
  // the cache), whatever directory the link is in.
  const accepted=file=>refusedLink(file,{root,packageLinks:true});
  assert.equal(accepted(path.join(root,'node_modules','kit','src','Button.eln')),undefined);
  assert.equal(accepted(path.join(root,'node_modules','@scope','kit','src')),undefined);
  assert.equal(accepted(path.join(root,'node_modules','.pnpm','pnpm-kit','index.js')),undefined);
  assert.equal(refusedLink(path.join(root,'node_modules','kit','src','Button.eln'),{root}),path.join(root,'node_modules','kit'));
  s.directory('other');s.directory('second');
  const modules=s.link('other','second/node_modules');
  assert.equal(refusedLink(path.join(modules,'kit'),{root:path.join(s.root,'second'),packageLinks:true}),modules);
});

test('a path that does not exist yet has no link',t=>{
  const s=scratch(t);s.directory('project');
  assert.equal(refusedLink(path.join(s.root,'project','out','builds','id','a.mjs'),{root:path.join(s.root,'project','out')}),undefined);
});

// On macOS, /var and /tmp are system links, so a project under
// the temporary directory sits below a linked parent directory. Every
// platform makes that shape here: tmp/linked leads to tmp/real.
function linkedProject(t){
  const s=scratch(t);s.directory('real/project');s.link('real','linked');
  const project=path.join(s.root,'linked','project'),entry=path.join(project,'App.eln');
  fs.writeFileSync(entry,'component App() {\n  ui {\n    h1 "linked parent"\n  }\n}\n');
  return {...s,project,entry,outputDir:path.join(project,'out'),checkOutputDir:path.join(project,'.check')};
}

test('a project under a linked parent directory builds',t=>{
  const f=linkedProject(t);
  const built=buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  assert.ok(fs.existsSync(path.join(f.root,'real','project','out',built.entryOutput)));
  // And again, over its own output.
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
});

test('a linked project parent and a second source alias preserve one module instance',async t=>{
  const f=linkedProject(t);
  const real=path.join(f.root,'real','project');
  fs.writeFileSync(path.join(real,'package.json'),'{"type":"module"}');
  f.directory('real/project/lib');
  f.link('real/project/lib','real/project/alias');
  fs.writeFileSync(path.join(real,'lib/counter.mts'),'let n = 0; export function next() { return ++n; }');
  fs.writeFileSync(f.entry,`import {next as direct} from "./lib/counter.mjs";
import {next as linked} from "./alias/counter.mjs";
component App() {
  action read() { return JSON.stringify([direct(), linked()]); }
  ui {
    span read()
  }
}
`);
  // Load only the generated entry, as an application does. Importing both
  // source paths here would test the host loader's own alias handling.
  setupDOM();
  let previous;
  for(const project of [f.project,real]){
    const outputDir=path.join(project,'out');
    const entry=path.join(project,'App.eln'),options={outputDir,checkOutputDir:path.join(project,'.check')};
    const built=buildSurfaceProject(entry,options);
    const manifest=JSON.parse(fs.readFileSync(built.manifest,'utf8'));
    const modules=manifest.files.filter(file=>file.file.includes('/.elnor-modules/'));
    assert.equal(modules.length,1);
    const {mount}=await import(pathToFileURL(path.join(outputDir,built.entryOutput)).href);
    const root=new FakeNode('root'),dispose=mount(root,{});
    try{assert.equal(root.textContent,'[1,2]');}finally{dispose();}
    assert.equal(root.childNodes.length,0);
    const hot=buildSurfaceProject(entry,{...options,hot:true,mode:'development'});
    const {moduleRevision}=JSON.parse(fs.readFileSync(hot.manifest,'utf8'));
    assert.match(moduleRevision,/^[a-f0-9]{64}$/);
    const identity={owner:manifest.ownerId,file:path.basename(modules[0].file),hash:modules[0].sha256,moduleRevision};
    if(previous)assert.deepEqual(identity,previous);
    previous=identity;
  }
});

test('a project under a linked parent directory previews',async t=>{
  const f=linkedProject(t);
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  const server=createProjectPreview({outputDir:f.outputDir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const response=await fetch('http://127.0.0.1:'+server.address().port);
  assert.equal(response.status,200);
});

test('a project under a linked parent directory runs in development',t=>{
  const f=linkedProject(t);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,watchDir:f.project});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  const first=dev.status().lastBuild.buildId;
  fs.writeFileSync(f.entry,'component App() {\n  ui {\n    h1 "edited"\n  }\n}\n');
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  assert.notEqual(dev.status().lastBuild.buildId,first);
});

test('a link inside the output directory is still refused',t=>{
  const f=linkedProject(t);
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  const external=s=>path.join(f.root,s);fs.mkdirSync(external('external'));
  const generations=path.join(f.outputDir,'builds');
  fs.renameSync(generations,path.join(f.outputDir,'saved-builds'));
  linkDirectory(external('external'),generations);
  t.after(()=>removeLink(generations));
  assert.throws(()=>buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir}),/ELN-PROJECT-OUTPUT: .*symlinks or junctions/);
  assert.deepEqual(fs.readdirSync(external('external')),[]);
  assert.throws(()=>createProjectPreview({outputDir:f.outputDir}),/ELN-PROJECT-PREVIEW/);
});

test('a link inside the watched directory is still refused',t=>{
  const f=linkedProject(t);
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,watchDir:f.project});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  fs.mkdirSync(path.join(f.root,'outside'));fs.copyFileSync(f.entry,path.join(f.root,'outside','App.eln'));
  const inside=path.join(f.project,'parts');linkDirectory(path.join(f.root,'outside'),inside);
  t.after(()=>removeLink(inside));
  dev.poll();assert.equal(dev.status().state,'scan-error');
  assert.match(dev.status().error.message,/watch contract/);
  // A watch directory that is itself a link is refused when the server starts.
  assert.throws(()=>createProjectDev({entry:path.join(inside,'App.eln'),outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,watchDir:inside}),/ELN-PROJECT-DEV/);
});

// What the classification of a bare import looked at includes TypeScript's
// candidates in every node_modules up to the drive's root, and a link among
// them is no reason for dev to refuse what the build accepts: it is
// observed through the link. Here proj/node_modules is a link the project
// never uses (it holds nothing), then one through which it uses a package.
function linkedAncestorProject(t,s){
  s.directory('elsewhere');
  const write=(name,text)=>{const file=path.join(s.root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);return file;};
  write('proj/app/package.json','{"type":"module"}');
  write('proj/app/node_modules/plainjs/package.json',JSON.stringify({name:'plainjs',main:'./index.js'}));
  write('proj/app/node_modules/plainjs/index.js','globalThis.plain = 1;\n');
  s.link('elsewhere','proj/node_modules');
  write('proj/app/kit.ts','import "plainjs";\nexport const s: string = "a";\n');
  const entry=write('proj/app/App.eln','import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n');
  const project=path.join(s.root,'proj');
  return {entry,write,app:path.join(project,'app'),outputDir:path.join(project,'out'),checkOutputDir:path.join(project,'check')};
}
function devOf(t,f){
  const dev=createProjectDev({entry:f.entry,outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,watchDir:f.app});
  t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
  return dev;
}
test('a linked ancestor node_modules the project never uses does not stop dev, as it does not stop the build',t=>{
  const s=scratch(t),f=linkedAncestorProject(t,s);
  buildSurfaceProject(f.entry,{outputDir:path.join(s.root,'built'),checkOutputDir:path.join(s.root,'built-check')});
  const dev=devOf(t,f);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  assert.equal(dev.poll(),false);assert.equal(dev.poll(),false);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  // Observed, not refused: the linked candidate is among what dev watches.
  assert.ok(dev.status().dependencies.some(input=>input.file.startsWith(path.join(s.root,'proj','node_modules'))));
});
test('a package used through a linked ancestor node_modules is observed through the link',t=>{
  const s=scratch(t),f=linkedAncestorProject(t,s);
  f.write('elsewhere/sidepkg/package.json',JSON.stringify({name:'sidepkg',main:'./index.js'}));
  const runtime=f.write('elsewhere/sidepkg/index.js','globalThis.side = 1;\n');
  f.write('proj/app/kit.ts','import "plainjs";\nimport "sidepkg";\nexport const s: string = "a";\n');
  buildSurfaceProject(f.entry,{outputDir:path.join(s.root,'built'),checkOutputDir:path.join(s.root,'built-check')});
  const dev=devOf(t,f);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
  assert.equal(dev.poll(),false);assert.equal(dev.status().state,'ready',dev.status().error?.message);
  // The package's runtime file goes, through the link: the next build fails,
  // and it comes back.
  fs.unlinkSync(runtime);
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'error');
  assert.match(dev.status().error.diagnostics?.map(item=>item.message).join('\n')??dev.status().error.message,/sidepkg/);
  fs.writeFileSync(runtime,'globalThis.side = 2;\n');
  dev.poll();assert.equal(dev.poll(),true);
  assert.equal(dev.status().state,'ready',dev.status().error?.message);
});

// An explicit CSS or props file directly inside a linked directory, as
// macOS's /tmp/style.css is: the link is above the file and accepted. The
// file itself being a link is refused.
test('an explicit CSS or props file directly inside a linked directory is read',async t=>{
  const s=scratch(t);s.directory('real');
  fs.writeFileSync(path.join(s.root,'real','style.css'),'p { color: red; }');
  fs.writeFileSync(path.join(s.root,'real','props.json'),'{"label":"linked"}');
  const linked=s.link('real','linked');
  const inputs=createPreviewInputs({cssFile:path.join(linked,'style.css'),propsFile:path.join(linked,'props.json')});
  const read=inputs.read();
  assert.equal(inputs.status().state,'ready',JSON.stringify(inputs.status()));
  assert.equal(read.serializedProps,'{"label":"linked"}');
  assert.equal(read.style.toString('utf8'),'p { color: red; }');
  // The preview server reads an explicit stylesheet the same way.
  const f=linkedProject(t);
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
  const server=createProjectPreview({outputDir:f.outputDir,cssFile:path.join(linked,'style.css')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port+'/preview/style.css')).text(),'p { color: red; }');
  // A file that is itself a link is still refused.
  const external=path.join(s.root,'external.css');fs.writeFileSync(external,'p {}');
  const own=path.join(s.root,'real','own.css');fs.symlinkSync(external,own,'file');
  t.after(()=>removeLink(own));
  const refused=createPreviewInputs({cssFile:own});
  assert.throws(()=>refused.read(),/ELN-PROJECT-PREVIEW/);
});

// A project opened through a link that imports a package: the bundler names
// its files from a working directory, and one reached through a link named
// the bundles somewhere else. The project builds, previews and runs in
// development as the same project opened by its real path does, with the
// link above the project or the project's own directory being the link.
function linkedPackageProject(t,shape){
  const s=scratch(t),real=s.directory('real/project');
  const write=(name,text)=>{const file=path.join(real,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
  write('package.json','{"name":"app","private":true,"type":"module"}');
  write('node_modules/pkg/package.json',JSON.stringify({name:'pkg',version:'1.0.0',type:'module',main:'./index.js',types:'./index.d.ts'}));
  write('node_modules/pkg/index.js','export const greeting = "from the package";\n');
  write('node_modules/pkg/index.d.ts','export declare const greeting: string;\n');
  write('node_modules/pkg/a.css','p { color: red; }\n');
  write('kit.ts','import {greeting} from "pkg";\nimport "pkg/a.css";\nexport const s: string = greeting;\n');
  write('App.eln','import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    h1 (s)\n  }\n}\n');
  const project=shape==='parent'?path.join(s.link('real','linked'),'project'):s.link('real/project','opened');
  // Under a linked parent the output and the check directory are the
  // project's own, below the link, as the scripts place them.
  const at=(directory,name)=>{const generated=shape==='parent'?path.join(directory,'.'+name):path.join(s.root,name);
    return {project:directory,entry:path.join(directory,'App.eln'),outputDir:path.join(generated,'out'),checkOutputDir:path.join(generated,'check')};};
  return {...s,linked:at(project,'through-link'),plain:at(real,'by-real-path')};
}
const outputsOf=(f,mode)=>{
  buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir,mode});
  const manifest=JSON.parse(fs.readFileSync(path.join(f.outputDir,'manifest.json'),'utf8'));
  return manifest.files.map(file=>[file.file.replace(/^builds\/[^/]+\//,'builds/<id>/'),file.sha256]).sort();
};
for(const [shape,what] of [['parent','under a linked parent directory'],['root','whose own directory is a link']]){
  test(`a project ${what} that imports a package builds as by its real path, in every mode`,t=>{
    const f=linkedPackageProject(t,shape);
    for(const mode of ['development','production'])assert.deepEqual(outputsOf(f.linked,mode),outputsOf(f.plain,mode),mode);
  });
  test(`a project ${what} that imports a package previews and runs in development`,async t=>{
    const {linked:f}=linkedPackageProject(t,shape);
    buildSurfaceProject(f.entry,{outputDir:f.outputDir,checkOutputDir:f.checkOutputDir});
    const server=createProjectPreview({outputDir:f.outputDir});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
    assert.equal((await fetch('http://127.0.0.1:'+server.address().port)).status,200);
    // The watch directory is the entry's own, by its real path; one given
    // that is itself a link stays refused (a link inside the watched
    // directory is still refused, above).
    const dev=createProjectDev({entry:f.entry,outputDir:path.join(f.outputDir,'..','dev-out'),checkOutputDir:f.checkOutputDir,...(shape==='parent'?{watchDir:f.project}:{})});
    t.after(()=>new Promise(resolve=>{dev.stop();dev.server.close(resolve);dev.server.closeAllConnections();}));
    assert.equal(dev.status().state,'ready',dev.status().error?.message);
    const first=dev.status().lastBuild.buildId;
    fs.writeFileSync(path.join(f.project,'kit.ts'),'import {greeting} from "pkg";\nexport const s: string = greeting + "!";\n');
    dev.poll();assert.equal(dev.poll(),true);
    assert.equal(dev.status().state,'ready',dev.status().error?.message);
    assert.notEqual(dev.status().lastBuild.buildId,first);
  });
}
