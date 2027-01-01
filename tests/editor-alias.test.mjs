import {skipForEnvironment} from './runtime.mjs';
// Adapter integration with an API double and the real worker, not native editor evidence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
import {checkSurfaceProject} from '../src/project-check.mjs';
import typescriptPlugin from '../src/typescript-plugin.mjs';
import {createTypeScriptOptions} from '../src/typescript-configuration.mjs';
import {projectRoot} from '../src/project-file.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import {createWatchers,findFiles} from './vscode-watchers.mjs';

const original='component Badge(label: string) { ui { span label } }';
const consumer='import Badge from "./Badge.eln"; component Screen() { ui { Badge label="Ready" } }';
const extension=fileURLToPath(new URL('../editors/vscode/extension.cjs',import.meta.url));
class Range { constructor(start,end){this.start=start;this.end=end;} }
class Position { constructor(line,character){this.line=line;this.character=character;} }
class Diagnostic { constructor(range,message,severity){this.range=range;this.message=message;this.severity=severity;} }
class Location { constructor(uri,range){this.uri=uri;this.range=range;} }
class TextEdit {static replace(range,newText){return {range,newText};}}
class Hover { constructor(contents,range){this.contents=contents;this.range=range;} }
class MarkdownString { value=''; appendCodeblock(code,language){this.value+=`\`\`\`${language}\n${code}\n\`\`\`\n`;return this;} appendMarkdown(text){this.value+=text;return this;} }
class RelativePattern { constructor(base,pattern){this.base=base;this.pattern=pattern;} }
class WorkspaceEdit {
  changes=new Map();
  replace(uri,range,newText){const edits=this.changes.get(uri.fsPath)??[];edits.push({range,newText});this.changes.set(uri.fsPath,edits);}
}
const uri=file=>({scheme:'file',fsPath:file,toString:()=>file});
// hidden: the folders the workspace's files.exclude setting hides.
async function fixture(t,{files={},initialDocuments=[],extensionPath,typescriptActive=true,activation,hidden=[]}={}){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-adapter-'));
  fs.writeFileSync(path.join(root,'Badge.eln'),original);
  fs.writeFileSync(path.join(root,'Screen.eln'),consumer);
  for(const [name,source] of Object.entries(files)){
    fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),source);
  }
  fs.symlinkSync(path.join(root,'Badge.eln'),path.join(root,'Alias.eln'),'file');
  const watchers=createWatchers();
  let held;
  const docs=[],markers=new Map(),javascriptMarkers=new Map(),typescriptMarkers=new Map(),events={},providers={},subscriptions=[],errors=[],watchPatterns=[],watches=[],excludes=[],pluginConfigurations=[],warnings=[];
  // VS Code's TypeScript extension, as far as the adapter talks to it. Its
  // plugin configuration outlives a server, so activation is all it needs.
  // An activation given here is what activating returns, and it activates nothing.
  const exports={getAPI:version=>version===0?{configurePlugin:(name,configuration)=>pluginConfigurations.push({name,configuration})}:undefined};
  const typescript={isActive:typescriptActive,activations:0,exports:typescriptActive?exports:undefined,
    activate(){this.activations++;if(activation)return activation;this.isActive=true;this.exports=exports;return Promise.resolve(exports);}};
  const listen=name=>callback=>{(events[name]??=[]).push(callback);return {dispose(){}};};
  const fire=(name,event)=>{for(const callback of events[name]??[])callback(event);};
  const open=name=>{
    const file=path.join(root,name);
    const existing=docs.find(doc=>doc.uri.fsPath===file&&!doc.isClosed);
    if(existing)return existing;
    const doc={uri:uri(file),isClosed:false,version:1,languageId:file.endsWith('.eln')?'surface':'typescript',source:fs.readFileSync(file,'utf8'),
      get isDirty(){return this.source!==fs.readFileSync(file,'utf8');},
      getText(){return this.source;},positionAt:offset=>offset,offsetAt:position=>position};
    docs.push(doc);fire('open',doc);return doc;
  };
  const change=(doc,text)=>{doc.source=text;doc.version++;fire('change',{document:doc});};
  const close=doc=>{doc.isClosed=true;fire('close',doc);};
  const vscode={Range,Position,Diagnostic,Location,TextEdit,WorkspaceEdit,Hover,MarkdownString,DiagnosticSeverity:{Error:0,Warning:1},ExtensionMode:{Test:3},Uri:{file:uri},
    RelativePattern,extensions:{getExtension:id=>id==='vscode.typescript-language-features'?typescript:undefined},window:{createOutputChannel:()=>({error:e=>errors.push(e),warn(){},dispose(){}}),showWarningMessage:async message=>{warnings.push(message);},tabGroups:{all:[],onDidChangeTabs:listen('tabs')}},
    languages:{createDiagnosticCollection:name=>{
      // The Surface collection, and the one for JavaScript linking errors.
      // Like VS Code, every change of a collection is announced.
      const map=name==='elnor-javascript'?javascriptMarkers:markers;
      const changed=uris=>fire('diagnostics',{uris});
      return {get:u=>map.get(u.fsPath),set:(u,d)=>{map.set(u.fsPath,d);changed([u]);},clear:()=>{const uris=[...map.keys()].map(uri);map.clear();changed(uris);},
        delete:u=>{map.delete(u.fsPath);changed([u]);},dispose(){}};},
      // Every collection's diagnostics for a file: VS Code's TypeScript ones (source 'ts' or 'js') and Elnor's.
      getDiagnostics:u=>[...(typescriptMarkers.get(u.fsPath)??[]),...(javascriptMarkers.get(u.fsPath)??[]),...(markers.get(u.fsPath)??[])],
      onDidChangeDiagnostics:listen('diagnostics'),
      registerCompletionItemProvider:(_s,p)=>{providers.completion=p;return {dispose(){}};},
      registerDefinitionProvider:(_s,p)=>{providers.definition=p;return {dispose(){}};},
      registerDocumentFormattingEditProvider:(_s,p)=>{providers.format=p;return {dispose(){}};},
      registerHoverProvider:(_s,p)=>{providers.hover=p;return {dispose(){}};},
      registerRenameProvider:(_s,p)=>{providers.rename=p;return {dispose(){}};}},
    workspace:{workspaceFolders:[{uri:uri(root)}],isTrusted:true,textDocuments:docs,
      // The editor's index (vscode-watchers.mjs).
      // An answer is the disk's when the question is asked; one held (hold) is
      // given only when released, as a search of a large workspace answers late.
      findFiles:async(include,exclude)=>{excludes.push(exclude);const found=findFiles(root,include,exclude,{hidden}).map(uri);const gate=held;held=undefined;await gate;return found;},
      onDidChangeConfiguration:listen('configuration'),
      fs:{readFile:async u=>fs.readFileSync(u.fsPath)},openTextDocument:async u=>open(path.basename(u.fsPath)),
      // Each watcher hears only the files its pattern matches (vscode-watchers.mjs).
      createFileSystemWatcher:pattern=>(watchPatterns.push(pattern.pattern),watches.push(pattern),watchers.createFileSystemWatcher(pattern)),
      onDidOpenTextDocument:listen('open'),onDidChangeTextDocument:listen('change'),onDidCloseTextDocument:listen('close')},
  };
  const module={exports:{}};
  new Function('require','module','exports','__dirname',fs.readFileSync(extension,'utf8'))(
    name=>name==='vscode'?vscode:createRequire(extension)(name),module,module.exports,path.dirname(extension));
  for(const initial of initialDocuments)change(open(initial.file),initial.source);
  const api=await module.exports.activate({subscriptions,extensionMode:3,extensionPath});
  let disposed=false;
  const dispose=()=>{if(disposed)return;disposed=true;for(const subscription of subscriptions)subscription.dispose();};
  t.after(async()=>{
    dispose();
    fs.unlinkSync(path.join(root,'Alias.eln'));
    const resolved=path.resolve(root),temporary=path.resolve(fs.realpathSync.native(os.tmpdir()))+path.sep;
    assert.ok(resolved.startsWith(temporary)&&path.basename(resolved).startsWith('elnor-adapter-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  const token={isCancellationRequested:false,onCancellationRequested:()=>({dispose(){}})};
  return {root,open,change,close,api,markers,javascriptMarkers,errors,
    // What VS Code shows for a file, from every collection.
    diagnosticsOf:file=>vscode.languages.getDiagnostics(uri(file)),
    // VS Code's TypeScript publishing its own diagnostics for a file.
    typescriptDiagnostics(name,list){const file=path.join(root,name);typescriptMarkers.set(file,list);fire('diagnostics',{uris:[uri(file)]});},watchPatterns,watches,excludes,pluginConfigurations,warnings,typescript,dispose,
    hover:(doc,offset)=>providers.hover.provideHover(doc,offset,token),
    closeTab(doc){fire('tabs',{closed:[{input:{uri:doc.uri}}],opened:[]});},
    show(doc){fire('tabs',{closed:[],opened:[{input:{uri:doc.uri}}]});},
    async disk(name){const file=path.join(root,name);await watchers.fire('change',file,uri(file));},
    async created(name){const file=path.join(root,name);await watchers.fire('create',file,uri(file));},
    async deleted(name){const file=path.join(root,name);await watchers.fire('delete',file,uri(file));},
    // Holds the answer of the index's next search; the function returned gives it.
    hold(){let release;held=new Promise(resolve=>{release=resolve;});return release;},
    // The files.exclude setting changed: the folders it hides now.
    async hide(names){hidden.splice(0,hidden.length,...names);await Promise.all((events.configuration??[]).map(callback=>callback({affectsConfiguration:section=>section==='files.exclude'})));},
    // The patterns of the watchers not disposed.
    liveWatches:()=>watchers.live(),
    rename:(doc,offset=doc.source.indexOf('label:'))=>providers.rename.provideRenameEdits(doc,offset,'caption',token),
    definitions:(doc,offset)=>providers.definition.provideDefinition(doc,offset,token),
    async format(doc,options={tabSize:2,insertSpaces:true},cancellation=token){
      assert.ok(providers.format,'The adapter must register a formatting provider');
      return providers.format.provideDocumentFormattingEdits(doc,options,cancellation);
    },
    applyFormatting(doc,edits){
      let source=doc.source;
      for(const edit of [...edits].sort((a,b)=>b.range.start-a.range.start))source=source.slice(0,edit.range.start)+edit.newText+source.slice(edit.range.end);
      change(doc,source);
    },
    apply(edit){
      for(const [file,edits] of edit.changes){
        const doc=open(path.basename(file));let source=doc.source;
        for(const edit of [...edits].sort((a,b)=>b.range.start-a.range.start))source=source.slice(0,edit.range.start)+edit.newText+source.slice(edit.range.end);
        change(doc,source);
      }
    },
  };
}

test('adapter reports alias divergence without discarding either document and recovers after acknowledgment',async t=>{
  const f=await fixture(t),origin=f.open('Badge.eln'),alias=f.open('Alias.eln');
  const dirty=original.replace('span label','span label + "!"');
  f.change(origin,dirty);
  await f.api.testing.refreshDiagnostics();
  assert.equal(origin.source,dirty);assert.equal(alias.source,original);
  assert.ok(f.markers.get(alias.uri.fsPath)?.some(d=>d.code==='ELN-SOURCE-CONFLICT'));
  await assert.rejects(f.rename(origin),/ELN-SOURCE-CONFLICT/);
  f.change(alias,dirty);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(alias.uri.fsPath),[]);
  assert.deepEqual(f.markers.get(origin.uri.fsPath),[]);
});

test('adapter expands one physical rename to every open alias URI',async t=>{
  const f=await fixture(t),origin=f.open('Badge.eln'),alias=f.open('Alias.eln'),screen=f.open('Screen.eln');
  const edit=await f.rename(origin);
  assert.deepEqual(new Set(edit.changes.keys()),new Set([origin.uri.fsPath,alias.uri.fsPath,screen.uri.fsPath]));
  f.apply(edit);await f.api.testing.refreshDiagnostics();
  assert.equal(alias.source,origin.source);assert.match(alias.source,/caption: string/);
  assert.match(screen.source,/caption=/);
  assert.equal(fs.readFileSync(origin.uri.fsPath,'utf8'),original);
});

test('closing an alias cannot reload saved source over the remaining dirty view',async t=>{
  const f=await fixture(t),origin=f.open('Badge.eln'),alias=f.open('Alias.eln'),screen=f.open('Screen.eln');
  const dirty=original.replace('span label','span label + "!"');
  f.change(origin,dirty);f.change(alias,dirty);
  f.change(alias,original); // Model a saved-text change immediately before close.
  f.closeTab(alias);
  // Drain the adapter's asynchronous file read before checking the real worker.
  await new Promise(resolve=>setImmediate(resolve));
  await f.api.testing.refreshDiagnostics();await f.api.testing.restart();
  assert.equal(origin.source,dirty);
  const edit=await f.rename(origin);f.apply(edit);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(origin.uri.fsPath),[]);
  assert.deepEqual(f.markers.get(screen.uri.fsPath),[]);
  assert.equal(fs.readFileSync(origin.uri.fsPath,'utf8'),original);
  const reopened=f.open('Alias.eln');f.show(reopened);await f.api.testing.refreshDiagnostics();
  assert.equal(reopened.source,original);
  assert.ok(f.markers.get(reopened.uri.fsPath)?.some(d=>d.code==='ELN-SOURCE-CONFLICT'));
  f.change(reopened,origin.source);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(reopened.uri.fsPath),[]);
});

test('a closed disk alias does not block rename after a physical view becomes dirty',async t=>{
  const f=await fixture(t),origin=f.open('Alias.eln');
  f.change(origin,original.replace('span label','span label + "!"'));
  const edit=await f.rename(origin);
  assert.equal(edit.changes.size,2);
  assert.ok(!edit.changes.has(path.join(f.root,'Badge.eln')));
});

test('saved notifications through another alias cannot replace an owned dirty buffer',async t=>{
  const f=await fixture(t),origin=f.open('Badge.eln');
  const dirty=original.replace('span label','span label + "!"');
  f.change(origin,dirty);
  await f.disk('Alias.eln');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(origin.uri.fsPath),[]);
  assert.deepEqual(f.errors,[]);
  f.apply(await f.rename(origin));await f.api.testing.refreshDiagnostics();
  assert.match(origin.source,/span caption \+ "!"/);
  assert.equal(fs.readFileSync(origin.uri.fsPath,'utf8'),original);
});

const model='export interface Model { label: string; }\n';
const typed='import type {Model} from "./Model.mjs"; component Typed(model: Model) { ui { span model.label.toUpperCase() } }';
const typeFiles={'Model.mts':model,'Typed.eln':typed};
for(const [extension,importExtension] of [['mts','mjs'],['ts','js'],['cts','cjs']]){
test(`unsaved .${extension} dependency edits update exact Surface diagnostics`,async t=>{
  const f=await fixture(t,{files:{[`Model.${extension}`]:model,'Typed.eln':typed.replace('./Model.mjs',`./Model.${importExtension}`)}}),surface=f.open('Typed.eln'),dependency=f.open(`Model.${extension}`);
  await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  const epoch=f.api.testing.status().epoch;
  f.change(dependency,model.replace('string','number'));await f.api.testing.refreshDiagnostics();
  assert.ok(f.api.testing.status().epoch>epoch);
  const error=f.markers.get(surface.uri.fsPath)?.find(d=>d.code==='TS2339');assert.ok(error);
  assert.equal(surface.source.slice(error.range.start,error.range.end),'toUpperCase');
  assert.equal(fs.readFileSync(dependency.uri.fsPath,'utf8'),model);
  assert.equal(f.markers.has(dependency.uri.fsPath),false,'Elnor leaves ordinary TS diagnostics to the TS extension');
});
}

test('TypeScript buffers open before activation are included in the first Surface snapshot',async t=>{
  const f=await fixture(t,{files:typeFiles,initialDocuments:[{file:'Model.mts',source:model.replace('string','number')}]}),surface=f.open('Typed.eln');
  await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
});

test('TypeScript replay preserves dirty source and actual document close restores saved types',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln'),dependency=f.open('Model.mts');
  f.change(dependency,model.replace('string','number'));await f.api.testing.restart();await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
  f.close(dependency);await new Promise(resolve=>setImmediate(resolve));await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  assert.equal(fs.readFileSync(dependency.uri.fsPath,'utf8'),model);
});

test('Surface navigation uses current unsaved TypeScript declaration ranges',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln'),dependency=f.open('Model.mts');
  const dirty='// café 😀\n\n'+model;f.change(dependency,dirty);
  const found=await f.definitions(surface,typed.indexOf('model.label')+'model.'.length+1);
  const location=found.find(item=>item.uri.fsPath===dependency.uri.fsPath);assert.ok(location);
  assert.equal(location.range.start,dirty.indexOf('label:'));
  assert.equal(dependency.source.slice(location.range.start,location.range.end),'label');
});

test('Surface rename into an owned TypeScript dependency remains explicitly rejected',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln'),dependency=f.open('Model.mts');
  f.change(dependency,'// unsaved\n'+model);
  await assert.rejects(f.rename(surface,typed.indexOf('model.label')+'model.'.length+1),/Cross-language rename into TypeScript/);
  assert.equal(surface.source,typed);assert.equal(dependency.source,'// unsaved\n'+model);
});

test('saved changes of a previously registered TypeScript dependency invalidate Surface analysis',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln'),dependency=f.open('Model.mts');
  await f.api.testing.refreshDiagnostics();f.close(dependency);await new Promise(resolve=>setImmediate(resolve));
  fs.writeFileSync(dependency.uri.fsPath,model.replace('string','number'));
  await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
  fs.writeFileSync(dependency.uri.fsPath,model);await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  assert.deepEqual(f.errors,[]);
});

test('saved changes of a TypeScript dependency never opened in the editor update Surface diagnostics',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln');
  await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  const epoch=f.api.testing.status().epoch;
  fs.writeFileSync(path.join(f.root,'Model.mts'),model.replace('string','number'));
  await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
  assert.ok(f.api.testing.status().epoch>epoch);
  fs.writeFileSync(path.join(f.root,'Model.mts'),model);await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
});

const formatDirty='component FormatDemo() {\nstate count = 0;\naction go() {\ncount++;\n}\nui {\nspan count\n}\n}\n';
const formatExpected='component FormatDemo() {\n  state count = 0;\n  action go() {\n    count++;\n  }\n  ui {\n    span count\n  }\n}\n';
test('disk invalidation follows a never-opened transitive TypeScript dependency',async t=>{
  const f=await fixture(t,{files:{...typeFiles,'Model.mts':'export type {Model} from "./Leaf.mjs";','Leaf.mts':model}}),surface=f.open('Typed.eln');
  await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  fs.writeFileSync(path.join(f.root,'Leaf.mts'),model.replace('string','number'));
  await f.disk('Leaf.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
});

test('create delete and recreate notifications refresh cached TypeScript module resolution',async t=>{
  const f=await fixture(t,{files:{'Typed.eln':typed}}),surface=f.open('Typed.eln'),file=path.join(f.root,'Model.mts');
  await f.api.testing.refreshDiagnostics();assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2307'));
  fs.writeFileSync(file,model);await f.created('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  fs.unlinkSync(file);await f.deleted('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2307'));
  fs.writeFileSync(file,model.replace('string','number'));await f.created('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
});

test('disk notifications preserve an unsaved TypeScript buffer until its view closes',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln'),dependency=f.open('Model.mts');
  const dirty=model.replace('string','number');f.change(dependency,dirty);
  await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.equal(dependency.source,dirty);assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
  f.close(dependency);await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  fs.writeFileSync(dependency.uri.fsPath,dirty);await f.disk('Model.mts');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.some(d=>d.code==='TS2339'));
});

test('generated and dependency directory notifications do not invalidate the workspace',async t=>{
  const f=await fixture(t,{files:typeFiles}),surface=f.open('Typed.eln');
  await f.api.testing.refreshDiagnostics();const epoch=f.api.testing.status().epoch;
  const ignored=['node_modules','dist','.git','.elnor','.elnor-authoring-output'];
  // The initial scan and the watchers skip the same folders.
  assert.deepEqual(f.excludes,['**/{'+ignored.join(',')+'}/**']);
  for(const directory of ignored){
    await f.disk(directory+'/Model.mts');await f.created(directory+'/Model.mts');await f.deleted(directory+'/Model.mts');
  }
  assert.equal(f.api.testing.status().epoch,epoch);assert.deepEqual(f.errors,[]);
});

test('format provider returns unsaved edits without applying or saving them',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected}}),doc=f.open('Format.eln');f.change(doc,formatDirty);
  const epoch=f.api.testing.status().epoch,edits=await f.format(doc);assert.ok(edits.length);
  assert.equal(doc.source,formatDirty);assert.equal(f.api.testing.status().epoch,epoch);
  assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),formatExpected);
  f.applyFormatting(doc,edits);assert.equal(doc.source,formatExpected);assert.ok(f.api.testing.status().epoch>epoch);
  assert.deepEqual(await f.format(doc),[]);
  f.applyFormatting(doc,await f.format(doc,{tabSize:4,insertSpaces:true}));assert.match(doc.source,/\n    state count/);
  assert.deepEqual(await f.format(doc,{tabSize:4,insertSpaces:true}),[]);
  assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),formatExpected);
});
test('format provider discards edits when the document version changes without a source event',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected}}),doc=f.open('Format.eln');f.change(doc,formatDirty);
  const stop=f.api.testing.onEvent(event=>{if(event.type==='dispatched'&&event.method==='format')doc.version++;});
  try{assert.deepEqual(await f.format(doc),[]);assert.equal(doc.source,formatDirty);}finally{stop();}
});
test('format provider discards in-flight edits and preserves a newer unsaved source',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected}}),doc=f.open('Format.eln');f.change(doc,formatDirty);
  const next=formatDirty.replace('count++;','count += 2;');
  const stop=f.api.testing.onEvent(event=>{if(event.type==='dispatched'&&event.method==='format')f.change(doc,next);});
  try{assert.deepEqual(await f.format(doc),[]);}finally{stop();}
  assert.equal(doc.source,next);f.applyFormatting(doc,await f.format(doc));assert.match(doc.source,/count \+= 2/);
});
test('format provider returns no edits when its target closes during dispatch',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected}}),doc=f.open('Format.eln');f.change(doc,formatDirty);
  const stop=f.api.testing.onEvent(event=>{if(event.type==='dispatched'&&event.method==='format')f.close(doc);});
  try{assert.deepEqual(await f.format(doc),[]);assert.equal(doc.isClosed,true);}finally{stop();}
});
test('format provider respects cancellation during dispatch',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected}}),doc=f.open('Format.eln');f.change(doc,formatDirty);
  const listeners=new Set(),token={isCancellationRequested:false,onCancellationRequested(callback){listeners.add(callback);return {dispose(){listeners.delete(callback);}};}};
  const stop=f.api.testing.onEvent(event=>{if(event.type==='dispatched'&&event.method==='format'){token.isCancellationRequested=true;for(const listener of [...listeners])listener();}});
  try{assert.deepEqual(await f.format(doc,undefined,token),[]);assert.equal(doc.source,formatDirty);}finally{stop();}
});
test('format provider refuses distinct open aliases and recovers after one closes',async t=>{
  const f=await fixture(t),doc=f.open('Badge.eln'),alias=f.open('Alias.eln');
  const dirty='component Badge(label: string) {\nui {\nspan label\n}\n}\n';f.change(doc,dirty);f.change(alias,dirty);
  await assert.rejects(f.format(doc),/ELN-FORMAT-ALIASES/);
  assert.equal(doc.source,alias.source);f.close(alias);await new Promise(resolve=>setImmediate(resolve));
  assert.ok((await f.format(doc)).length);
});
test('opening a new alias while formatting is dispatched invalidates the result',async t=>{
  const dirty='component Badge(label: string) {\nui {\nspan label\n}\n}\n';
  const f=await fixture(t,{files:{'Badge.eln':dirty}}),doc=f.open('Badge.eln');const audit=[];
  const stop=f.api.testing.onEvent(event=>{audit.push(event);if(event.type==='dispatched'&&event.method==='format')f.open('Alias.eln');});
  try{assert.deepEqual(await f.format(doc),[]);assert.ok(audit.some(event=>event.type==='stale'&&event.method==='format'));}finally{stop();}
});
test('format provider exposes refusals/options errors and leaves TypeScript to its own provider',async t=>{
  const f=await fixture(t,{files:{'Format.eln':formatExpected,'model.ts':'export type Model = string;'}}),doc=f.open('Format.eln');
  await assert.rejects(f.format(doc,{tabSize:2,insertSpaces:false}),/ELN-FORMAT-OPTIONS/);
  await assert.rejects(f.format(doc,{tabSize:3,insertSpaces:true}),/ELN-FORMAT-OPTIONS/);
  f.change(doc,formatDirty.slice(0,formatDirty.lastIndexOf('}')));
  await assert.rejects(f.format(doc),/ELN-FORMAT-PARSE/);
  assert.deepEqual(await f.format(f.open('model.ts')),[]);
  assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),formatExpected);
});

test('adapter publishes non-blocking diagnostics with warning severity',async t=>{
  const orders=`component Orders(customer: {id: number}, load: (id: number) => Promise<void>) {
  action group orders(customer) single-flight

  action async refresh() in orders {
    await load(customer.id);
  }

  ui {
    section {
      button "Refresh" => refresh()
    }
  }
}
`;
  const f=await fixture(t,{files:{'Orders.eln':orders}}),doc=f.open('Orders.eln');
  await f.api.testing.refreshDiagnostics();
  const markers=f.markers.get(doc.uri.fsPath);
  assert.deepEqual(markers.map(marker=>[marker.code,marker.severity]),[['ELN-ACTION-GROUP-OWNER-IDENTITY',1]]);
  f.change(doc,orders.replace('orders(customer)','orders(customer.id)'));
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(doc.uri.fsPath),[]);
});

test('hover over a component tag shows its contract through the worker',async t=>{
  const f=await fixture(t),screen=f.open('Screen.eln');
  const hover=await f.hover(screen,consumer.indexOf('Badge label')+2);
  assert.ok(hover,'The adapter must register a hover provider');
  assert.match(hover.contents.value,/readonly label: string/);
  assert.deepEqual([hover.range.start,hover.range.end],[consumer.indexOf('Badge label'),consumer.indexOf('Badge label')+'Badge'.length]);
  assert.equal(await f.hover(screen,consumer.indexOf('component')-1),null);
});

const named='import {Badge} from "./index.js"; component Named() { ui { Badge label="Ready" } }';
const reexport='export {default as Badge} from "./Badge.eln";\n';
test('unsaved JavaScript index edits reach Surface diagnostics',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','index.js':reexport,'Named.eln':named}}),surface=f.open('Named.eln');
  await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  const index=f.open('index.js');
  f.change(index,reexport.replace('Badge}','Other}'));await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.length,'the renamed export no longer names Badge');
  f.change(index,reexport);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  assert.equal(fs.readFileSync(index.uri.fsPath,'utf8'),reexport);
});

test('saved JavaScript index changes are watched',async t=>{
  const f=await fixture(t,{files:{'index.mjs':reexport,'Named.eln':named.replace('index.js','index.mjs')}}),surface=f.open('Named.eln');
  assert.ok(f.watchPatterns.some(pattern=>/[{,]js[,}]/.test(pattern)&&/[{,]mjs[,}]/.test(pattern)),f.watchPatterns.join());
  // Surface files too: one created or removed on disk is read again.
  assert.ok(f.watchPatterns.some(pattern=>/[{,]eln[,}]/.test(pattern)),f.watchPatterns.join());
  await f.api.testing.refreshDiagnostics();assert.deepEqual(f.markers.get(surface.uri.fsPath),[]);
  fs.writeFileSync(path.join(f.root,'index.mjs'),reexport.replace('Badge}','Other}'));
  await f.disk('index.mjs');await f.api.testing.refreshDiagnostics();
  assert.ok(f.markers.get(surface.uri.fsPath)?.length,'the saved index no longer exports Badge');
});

// The project root that holds the fixture's Surface files, as check:project
// finds an entry's.
const surfaceRoot=f=>projectRoot(path.join(f.root,'Badge.eln'))??f.root;
test('unsaved Surface buffers reach the TypeScript server plugin',async t=>{
  const f=await fixture(t),badge=f.open('Badge.eln');
  const dirty=original.replace('label: string','label: number');
  f.change(badge,dirty);await f.api.testing.refreshDiagnostics();
  const last=()=>f.pluginConfigurations.at(-1);
  assert.equal(last().name,'elnor-typescript-plugin');
  assert.deepEqual(last().configuration,{surfaceDocuments:[{file:badge.uri.fsPath,text:dirty}],workspaceRoot:f.root,projectRoots:[],runRoots:[surfaceRoot(f)],libraries:[],surfaceRoots:[surfaceRoot(f)]});
  const sent=f.pluginConfigurations.length;
  await f.api.testing.refreshDiagnostics();
  assert.equal(f.pluginConfigurations.length,sent,'an unchanged set of buffers is not sent again');
  // A buffer equal to the saved file leaves the server to read the disk.
  f.change(badge,original);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(last().configuration.surfaceDocuments,[]);
});

// The project root of each module the workspace's Surface files reach goes
// to the plugin, as the Surface language service gives it (the root of the
// first project by path that reaches the module): a module a Surface file
// reaches is Elnor's to answer for there, with or without a library, and
// the plugin names a library's files from its root as check:project does.
// Roots are sent again only when they change.
test('the project roots of the modules Surface files reach go to the TypeScript server plugin, with or without a library',async t=>{
  const f=await fixture(t,{files:{'kit.ts':'export const k = 1;\n','Uses.eln':'import {k} from "./kit.ts";\ncomponent Uses() {\n  ui {\n    span (String(k))\n  }\n}\n',
    'node_modules/my-kit/package.json':JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:'*'}}),
    'node_modules/my-kit/src/index.ts':'export const formatted = "x";\n'}});
  f.open('Uses.eln');
  await f.api.testing.refreshDiagnostics();
  const entry=path.join(f.root,'Uses.eln'),root=projectRoot(entry)??path.dirname(entry);
  const own=[[fs.realpathSync.native(path.join(f.root,'kit.ts')),root]];
  const roots=()=>f.pluginConfigurations.at(-1).configuration.projectRoots;
  assert.deepEqual(roots(),own);
  fs.writeFileSync(path.join(f.root,'kit.ts'),'export {formatted as k} from "my-kit";\n');
  await f.disk('kit.ts');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots().filter(([file])=>path.basename(file)==='kit.ts'),own);
  assert.deepEqual(roots().map(([file,at])=>[path.basename(file),at]).sort(),[['index.ts',root],['kit.ts',root]]);
  const sent=f.pluginConfigurations.length;
  await f.api.testing.refreshDiagnostics();
  assert.equal(f.pluginConfigurations.length,sent,'unchanged roots are not sent again');
  // The library import taken out: its module is reached no more.
  fs.writeFileSync(path.join(f.root,'kit.ts'),'export const k = 1;\n');
  await f.disk('kit.ts');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),own);
});

// The plugin answers for the modules of a project that holds a Surface
// file, and walks no directory to learn which projects do: the extension
// tells it. The roots come from the editor's index (workspace.findFiles,
// which leaves out what files.exclude hides and the folders the extension
// skips), each the nearest directory above a Surface file with a
// package.json, as check:project finds an entry's. They follow each Surface
// file and each package.json created or deleted, by the extension's
// watchers, and are sent whether the workspace has a library or not.
test('the project roots that hold Surface files go to the TypeScript server plugin, and follow the files',async t=>{
  const page='component Page() {\n  ui {\n    span "p"\n  }\n}\n',manifest='{"private":true,"type":"module"}\n';
  const f=await fixture(t,{hidden:['hidden'],files:{'packages/kit/package.json':manifest,'packages/kit/src/ui/Card.eln':page.replace('Page','Card'),
    'hidden/package.json':manifest,'hidden/Secret.eln':page.replace('Page','Secret'),
    'node_modules/dep/package.json':manifest,'node_modules/dep/Dep.eln':page.replace('Page','Dep'),'dist/package.json':manifest,'dist/Built.eln':page.replace('Page','Built')}});
  await f.api.testing.refreshDiagnostics();
  const roots=()=>f.pluginConfigurations.at(-1).configuration.surfaceRoots,at=name=>path.join(f.root,...name.split('/'));
  const base=[surfaceRoot(f),at('packages/kit')].sort();
  assert.deepEqual(roots(),base);
  const write=(name,text)=>{fs.mkdirSync(path.dirname(at(name)),{recursive:true});fs.writeFileSync(at(name),text);};
  // A Surface file created in a project that had none, then deleted.
  write('apps/site/package.json',manifest);write('apps/site/ui/Page.eln',page);
  await f.created('apps/site/package.json');await f.created('apps/site/ui/Page.eln');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[...base,at('apps/site')].sort());
  fs.rmSync(at('apps/site/ui/Page.eln'));
  await f.deleted('apps/site/ui/Page.eln');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),base);
  // A package.json created nearer a Surface file is its project's root, and
  // no longer once it is deleted.
  write('packages/kit/src/package.json',manifest);
  await f.created('packages/kit/src/package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[surfaceRoot(f),at('packages/kit/src')].sort());
  fs.rmSync(at('packages/kit/src/package.json'));
  await f.deleted('packages/kit/src/package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),base);
  // One in a folder the extension skips changes nothing.
  write('node_modules/dep/More.eln',page.replace('Page','More'));
  const sent=f.pluginConfigurations.length;
  await f.created('node_modules/dep/More.eln');await f.api.testing.refreshDiagnostics();
  assert.equal(f.pluginConfigurations.length,sent);
  assert.deepEqual(f.errors,[]);
});

// Whether a Surface file counts is one question, asked of the editor's
// index at the first scan and for every file a watcher reports: one created
// in a folder files.exclude hides adds no root, as it would add none after
// a reload. And the setting itself is followed: a folder hidden or shown
// during the session loses or gains its root.
test('the roots follow files.exclude: for a Surface file created in a hidden folder, and when the setting changes',async t=>{
  const page='component Page() {\n  ui {\n    span "p"\n  }\n}\n',manifest='{"private":true,"type":"module"}\n';
  const f=await fixture(t,{hidden:['hidden'],files:{'packages/kit/package.json':manifest,'packages/kit/src/Card.eln':page.replace('Page','Card'),
    'hidden/package.json':manifest,'hidden/Secret.eln':page.replace('Page','Secret')}});
  await f.api.testing.refreshDiagnostics();
  const roots=()=>f.pluginConfigurations.at(-1).configuration.surfaceRoots,at=name=>path.join(f.root,...name.split('/'));
  const base=[surfaceRoot(f),at('packages/kit')].sort();
  assert.deepEqual(roots(),base);
  fs.writeFileSync(at('hidden/More.eln'),page.replace('Page','More'));
  await f.created('hidden/More.eln');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),base,'as after a reload');
  fs.writeFileSync(at('hidden/More.eln'),page.replace('Page','More').replace('"p"','"q"'));
  await f.disk('hidden/More.eln');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),base);
  // The folder is shown, and another hidden.
  await f.hide(['packages']);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[surfaceRoot(f),at('hidden')].sort());
  await f.hide([]);await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[...base,at('hidden')].sort());
  assert.deepEqual(f.errors,[]);
});

// A folder deleted, moved or renamed may reach the extension as one event
// of the folder, with none of the files it held: the roots below a folder
// that is gone go with it, and a folder that appears is read from the index.
test('the roots follow a folder created, deleted or renamed, told by the folder\'s event alone',async t=>{
  const page='component Page() {\n  ui {\n    span "p"\n  }\n}\n',manifest='{"private":true,"type":"module"}\n';
  const f=await fixture(t,{files:{'packages/kit/package.json':manifest,'packages/kit/src/Card.eln':page.replace('Page','Card')}});
  await f.api.testing.refreshDiagnostics();
  const roots=()=>f.pluginConfigurations.at(-1).configuration.surfaceRoots,at=name=>path.join(f.root,...name.split('/'));
  const base=[surfaceRoot(f),at('packages/kit')].sort();
  assert.deepEqual(roots(),base);
  // A folder moved in, with a project inside it.
  fs.mkdirSync(at('apps/site/ui'),{recursive:true});fs.writeFileSync(at('apps/site/package.json'),manifest);fs.writeFileSync(at('apps/site/ui/Page.eln'),page);
  await f.created('apps');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[...base,at('apps/site')].sort());
  // Renamed: the old folder goes, the new one appears.
  fs.renameSync(at('apps'),at('sites'));
  await f.deleted('apps');await f.created('sites');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[...base,at('sites/site')].sort());
  // Deleted, with a parent of the project.
  fs.rmSync(at('sites'),{recursive:true});fs.rmSync(at('packages'),{recursive:true});
  await f.deleted('sites');await f.deleted('packages');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(roots(),[surfaceRoot(f)]);
  assert.deepEqual(f.errors,[]);
});

// The index answers late in a large workspace, and the editor delivers the
// next event without waiting for it. An answer is of the moment it was asked:
// one that a later event of the same path, of a folder above it, or a new
// reading of the whole index has overtaken changes nothing, so the roots are
// the disk's whatever order the answers come in.
{
  const page='component Page() {\n  ui {\n    span "p"\n  }\n}\n',manifest='{"private":true,"type":"module"}\n';
  const started=async(t,options={})=>{
    const f=await fixture(t,options);
    await f.api.testing.refreshDiagnostics();
    return {...f,roots:()=>f.pluginConfigurations.at(-1).configuration.surfaceRoots,at:name=>path.join(f.root,...name.split('/')),
      write(name,text){fs.mkdirSync(path.dirname(path.join(f.root,...name.split('/'))),{recursive:true});fs.writeFileSync(path.join(f.root,...name.split('/')),text);}};
  };
  test('a Surface file deleted while the index answers its creation leaves no root',async t=>{
    const f=await started(t);
    f.write('kit/package.json',manifest);f.write('kit/Card.eln',page.replace('Page','Card'));
    const release=f.hold(),created=f.created('kit/Card.eln');
    await new Promise(resolve=>setTimeout(resolve,20));
    fs.rmSync(f.at('kit/Card.eln'));await f.deleted('kit/Card.eln');
    release();await created;await f.api.testing.refreshDiagnostics();
    assert.deepEqual(f.roots(),[surfaceRoot(f)]);
    // And the file created again afterwards counts.
    f.write('kit/Card.eln',page.replace('Page','Card'));
    await f.created('kit/Card.eln');await f.api.testing.refreshDiagnostics();
    assert.deepEqual(f.roots(),[surfaceRoot(f),f.at('kit')].sort());
    assert.deepEqual(f.errors,[]);
  });
  test('a folder moved out while the index answers its creation leaves no Surface file known',async t=>{
    const f=await started(t);
    f.write('apps/site/package.json',manifest);f.write('apps/site/ui/Page.eln',page);
    const release=f.hold(),created=f.created('apps');
    await new Promise(resolve=>setTimeout(resolve,20));
    fs.rmSync(f.at('apps'),{recursive:true});await f.deleted('apps');
    release();await created;await f.api.testing.refreshDiagnostics();
    assert.deepEqual(f.roots(),[surfaceRoot(f)]);
    // A package.json that appears where the folder was is no root: no
    // Surface file is known there.
    f.write('apps/site/package.json',manifest);
    await f.created('apps/site/package.json');await f.api.testing.refreshDiagnostics();
    assert.deepEqual(f.roots(),[surfaceRoot(f)]);
    assert.deepEqual(f.errors,[]);
  });
  test('files created and deleted while the index is read again for files.exclude keep the disk\'s roots',async t=>{
    const f=await started(t,{hidden:['hidden'],files:{'hidden/package.json':manifest,'hidden/Secret.eln':page.replace('Page','Secret')}});
    assert.deepEqual(f.roots(),[surfaceRoot(f)]);
    // The setting shows the folder; before the index answers, its Surface
    // file is deleted and another is created elsewhere.
    const release=f.hold(),shown=f.hide([]);
    await new Promise(resolve=>setTimeout(resolve,20));
    fs.rmSync(f.at('hidden/Secret.eln'));await f.deleted('hidden/Secret.eln');
    f.write('kit/package.json',manifest);f.write('kit/Card.eln',page.replace('Page','Card'));
    await f.created('kit/Card.eln');
    release();await shown;await f.api.testing.refreshDiagnostics();
    assert.deepEqual(f.roots(),[surfaceRoot(f),f.at('kit')].sort());
    assert.deepEqual(f.errors,[]);
  });
  // A Surface file the extension already knows keeps its place in the
  // index until files.exclude changes, which reads the whole index again: a
  // save of it asks nothing. Only a file not yet known is asked about.
  test('a saved Surface file the extension knows asks the index nothing',async t=>{
    const f=await started(t);
    const asked=f.excludes.length;
    for(let save=0;save<3;save++){fs.writeFileSync(f.at('Badge.eln'),original+'\n'.repeat(save+1));await f.disk('Badge.eln');}
    await f.created('Badge.eln');
    assert.equal(f.excludes.length,asked);
    f.write('New.eln',page.replace('Page','New'));
    await f.created('New.eln');await f.disk('New.eln');
    assert.equal(f.excludes.length,asked+1);
    assert.deepEqual(f.errors,[]);
  });
}

// The roots are of use before any Surface file is shown: a TypeScript module
// of an Elnor project may be the first file opened. The extension therefore
// activates with a workspace that holds a Surface file, not only with the
// first Surface document.
test('the extension activates in a workspace that holds a Surface file',()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL('../editors/vscode/package.json',import.meta.url),'utf8'));
  assert.deepEqual(manifest.activationEvents,['onLanguage:surface','workspaceContains:**/*.eln']);
});

// The workspace root goes to the plugin at once, so that it names a Surface
// file as the language service does in every server the extension starts.
test('buffers reach a TypeScript extension that is not active yet, and are released on disposal',async t=>{
  const f=await fixture(t,{typescriptActive:false}),badge=f.open('Badge.eln');
  await f.api.testing.refreshDiagnostics();
  // With no unsaved Surface buffer, the server reads the disk.
  assert.equal(f.typescript.activations,1);
  // The roots of the Surface files' runs follow once the language service
  // has read them.
  const told=runRoots=>({surfaceDocuments:[],workspaceRoot:f.root,projectRoots:[],runRoots,libraries:[],surfaceRoots:[surfaceRoot(f)]});
  assert.deepEqual(f.pluginConfigurations.map(entry=>entry.configuration),[told([]),told([surfaceRoot(f)])]);
  const dirty=original.replace('label: string','label: number');
  f.change(badge,dirty);await f.api.testing.refreshDiagnostics();
  assert.equal(f.typescript.activations,1);
  assert.deepEqual(f.pluginConfigurations.at(-1).configuration,{...told([surfaceRoot(f)]),surfaceDocuments:[{file:badge.uri.fsPath,text:dirty}]});
  f.dispose();
  assert.deepEqual(f.pluginConfigurations.at(-1).configuration,{surfaceDocuments:[]},'a disposed extension leaves the server to the disk');
});

// The worker answers in order, and the JavaScript linking check builds a
// program of its own: the markers of the open Surface documents come first.
test('publish asks for Surface diagnostics before the JavaScript linking check',async t=>{
  const f=await fixture(t);f.open('Screen.eln');
  await f.api.testing.refreshDiagnostics();
  const service=f.api.testing.service,query=service.query,methods=[];
  service.query=(method,...rest)=>{methods.push(method);return query.call(service,method,...rest);};
  t.after(()=>{service.query=query;});
  await f.api.testing.refreshDiagnostics();
  assert.ok(methods.includes('javascriptDiagnostics'),methods.join());
  assert.ok(methods.indexOf('diagnostics')>=0&&methods.indexOf('diagnostics')<methods.indexOf('javascriptDiagnostics'),methods.join());
});

// Handing unsaved buffers to VS Code's TypeScript may activate its extension,
// which can take long or never finish: the Surface markers do not wait for it.
test('publish does not wait for the TypeScript extension to activate',async t=>{
  const f=await fixture(t,{typescriptActive:false,activation:new Promise(()=>{})}),badge=f.open('Badge.eln');
  f.change(badge,original.replace('span label','span label + "!"'));
  let stop,timer;
  const published=new Promise(resolve=>{stop=f.api.testing.onEvent(event=>{if(event.type==='published'&&event.file===badge.uri.fsPath)resolve(true);});});
  const late=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),20000);});
  void f.api.testing.refreshDiagnostics();
  const result=await Promise.race([published,late]);
  stop();clearTimeout(timer);
  assert.ok(result,'the Surface markers are published while the TypeScript extension activates');
  assert.equal(f.typescript.activations,1);
  assert.deepEqual(f.markers.get(badge.uri.fsPath),[]);
});

// TypeScript does not check JavaScript without checkJs. The linking errors
// check:project reports in the JavaScript modules Surface files reach come
// from the Surface language service and are published here, for those files.
const helped=(name,helper)=>`import {shout} from "${helper}";\n\ncomponent ${name}(label: string) {\n  ui {\n    span (shout(label))\n  }\n}\n`;
const brokenHelpers='export {nope} from "./a.js";\nexport * from "./nowhere.js";\nexport const shout = (text) => text + "!";\n';
const fixedHelpers='export {yes} from "./a.js";\nexport const shout = (text) => text + "!";\n';
const component=name=>original.replaceAll('Badge',name);
test('JavaScript linking errors are published for the modules Surface files reach, as check:project reports them',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}',
    // A page nothing imports, with a broken helper in its header.
    'App.eln':helped('App','./ui/helpers.js'),'ui/a.js':'export const yes = 1;\n','ui/helpers.js':brokenHelpers,
    // A component reached only through another Surface file's header.
    'Page.eln':'import Panel from "./ui/Panel.eln";\n\ncomponent Page() {\n  ui {\n    Panel {\n    }\n  }\n}\n',
    'ui/Panel.eln':'import {loud} from "./panel-helpers.js";\n\ncomponent Panel() {\n  ui {\n    span (loud())\n  }\n}\n',
    'ui/panel-helpers.js':'export * from "./gone.js";\nexport const loud = () => "!";\n',
    // A JavaScript index whose star exports both export Button.
    'Uses.eln':'import {tone} from "./ui/index.js";\n\ncomponent Uses() {\n  ui {\n    span tone\n  }\n}\n',
    'ui/index.js':'export * from "./one.js";\nexport * from "./two.js";\nexport const tone = "plain";\n',
    'ui/one.js':'export {default as Button} from "./Button.eln";\n','ui/two.js':'export {default as Button} from "./Card.eln";\n',
    'ui/Button.eln':component('Button'),'ui/Card.eln':component('Card')}});
  await f.api.testing.refreshDiagnostics();
  const order=list=>list.sort((a,b)=>`${a.file}:${a.line}:${a.code}`.localeCompare(`${b.file}:${b.line}:${b.code}`));
  const published=order([...f.javascriptMarkers].flatMap(([file,list])=>list.map(d=>({file,code:d.code,line:d.range.start.line+1,message:d.message}))));
  const outputDir=fs.mkdtempSync(path.join(os.tmpdir(),'elnor-adapter-check-'));
  t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
  const checked=order(['App.eln','Page.eln','Uses.eln'].flatMap(entry=>checkSurfaceProject(path.join(f.root,entry),{outputDir}).diagnostics)
    .filter(d=>d.file.endsWith('.js')).map(d=>({file:path.resolve(d.file),code:d.code,line:d.line,message:d.message})));
  assert.deepEqual(checked.map(d=>`${path.basename(d.file)}:${d.code}:${d.line}`),
    ['helpers.js:TS2305:1','helpers.js:TS2307:2','index.js:TS2308:2','panel-helpers.js:TS2307:1']);
  assert.deepEqual(published,checked);
  const missing=f.javascriptMarkers.get(path.join(f.root,'ui','helpers.js')).find(d=>d.code==='TS2307');
  assert.equal(missing.source,'elnor');
  assert.equal(missing.severity,0);
  assert.deepEqual([missing.range.start,missing.range.end].map(({line,character})=>({line,character})),[{line:1,character:14},{line:1,character:14+'"./nowhere.js"'.length}]);
  // Surface diagnostics stay in their own collection.
  assert.deepEqual([...f.markers.keys()].filter(file=>file.endsWith('.js')),[]);
});

test('published JavaScript linking errors follow the helper and the Surface file that reaches it',async t=>{
  const app=helped('App','./helpers.js');
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','App.eln':app,'a.js':'export const yes = 1;\n','helpers.js':brokenHelpers}});
  const helpers=path.join(f.root,'helpers.js');
  const published=async()=>{await f.api.testing.refreshDiagnostics();return (f.javascriptMarkers.get(helpers)??[]).map(d=>`${d.code}:${d.range.start.line+1}`);};
  assert.deepEqual(await published(),['TS2305:1','TS2307:2']);
  // The helper's unsaved buffer is what is checked.
  const doc=f.open('helpers.js');
  f.change(doc,fixedHelpers);
  assert.deepEqual(await published(),[]);
  assert.equal(f.javascriptMarkers.has(helpers),false);
  f.change(doc,'// moved\n'+brokenHelpers);
  assert.deepEqual(await published(),['TS2305:2','TS2307:3']);
  f.change(doc,brokenHelpers);f.close(doc);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await published(),['TS2305:1','TS2307:2']);
  // Saved edits, through the watcher.
  fs.writeFileSync(helpers,fixedHelpers);await f.disk('helpers.js');
  assert.deepEqual(await published(),[]);
  fs.writeFileSync(helpers,brokenHelpers);await f.disk('helpers.js');
  assert.deepEqual(await published(),['TS2305:1','TS2307:2']);
  // A Surface buffer that no longer imports the helper no longer reaches it.
  const surface=f.open('App.eln');
  f.change(surface,component('App'));
  assert.deepEqual(await published(),[]);
  f.change(surface,app);
  assert.deepEqual(await published(),['TS2305:1','TS2307:2']);
  // Removing the Surface file that reached it removes them.
  f.close(surface);await new Promise(resolve=>setImmediate(resolve));
  fs.rmSync(path.join(f.root,'App.eln'));await f.deleted('App.eln');
  assert.deepEqual(await published(),[]);
  assert.equal(f.javascriptMarkers.size,0);
});

// With checkJs, VS Code's TypeScript reports the same linking errors itself.
test('a JavaScript linking error TypeScript already reports at the same range is not published again',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','App.eln':helped('App','./helpers.js'),'a.js':'export const yes = 1;\n','helpers.js':brokenHelpers}});
  const helpers=path.join(f.root,'helpers.js');
  const published=()=>(f.javascriptMarkers.get(helpers)??[]).map(d=>`${d.code}:${d.range.start.line+1}`);
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(published(),['TS2305:1','TS2307:2']);
  const [nope,missing]=f.javascriptMarkers.get(helpers).map(d=>d.range);
  const reported=(code,range,source='js')=>Object.assign(new Diagnostic(range,'TypeScript',0),{code,source});
  // The same code at the same range is TypeScript's; another range or another
  // source is not. TypeScript may give its code with a link to its docs.
  f.typescriptDiagnostics('helpers.js',[reported(2307,missing),reported(2305,new Range(new Position(0,0),new Position(0,4))),reported(2305,nope,'eslint')]);
  assert.deepEqual(published(),['TS2305:1']);
  f.typescriptDiagnostics('helpers.js',[reported({value:2305,target:uri('https://www.typescriptlang.org')},nope,'ts'),reported(2307,missing)]);
  assert.deepEqual(published(),[]);
  assert.equal(f.javascriptMarkers.has(helpers),false);
  // A new publication keeps deduplicating, and TypeScript's markers going
  // away (checkJs turned off) bring Elnor's back.
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(published(),[]);
  f.typescriptDiagnostics('helpers.js',[]);
  assert.deepEqual(published(),['TS2305:1','TS2307:2']);
});

// With checkJs, Elnor's TypeScript plugin reports a missing Surface file in
// JavaScript as ELN-IMPORT under VS Code's TypeScript, with source 'elnor'.
test('an ELN-IMPORT the TypeScript plugin already reports is not published again',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','Uses.eln':'import {Badge} from "./ui/index.js";\n\ncomponent Uses() {\n  ui {\n    Badge label="Ready"\n  }\n}\n',
    'ui/index.js':'export {default as Badge} from "./Badge.eln";\nexport {default as Gone} from "./Gone.eln";\n','ui/Badge.eln':original}});
  const index=path.join(f.root,'ui','index.js');
  const published=()=>(f.javascriptMarkers.get(index)??[]).map(d=>`${d.code}:${d.range.start.line+1}`);
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(published(),['ELN-IMPORT:2']);
  // Elnor's own markers, which share the source, do not hide themselves.
  f.typescriptDiagnostics('ui/index.js',[]);
  assert.deepEqual(published(),['ELN-IMPORT:2']);
  const [own]=f.javascriptMarkers.get(index);
  f.typescriptDiagnostics('ui/index.js',[Object.assign(new Diagnostic(own.range,'missing component import ./Gone.eln',0),{code:'ELN-IMPORT',source:'elnor'})]);
  assert.deepEqual(published(),[]);
});

// A Surface file that does not parse is reported in that file, as
// check:project reports it, while a Surface file reaches it; once, from its
// own diagnostics, while the editor shows it.
test('an unparseable Surface file a Surface file reaches is shown in that file, once',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','App.eln':'import Broken from "./ui/Broken.eln";\n\ncomponent App() {\n  ui {\n    span "x"\n  }\n}\n','ui/Broken.eln':'component (\n'}});
  const broken=path.join(f.root,'ui','Broken.eln');
  const shown=async()=>{await f.api.testing.refreshDiagnostics();return f.diagnosticsOf(broken).map(d=>d.code);};
  assert.deepEqual(await shown(),['ELN-PARSE-COMPONENT']);
  assert.deepEqual(f.javascriptMarkers.get(broken).map(d=>[d.range.start.line,d.range.start.character,d.range.end.line,d.range.end.character]),[[0,0,0,1]]);
  const doc=f.open('ui/Broken.eln');
  assert.deepEqual(await shown(),['ELN-PARSE-COMPONENT']);
  assert.equal(f.javascriptMarkers.has(broken),false);
  f.close(doc);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await shown(),['ELN-PARSE-COMPONENT']);
});

// The JavaScript collection leaves out what a Surface file's own diagnostics
// report while the editor shows it, by the files shown when the answer comes.
// A file opened while the JavaScript check runs changes the workspace, so
// that answer is discarded: the marker stays until the file is shown.
test('a Surface file opened during a publication keeps its JavaScript marker until it is shown',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','App.eln':'import Broken from "./ui/Broken.eln";\n\ncomponent App() {\n  ui {\n    span "x"\n  }\n}\n','ui/Broken.eln':'component (\n'}});
  const broken=path.join(f.root,'ui','Broken.eln');
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.diagnosticsOf(broken).map(d=>d.code),['ELN-PARSE-COMPONENT']);
  const service=f.api.testing.service,query=service.query;
  service.query=async(method,...rest)=>{
    const response=await query.call(service,method,...rest);
    if(method==='javascriptDiagnostics')f.open('ui/Broken.eln');
    return response;
  };
  t.after(()=>{service.query=query;});
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(f.diagnosticsOf(broken).map(d=>d.code),['ELN-PARSE-COMPONENT']);
});

// A file the current user cannot read, through the file system's own
// permissions: the language worker runs in another thread. Whether it is
// unreadable; it is readable again after the test, if it still exists.
function lockRead(t,file){
  const unlock=process.platform==='win32'?()=>execFileSync('icacls',[file,'/remove:d','*S-1-1-0'],{stdio:'ignore'}):()=>fs.chmodSync(file,0o644);
  t.after(()=>{if(fs.existsSync(file))unlock();});
  if(process.platform==='win32')execFileSync('icacls',[file,'/deny','*S-1-1-0:(RD)'],{stdio:'ignore'});
  else fs.chmodSync(file,0);
  try{fs.readFileSync(file);return false;}catch{return true;}
}
// What VS Code's TypeScript shows for a file with Elnor's plugin: the server's
// semantic diagnostics through the plugin, as markers.
function pluginMarkers(root,name){
  const file=path.join(root,name).replaceAll('\\','/');
  const host={getCompilationSettings:()=>createTypeScriptOptions(),getScriptFileNames:()=>[file],getScriptVersion:()=>'1',getProjectVersion:()=>'1',
    // tsserver reads a file it cannot read as an empty script.
    getScriptSnapshot:f=>{const text=ts.sys.readFile(f)??(ts.sys.fileExists(f)?'':undefined);return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);},
    getCurrentDirectory:()=>root,getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),
    fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,readDirectory:ts.sys.readDirectory,directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,
    useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames};
  const service=typescriptPlugin({typescript:ts}).create({languageServiceHost:host,languageService:ts.createLanguageService(host,ts.createDocumentRegistry()),project:{},config:{}});
  try{
    return service.getSemanticDiagnostics(file).map(d=>{
      const at=offset=>{const {line,character}=d.file.getLineAndCharacterOfPosition(offset);return new Position(line,character);};
      return Object.assign(new Diagnostic(new Range(at(d.start),at(d.start+d.length)),ts.flattenDiagnosticMessageText(d.messageText,' '),0),{code:d.code,source:d.source??'ts'});
    });
  }finally{service.dispose();}
}
// The plugin and the Surface language service both report an unreadable
// module where a TypeScript index names it; VS Code shows it once.
test('an unreadable module the TypeScript plugin already reports is not published again',async t=>{
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','Uses.eln':'import {Badge} from "./ui/index.ts";\n\ncomponent Uses() {\n  ui {\n    Badge label="Ready"\n  }\n}\n',
    'ui/index.ts':'export {default as Badge} from "./Badge.eln";\nexport {x} from "./locked.ts";\n','ui/locked.ts':'export const x = 1;\n','ui/Badge.eln':original}});
  if(!lockRead(t,path.join(f.root,'ui','locked.ts'))){skipForEnvironment(t,import.meta.url,'this user reads every file');return;}
  await f.disk('ui/locked.ts');
  await f.api.testing.refreshDiagnostics();
  const index=path.join(f.root,'ui','index.ts'),shown=()=>f.diagnosticsOf(index).map(d=>`${d.code}:${d.source}:${d.range.start.line+1}`);
  assert.deepEqual(shown(),['ELN-MODULE-RESOLVE:elnor:2']);
  f.typescriptDiagnostics('ui/index.ts',pluginMarkers(f.root,'ui/index.ts'));
  assert.deepEqual(shown(),['ELN-MODULE-RESOLVE:elnor:2']);
  assert.equal(f.javascriptMarkers.has(index),false);
});

// A checkout layout around a fake extension folder: <root>/editors/vscode and <root>/src.
const {sourceStamp,bundleProblem}=createRequire(import.meta.url)('../editors/vscode/plugin-bundle.cjs');
function pluginCheckout(t,{built=true,linked=true}={}){
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-plugin-checkout-'));
  t.after(()=>{assert.ok(path.basename(root).startsWith('elnor-plugin-checkout-'));fs.rmSync(root,{recursive:true,force:true});});
  const extensionPath=path.join(root,'editors/vscode'),folder=path.join(extensionPath,'typescript-plugin');
  fs.mkdirSync(path.join(root,'src'),{recursive:true});fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(root,'src/typescript-plugin.mjs'),'export default 1;\n');
  if(built)fs.writeFileSync(path.join(folder,'index.cjs'),sourceStamp(root,['src/typescript-plugin.mjs'])+'\nmodule.exports=()=>({});\n');
  if(linked){fs.mkdirSync(path.join(extensionPath,'node_modules'));fs.symlinkSync(folder,path.join(extensionPath,'node_modules/elnor-typescript-plugin'),'junction');}
  return {root,extensionPath,edit:()=>fs.appendFileSync(path.join(root,'src/typescript-plugin.mjs'),'// changed\n')};
}

test('the plugin bundle is checked against its sources',t=>{
  assert.equal(bundleProblem(pluginCheckout(t).extensionPath),undefined);
  assert.equal(bundleProblem(pluginCheckout(t,{built:false}).extensionPath),'is not built');
  assert.equal(bundleProblem(pluginCheckout(t,{linked:false}).extensionPath),'is not linked into node_modules');
  const stale=pluginCheckout(t);stale.edit();
  assert.equal(bundleProblem(stale.extensionPath),'is older than its sources');
});

test('activation warns once, visibly, when the plugin bundle is missing or stale',async t=>{
  const fresh=await fixture(t,{extensionPath:pluginCheckout(t).extensionPath});
  assert.deepEqual(fresh.warnings,[]);
  const missing=await fixture(t,{extensionPath:pluginCheckout(t,{built:false}).extensionPath});
  assert.equal(missing.warnings.length,1);
  assert.match(missing.warnings[0],/bundle is not built.*npm run build:ts-plugin/);
  const checkout=pluginCheckout(t);checkout.edit();
  const stale=await fixture(t,{extensionPath:checkout.extensionPath});
  await stale.api.testing.refreshDiagnostics();
  assert.equal(stale.warnings.length,1);
  assert.match(stale.warnings[0],/bundle is older than its sources/);
});

// New File and Save As open a Surface file before the watcher reports it
// created. The workspace's Surface files decide the run of check:project
// each document belongs to, so a created Surface file starts a new disk
// revision whether or not the editor shows it. A change on disk to a file the
// editor shows is the buffer's, and starts none.
test('a Surface file created while the editor shows it starts a new disk revision',async t=>{
  const f=await fixture(t),file=path.join(f.root,'Fresh.eln');
  fs.writeFileSync(file,original.replaceAll('Badge','Fresh'));
  const doc=f.open('Fresh.eln');await f.api.testing.refreshDiagnostics();
  const disk=[];const stop=f.api.testing.onEvent(event=>{if(event.type==='disk')disk.push(event.file);});t.after(stop);
  await f.created('Fresh.eln');
  assert.deepEqual(disk,[file]);
  await f.disk('Fresh.eln');
  assert.deepEqual(disk,[file]);
  assert.equal(doc.isClosed,false);assert.deepEqual(f.errors,[]);
});

test('a nested elnor.json switches the editor to its own declaration package', async t => {
  const f = await fixture(t, {files: {
    'package.json': '{}', 'nested/package.json': '{}',
    'nested/Screen.eln': 'component Screen() {\n  state n: number = nestedValue;\n  ui { p n }\n}\n',
    'nested/elnor.json': '{"version":1}',
    'nested/node_modules/@types/demo/package.json': '{"name":"@types/demo","types":"index.d.ts"}',
    'nested/node_modules/@types/demo/index.d.ts': 'declare const nestedValue: number;'
  }});
  const doc = f.open('nested/Screen.eln');
  const codes = async () => {
    await f.api.testing.refreshDiagnostics();
    return (f.markers.get(doc.uri.fsPath) ?? []).map(d => d.code);
  };
  assert.deepEqual(await codes(), ['TS2304']);
  const config = 'nested/elnor.json', declaration = 'nested/node_modules/@types/demo/index.d.ts';
  fs.writeFileSync(path.join(f.root, config), '{"version":1,"types":["@types/demo"]}');
  await f.disk(config);
  assert.deepEqual(await codes(), []);
  fs.writeFileSync(path.join(f.root, declaration), 'declare const nestedValue: boolean;');
  await f.disk(declaration);
  assert.deepEqual(await codes(), ['TS2322']);
  const manifest = 'nested/node_modules/@types/demo/package.json';
  fs.writeFileSync(path.join(f.root, 'nested/node_modules/@types/demo/other.d.ts'), 'declare const nestedValue: number;');
  fs.writeFileSync(path.join(f.root, manifest), '{"name":"@types/demo","types":"other.d.ts"}');
  await f.disk(manifest);
  assert.deepEqual(await codes(), []);
  fs.writeFileSync(path.join(f.root, config), '{"version":1}');
  await f.disk(config);
  assert.deepEqual(await codes(), ['TS2304']);
  assert.ok(!f.liveWatches().some(pattern => ['index.d.ts', 'other.d.ts', 'package.json'].includes(pattern.pattern) &&
    (pattern.base.fsPath ?? pattern.base) === path.dirname(path.join(f.root, declaration))));
});

// A package.json decides how a bare import classifies: an edit to one alone,
// in the workspace or in node_modules, which a recursive watcher of the
// workspace skips, reaches the Surface language service and decides the
// refusal again, the problem appearing, then fixed in the manifest.
test('a manifest edited on disk decides a library refusal again with no other edit',async t=>{
  const kit=(extra={})=>JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`},...extra});
  const uses='import {Kit} from "my-kit";\ncomponent Uses() {\n  ui {\n    Kit label="Go"\n  }\n}\n';
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','node_modules/my-kit/package.json':kit(),
    'node_modules/my-kit/src/index.ts':'export {default as Kit} from "./Kit.eln";\n','node_modules/my-kit/src/Kit.eln':'component Kit(label: string) {\n  ui {\n    span label\n  }\n}\n','Uses.eln':uses}});
  const doc=f.open('Uses.eln'),codes=()=>(f.markers.get(doc.uri.fsPath)??[]).map(d=>d.code);
  await f.api.testing.refreshDiagnostics();
  assert.deepEqual(codes(),[]);
  // The workspace's manifests, and each one the classification read outside
  // the workspace's recursive watch, on its own, which no exclusion skips.
  assert.ok(f.watchPatterns.includes('**/package.json'),f.watchPatterns.join());
  const manifest=path.join(f.root,'node_modules','my-kit','package.json');
  assert.ok(f.watches.some(pattern=>pattern.pattern==='package.json'&&(pattern.base.fsPath??pattern.base)===path.dirname(manifest)),JSON.stringify(f.watches));
  fs.writeFileSync(manifest,kit({peerDependencies:{elnor:'^99.0.0'}}));
  await f.disk('node_modules/my-kit/package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(codes(),['ELN-LIBRARY-VERSION']);
  fs.writeFileSync(manifest,kit());
  await f.disk('node_modules/my-kit/package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(codes(),[]);
  // The application's own manifest, which names it like the library and
  // gives the subpath no target (ELN-PACKAGE-RESOLVE).
  fs.writeFileSync(path.join(f.root,'other.ts'),'export const o = 1;\n');
  fs.writeFileSync(path.join(f.root,'package.json'),JSON.stringify({name:'my-kit',type:'module',exports:{'./other':'./other.ts'}}));
  await f.disk('package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(codes(),['ELN-PACKAGE-RESOLVE']);
  fs.writeFileSync(path.join(f.root,'package.json'),'{"type":"module"}');
  await f.disk('package.json');await f.api.testing.refreshDiagnostics();
  assert.deepEqual(codes(),[]);
});

// A path the classification no longer reads loses its watcher: an import
// taken back leaves no watcher of its package behind.
test('a watcher of a path the classification no longer reads is disposed at the next disk revision',async t=>{
  const kit=JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}});
  const uses='import {Kit} from "my-kit";\ncomponent Uses() {\n  ui {\n    Kit label="Go"\n  }\n}\n';
  const f=await fixture(t,{files:{'package.json':'{"type":"module"}','node_modules/my-kit/package.json':kit,
    'node_modules/my-kit/src/index.ts':'export {default as Kit} from "./Kit.eln";\n','node_modules/my-kit/src/Kit.eln':'component Kit(label: string) {\n  ui {\n    span label\n  }\n}\n','Uses.eln':uses}});
  const doc=f.open('Uses.eln');
  await f.api.testing.refreshDiagnostics();
  const manifest=path.join(f.root,'node_modules','my-kit','package.json');
  const watched=()=>f.liveWatches().some(pattern=>pattern.pattern==='package.json'&&(pattern.base.fsPath??pattern.base)===path.dirname(manifest));
  assert.ok(watched(),JSON.stringify(f.liveWatches()));
  // The import goes; the published paths are those of the next disk
  // revision, which a saved file starts.
  f.change(doc,'component Uses() {\n  ui {\n    span "none"\n  }\n}\n');
  fs.writeFileSync(path.join(f.root,'other.ts'),'export const o = 1;\n');await f.created('other.ts');
  await f.api.testing.refreshDiagnostics();
  assert.ok(!watched(),JSON.stringify(f.liveWatches()));
});
