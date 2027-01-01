import {skipForEnvironment} from './runtime.mjs';
// A differential parity harness: check:project, the Surface language service
// and the TypeScript server plugin run over one matrix of projects. What the
// editor shows (the language service's diagnostics and the plugin's) must be
// what check:project reports, by file, line, code and message, and by start
// and length for Elnor's own codes, except for the differences a cell writes
// down (differs): a diagnostic only the editor shows, or only check:project
// gives, each with its reason (see verdict). So must what the VS Code
// extension finally shows, with the plugin's markers as VS Code's TypeScript
// shows them.
//
// Universe rule: each project has one Surface entry, App.eln, and every file
// in it is reached from that entry, so what check:project reads is what the
// editor reads. A module no entry reaches is an axis of its own, with the
// result the editor gives written down: check:project never reads it.
//
// One TypeScript instance serves every tool, and the plugin hosts share one
// document registry, so the libraries are parsed once for them. Each cell is
// one project on disk, with real links (junctions on Windows) and real
// permissions (icacls on Windows, chmod elsewhere), undone in a finally.
import test,{describe,before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {MessageChannel} from 'node:worker_threads';
import ts from 'typescript';
import init from '../src/typescript-plugin.mjs';
import {createTypeScriptOptions} from '../src/typescript-configuration.mjs';
import {checkSurfaceProject,readSurfaceGraph} from '../src/project-check.mjs';
import {createSurfaceLanguageService} from '../src/language-service.mjs';
import {startLanguageWorker} from '../src/language-worker-server.mjs';
import {elnorVersion} from '../src/elnor-version.mjs';
import {removeLink,heedsCase,temporaryDirectory,removeTemporaryDirectories} from './file-system-fixture.mjs';
import {createWatchers,findFiles} from './vscode-watchers.mjs';

const slash=file=>file.replaceAll('\\','/');
const registry=ts.createDocumentRegistry();
const temporary=fs.realpathSync.native(os.tmpdir());
// Whether the file system the projects are made on heeds case (heedsCase).
// Where it does, a path in another case names another file, which is
// missing: every tool says so as of any missing file.
const caseSensitive=heedsCase();
const component=name=>`component ${name}(label: string) {\n  ui {\n    span label\n  }\n}\n`;
const app=index=>`import {Button} from "${index}";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n`;
const reexportButton='export {default as Button} from "./Button.eln";\n';

// ---------------------------------------------------------------------------
// Projects on disk.

// A link to a directory: a junction on Windows, which needs no privilege, a
// directory symbolic link elsewhere. Whether it was made.
function linkDirectory(target,link){
  try{fs.symlinkSync(target,link,process.platform==='win32'?'junction':'dir');return true;}catch{return false;}
}
// The UNC path of a local file through its drive's administrative share
// (\\localhost\C$\...), and the local path of such a UNC path. Windows only.
const uncPath=file=>`\\\\localhost\\${file[0]}$${file.slice(2)}`;
const localPath=file=>file.replace(/^[\\/]{2}localhost[\\/]([A-Za-z])\$(?=[\\/]|$)/i,'$1:');
let uncAnswer;
function uncAnswers(){
  if(uncAnswer===undefined){try{uncAnswer=process.platform==='win32'&&fs.statSync(uncPath(temporary)).isDirectory();}catch{uncAnswer=false;}}
  return uncAnswer;
}
// A file or directory no one may read: icacls on Windows, chmod elsewhere.
// Returns the undo, or undefined when the user can still read it (root).
function deny(target){
  const directory=fs.statSync(target).isDirectory();
  if(process.platform==='win32')execFileSync('icacls',[target,'/deny',`*S-1-1-0:${directory?'(OI)(CI)(F)':'(RD)'}`],{stdio:'ignore'});
  else fs.chmodSync(target,0);
  const undo=()=>{
    if(process.platform==='win32')execFileSync('icacls',[target,'/remove:d','*S-1-1-0'],{stdio:'ignore'});
    else fs.chmodSync(target,directory?0o755:0o644);
  };
  try{directory?fs.readdirSync(target):fs.readFileSync(target);undo();return undefined;}catch{return undo;}
}

// A project: files, then links and denied paths. undo restores every
// permission; remove deletes the project, links first.
function project(cell){
  // Lowercasing must change the path even when mkdtemp adds only digits
  // and lowercase letters.
  const root=temporaryDirectory(path.join(temporary,cell.openedCase?'elnor-Parity-':'elnor-parity-'));
  const write=(name,text)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
  // files: the project's files, or a function of the project's real path
  // that gives them, for a file that names where the project is.
  for(const [name,text] of Object.entries(typeof cell.files==='function'?cell.files(root):cell.files))write(name,text);
  const links=[],undo=[];
  // named: the places of a library's files as check:project names them
  // ({'node_modules/my-kit/': 'my-kit/'}), by package, from the root.
  const fixture={root,write,links,undo,skip:undefined,named:cell.named??{},
    file:name=>path.join(root,name),
    // Where every tool is given the project: by its path or the link it was
    // opened through, by that path in lower case (a terminal or an editor
    // opened at c:\users\...), and by a UNC path to that.
    get base(){
      let opened=fixture.opened??root;
      if(cell.openedCase)opened=path.join(path.dirname(opened),path.basename(opened).toLowerCase());
      return cell.unc?uncPath(opened):opened;
    },
    entry:name=>path.join(fixture.base,name),
    restore(){while(undo.length)undo.pop()();},
    remove(){fixture.restore();for(const link of links.reverse())removeLink(path.join(root,link));if(fixture.opened)removeLink(fixture.opened);fs.rmSync(root,{recursive:true,force:true});}};
  if(cell.unc&&!uncAnswers()){fixture.skip='a UNC path to a local drive (\\\\localhost\\<drive>$) does not answer here';return fixture;}
  // Where the file system heeds case, a path in another case names no
  // directory, so no workspace is opened by one.
  if(cell.openedCase&&caseSensitive){fixture.skip='a path in another case names no directory on a file system that heeds case';return fixture;}
  if(cell.openedCase)assert.notEqual(fixture.base,root);
  // A workspace opened through a link to the project, as a junction, a
  // symbolic link or a subst drive opens one.
  if(cell.openedLink){
    if(!linkDirectory(root,root+'-opened')){fixture.skip='neither a symbolic link nor a junction can be made here';return fixture;}
    fixture.opened=root+'-opened';
  }
  for(const [link,target] of cell.links??[]){
    fs.mkdirSync(path.dirname(path.join(root,link)),{recursive:true});
    if(!linkDirectory(path.join(root,target),path.join(root,link))){fixture.skip='neither a symbolic link nor a junction can be made here';return fixture;}
    links.push(link);
  }
  for(const name of cell.denied??[]){
    const restore=deny(path.join(root,name));
    if(!restore){fixture.skip=`this user can still read ${name}`;return fixture;}
    undo.push(restore);
  }
  return fixture;
}
// The files of a project the editor knows, by walking it without following
// links (as a workspace search keeps out of link loops) and skipping the
// folders the extension skips.
function workspaceFiles(root,test){
  const found=[];
  const walk=directory=>{
    let entries;
    try{entries=fs.readdirSync(directory,{withFileTypes:true});}catch{return;}
    for(const entry of entries){
      const file=path.join(directory,entry.name);
      if(entry.isSymbolicLink())continue;
      if(entry.isDirectory()){if(!['node_modules','.elnor','.git','dist'].includes(entry.name))walk(file);}
      else if(test(entry.name))found.push(file);
    }
  };
  walk(root);
  return found.sort();
}
const surfaceName=name=>name.endsWith('.eln');
const moduleName=name=>/\.(?:[cm]?tsx?|[cm]?jsx?)$/i.test(name);
const readable=file=>{try{return fs.readFileSync(file,'utf8');}catch{return undefined;}};

// ---------------------------------------------------------------------------
// The tools.

// Where a diagnostic is: the real path of its file, relative to the project.
// A UNC path through a drive's administrative share is that drive's path.
// A library's file is named by its package, as check:project names it (a
// cell says where its libraries are: named), and check:project gives that
// name, which is no path on the machine, as it is.
function placeOf(fixture,file){
  if(!path.isAbsolute(file)&&!/^[\\/]{2}/.test(file))return slash(file);
  let real;
  try{real=fs.realpathSync.native(file);}catch{real=path.resolve(file);}
  const place=slash(path.relative(fs.realpathSync.native(fixture.root),localPath(real)));
  for(const [from,to] of Object.entries(fixture.named))if(place.startsWith(from))return to+place.slice(from.length);
  return place;
}
// A diagnostic as the harness compares it: file, line, code and message, and
// for Elnor's own codes, start and length. check:project gives TypeScript's
// errors by line only.
function entry(fixture,{file,line,code,message,start,length}){
  code=typeof code==='number'?`TS${code}`:String(code);
  const own=code.startsWith('ELN-')&&start!==undefined;
  return JSON.stringify([placeOf(fixture,file),line,code,message,...(own?[start,length]:[])]);
}
const sorted=list=>[...new Set(list)].sort();

function runCheck(fixture,entryName='App.eln'){
  const outputDir=temporaryDirectory(path.join(temporary,'elnor-parity-check-'));
  try{return sorted(checkSurfaceProject(fixture.entry(entryName),{outputDir}).diagnostics.map(d=>entry(fixture,d)));}
  finally{fs.rmSync(outputDir,{recursive:true,force:true});}
}
// What check:project reports for the editor's entries. The editor opens every
// Surface file of the workspace, and each is an entry of its own, as
// check:project takes one: App.eln, and any Surface file App.eln does not
// reach (a cell may leave one unreached), which check:project then reports
// from that file. One App.eln reaches is checked with it. A cell may put its
// App.eln elsewhere (entry: an application in a directory of its own).
function runChecks(fixture,app='App.eln'){
  const checked=runCheck(fixture,app),reached=new Set([...readSurfaceGraph(fixture.entry(app)).graph.keys()].map(file=>placeOf(fixture,file)));
  const others=workspaceFiles(fixture.root,surfaceName).filter(file=>readable(file)!==undefined&&!reached.has(placeOf(fixture,file))&&placeOf(fixture,file)!==app);
  return sorted([...checked,...others.flatMap(file=>runCheck(fixture,slash(path.relative(fixture.root,file))))]);
}

// The plugin inside a host that behaves as tsserver's: every module of the
// workspace is a root, a file that exists but cannot be read is an empty
// script, a script is versioned by its modification time (a permission change
// alone is no new version), and an open buffer is the module's text.
// options: the compiler options the workspace's tsconfig gives VS Code's
// TypeScript, Elnor's own unless a cell says otherwise.
// listing 'tsserver': the workspace's modules as a tsconfig's include lists
// them for VS Code's TypeScript (ts.sys.readDirectory, matchFiles): through
// links, a directory reached first by one path and never again by another,
// each directory's files before its subdirectories.
// projectService: the editor's open files as tsserver's project service
// holds them, which is what the extension runs; false leaves the project
// without one, so the plugin falls back to the host's script names.
// opened: files of the program outside the workspace's modules that the
// editor shows too, such as a library's modules under node_modules: what
// VS Code's TypeScript reports in a file open in the editor.
function openPlugin(fixture,{root=fixture.root,buffers=new Map(),modules,listing,options=createTypeScriptOptions(),projectService=true,opened=[]}={}){
  let projectVersion=0;
  const names=modules??(listing==='tsserver'
    ?ts.sys.readDirectory(root,['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs'],['node_modules','.elnor','.git','dist']).map(file=>slash(path.relative(root,file)))
    :workspaceFiles(root,moduleName).map(file=>slash(path.relative(root,file))));
  const file=name=>slash(path.join(root,name));
  const key=name=>slash(path.resolve(name)).toLowerCase();
  // Each open buffer by the key of its path, with the name it was opened by.
  const open=new Map([...buffers].map(([name,text])=>[key(file(name)),{text,version:1,name:file(name)}]));
  const host={
    getCompilationSettings:()=>options,
    getScriptFileNames:()=>names.map(file),
    getScriptVersion:name=>open.has(key(name))?`buffer:${open.get(key(name)).version}`:String(ts.sys.getModifiedTime(name)?.getTime()??0),
    getProjectVersion:()=>String(projectVersion),
    getScriptSnapshot:name=>{
      const text=open.get(key(name))?.text??ts.sys.readFile(name)??(ts.sys.fileExists(name)?'':undefined);
      return text===undefined?undefined:ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory:()=>root,
    getDefaultLibFileName:options=>ts.getDefaultLibFilePath(options),
    fileExists:ts.sys.fileExists,readFile:ts.sys.readFile,readDirectory:ts.sys.readDirectory,
    directoryExists:ts.sys.directoryExists,getDirectories:ts.sys.getDirectories,realpath:ts.sys.realpath,
    useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames,
  };
  const plugin=init({typescript:ts});
  // How often the plugin marked the project dirty and asked for diagnostics
  // again: in tsserver each one rebuilds the program and makes the client ask
  // once more.
  const counts={dirty:0,refresh:0};
  // As TypeScript 5.9's server has them: the service keeps its open files by
  // path (the file's name in lower case where case is ignored) and its script
  // infos by path, for every project (getScriptInfoForPath), and a project
  // asks the service for a script info by name (getScriptInfo).
  const scriptInfo=path=>{const entry=open.get(path);return entry&&{fileName:entry.name,isScriptOpen:()=>true};};
  const serviceStub={get openFiles(){return new Map([...open.keys()].map(path=>[path,undefined]));},getScriptInfoForPath:scriptInfo};
  const projectStub={markAsDirty(){projectVersion++;counts.dirty++;},refreshDiagnostics(){counts.refresh++;},getScriptInfo:name=>scriptInfo(key(name)),
    ...(projectService?{projectService:serviceStub}:{})};
  // The server host's file watchers, by the key of the file each watches:
  // tsserver calls one back when its file changes (fire).
  const fileWatchers=new Map();
  const serverHost={...ts.sys,watchDirectory:()=>({close(){}}),watchFile:(name,callback)=>{
    const at=key(name);if(!fileWatchers.has(at))fileWatchers.set(at,new Set());fileWatchers.get(at).add(callback);
    return {close(){fileWatchers.get(at)?.delete(callback);}};
  }};
  const service=plugin.create({languageServiceHost:host,languageService:ts.createLanguageService(host,registry),project:projectStub,serverHost,config:{}});
  plugin.onConfigurationChanged({surfaceDocuments:[],workspaceRoot:root});
  return {
    plugin,service,names,counts,
    // A change the server hears of, such as a saved file.
    touch(){projectVersion++;},
    // A file the plugin watches through the server host changed: its
    // watchers are called, and nothing else happens.
    fire(name){for(const callback of [...(fileWatchers.get(key(file(name)))??[])])callback(file(name),1);},
    watched:name=>fileWatchers.has(key(file(name)))&&fileWatchers.get(key(file(name))).size>0,
    edit(name,text){const entry=open.get(key(file(name)));open.set(key(file(name)),{text,version:(entry?.version??0)+1,name:entry?.name??file(name)});projectVersion++;},
    close(name){open.delete(key(file(name)));projectVersion++;},
    // The diagnostics of each module the project holds, as tsserver asks a
    // project only about its own files: TypeScript leaves out a root whose
    // extension it does not support (m.TS, where file names heed case).
    diagnostics:()=>[...names,...opened].flatMap(name=>{
      const at=file(name);
      if(!service.getProgram().getSourceFile(at))return [];
      return [...service.getSyntacticDiagnostics(at),...service.getSemanticDiagnostics(at)].map(d=>({d,module:at}));
    }),
    dispose(){service.dispose();},
  };
}
function pluginDiagnostics(found){
  return found.map(({d,module})=>{
    const line=d.file&&d.start!==undefined?d.file.getLineAndCharacterOfPosition(d.start).line+1:undefined;
    return {file:d.file?.fileName??module,line,code:d.code,message:ts.flattenDiagnosticMessageText(d.messageText,' '),start:d.start,length:d.length};
  });
}

// What the editor shows from the two editor tools: one marker for a code at a
// range, as VS Code shows them.
function shownByEditor(fixture,language,plugin){
  const seen=new Map();
  for(const d of [...language,...plugin]){
    const code=typeof d.code==='number'?`TS${d.code}`:String(d.code);
    seen.set(JSON.stringify([placeOf(fixture,d.file),d.start,d.length,code]),d);
  }
  return sorted([...seen.values()].map(d=>entry(fixture,d)));
}

// ---------------------------------------------------------------------------
// The extension, with a VS Code double and its language worker on this
// thread, sharing this TypeScript.

const extensionFile=fileURLToPath(new URL('../editors/vscode/extension.cjs',import.meta.url));
const extensionSource=(()=>{
  const source=fs.readFileSync(extensionFile,'utf8'),call='createAsyncLanguageService({root: folder.uri.fsPath})';
  assert.ok(source.includes(call),'the extension creates its language client as the harness expects');
  return source.replace(call,'createAsyncLanguageService({root: folder.uri.fsPath, workerFactory: globalThis.__elnorParityWorker})');
})();
function threadWorker(root){
  const {port1,port2}=new MessageChannel();
  void startLanguageWorker({port:port2,root});
  return {postMessage:message=>port1.postMessage(message),on(event,listener){if(event==='message')port1.on('message',listener);},
    async terminate(){port1.close();port2.close();}};
}
class Position{constructor(line,character){this.line=line;this.character=character;}}
class Range{constructor(start,end){this.start=start;this.end=end;}}
class Diagnostic{constructor(range,message,severity){this.range=range;this.message=message;this.severity=severity;}}
const positionIn=(text,offset)=>{const before=text.slice(0,offset);return new Position(before.split('\n').length-1,offset-before.lastIndexOf('\n')-1);};
const offsetIn=(text,{line,character})=>{let offset=0;for(let i=0;i<line;i++)offset=text.indexOf('\n',offset)+1;return offset+character;};

async function openExtension(fixture,{root=fixture.root,buffers=new Map()}={}){
  const uri=file=>({scheme:'file',fsPath:file,toString:()=>file});
  const watchers=createWatchers();
  const events={},docs=[],collections=new Map(),typescriptMarkers=new Map(),errors=[];
  const listen=name=>callback=>{(events[name]??=[]).push(callback);return {dispose(){}};};
  const fire=(name,event)=>{for(const callback of events[name]??[])callback(event);};
  const textDocument=(file,source)=>({uri:uri(file),isClosed:false,version:1,languageId:file.endsWith('.eln')?'surface':'typescript',source,
    get isDirty(){return this.source!==readable(file);},getText(){return this.source;},
    positionAt(offset){return positionIn(this.source,offset);},offsetAt(position){return offsetIn(this.source,position);}});
  // Every Surface file it can read is open in an editor, as the open buffers.
  for(const file of workspaceFiles(root,surfaceName)){const text=readable(file);if(text!==undefined)docs.push(textDocument(file,text));}
  for(const [name,text] of buffers)docs.push(textDocument(path.join(root,name),text));
  // What the extension tells Elnor's plugin through VS Code's TypeScript
  // extension: the last configuration it sent.
  let configuration;
  const typescriptExports={getAPI:version=>version===0?{configurePlugin(name,sent){if(name==='elnor-typescript-plugin')configuration=sent;}}:undefined};
  const vscode={Range,Position,Diagnostic,DiagnosticSeverity:{Error:0,Warning:1},ExtensionMode:{Test:3,Development:2},Uri:{file:uri},
    RelativePattern:class{constructor(base,pattern){this.base=base;this.pattern=pattern;}},
    extensions:{getExtension:id=>id==='vscode.typescript-language-features'?{isActive:true,exports:typescriptExports,activate:async()=>typescriptExports}:undefined},
    window:{createOutputChannel:()=>({error:error=>errors.push(error),warn(){},dispose(){}}),showWarningMessage:async()=>{},tabGroups:{all:[],onDidChangeTabs:listen('tabs')}},
    languages:{
      createDiagnosticCollection:name=>{
        const map=new Map();collections.set(name,map);
        const changed=uris=>fire('diagnostics',{uris});
        return {get:u=>map.get(u.fsPath),set:(u,list)=>{map.set(u.fsPath,list);changed([u]);},clear:()=>{const uris=[...map.keys()].map(uri);map.clear();changed(uris);},
          delete:u=>{map.delete(u.fsPath);changed([u]);},dispose(){}};
      },
      getDiagnostics:u=>[...(typescriptMarkers.get(u.fsPath)??[]),...[...collections.values()].flatMap(map=>map.get(u.fsPath)??[])],
      onDidChangeDiagnostics:listen('diagnostics'),
      registerCompletionItemProvider:()=>({dispose(){}}),registerDefinitionProvider:()=>({dispose(){}}),
      registerDocumentFormattingEditProvider:()=>({dispose(){}}),registerHoverProvider:()=>({dispose(){}}),registerRenameProvider:()=>({dispose(){}})},
    workspace:{workspaceFolders:[{uri:uri(root)}],isTrusted:true,textDocuments:docs,
      // The editor's index (vscode-watchers.mjs): a search that ignores
      // case, as VS Code's does on Windows, and lists no link.
      findFiles:async(include,exclude)=>findFiles(root,include,exclude,{links:false}).map(uri),
      onDidChangeConfiguration:listen('configuration'),
      fs:{readFile:async u=>fs.readFileSync(u.fsPath)},openTextDocument:async u=>docs.find(doc=>doc.uri.fsPath===u.fsPath),
      // Each watcher hears only the files its pattern matches (vscode-watchers.mjs).
      createFileSystemWatcher:pattern=>watchers.createFileSystemWatcher(pattern),
      onDidOpenTextDocument:listen('open'),onDidChangeTextDocument:listen('change'),onDidCloseTextDocument:listen('close')},
  };
  const module={exports:{}},subscriptions=[];
  globalThis.__elnorParityWorker=()=>threadWorker(root);
  new Function('require','module','exports','__dirname',extensionSource)(
    name=>name==='vscode'?vscode:createRequire(extensionFile)(name),module,module.exports,path.dirname(extensionFile));
  let api,failure;
  try{api=await module.exports.activate({subscriptions,extensionMode:3});}catch(error){failure=error;}
  return {
    failure,errors,
    configuration:()=>configuration,
    async refresh(){await api.testing.refreshDiagnostics();},
    // The language service's own answers, through the extension's client:
    // the diagnostics of every open Surface file, and the JavaScript ones
    // those leave out, as the extension publishes them.
    async language(){
      const surfaces=docs.filter(doc=>doc.uri.fsPath.endsWith('.eln')).map(doc=>doc.uri.fsPath);
      const shown=new Set(surfaces.map(file=>placeOf(fixture,file)));
      const own=[];
      for(const file of surfaces)own.push(...(await api.testing.service.query('diagnostics',[file])).value);
      const javascript=(await api.testing.service.query('javascriptDiagnostics',[])).value;
      return [...own,...javascript.filter(d=>!(slash(d.file).endsWith('.eln')&&shown.has(placeOf(fixture,d.file))))];
    },
    // VS Code's TypeScript publishing the plugin's markers, as it shows them.
    typescript(found){
      const byFile=new Map();
      for(const {d,module} of found){
        const file=path.resolve(d.file?.fileName??module),text=d.file?.text??'';
        const marker=Object.assign(new Diagnostic(new Range(positionIn(text,d.start??0),positionIn(text,(d.start??0)+(d.length??0))),ts.flattenDiagnosticMessageText(d.messageText,' '),0),
          {code:d.code,source:d.source??'ts'});
        if(!byFile.has(file))byFile.set(file,[]);
        byFile.get(file).push(marker);
      }
      for(const file of new Set([...typescriptMarkers.keys(),...byFile.keys()])){typescriptMarkers.set(file,byFile.get(file)??[]);fire('diagnostics',{uris:[uri(file)]});}
    },
    async disk(name){const file=path.join(root,name);await watchers.fire('change',file,uri(file));},
    async deleted(name){const file=path.join(root,name);await watchers.fire('delete',file,uri(file));},
    async created(name){const file=path.join(root,name);await watchers.fire('create',file,uri(file));},
    // An editor opening a file, typing in it and closing it.
    open(name,text){const doc=textDocument(path.join(root,name),readable(path.join(root,name))??'');docs.push(doc);fire('open',doc);if(text!==undefined)this.change(name,text);},
    change(name,text){const doc=docs.find(doc=>!doc.isClosed&&doc.uri.fsPath===path.join(root,name));doc.source=text;doc.version++;fire('change',{document:doc});},
    close(name){const doc=docs.find(doc=>!doc.isClosed&&doc.uri.fsPath===path.join(root,name));doc.isClosed=true;docs.splice(docs.indexOf(doc),1);fire('close',doc);},
    // Everything VS Code shows, from every collection, by file and offsets.
    shown(){
      const files=new Set([...typescriptMarkers.keys(),...[...collections.values()].flatMap(map=>[...map.keys()])]);
      const found=[];
      for(const file of files){
        const text=docs.find(doc=>doc.uri.fsPath===file)?.source??readable(file)??'';
        for(const d of vscode.languages.getDiagnostics(uri(file))){
          const start=offsetIn(text,d.range.start),end=offsetIn(text,d.range.end);
          found.push({file,line:d.range.start.line+1,code:typeof d.code==='number'?`TS${d.code}`:String(d.code),message:d.message,start,length:end-start});
        }
      }
      return sorted(found.map(d=>entry(fixture,d)));
    },
    dispose(){for(const subscription of subscriptions)subscription.dispose();},
  };
}

// ---------------------------------------------------------------------------
// One cell: every tool over one project.

async function examine(t,cell){
  const fixture=project(cell);
  try{
    if(fixture.skip)return {skip:fixture.skip};
    const root=fixture.base;
    const buffers=new Map(Object.entries(cell.buffers??{}));
    const checked=runChecks(fixture,cell.entry);
    const plugin=openPlugin(fixture,{root,buffers,modules:cell.modules,listing:cell.listing,options:cell.pluginOptions?.(createTypeScriptOptions(),root),projectService:cell.projectService,opened:cell.opened});
    let extension;
    try{
      // The plugin runs as it does in VS Code: the extension, active with
      // the workspace, has told it the project roots that hold Surface
      // files and the modules they reach, before the server is asked.
      extension=await openExtension(fixture,{root,buffers});
      if(!extension.failure){
        await extension.refresh();
        const sent=extension.configuration();
        if(sent){plugin.plugin.onConfigurationChanged({...sent,surfaceDocuments:[]});plugin.counts.dirty=0;plugin.counts.refresh=0;}
      }
      const found=plugin.diagnostics(),reported=pluginDiagnostics(found);
      // steady: the first answer is the final one, and with nothing changed,
      // asking the plugin for diagnostics again (as VS Code does when the
      // plugin asks it to, refreshDiagnostics) neither marks the project
      // dirty nor asks for diagnostics again, and gives the same answer. The
      // first request asks for diagnostics again as many times as the cell
      // writes down (refreshes), with its reason, and otherwise never.
      const unsteady=[];
      if(cell.steady){
        const first=sorted(reported.map(d=>entry(fixture,d))),before=JSON.stringify(plugin.counts);
        if(plugin.counts.refresh!==(cell.refreshes??0))unsteady.push(['the plugin asks for diagnostics again in the first request',[`refresh ${cell.refreshes??0}`],[`refresh ${plugin.counts.refresh}`]]);
        for(let round=1;round<=4;round++){
          const again=sorted(pluginDiagnostics(plugin.diagnostics()).map(d=>entry(fixture,d)));
          if(JSON.stringify(again)!==JSON.stringify(first))unsteady.push([`the plugin answers otherwise in round ${round} with nothing changed`,first,again]);
        }
        if(JSON.stringify(plugin.counts)!==before)unsteady.push(['the plugin marks the project dirty or asks for diagnostics again with nothing changed',[before],[JSON.stringify(plugin.counts)]]);
      }
      if(extension.failure){
        const failed=[`extension failed: ${extension.failure.message}`];
        return {checked,editor:failed,shown:failed,language:failed,plugin:sorted(reported.map(d=>entry(fixture,d)))};
      }
      await extension.refresh();
      const language=await extension.language();
      extension.typescript(found);
      const editor=shownByEditor(fixture,language,reported);
      return {checked,editor,shown:extension.shown(),differs:cell.differs?.(fixture,checked,{editor}),required:[...(cell.requires?.(checked)??[]),...unsteady],
        language:sorted(language.map(d=>entry(fixture,d))),plugin:sorted(reported.map(d=>entry(fixture,d)))};
    }finally{plugin.dispose();extension?.dispose();}
  }finally{fixture.remove();}
}

// The cell's verdict: the editor and what the extension shows equal what
// check:project reports. A cell that writes down a difference (differs)
// names each diagnostic only the editor shows, or only check:project gives,
// and why; each must be there, and nothing else may differ.
function verdict(cell,result){
  const problems=[];
  const {editorOnly=[],checkOnly=[]}=result.differs??{};
  for(const item of checkOnly)if(!result.checked.includes(item))problems.push(['check:project lacks what the cell writes down',[item],[]]);
  for(const item of editorOnly)if(result.checked.includes(item))problems.push(['check:project gives what the cell says only the editor shows',[],[item]]);
  const expected=sorted([...result.checked.filter(item=>!checkOnly.includes(item)),...editorOnly]);
  if(JSON.stringify(result.editor)!==JSON.stringify(expected))problems.push(['the editor differs from check:project',expected,result.editor]);
  if(JSON.stringify(result.shown)!==JSON.stringify(expected))problems.push(['the extension shows other than check:project',expected,result.shown]);
  // What a cell requires of check:project itself, whatever the editor shows
  // (requires): each item a description, the diagnostics it requires, and
  // those check:project gives instead.
  for(const [what,wanted,found] of result.required??[])problems.push([what,wanted,found]);
  return problems;
}
// A diagnostic as a cell writes it down, by its file in the project.
const written=(fixture,file,diagnostic)=>entry(fixture,{file:fixture.file(file),...diagnostic});
function report(problems,result){
  return problems.map(([what,expected,actual])=>{
    const missing=expected.filter(item=>!actual.includes(item)),extra=actual.filter(item=>!expected.includes(item));
    return `${what}\n  missing: ${missing.join('\n           ')||'-'}\n  extra:   ${extra.join('\n           ')||'-'}`;
  }).join('\n')+`\n  language service: ${result.language.join(' ')}\n  plugin: ${result.plugin.join(' ')}`;
}

// ---------------------------------------------------------------------------
// The matrix.

// Module kinds, by extension, and the family of the module a target is.
const kinds=['ts','mts','cts','tsx','js','mjs','cjs','jsx','d.ts','d.mts','d.cts','TS','JS'];
const javascriptKind=kind=>/^[cm]?jsx?$/i.test(kind);
const declarationKind=kind=>kind.startsWith('d.');
// The forms a module names a target by, with the target written T. For a
// Surface target, the default export is what a module re-exports.
const forms={
  reexport:{module:'export {x} from "T";\n',surface:'export {default as B} from "T";\n'},
  import:{module:'import {x} from "T";\nexport {x};\n',surface:'import B from "T";\nexport {B};\n'},
  star:{module:'export * from "T";\n',surface:'export * from "T";\n'},
  call:{module:'export const p = () => import("T");\n',surface:'export const p = () => import("T");\n',runtime:true},
  defer:{module:'export const p = () => import.defer("T");\n',surface:'export const p = () => import.defer("T");\n',runtime:true,deferred:true},
  importType:{module:'export type I = typeof import("T");\n',surface:'export type I = typeof import("T");\n',typescript:true},
  jsdocImport:{module:'/** @import * as N from "T" */\nexport let v;\n',surface:'/** @import * as N from "T" */\nexport let v;\n',javascript:true},
  jsdocType:{module:'/** @type {typeof import("T")} */\nexport let m;\n',surface:'/** @type {typeof import("T")} */\nexport let m;\n',javascript:true},
  // An ambient module block augments the package amb, which the module imports.
  ambient:{module:'import type {} from "amb";\ndeclare module "amb" { export type A = typeof import("T"); }\n',surface:'import type {} from "amb";\ndeclare module "amb" { export type A = typeof import("T"); }\n',typescript:true,
    files:{'node_modules/amb/package.json':'{"name":"amb","type":"module","exports":{"types":"./index.d.ts"}}\n','node_modules/amb/index.d.ts':'export {};\n'}},
  nested:{module:'export {};\ndeclare namespace N { export * from "T"; }\n',surface:'export {};\ndeclare namespace N { export * from "T"; }\n',typescript:true},
};
// How a module reads what it names, at use sites outside the declaration.
const bindings={
  namespace:'import * as ns from "T";\nexport const z = ns.x;\n',
  callRead:'export const load = async () => (await import("T")).x;\n',
  defaultImport:'import d from "T";\nexport const y = d;\n',
};
const deferred=(()=>{const [major,minor]=ts.versionMajorMinor.split('.').map(Number);return major>5||(major===5&&minor>=9);})();
function applies(form,kind){
  if(form.javascript&&!javascriptKind(kind))return false;
  if(form.typescript&&javascriptKind(kind))return false;
  if(form.runtime&&declarationKind(kind))return false;
  if(form.deferred&&!deferred)return false;
  return true;
}

// Failure kinds: what the named target is, and the files around it.
// target(family): the specifier a module in ui/ names; files: what else the
// project holds; denied: the paths no one may read; links: [link, target].
const failures={
  'a readable module':{target:family=>`./ok.${family}`,files:family=>({[`ui/ok.${family}`]:'export const x = {y: 1};\nexport default 1;\n'})},
  'a used Surface file':{surface:true,target:()=>'./Other.eln',files:()=>({'ui/Other.eln':component('Other')})},
  'an unreadable module':{target:family=>`./locked.${family}`,files:family=>({[`ui/locked.${family}`]:'export const x = {y: 1};\nexport default 1;\n'}),denied:family=>[`ui/locked.${family}`]},
  'a missing Surface file':{surface:true,target:()=>'./Gone.eln',files:()=>({})},
  'an unparseable Surface file':{surface:true,target:()=>'./Broken.eln',files:()=>({'ui/Broken.eln':'component (\n'})},
  'an unreadable Surface file':{surface:true,target:()=>'./Locked.eln',files:()=>({'ui/Locked.eln':component('Locked')}),denied:()=>['ui/Locked.eln']},
  'a link loop':{target:family=>`./ja/lib.${family}`,files:()=>({}),links:()=>[['ui/ja','ui/jb'],['ui/jb','ui/ja']]},
};

// A module of a kind, reached from the index by a value or a type export, or
// by none. A declaration file is reached as a type, as TypeScript requires.
function cellFor({kind,failure,formName,form,reach='value',packageType='module',binding,buffered=false}){
  const failed=failures[failure],family=javascriptKind(kind)?'js':'ts',target=failed.target(family);
  const text=(binding?bindings[binding]:failed.surface?form.surface:form.module).replaceAll('T',target);
  const module=`ui/m.${kind}`;
  const reaches={value:`export * from "./m.${kind}";\n`,type:`export type * from "./m.${kind}";\n`,none:''};
  const files={'package.json':packageType==='module'?'{"type":"module"}\n':'{}\n','ui/Button.eln':component('Button'),
    'ui/index.ts':reexportButton+reaches[reach],[module]:text,'App.eln':app('./ui/index.ts'),...failed.files(family),...(binding?{}:form.files)};
  const links=failed.links?.()??[];
  const cell={name:[failure,kind,binding??formName,reach!=='value'&&(reach==='none'?'unreached':`${reach} reach`),packageType!=='module'&&'script package',buffered&&'open buffer'].filter(Boolean).join(', '),
    files,links,denied:failed.denied?.(family)??[],buffers:buffered?{[module]:text,'ui/index.ts':files['ui/index.ts']}:undefined};
  // TypeScript's own errors that the module's kind or form brings, whatever
  // else fails: a .tsx or .jsx module under Elnor's options (no jsx), and
  // import.defer() under its module setting. VS Code's TypeScript reports
  // them in any case; check:project does once nothing blocks the check.
  const own=fixture=>[
    ...(['tsx','jsx'].includes(kind)&&reach!=='none'?[written(fixture,'ui/index.ts',{line:2,code:'TS6142',message:`Module './m.${kind}' was resolved to '${slash(fs.realpathSync.native(fixture.root))}/ui/m.${kind}', but '--jsx' is not set.`})]:[]),
    ...(formName==='defer'&&!binding&&!javascriptKind(kind)?[written(fixture,module,{line:1,code:'TS18060',message:"Deferred imports are only supported when the '--module' flag is set to 'esnext' or 'preserve'."})]:[])];
  cell.differs=(fixture,checked)=>({editorOnly:own(fixture).filter(item=>!checked.includes(item))});
  // A module no entry reaches. check:project never reads it. The editor
  // shows what VS Code's TypeScript and Elnor's plugin report for it as a
  // module of its own, which is what check:project reports in it, and in the
  // Surface files it names, once an entry reaches it: Twin.eln, written into
  // the project after the editor has answered.
  if(reach==='none')cell.differs=(fixture,checked)=>{
    const ownErrors=own(fixture).filter(item=>!checked.includes(item));
    fixture.write('ui/twin.ts',reexportButton+`export ${declarationKind(kind)?'type ':''}* from "./m.${kind}";\n`);
    fixture.write('Twin.eln',app('./ui/twin.ts'));
    const twin=runCheck(fixture,'Twin.eln').filter(item=>!['Twin.eln','ui/twin.ts'].includes(JSON.parse(item)[0]));
    return {editorOnly:sorted([...ownErrors,...twin.filter(item=>!checked.includes(item))])};
  };
  // A module whose extension is spelled in upper case (./m.TS): TypeScript
  // resolves no such module name, so check:project gives TS2307 where the
  // index names it, and no tool reaches the module. VS Code's TypeScript
  // still has the file as a project file, a TypeScript one by its extension
  // in any case, and reports what TypeScript finds in it: a name it cannot
  // resolve is TS2307 there, the plugin's diagnostics being those of the
  // modules discovery reads. A JavaScript one it does not check. Where
  // TypeScript heeds case in file names (its own probe of the disk,
  // ts.sys.useCaseSensitiveFileNames, which its server uses too), it takes
  // .TS for no extension of its own and leaves the file out of the program,
  // as a plain language service does without Elnor: VS Code's TypeScript
  // then reports nothing in it.
  if(/^[A-Z]+$/.test(kind))cell.differs=fixture=>{
    const resolves=ts.sys.useCaseSensitiveFileNames||['a readable module','a used Surface file'].includes(failure)||javascriptKind(kind);
    return {editorOnly:[...(resolves?[]:[written(fixture,module,{line:1,code:'TS2307',message:`Cannot find module '${target}' or its corresponding type declarations.`})])]};
  };
  return cell;
}

const appOnly=(...wanted)=>checked=>{
  const found=checked.map(item=>JSON.parse(item).slice(0,3).join(' ')).sort();
  return JSON.stringify(found)===JSON.stringify([...wanted].sort())?[]:[['check:project reports other than the cell writes down',wanted,found]];
};

function* matrix(){
  // Every module kind against every failure, by value and by type.
  for(const failure of Object.keys(failures))for(const kind of kinds)for(const reach of declarationKind(kind)?['type']:['value','type'])
    yield cellFor({kind,failure,formName:'reexport',form:forms.reexport,reach});
  // Every reference form against every failure, in a TypeScript and a
  // JavaScript module, and a declaration file where it can hold the form.
  for(const [formName,form] of Object.entries(forms))if(formName!=='reexport')for(const failure of Object.keys(failures))for(const kind of ['ts','js','d.ts'])
    if(applies(form,kind))yield cellFor({kind,failure,formName,form,reach:declarationKind(kind)?'type':'value'});
  // Bindings read at use sites of what an unreadable module or a link loop answers for.
  for(const binding of Object.keys(bindings))for(const failure of ['a readable module','an unreadable module','a link loop'])for(const kind of ['ts','mts','js'])
    yield cellFor({kind,failure,binding});
  // A package whose type is not module.
  for(const failure of Object.keys(failures))for(const kind of ['ts','js','mjs'])
    yield cellFor({kind,failure,formName:'reexport',form:forms.reexport,packageType:'script'});
  // Open buffers holding what the disk holds.
  for(const failure of Object.keys(failures))for(const kind of ['ts','js'])
    yield cellFor({kind,failure,formName:'reexport',form:forms.reexport,buffered:true});
  // A module no entry reaches.
  for(const failure of Object.keys(failures))for(const kind of ['ts','js','d.ts'])
    yield cellFor({kind,failure,formName:'reexport',form:forms.reexport,reach:'none'});
  yield* special();
  yield* pathShapes();
  yield* libraries();
}

// ---------------------------------------------------------------------------
// Path shapes: how a path names its target, crossed.
//
// kind: what the path names: a module (Foo.mts, named Foo.mjs), a Surface
//   file (Badge.eln), or a file a triple-slash reference names (Ref.ts);
// importer: what writes the path: a module (lib.ts) or a Surface header;
// casing: the path as the disk spells it, or in another case in the file's
//   name (foo.mjs) or in its directory's (Kit/);
// link: no link, the importer's directory a link (linked -> shared), the
//   target's directory a link (kit -> store), or the workspace opened
//   through a link to the project;
// unc: the project opened by a UNC path (\\localhost\<drive>$\...);
// climb: the path climbs out of the importer's directory and back (../dir/);
// nested: the importer two directories down rather than at the root.
//
// The cells cover every combination of values of any three of kind,
// importer, casing and link, every combination of casing and link with each
// of unc, climb and nested, and every pair of values of any two axes: a
// greedy covering of the full product (576 shapes, 480 that apply: a
// triple-slash reference is a module's), the same on every run, in 39 cells.
const pathAxes={kind:['module','surface','reference'],importer:['module','header'],casing:['none','file','directory'],
  link:['none','importer','target','workspace'],unc:[false,true],climb:[false,true],nested:[false,true]};
function covering(axes,groups,allowed){
  const names=Object.keys(axes),all=[];
  const build=(index,partial)=>{
    if(index===names.length){if(allowed(partial))all.push(partial);return;}
    for(const value of axes[names[index]])build(index+1,{...partial,[names[index]]:value});
  };
  build(0,{});
  const tuples=shape=>groups.map(group=>group.map(name=>`${name}=${shape[name]}`).join('&'));
  const needed=new Set(all.flatMap(tuples)),chosen=[];
  while(needed.size){
    let best,score=0;
    for(const shape of all){const count=tuples(shape).filter(tuple=>needed.has(tuple)).length;if(count>score){best=shape;score=count;}}
    chosen.push(best);for(const tuple of tuples(best))needed.delete(tuple);
  }
  return chosen;
}
function pathShapeGroups(){
  const names=Object.keys(pathAxes),core=['kind','importer','casing','link'],groups=[];
  for(const left of core)groups.push(core.filter(name=>name!==left));
  for(const extra of ['unc','climb','nested'])groups.push(['casing','link',extra]);
  for(const [index,a] of names.entries())for(const b of names.slice(index+1))groups.push([a,b]);
  return groups;
}
// A triple-slash reference that names a file by another case: no resolution
// hook sees it, so TypeScript reports it (TS1149) wherever the program also
// holds the file by the name the disk spells, as VS Code's TypeScript holds
// a project file. Two things about that report are VS Code's own, and
// check:project cannot know them (docs/mvp/PROJECT-CHECK.md):
// - the code: TS1261 at the same place, the two names in the other order,
//   where VS Code's project lists the module that writes the reference
//   before the file it names;
// - the names: VS Code's TypeScript names each file by the path it reached
//   it by (the workspace as opened, a link inside it, as its listing came
//   upon it first), check:project and the editor by the real path of the
//   module that writes the reference.
// So where check:project says TS1149 at a place and the editor says TS1149
// or TS1261 there instead, about the same two files on disk (by real path),
// in the same roles, that is written down.
// Where the file system heeds case, the reference names a missing file
// (TS6053), and the names differ the same way: VS Code's TypeScript names the
// missing file from the path it reached the module that writes the reference
// by. So where check:project says TS6053 at a place and the editor says
// TS6053 there instead, about one missing file (by the real path of its
// nearest directory on disk, and its name), that is written down too.
function caseNames(fixture,checked,{editor}){
  const editorOnly=[],checkOnly=[];
  const real=file=>{try{return slash(localPath(fs.realpathSync.native(file)));}catch{return slash(file);}};
  // The real path of a file that may be missing: of its nearest ancestor on
  // disk, with the rest of the path kept.
  const realThrough=file=>{
    const tail=[];
    for(let current=path.resolve(file);;){
      try{return slash(path.join(localPath(fs.realpathSync.native(current)),...tail));}catch{}
      const parent=path.dirname(current);
      if(parent===current)return slash(file);
      tail.unshift(path.basename(current));current=parent;
    }
  };
  const names=(code,message)=>{
    const found=code==='TS1149'?/^File name '([^']*)' differs from already included file name '([^']*)'/.exec(message)
      :code==='TS1261'?/^Already included file name '([^']*)' differs from file name '([^']*)'/.exec(message)
      :code==='TS6053'?/^File '([^']*)' not found\.$/.exec(message):undefined;
    if(found&&code==='TS6053')return [realThrough(found[1]),''];
    // Both name the path that differs first, then the file's own name.
    return found&&[real(found[1]).toLowerCase(),real(found[2])];
  };
  for(const item of checked){
    const [file,line,code,message]=JSON.parse(item);
    if(!(code==='TS1149'||(code==='TS6053'&&caseSensitive))||editor.includes(item))continue;
    const ours=names(code,message);
    const theirs=editor.find(other=>{
      const [otherFile,otherLine,otherCode,otherMessage]=JSON.parse(other),found=names(otherCode,otherMessage);
      return otherFile===file&&otherLine===line&&(code==='TS6053')===(otherCode==='TS6053')&&!checked.includes(other)&&found&&ours&&found[0]===ours[0]&&found[1]===ours[1];
    });
    if(theirs){checkOnly.push(item);editorOnly.push(theirs);}
  }
  return {editorOnly,checkOnly};
}
function pathShapeCell(shape){
  const {kind,importer,casing,link,unc,climb,nested}=shape;
  const files={'package.json':'{"type":"module"}\n'},links=[];
  // The importer's directory, as the tools open it and as it is on disk.
  let opened='',real='';
  if(link==='importer'){opened=nested?'pages/linked':'linked';real=nested?'pages/shared':'shared';links.push([opened,real]);}
  else if(nested)opened=real='pages/deep';
  const join=(...parts)=>parts.filter(Boolean).join('/');
  const targetDirectory=join(real,link==='target'?'store':'kit');
  if(link==='target')links.push([join(real,'kit'),targetDirectory]);
  const target={module:['Foo.mts','Foo.mjs','export const k: number = 1;\n'],surface:['Badge.eln','Badge.eln',component('Badge')],
    reference:['Ref.ts','Ref.ts','export {};\ndeclare global { var refValue: number; }\n']}[kind];
  files[join(targetDirectory,target[0])]=target[2];
  const fileName=casing==='file'?target[1][0].toLowerCase()+target[1].slice(1):target[1],directory=casing==='directory'?'Kit':'kit';
  const specifier=climb?(opened?`../${opened.split('/').at(-1)}/${directory}/${fileName}`:`./x/../${directory}/${fileName}`):`./${directory}/${fileName}`;
  // The importer, and App.eln reaching it.
  let site;
  if(importer==='module'){
    files[join(real,'lib.ts')]={module:`import {k as v} from "${specifier}";\nexport const k: number = v;\n`,
      surface:`export {default as Badge} from "${specifier}";\nexport const k: number = 1;\n`,
      reference:`/// <reference path="${specifier}" />\nexport const k: number = refValue;\n`}[kind];
    files['App.eln']=`import {k${kind==='surface'?', Badge':''}} from "./${join(opened,'lib.ts')}";\ncomponent App() {\n  ui {\n    span (String(k))\n${kind==='surface'?'    Badge label="x"\n':''}  }\n}\n`;
    site=join(real,'lib.ts');
  }else{
    const header=name=>kind==='surface'?`import Badge from "${specifier}";\ncomponent ${name}() {\n  ui {\n    Badge label="x"\n  }\n}\n`
      :`import {k} from "${specifier}";\ncomponent ${name}() {\n  ui {\n    span (String(k))\n  }\n}\n`;
    if(opened){
      files[join(real,'Page.eln')]=header('Page');
      files['App.eln']=`import Page from "./${join(opened,'Page.eln')}";\ncomponent App() {\n  ui {\n    Page\n  }\n}\n`;
      site=join(real,'Page.eln');
    }else{files['App.eln']=header('App');site='App.eln';}
  }
  const name=`a path shape: ${kind} named by a ${importer}, ${casing==='none'?'as on disk':`in another case in its ${casing} name`}, ${link==='none'?'no link':link==='workspace'?'the workspace opened through a link':`the ${link}'s directory a link`}${unc?', by UNC':''}${climb?', climbing':''}${nested?', nested':''}`;
  // A path in another case is reported where it is written: ELN-IMPORT for
  // a Surface file, ELN-MODULE-RESOLVE for a module, TS1149 for a file a
  // triple-slash reference names; a path as on disk, by nothing. Where the
  // file system heeds case, a path in another case names another file,
  // which is missing, and is reported as any missing file is where it is
  // written: ELN-IMPORT (missing component import) for a Surface file,
  // TS2307 for a module, TS6053 for a reference's file; no tool speaks of a
  // case.
  const missing=casing!=='none'&&caseSensitive;
  const code=missing?{surface:'ELN-IMPORT',module:'TS2307',reference:'TS6053'}[kind]:{surface:'ELN-IMPORT',module:'ELN-MODULE-RESOLVE',reference:'TS1149'}[kind];
  const requires=checked=>{
    const parsed=checked.map(item=>JSON.parse(item));
    if(casing==='none'){
      const found=parsed.filter(([,,found])=>['TS1149','TS1261','ELN-IMPORT','ELN-MODULE-RESOLVE'].includes(found));
      return found.length?[['check:project reports a path that is as on disk',[],found.map(item=>JSON.stringify(item))]]:[];
    }
    if(missing){
      const cased=parsed.filter(([,,found,message])=>['TS1149','TS1261'].includes(found)||/differs in case/.test(message));
      const reported=parsed.some(([file,line,found,message])=>file===site&&line===1&&found===code&&(kind!=='surface'||message===`missing component import ${specifier}`));
      return [...(reported?[]:[['check:project does not report the missing file the path names',[JSON.stringify([site,1,code])],checked]]),
        ...(cased.length?[['check:project speaks of a case where the file system heeds case',[],cased.map(item=>JSON.stringify(item))]]:[])];
    }
    return parsed.some(([file,line,found])=>file===site&&line===1&&found===code)?[]
      :[['check:project does not report the path in another case',[JSON.stringify([site,1,code])],checked]];
  };
  // A reference whose file is missing where the file system heeds case
  // declares no global in check:project's program, which holds what App.eln
  // reaches (TS2304 where lib.ts reads it). VS Code's TypeScript holds
  // kit/Ref.ts, on disk by that name, as a project file, as it holds every
  // module of the workspace, so the global is declared there: TypeScript's
  // own answer for those roots, with or without Elnor.
  const differs=(fixture,checked,shown)=>{
    const found=caseNames(fixture,checked,shown);
    if(missing&&kind==='reference')found.checkOnly.push(written(fixture,site,{line:2,code:'TS2304',message:"Cannot find name 'refValue'."}));
    return found;
  };
  return {name,files,links,openedLink:link==='workspace',unc,listing:'tsserver',requires,differs};
}
function* pathShapes(){
  for(const shape of covering(pathAxes,pathShapeGroups(),shape=>shape.kind!=='reference'||shape.importer==='module'))yield pathShapeCell(shape);
}

// Cells of their own: a project each, named by what it holds.
function* special(){
  const button=component('Button');
  const kinds='export interface Kind { a: string }\nexport declare const k: number;\n';
  // A TypeScript error in a Surface header, on the header's third line.
  yield {name:'a TypeScript error on the third line of a Surface header',files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,'ui/kinds.js':'export const k = 1;\n','ui/kinds.d.ts':kinds,
    'App.eln':'import Button from "./ui/Button.eln";\nimport {Kind} from "./ui/kinds.js";\nimport {k} from "./ui/kinds.d.ts";\ncomponent App() {\n  ui {\n    Button label=(String(k))\n    Kind\n  }\n}\n'}};
  // An index packaging refuses by its path, with errors of its own.
  yield {name:'a refused .cts index with a TypeScript error of its own',files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,
    'ui/index.cts':reexportButton+'export const bad: number = "x";\n','App.eln':app('./ui/index.cts')}};
  yield {name:'a refused .cjs index with a linking error of its own',files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,
    'ui/index.cjs':reexportButton+'export {nothing};\n','App.eln':app('./ui/index.cjs')}};
  // Paths packaging refuses, named by a Surface header.
  for(const [name,specifier,files] of [['a declaration file','./ui/kinds.d.ts',{'ui/kinds.d.ts':kinds}],['a file named without its extension','./ui/helper',{'ui/helper.ts':'export const k = 1;\n'}]])
    yield {name:`a refused path to ${name}`,files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,...files,
      'App.eln':`import Button from "./ui/Button.eln";\nimport {k} from "${specifier}";\ncomponent App() {\n  ui {\n    Button label=(String(k))\n  }\n}\n`}};
  // A Surface file in a subdirectory naming a path without its extension
  // that leaves its directory. TypeScript suggests the extension by looking
  // beside the file that names the path, so each tool must look beside the
  // Surface file, however far up the path goes. In the last cell two Surface
  // files at different depths name the same path, which means a different
  // module from each.
  const page=(name,specifier)=>`import {k} from "${specifier}";\ncomponent ${name}() {\n  ui {\n    span (String(k))\n  }\n}\n`;
  const pages=(...names)=>`${names.map(([name,file])=>`import ${name} from "./${file}";\n`).join('')}component App() {\n  ui {\n${names.map(([name])=>`    ${name}\n`).join('')}  }\n}\n`;
  for(const [name,files] of [
    ['a parent directory',{'pages/Page.eln':page('Page','../lib/helper'),'lib/helper.ts':'export const k = 1;\n','App.eln':pages(['Page','pages/Page.eln'])}],
    ['two parent directories',{'pages/deep/Page.eln':page('Page','../../lib/helper'),'lib/helper.ts':'export const k = 1;\n','App.eln':pages(['Page','pages/deep/Page.eln'])}],
    ['a path that climbs back through its own directory',{'pages/Page.eln':page('Page','./../pages/../lib/helper'),'lib/helper.mts':'export const k = 1;\n','App.eln':pages(['Page','pages/Page.eln'])}],
    ['a parent directory with nothing there',{'pages/Page.eln':page('Page','../lib/helper'),'App.eln':pages(['Page','pages/Page.eln'])}],
    // Directories named _ (as a tool that nests its own files in such
    // directories might mistake for its own), and a module beside the file
    // that only such a mistake would find.
    ['a directory named _',{'pages/Page.eln':page('Page','../_/helper'),'_/helper.ts':'export const k = 1;\n','App.eln':pages(['Page','pages/Page.eln'])}],
    ['two directories named _',{'pages/deep/Page.eln':page('Page','../../_/_/helper'),'_/_/helper.ts':'export const k = 1;\n','App.eln':pages(['Page','pages/deep/Page.eln'])}],
    ['a directory named _ that is not there, with a module beside the file',{'pages/Page.eln':page('Page','../_/helper'),'pages/helper.ts':'export const k = 1;\n','App.eln':pages(['Page','pages/Page.eln'])}],
    ['one path from two depths',{'pages/Page.eln':page('Page','../lib/helper'),'pages/deep/Deep.eln':page('Deep','../lib/helper'),
      'lib/helper.ts':'export const k = 1;\n','pages/lib/helper.mts':'export const k = 2;\n','App.eln':pages(['Page','pages/Page.eln'],['Deep','pages/deep/Deep.eln'])}]])
    yield {name:`a header path without its extension to ${name}`,files:{'package.json':'{"type":"module"}\n',...files}};
  // A path that climbs past the file system root (by one step, by three, or
  // by many), then back down to the project: TypeScript stops at the root,
  // as the file system does, so the climb ends there however many more steps
  // the path takes.
  const below=root=>path.relative(path.parse(root).root,root);
  for(const past of [1,3,40])
    yield {name:`a header path without its extension that climbs ${past} past the file system root`,files:root=>({'package.json':'{"type":"module"}\n','lib/helper.ts':'export const k = 1;\n',
      'pages/Page.eln':page('Page','../'.repeat(below(root).split(path.sep).length+1+past)+slash(below(root))+'/lib/helper'),'App.eln':pages(['Page','pages/Page.eln'])})};
  // A module behind a directory no one may enter.
  yield {name:'a module behind a directory no one may enter',files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,'ui/locked/lib.ts':'export const x = 1;\n',
    'ui/index.ts':reexportButton+'export * from "./locked/lib.ts";\n','App.eln':app('./ui/index.ts')},denied:['ui/locked']};
  // A module opened through a linked directory, whose specifiers are its
  // real path's (shared/lib.ts, opened as ui/linked/lib.ts).
  const other=name=>component(name);
  for(const [name,lib,files] of [
    ['a Surface file missing from the real path only','export {default as Gone} from "../Gone.eln";\n',{'ui/Gone.eln':other('Gone')}],
    ['a Surface file missing from the opened path only','export {default as Gone} from "../Gone.eln";\n',{'Gone.eln':other('Gone')}],
    ['a component used from the real path','import O from "../Odd.eln";\nexport const use = O;\n',{'Odd.eln':other('Odd'),'ui/Odd.eln':other('Odd')}],
    ['a component that only the real path reaches','import O from "../Odd.eln";\nexport const use = O;\n',{'Odd.eln':other('Odd')}],
    ['a Surface file unparseable from the real path only','export {default as Odd} from "../Odd.eln";\n',{'Odd.eln':'component (\n','ui/Odd.eln':other('Odd')}],
    ['a module unreadable from the real path','export {x} from "../locked.ts";\n',{'locked.ts':'export const x = 1;\n'}]])
    yield {name:`a linked importer: ${name}`,files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,...files,'shared/lib.ts':lib,
      'ui/index.ts':reexportButton+'export * from "./linked/lib.ts";\n','App.eln':app('./ui/index.ts')},links:[['ui/linked','shared']],
      denied:name.includes('unreadable')?['locked.ts']:[],modules:['ui/index.ts','ui/linked/lib.ts']};
  // A workspace opened through a link to the project.
  for(const failure of ['a missing Surface file','an unreadable module'])
    yield {...cellFor({kind:'ts',failure,formName:'reexport',form:forms.reexport}),name:`${failure}, in a workspace opened through a link`,openedLink:true};
  // A workspace whose tsconfig resolves modules the classic way (module
  // esnext with no moduleResolution): VS Code's TypeScript says "Cannot find
  // module" there as TS2792, not TS2307, and Elnor's diagnostic replaces it
  // all the same. check:project keeps its own options.
  for(const failure of ['a missing Surface file','an unreadable Surface file','an unreadable module'])for(const [formName,kind] of [['reexport','ts'],['reexport','js'],['call','ts'],['importType','ts']])
    yield {...cellFor({kind,failure,formName,form:forms[formName]}),name:`${failure}, ${kind}, ${formName}, under classic module resolution`,
      pluginOptions:options=>({...options,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Classic})};
  // A module that cannot be read on disk, open in the editor with its text:
  // the editor reads the buffer, as for any unsaved text, and check:project
  // the disk.
  for(const kind of ['ts','js']){
    const cell=cellFor({kind,failure:'an unreadable module',formName:'reexport',form:forms.reexport});
    const locked=`ui/locked.${kind}`;
    yield {...cell,name:`an unreadable module open in the editor, ${kind}`,buffers:{[locked]:cell.files[locked]},
      differs:(fixture,checked)=>({checkOnly:checked.filter(item=>JSON.parse(item)[2]==='ELN-MODULE-RESOLVE')})};
  }
  // The same, with the module named by a Surface header and by a module,
  // at the project's path and in a workspace opened through a link: the
  // editor knows the open file whichever path names it, and its answer stays
  // put while nothing changes.
  {
    const kit='export type Tone = "a" | "b";\nexport const A: Tone = "a";\n';
    const files={'package.json':'{"type":"module"}\n','kit.ts':kit,
      'Badge.eln':'import type {Tone} from "./kit.ts";\ncomponent Badge(tone: Tone) {\n  ui {\n    span (String(tone))\n  }\n}\n',
      'lib.ts':'export {default as Badge} from "./Badge.eln";\nimport {A} from "./kit.ts";\nexport const x = A;\n',
      'App.eln':'import Badge from "./Badge.eln";\nimport {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    Badge tone=(x)\n  }\n}\n'};
    for(const [where,opened] of [['',false],[', in a workspace opened through a link',true]])
      yield {name:`an unreadable module open in the editor, named by a Surface header and a module${where}`,files,buffers:{'kit.ts':kit},denied:['kit.ts'],
        openedLink:opened,steady:true,differs:(fixture,checked)=>({checkOnly:checked.filter(item=>JSON.parse(item)[2]==='ELN-MODULE-RESOLVE')})};
    // The module reached through a directory link inside the workspace
    // (linked -> other), open in the editor by the path through the link:
    // the editor knows the open file by what it is, not by its name.
    const inner=Object.fromEntries(Object.entries(files).map(([name,text])=>[name==='kit.ts'?'other/kit.ts':name,text.replaceAll('./kit.ts','./linked/kit.ts')]));
    for(const [where,opened] of [['',false],[', in a workspace opened through a link',true]])
      yield {name:`an unreadable module open in the editor through a directory link, named by a Surface header and a module${where}`,files:inner,
        links:[['linked','other']],buffers:{'linked/kit.ts':kit},denied:['other/kit.ts'],openedLink:opened,listing:'tsserver',steady:true,
        differs:(fixture,checked)=>({checkOnly:checked.filter(item=>JSON.parse(item)[2]==='ELN-MODULE-RESOLVE')})};
    // The same module, readable and closed, with a class that has a private
    // member and a global: the header and the module name one file, so the
    // program holds it once.
    const once={...inner,'other/kit.ts':'export class Tone { private v = 1; }\nexport const A = new Tone();\ndeclare global { const kitFlag: number; }\n',
      'Badge.eln':'import {Tone} from "./linked/kit.ts";\ncomponent Badge(tone: Tone) {\n  ui {\n    span (String(tone))\n  }\n}\n',
      'lib2.ts':'import Badge from "./Badge.eln";\nimport {A} from "./linked/kit.ts";\nexport const p: Parameters<typeof Badge>[0] = {tone: A};\n',
      'App.eln':'import Badge from "./Badge.eln";\nimport {x} from "./lib.ts";\nimport {p} from "./lib2.ts";\ncomponent App() {\n  ui {\n    Badge tone=(x)\n    span (String(p))\n  }\n}\n'};
    for(const [where,opened] of [['',false],[', in a workspace opened through a link',true]])
      yield {name:`a Surface header and modules import one module through a directory link${where}`,files:once,links:[['linked','other']],openedLink:opened,listing:'tsserver'};
    // Without the server's project service, the plugin knows the open files
    // from the host's script names: the fallback for a host that has none.
    yield {name:'an unreadable module open in the editor through a directory link, named by a Surface header and a module, with no project service',files:inner,
      links:[['linked','other']],buffers:{'linked/kit.ts':kit},denied:['other/kit.ts'],listing:'tsserver',steady:true,projectService:false,
      differs:(fixture,checked)=>({checkOnly:checked.filter(item=>JSON.parse(item)[2]==='ELN-MODULE-RESOLVE')})};
    // The link on the importer's directory (linked -> shared, where the
    // Surface file, its header's module and the modules that import it are
    // all beside each other). The server lists the modules through linked/,
    // which it reaches first; the header is read from the Surface file's real
    // path, shared/. The program holds the module by the name the server
    // lists it by, once.
    const beside=text=>text.replaceAll('./linked/kit.ts','./kit.ts');
    const importerLink={'package.json':'{"type":"module"}\n','shared/kit.ts':once['other/kit.ts'],'shared/Badge.eln':beside(once['Badge.eln']),
      'shared/lib.ts':beside(once['lib.ts']),'shared/lib2.ts':beside(once['lib2.ts']),
      'App.eln':'import Badge from "./linked/Badge.eln";\nimport {x} from "./linked/lib.ts";\nimport {p} from "./linked/lib2.ts";\ncomponent App() {\n  ui {\n    Badge tone=(x)\n    span (String(p))\n  }\n}\n'};
    for(const [where,opened] of [['',false],[', in a workspace opened through a link',true]])
      yield {name:`a Surface header and modules in a linked directory import one module beside them${where}`,files:importerLink,links:[['linked','shared']],
        openedLink:opened,listing:'tsserver',steady:true};
    // The module open in the editor under a name the modules do not write:
    // through a second link (alias -> other), which the server lists first,
    // or by its real directory (other/), which the server does not list
    // (linked/ reaches it first). The program reads the file by the name the
    // server holds it by: the listed name, which is the open buffer's for
    // alias/ and the disk's for other/. Unreadable on disk, or readable.
    // Where kit.ts cannot be read on disk, check:project stops at that graph
    // error and checks no types, so lib2.ts's use of Badge as a value is the
    // editor's only: it reads the buffer and goes on.
    const classKit=once['other/kit.ts'],moduleUnreadable=(fixture,checked)=>checked.filter(item=>JSON.parse(item)[2]==='ELN-MODULE-RESOLVE');
    const componentUse=fixture=>written(fixture,'lib2.ts',{line:3,code:'ELN-COMPONENT-USE',message:"'Badge' is the Surface component ./Badge.eln; it can only be re-exported here and rendered as a tag in a .eln file",
      start:once['lib2.ts'].indexOf('typeof Badge')+'typeof '.length,length:'Badge'.length});
    for(const [where,opened] of [['',false],[', in a workspace opened through a link',true]]){
      for(const denied of [true,false]){
        const state=denied?'unreadable':'readable';
        yield {name:`a${denied?'n':''} ${state} module open in the editor by a second link, named by a Surface header and modules${where}`,files:once,
          links:[['linked','other'],['alias','other']],buffers:{'alias/kit.ts':classKit},denied:denied?['other/kit.ts']:[],openedLink:opened,listing:'tsserver',steady:true,
          differs:denied?(fixture,checked)=>({checkOnly:moduleUnreadable(fixture,checked),editorOnly:[componentUse(fixture)]}):undefined};
        // The server reads other/kit.ts's buffer for no project file, so
        // the plugin reads the disk, as check:project does, and reports the
        // module unreadable where the modules name it. The Surface language
        // service reads the buffer by the file's real path, so the header's
        // site is check:project's only.
        yield {name:`a${denied?'n':''} ${state} module open in the editor by its real directory, named by a Surface header and modules${where}`,files:once,
          links:[['linked','other']],buffers:{'other/kit.ts':classKit},denied:denied?['other/kit.ts']:[],openedLink:opened,listing:'tsserver',steady:true,
          differs:denied?(fixture,checked)=>({checkOnly:moduleUnreadable(fixture,checked).filter(item=>JSON.parse(item)[0].endsWith('.eln')),editorOnly:[componentUse(fixture)]}):undefined};
      }
    }
    // The module no project file holds (the project lists only lib.ts and
    // lib2.ts), open by the second link: the program reads the buffer, by
    // the name the server holds it open by.
    yield {name:'an unreadable module open in the editor by a second link, not a project file, named by a Surface header and modules',files:once,
      links:[['linked','other'],['alias','other']],buffers:{'alias/kit.ts':classKit},denied:['other/kit.ts'],modules:['lib.ts','lib2.ts'],steady:true,
      differs:(fixture,checked)=>({checkOnly:moduleUnreadable(fixture,checked),editorOnly:[componentUse(fixture)]})};
    // The same module open only by its real directory, with unsaved text
    // that widens Tone: the Surface language service types Badge.eln's
    // header from the buffer, while VS Code's TypeScript reads lib.ts's
    // import by the name its project lists (linked/kit.ts), from the disk,
    // as check:project does. So App.eln's error is check:project's only,
    // and lib.ts's is every tool's.
    const narrow='export type Tone = "a";\n';
    yield {name:'a module open in the editor by its real directory with unsaved text, named by a Surface header and a module',
      files:{'package.json':'{"type":"module"}\n','other/kit.ts':narrow,
        'Badge.eln':'import type {Tone} from "./linked/kit.ts";\ncomponent Badge(tone: Tone) {\n  ui {\n    span (String(tone))\n  }\n}\n',
        'lib.ts':'import type {Tone} from "./linked/kit.ts";\nexport const t: Tone = "b";\n',
        'App.eln':'import Badge from "./Badge.eln";\nimport {t} from "./lib.ts";\ncomponent App() {\n  ui {\n    Badge tone=("b")\n    span (String(t))\n  }\n}\n'},
      links:[['linked','other']],buffers:{'other/kit.ts':'export type Tone = "a" | "b";\n'},listing:'tsserver',steady:true,
      differs:(fixture,checked)=>({checkOnly:checked.filter(item=>JSON.parse(item)[0]==='App.eln')})};
  }
  // A module a triple-slash reference names by a path through a directory
  // link (linked -> other), and an import names by the same path. TypeScript
  // holds the reference's file by the path it writes, with no hook, so in
  // every tool the import takes that name, and the program holds the file
  // once: a class with a private member and a global that it declares are
  // one each. The module is not a project file (at the project's path and in
  // a workspace opened through a link), or the project lists it through the
  // link first.
  {
    const kit='export class Tone { private v = 1; }\ndeclare global { var kitTone: Tone; }\n';
    const app='import {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n';
    const lib=link=>`/// <reference path="./${link}/kit.ts" />\nimport {Tone} from "./${link}/kit.ts";\nexport const x: Tone = kitTone;\n`;
    const files=link=>({'package.json':'{"type":"module"}\n','other/kit.ts':kit,'lib.ts':lib(link),'App.eln':app});
    const named='a module a triple-slash reference and an import name through a directory link';
    yield {name:`${named}, not a project file`,files:files('linked'),links:[['linked','other']],modules:['lib.ts'],steady:true};
    yield {name:`${named}, not a project file, in a workspace opened through a link`,files:files('linked'),links:[['linked','other']],modules:['lib.ts'],openedLink:true,steady:true};
    yield {name:`${named}, the project listing it through the link`,files:files('linked'),links:[['linked','other']],listing:'tsserver',steady:true};
    // The reference in a module that imports nothing, which no resolution
    // sees: the program built first names the module by the import, and the
    // plugin, finding the reference in it before it answers, has the import
    // resolved again, once. Its first answer is the final one; it asks for
    // diagnostics again once, because any it gave other files before it
    // knew the name would be out of date.
    yield {name:`${named}, the reference in a module that imports nothing, not a project file`,links:[['linked','other']],modules:['lib.ts','ref.ts'],steady:true,refreshes:1,
      files:{'package.json':'{"type":"module"}\n','other/kit.ts':kit,'ref.ts':'/// <reference path="./linked/kit.ts" />\nexport const r = 1;\n',
        'lib.ts':'import {r} from "./ref.ts";\nimport {Tone} from "./linked/kit.ts";\nexport const x: Tone = kitTone;\nexport const y = r;\n','App.eln':app}};
    // The project lists it by its real directory (other/ before zlinked/),
    // and the reference names it through the link: VS Code's TypeScript
    // holds both names whatever the plugin answers, two copies of the file,
    // where check:project holds one. The import takes the reference's name,
    // so what remains is TypeScript's own error for the global declared in
    // both copies, as VS Code's TypeScript gives it without Elnor.
    const duplicateGlobal = file => fixture => ({editorOnly: [written(fixture, file, {
      line: 2, code: 'TS2403',
      message: "Subsequent variable declarations must have the same type.  Variable 'kitTone' must be of type 'Tone', but here has type 'Tone'."
    })]});
    yield {name:`${named}, the project listing it by its real directory`,files:files('zlinked'),links:[['zlinked','other']],listing:'tsserver',steady:true,
      differs:duplicateGlobal('other/kit.ts')};
    // Reverse the order. The project lists linked/ first and the reference
    // and import both name the real directory.
    yield {name:'a module referenced and imported by its real directory, the project listing it through a link',
      files:files('other'),links:[['linked','other']],listing:'tsserver',steady:true,
      differs:duplicateGlobal('linked/kit.ts')};
  }
  // A projection is reached only by naming its Surface file (.eln). A module
  // that names X.eln.mjs names a file on disk, as for any other path: one
  // that is not there, or a real X.eln.mts beside X.eln.
  {
    const pkg='{"type":"module"}\n';
    const badge='component Badge(label: string) {\n  ui {\n    span label\n  }\n}\n';
    const appX='import Badge from "./Badge.eln";\nimport {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    Badge label=(String(x))\n  }\n}\n';
    yield {name:'a module names a Surface file by .eln.mjs, with no such file',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':'export {default as B} from "./Badge.eln.mjs";\nexport const x = 1;\n'}};
    yield {name:'a module names a real Badge.eln.mts by .eln.mjs',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':'const b: number = 1;\nexport default b;\n','lib.ts':'import B from "./Badge.eln.mjs";\nexport const x: number = B;\n'}};
    yield {name:'a real Badge.eln.mts with an error of its own, named by .eln.mjs',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':'const b: number = "x";\nexport default b;\n','lib.ts':'import B from "./Badge.eln.mjs";\nexport const x: number = B;\n'}};
    // Real files at the names a projection would take, with errors in both
    // Surface files, and a module that names the next such name.
    const real='const b: number = 1;\nexport default b;\n',badgeError=badge.replace('span label','span (missingName)');
    yield {name:'real Badge.eln.mts and Badge.eln.1.mts, with errors in both Surface files',files:{'package.json':pkg,'Badge.eln':badgeError,'Badge.eln.mts':real,'Badge.eln.1.mts':real,'lib.ts':'export const x = 1;\n',
      'App.eln':appX.replace('label=(String(x))','label=(x)')}};
    yield {name:'a module names Badge.eln.1.mjs, beside a real Badge.eln.mts',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':real,'lib.ts':'export {default as B} from "./Badge.eln.1.mjs";\nexport const x = 1;\n'}};
    yield {name:'an import type names Badge.eln.mts, with no such file',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':'export type T = typeof import("./Badge.eln.mts");\nexport const x = 1;\n'}};
    yield {name:'an unreached Surface file beside a real Other.eln.mts',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Other.eln':badgeError.replace('Badge','Other'),'Other.eln.mts':real,'lib.ts':'export const x = 1;\n'}};
    // A Surface header names X.eln.mjs: a file on disk, as for a module.
    yield {name:'a Surface header names data.eln.mjs, a real data.eln.mts',files:{'package.json':pkg,'data.eln.mts':'export const k: number = 1;\n',
      'App.eln':'import {k} from "./data.eln.mjs";\ncomponent App() {\n  ui {\n    span (String(k))\n  }\n}\n'}};
    // A triple-slash reference names a file by its path, as the plugin reads
    // it from the disk: never a projection, whatever name one has.
    yield {name:'a triple-slash reference names Badge.eln.mts, with no such file',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':'/// <reference path="./Badge.eln.mts" />\nexport const x = 1;\n'}};
    yield {name:'a triple-slash reference names Badge.eln.1.mts, beside a real Badge.eln.mts',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':real,'lib.ts':'/// <reference path="./Badge.eln.1.mts" />\nexport const x = 1;\n'}};
    yield {name:'a triple-slash reference names Badge.eln.mts by another case, with no such file',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':'/// <reference path="./badge.ELN.mts" />\nexport const x = 1;\n'}};
    // A module named by a path whose case differs from the file's: every
    // tool resolves it by the name the disk spells, and says so where the
    // path is written (ELN-MODULE-RESOLVE).
    yield {name:'a module names a plain module by another case',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Foo.mts':real,'lib.ts':'import B from "./foo.mjs";\nexport const x: number = B;\n'}};
    yield {name:'a module names a real Badge.eln.mts by another case',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':real,'lib.ts':'import B from "./badge.eln.mjs";\nexport const x: number = B;\n'}};
    yield {name:'a JavaScript module names a plain module by another case',files:{'package.json':pkg,'Badge.eln':badge,'Foo.mjs':'export default 1;\n','lib.js':'import B from "./foo.mjs";\nexport const x = B;\n',
      'App.eln':appX.replace('./lib.ts','./lib.js')}};
    yield {name:'a module names a module in another directory by another case',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'kit/Foo.mts':real,'lib.ts':'import B from "./Kit/foo.mjs";\nexport const x: number = B;\n'}};
    yield {name:'a Surface header names a plain module by another case',files:{'package.json':pkg,'Data.mts':'export const k: number = 1;\n',
      'App.eln':'import {k} from "./data.mjs";\ncomponent App() {\n  ui {\n    span (String(k))\n  }\n}\n'}};
    // The order of VS Code's project files does not matter: where the module
    // comes before the file it names (lib.ts before zed.mts), VS Code's
    // TypeScript would hold the file by the module's path first, and the
    // plugin's resolution by the name the disk spells keeps it from that.
    yield {name:'a module names a plain module by another case, the module before the file',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'zed.mts':real,'lib.ts':'import B from "./Zed.mjs";\nexport const x: number = B;\n'}};
    // A TypeScript message that names a Surface module, as the plugin names
    // it: by the Surface file's path.
    const named='import * as B from "./Badge.eln";\nexport const x: number = 1;\nexport const y: number = B;\n';
    yield {name:'a message names a Surface module',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':named}};
    yield {name:'a message names a Surface module, beside a real Badge.eln.mts',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Badge.eln.mts':real,'lib.ts':named}};
    // In a workspace opened through a link, by the path under the root each
    // tool was given, as the plugin names it.
    yield {name:'a message names a Surface module, in a workspace opened through a link',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':named},openedLink:true};
    yield {name:'a message names a Surface module, by UNC',files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':named},unc:true};
    // What a type a Surface header imports from a package is, seen from a
    // module: the projection resolves the header as ESM, as the build loads
    // it, and so must the plugin's contract module, whose file TypeScript
    // gives no format of its own.
    const typedBadge='import type {T} from "pkg";\ncomponent Badge(label: T) {\n  ui {\n    span (String(label))\n  }\n}\n';
    const typedApp='import Badge from "./Badge.eln";\nimport {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    Badge label=(x)\n  }\n}\n';
    const typedLib='import Badge from "./Badge.eln";\nexport const props: Parameters<typeof Badge>[0] = {label: "x"};\nexport const x = 1;\n';
    const manifest=exports=>`{"name":"pkg","type":"module","exports":{".":${JSON.stringify(exports)}}}\n`;
    for(const [name,files] of [
      ['exports only for import',{'node_modules/pkg/package.json':manifest({import:{types:'./index.d.ts',default:'./index.js'}}),
        'node_modules/pkg/index.d.ts':'export type T = number;\n','node_modules/pkg/index.js':'export {};\n'}],
      ['types that differ for import and require',{'node_modules/pkg/package.json':manifest({import:{types:'./esm.d.ts',default:'./esm.js'},require:{types:'./cjs.d.ts',default:'./cjs.js'}}),
        'node_modules/pkg/esm.d.ts':'export type T = number;\n','node_modules/pkg/cjs.d.ts':'export type T = string;\n','node_modules/pkg/esm.js':'export {};\n','node_modules/pkg/cjs.js':'module.exports = {};\n'}],
      ['types that differ for node and browser',{'node_modules/pkg/package.json':manifest({node:{types:'./node.d.ts',default:'./node.js'},browser:{types:'./browser.d.ts',default:'./browser.js'}}),
        'node_modules/pkg/node.d.ts':'export type T = string;\n','node_modules/pkg/browser.d.ts':'export type T = number;\n','node_modules/pkg/node.js':'export {};\n','node_modules/pkg/browser.js':'export {};\n'}]])
      yield {name:`a Surface header imports a type from a package with ${name}`,files:{'package.json':pkg,'Badge.eln':typedBadge,'App.eln':typedApp,'lib.ts':typedLib,...files}};
    // A workspace opened by a path in another case than the disk's: only what
    // a path in the project writes is compared with the disk.
    const cased={'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'Foo.mts':real,'Ref.ts':'export {};\ndeclare global { var refValue: number; }\n'};
    yield {name:'a workspace opened by a path in another case',openedCase:true,files:{...cased,'lib.ts':'/// <reference path="./Ref.ts" />\nimport B from "./Foo.mjs";\nexport const x: number = B + refValue;\n'}};
    yield {name:'a workspace opened by a path in another case, a module named in another case',openedCase:true,files:{...cased,'lib.ts':'/// <reference path="./Ref.ts" />\nimport B from "./foo.mjs";\nexport const x: number = B + refValue;\n'}};
    // A Surface header and modules import one local module, in a workspace
    // given by a path that is not its real one: every tool holds the module
    // once, by one name, so a class with a private member and a global it
    // declares are one each. The modules come before the module they import
    // in the project's files (zkit.ts last), so the header's name for it,
    // reached through Badge.eln first, is the one a second name would clash
    // with in a module.
    const shared={'package.json':pkg,'zkit.ts':'export class Tone { private v = 1; }\nexport const A = new Tone();\ndeclare global { const kitFlag: number; }\n',
      'Badge.eln':'import {Tone} from "./zkit.ts";\ncomponent Badge(tone: Tone) {\n  ui {\n    span (String(tone))\n  }\n}\n',
      'lib.ts':'export {default as Badge} from "./Badge.eln";\nimport {A} from "./zkit.ts";\nexport const x = A;\n',
      'lib2.ts':'import Badge from "./Badge.eln";\nimport {A} from "./zkit.ts";\nexport const p: Parameters<typeof Badge>[0] = {tone: A};\n',
      'App.eln':'import Badge from "./Badge.eln";\nimport {x} from "./lib.ts";\nimport {p} from "./lib2.ts";\ncomponent App() {\n  ui {\n    Badge tone=(x)\n    span (String(p))\n  }\n}\n'};
    yield {name:'a Surface header and modules import one local module, in a workspace opened through a link',openedLink:true,files:shared};
    yield {name:'a Surface header and modules import one local module, in a workspace opened by a path in another case',openedCase:true,files:shared};
    // Two places name one Surface file, as on disk and in another case: the
    // plugin's answer for each place stays put while nothing changes.
    const twice=(a,b)=>({'package.json':pkg,'Badge.eln':badge,...a,'App.eln':`import {A} from "./a.ts";\n${b?'import {B} from "./b.ts";\n':''}component App() {\n  ui {\n    A label="x"\n  }\n}\n`,...b});
    yield {name:'two modules name one Surface file, one in another case',steady:true,
      files:twice({'a.ts':'export {default as A} from "./Badge.eln";\n'},{'b.ts':'export {default as B} from "./badge.eln";\n'})};
    yield {name:'a module names one Surface file twice, once in another case',steady:true,
      files:twice({'a.ts':'export {default as A} from "./Badge.eln";\nexport {default as B} from "./badge.eln";\n'})};
    // A message that names a module, in a workspace opened through a link:
    // by its path under the root each tool was given, as VS Code's
    // TypeScript names a project file.
    yield {name:'a message names a module, in a workspace opened through a link',openedLink:true,
      files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'kit.ts':'export const k = 1;\n','lib.ts':'import * as K from "./kit.ts";\nexport const x: number = 1;\nexport const y: number = K;\n'}};
    // A Surface header names a module no file holds, in a workspace opened
    // through a link: the message names the header as a module's own errors
    // name a module, by its real path, in every tool.
    yield {name:'a Surface header names a missing module, in a workspace opened through a link',openedLink:true,
      files:{'package.json':pkg,'App.eln':'import {k} from "./gone.mjs";\ncomponent App() {\n  ui {\n    span (String(k))\n  }\n}\n'}};
    // A global declared in a module no entry reaches: check:project holds
    // what the entries reach, so the name is not found (TS2304); VS Code's
    // TypeScript holds every module a tsconfig lists (the default include) as
    // a project file, so it is declared there. TypeScript's own answer for
    // each set of roots, with no case or reference involved
    // (docs/mvp/PROJECT-CHECK.md).
    const globalFiles={'package.json':pkg,'App.eln':'import {x} from "./lib.ts";\ncomponent App() {\n  ui {\n    span (String(x))\n  }\n}\n',
      'lib.ts':'export const x: number = globalFlag;\n','globals.ts':'export {};\ndeclare global { var globalFlag: number; }\n'};
    for (const name of ['node:buffer', 'buffer']) {
      yield {name: 'browser built-in refusal for ' + name, steady: true,
        files: {'package.json': pkg, 'App.eln': globalFiles['App.eln'],
          'lib.ts': 'import "' + name + '";\nexport const x = 1;\n'},
        requires: appOnly('lib.ts 1 ELN-PACKAGE-NODE')};
    }
    yield {name: 'browser built-in type-only import', steady: true,
      files: {'package.json': pkg, 'App.eln': globalFiles['App.eln'],
        'lib.ts': 'import type {T} from "node:buffer";\nexport const x: T = 1;\n',
        'globals.d.ts': 'declare module "node:buffer" { export type T = number; }\n',
        'elnor.json': '{"version":1,"types":["./globals.d.ts"]}'},
      requires: appOnly()};
    yield {name:'a global declared in a module no entry reaches',steady:true,
      differs:fixture=>({checkOnly:[written(fixture,'lib.ts',{line:1,code:'TS2304',message:"Cannot find name 'globalFlag'."})]}),
      files:globalFiles};
    yield {name:'a global declared outside both the entry graph and the editor roots',steady:true,
      modules:['lib.ts'],files:globalFiles,
      requires:appOnly('lib.ts 1 TS2304')};
    const importedGlobal={...globalFiles,'lib.ts':'import type {} from "./globals.ts";\n'+globalFiles['lib.ts']};
    yield {name:'a global declared outside the editor roots and reached by a type-only import',steady:true,
      modules:['lib.ts'],files:importedGlobal,requires:appOnly()};
    yield {name:'a global declared with an incompatible type and reached by a type-only import',steady:true,
      modules:['lib.ts'],files:{...importedGlobal,'globals.ts':'export {};\ndeclare global { var globalFlag: string; }\n'},
      requires:appOnly('lib.ts 2 TS2322')};
    yield {name:'a module imports a type from a package with types that differ for node and browser',steady:true,
      requires:checked=>checked.length?[['expected browser types',[],checked]]:[],
      files:{'package.json':pkg,'Badge.eln':badge,'App.eln':appX,'lib.ts':'import type {T} from "pkg";\nexport const x: number = 1;\nexport const y: T = 1;\n',
        'node_modules/pkg/package.json':manifest({node:{types:'./node.d.ts',default:'./node.js'},browser:{types:'./browser.d.ts',default:'./browser.js'}}),
        'node_modules/pkg/node.d.ts':'export type T = string;\n','node_modules/pkg/browser.d.ts':'export type T = number;\n','node_modules/pkg/node.js':'export {};\n','node_modules/pkg/browser.js':'export {};\n'}};
    // Two Surface files that reach each other, and a linked Surface file
    // whose header climbs out of the link (from its real path).
    const a='import B from "./B.eln";\ncomponent App(label: string) {\n  ui {\n    B label=(1)\n  }\n}\n';
    const b='import App from "./App.eln";\ncomponent B(label: string) {\n  ui {\n    span label\n  }\n}\n';
    yield {name:'two Surface files that reach each other',files:{'package.json':pkg,'App.eln':a,'B.eln':b}};
    const page='import {k} from "../lib/helper";\ncomponent Page() {\n  ui {\n    span (String(k))\n  }\n}\n';
    const appL='import Page from "./ui/linked/Page.eln";\ncomponent App() {\n  ui {\n    Page\n  }\n}\n';
    yield {name:'a linked Surface file whose header climbs',files:{'package.json':pkg,'lib/helper.ts':'export const k = 1;\n','shared/Page.eln':page,'App.eln':appL},links:[['ui/linked','shared']]};
    yield {name:'a linked Surface file whose header climbs, with ui/lib on the opened path',files:{'package.json':pkg,'ui/lib/helper.ts':'export const k = 2;\n','shared/Page.eln':page,'App.eln':appL},links:[['ui/linked','shared']]};
  }
  // A Surface document that does not parse: check:project stops at the parse
  // error, and the editor, which recovers the document while it is typed,
  // also checks what it recovered (here, a final brace is missing and Nope
  // names no component).
  const draft='component App() {\n  state n: number = 1;\n  ui {\n    Nope\n  }\n';
  yield {name:'a Surface document that does not parse, checked by the editor as recovered',files:{'package.json':'{"type":"module"}\n','App.eln':draft},
    differs:fixture=>({editorOnly:[
      written(fixture,'App.eln',{line:4,code:'ELN-COMPONENT-IMPORT',message:'Nope must be imported from a .eln file, or by name from a module that re-exports one',start:draft.indexOf('Nope'),length:4}),
      written(fixture,'App.eln',{line:4,code:'TS2304',message:"Cannot find name 'Nope'."})]})};
  yield {name:'a Surface file re-exported through a .mts module named by .mjs',steady:true,
    requires:checked=>checked.length?[['expected a clean check',[],checked]]:[],
    files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,
      'ui/more.mts':reexportButton,'ui/index.ts':'export * from "./more.mjs";\n','App.eln':app('./ui/index.ts')}};
  // A file whose name ends in .ELN is no Surface file, though a workspace
  // search that ignores case finds it.
  yield {name:'a file named .ELN in the workspace',files:{'package.json':'{"type":"module"}\n','ui/Button.eln':button,'ui/Card.ELN':component('Card'),
    'ui/index.ts':reexportButton,'App.eln':app('./ui/index.ts')}};
}

// ---------------------------------------------------------------------------
// Elnor libraries (docs/mvp/COMPONENT-LIBRARIES-DESIGN.md): a package whose
// exports carry the elnor condition, imported by a Surface header or a
// module. Every tool resolves it to the library's index and checks its files
// as the application's own, names them by package (my-kit/src/index.ts), and
// reports a refused library (ELN-LIBRARY-VERSION, ELN-LIBRARY-ENTRY) at the
// specifier, alone: the import resolves to no module, so what it binds is
// any. VS Code's TypeScript resolves the workspace's modules with the
// workspace's tsconfig, which knows nothing of the condition (with node10,
// nothing of exports at all): Elnor's plugin answers for a library itself.
function* libraries(){
  const pkg='{"type":"module"}\n';
  const manifest=(extra={})=>JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`},...extra})+'\n';
  const index='export {default as Button} from "./Button.eln";\nexport const formatDate = (date: Date): string => date.toISOString();\n';
  // A library at a place in the project, with its manifest's extra keys and
  // files of its own over the defaults.
  const kit=(at,{extra,files={}}={})=>Object.fromEntries(Object.entries({'package.json':manifest(extra),'src/index.ts':index,'src/Button.eln':component('Button'),...files})
    .map(([name,text])=>[`${at}/${name}`,text]));
  const installed={'node_modules/my-kit/':'my-kit/'};
  const node10=options=>({...options,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Node10});
  // A module that imports a value and re-exports a component from the
  // library, and uses the value as a number (it is a string).
  const fromModule='import {formatDate} from "my-kit";\nexport {Button} from "my-kit";\nexport const day: number = formatDate(new Date());\n';
  const appModule='import {Button} from "./kit.ts";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  // A Surface file whose header imports from the library and types a prop
  // with it, and a module that types an object by that prop.
  const card='import {formatDate} from "my-kit";\ncomponent Card(day: ReturnType<typeof formatDate>) {\n  ui {\n    span (String(day))\n    span (formatDate(new Date()))\n  }\n}\n';
  const use='import Card from "./Card.eln";\nexport const props: Parameters<typeof Card>[0] = {day: 1};\n';
  const appCard='import Card from "./Card.eln";\nimport {props} from "./use.ts";\ncomponent App() {\n  ui {\n    Card day=(String(props.day))\n  }\n}\n';
  yield {name:'a library imported from a Surface header',steady:true,named:installed,files:{'package.json':pkg,...kit('node_modules/my-kit'),
    'App.eln':'import {Button, formatDate} from "my-kit";\ncomponent App() {\n  ui {\n    Button label=(1)\n    span (formatDate(new Date()))\n  }\n}\n'}};
  yield {name:'a library imported from a module',steady:true,named:installed,files:{'package.json':pkg,...kit('node_modules/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  yield {name:'a library imported from a module, under a node10 tsconfig',steady:true,named:installed,pluginOptions:node10,
    files:{'package.json':pkg,...kit('node_modules/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  yield {name:'a library imported from a Surface header that a module types from',steady:true,named:installed,pluginOptions:node10,
    files:{'package.json':pkg,...kit('node_modules/my-kit'),'Card.eln':card,'use.ts':use,'App.eln':appCard}};
  // A module that uses a library's component as a value: the message names
  // the component by its package.
  yield {name:'a module uses a library component as a value',steady:true,named:installed,
    files:{'package.json':pkg,...kit('node_modules/my-kit'),'kit.ts':'import {Button} from "my-kit";\nexport {Button};\nexport const held = Button;\n','App.eln':appModule}};
  // Refused libraries, from a module and from a Surface header a module
  // types from, under Elnor's options and a node10 tsconfig.
  const refused={
    'an unsatisfied peer':{extra:{peerDependencies:{elnor:'^99.0.0'}}},
    'its index listed after types':{extra:{exports:{'.':{types:'./src/index.d.ts',elnor:'./src/index.ts'}}},
      files:{'src/index.d.ts':'export declare const Button: any;\nexport declare const formatDate: (date: Date) => string;\n'}},
    'a Surface file as its elnor target':{extra:{exports:{'.':{elnor:'./src/Button.eln'}}}},
  };
  for(const [what,library] of Object.entries(refused))for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]]){
    yield {name:`a library with ${what}, imported from a module${tsconfig}`,steady:true,named:installed,pluginOptions,
      files:{'package.json':pkg,...kit('node_modules/my-kit',library),'kit.ts':fromModule,'App.eln':appModule}};
    yield {name:`a library with ${what}, imported from a Surface header that a module types from${tsconfig}`,steady:true,named:installed,pluginOptions,
      files:{'package.json':pkg,...kit('node_modules/my-kit',library),'Card.eln':card,'use.ts':use,'App.eln':appCard}};
  }
  // A refused library a module imports only for types: TypeScript drops the
  // import from what the module runs, so the planner never meets it, nothing
  // is refused, and the import resolves by Elnor's profile, to the index. The
  // library's files are a package's all the same (no valid library import
  // reached them): no tool reads the Surface file the index re-exports.
  const typesOnly='import {formatDate} from "my-kit";\nexport type Format = typeof formatDate;\nexport const day: ReturnType<Format> = 1;\n';
  const appDay='import {day} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (String(day))\n  }\n}\n';
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
    yield {name:`a library with an unsatisfied peer, imported from a module only for types${tsconfig}`,steady:true,named:installed,pluginOptions,
      files:{'package.json':pkg,...kit('node_modules/my-kit',refused['an unsatisfied peer']),'kit.ts':typesOnly,'App.eln':appDay}};
  // The same, where the refused library's index re-exports another library,
  // base-kit, valid, with a component used as a value in its index: TypeScript
  // loads base-kit through the refused library's file, an ordinary package's
  // file the application does not compile, so base-kit is no library of the
  // application there, and its index is not checked as the application's.
  const baseKit={'node_modules/base-kit/package.json':JSON.stringify({name:'base-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n',
    'node_modules/base-kit/src/index.ts':'import Base from "./Base.eln";\nexport {Base};\nexport const used = Base;\n','node_modules/base-kit/src/Base.eln':component('Base')};
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
    yield {name:`a library with an unsatisfied peer, imported from a module only for types, re-exporting another library${tsconfig}`,steady:true,named:{...installed,'node_modules/base-kit/':'base-kit/'},pluginOptions,
      opened:['node_modules/base-kit/src/index.ts'],
      files:{'package.json':pkg,...kit('node_modules/my-kit',{...refused['an unsatisfied peer'],files:{'src/index.ts':index+'export * from "base-kit";\n'}}),...baseKit,'kit.ts':typesOnly,'App.eln':appDay}};
  // A refused library imported by a module and required by it
  // (import ... = require(), CommonJS mode under Elnor's profile, where
  // TypeScript resolves it apart): check:project refuses the import and keeps
  // the require(), and so does every tool.
  yield {name:'a library with an unsatisfied peer, imported and required by one module',steady:true,named:installed,
    files:{'package.json':pkg,...kit('node_modules/my-kit',refused['an unsatisfied peer']),
      'kit.ts':'import {formatDate} from "my-kit";\nimport kit = require("my-kit");\nexport const day: number = formatDate(new Date());\nexport const n: number = kit.formatDate(new Date());\n','App.eln':appDay}};
  // The same, where base-kit's Surface file has an error of its own: it is an
  // ordinary package's file, which the application does not compile, so no
  // tool reports it.
  const brokenBase={...baseKit,'node_modules/base-kit/src/Base.eln':'component Base(label: string) {\n  state n: number = "many";\n  ui {\n    span (label + String(n))\n  }\n}\n'};
  yield {name:'a library with an unsatisfied peer, imported from a module only for types, re-exporting another library whose Surface file has an error',steady:true,named:{...installed,'node_modules/base-kit/':'base-kit/'},
    files:{'package.json':pkg,...kit('node_modules/my-kit',{...refused['an unsatisfied peer'],files:{'src/index.ts':index+'export * from "base-kit";\n'}}),...brokenBase,'kit.ts':typesOnly,'App.eln':appDay}};
  // Elnor reads Surface files only from the application and from valid
  // library imports: a package's (an ordinary one's, or a refused library's)
  // are never read, and the .eln paths its files write stay unresolved
  // there, so what they name is any. Each of these cells writes down what
  // check:project reports, which every tool must show: the application's
  // own error in kit.ts and nothing else.
  // Nothing follows from an import that resolves to no module, refused by
  // Elnor or not found: the tag that names its binding has no error of its
  // own, and the parameter of its event handler, which the component's
  // events would type, is not reported as an implicit any. Only what is
  // said at the import is told, by every tool.
  const tagged=from=>`import {Button} from "${from}";\ncomponent App() {\n  ui {\n    Button label="Ready" {\n      on pressed(detail) => console.log(detail)\n    }\n  }\n}\n`;
  for(const [what,library] of Object.entries(refused))
    yield {name:`a library with ${what}, imported by a Surface header for a tag with an event handler`,steady:true,named:installed,
      requires:appOnly(`App.eln 1 ${what==='an unsatisfied peer'?'ELN-LIBRARY-VERSION':'ELN-LIBRARY-ENTRY'}`),files:{'package.json':pkg,...kit('node_modules/my-kit',library),'App.eln':tagged('my-kit')}};
  yield {name:'a library with an unsatisfied peer, imported by a module, for a tag with an event handler',steady:true,named:installed,requires:appOnly('kit.ts 1 ELN-LIBRARY-VERSION'),
    files:{'package.json':pkg,...kit('node_modules/my-kit',refused['an unsatisfied peer']),'kit.ts':'export {Button} from "my-kit";\n','App.eln':tagged('./kit.ts')}};
  yield {name:'a package not installed, imported by a Surface header for a tag with an event handler',steady:true,requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE','App.eln 1 TS2307'),
    files:{'package.json':pkg,'App.eln':tagged('nokit')}};
  yield {name:'a local module that is missing, imported by a Surface header for a tag with an event handler',steady:true,requires:appOnly('App.eln 1 ELN-MODULE-RESOLVE','App.eln 1 TS2307'),
    files:{'package.json':pkg,'App.eln':tagged('./missing.ts')}};
  // A package named in another case than npm accepts (My-Kit for my-kit)
  // names its package only where the file system ignores case: refused on
  // every platform where the build would bundle the import, as a package's
  // name, and nothing follows at the tag.
  yield {name:'a library named in another case than its package, imported by a Surface header',steady:true,named:installed,requires:appOnly('App.eln 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...kit('node_modules/my-kit'),'App.eln':tagged('My-Kit')}};
  yield {name:'a library named in another case than its package, imported by a module',steady:true,named:installed,requires:appOnly('kit.ts 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...kit('node_modules/my-kit'),'kit.ts':'export {Button} from "My-Kit";\n','App.eln':tagged('./kit.ts')}};
  const dayError='kit.ts 3 TS2322';
  // base-kit's Surface file does not parse: nothing reads it, so nothing
  // stops the check.
  const unparsedBase={...baseKit,'node_modules/base-kit/src/Base.eln':'component Base(label: string) {\n  ui {\n    span (label\n'};
  yield {name:'a library with an unsatisfied peer, imported from a module only for types, re-exporting another library whose Surface file does not parse',steady:true,named:{...installed,'node_modules/base-kit/':'base-kit/'},
    opened:['node_modules/base-kit/src/index.ts'],requires:appOnly(dayError),
    files:{'package.json':pkg,...kit('node_modules/my-kit',{...refused['an unsatisfied peer'],files:{'src/index.ts':index+'export * from "base-kit";\n'}}),...unparsedBase,'kit.ts':typesOnly,'App.eln':appDay}};
  // The refused library's index names a Surface file that does not exist:
  // the path is not followed, and TypeScript's "Cannot find module" in the
  // package's file is not reported, as a package's files are no one's to fix.
  const withoutButton=Object.fromEntries(Object.entries(kit('node_modules/my-kit',refused['an unsatisfied peer'])).filter(([name])=>!name.endsWith('Button.eln')));
  yield {name:'a library with an unsatisfied peer, imported from a module only for types, whose index names a missing Surface file',steady:true,named:installed,
    opened:['node_modules/my-kit/src/index.ts'],requires:appOnly(dayError),
    files:{'package.json':pkg,...withoutButton,'kit.ts':typesOnly,'App.eln':appDay}};
  // The refused library's own Surface file has a validation error (a tag
  // that names no component) and a type error: it is never read, so neither
  // is reported.
  const brokenButton='component Button(label: string) {\n  state n: number = "many";\n  ui {\n    Missing\n    span (label + String(n))\n  }\n}\n';
  yield {name:'a library with an unsatisfied peer, imported from a module only for types, whose own Surface file has errors',steady:true,named:installed,
    opened:['node_modules/my-kit/src/index.ts'],requires:appOnly(dayError),
    files:{'package.json':pkg,...kit('node_modules/my-kit',{...refused['an unsatisfied peer'],files:{'src/Button.eln':brokenButton}}),'kit.ts':typesOnly,'App.eln':appDay}};
  // An ordinary package (no elnor condition) whose module, the one a bare
  // import resolves to, leads to a Surface file of its own, directly or
  // through the relative imports it writes inside the package, is
  // ELN-PACKAGE-SURFACE at that import, in every tool: a package whose
  // components are imported is a library and says so. The import resolves to
  // no module, as a refused library import does, so what it binds is any.
  // So it is installed or linked, for an example app nested in the package
  // it imports by name, for a package's files under a package.json of their
  // own, and for a package that names itself through its exports.
  const plainManifest=JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}})+'\n';
  const badgeIndex='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n';
  const plainKit=at=>({[`${at}/package.json`]:plainManifest,[`${at}/src/index.ts`]:badgeIndex,[`${at}/src/Badge.eln`]:component('Badge')});
  const plainUse='import {Badge, size} from "plain-kit";\nexport const n: number = Badge;\nexport const s: string = size;\n';
  const appPlain='import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n';
  const appN='import {n} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (String(n))\n  }\n}\n';
  const surfaced=at=>appOnly(`${at}kit.ts 1 ELN-PACKAGE-SURFACE`);
  yield {name:'an installed ordinary package whose index re-exports a Surface file',steady:true,requires:surfaced(''),
    files:{'package.json':pkg,...plainKit('node_modules/plain-kit'),'kit.ts':plainUse,'App.eln':appPlain}};
  yield {name:'a linked ordinary package whose index re-exports a Surface file',steady:true,requires:surfaced(''),
    links:[['node_modules/plain-kit','packages/plain-kit']],
    files:{'package.json':pkg,...plainKit('packages/plain-kit'),'kit.ts':plainUse,'App.eln':appPlain}};
  yield {name:'an ordinary package whose Surface file only a relative import inside it reaches',steady:true,requires:surfaced(''),
    files:{'package.json':pkg,'node_modules/plain-kit/package.json':plainManifest,'node_modules/plain-kit/src/index.ts':'export {helper} from "./util.ts";\n',
      'node_modules/plain-kit/src/util.ts':'export {default as Badge} from "./Badge.eln";\nexport const helper = 1;\n','node_modules/plain-kit/src/Badge.eln':component('Badge'),
      'kit.ts':'import {helper} from "plain-kit";\nexport const s: string = helper;\n','App.eln':appPlain}};
  const selfKit=plainManifest;
  const badgeUse='import {Badge} from "plain-kit";\nexport const n: number = Badge;\n';
  yield {name:'an example app inside a package whose index re-exports a Surface file',steady:true,entry:'playground/App.eln',requires:surfaced('playground/'),
    links:[['playground/node_modules/plain-kit','.']],
    files:{'package.json':selfKit,'src/index.ts':badgeIndex,'src/Badge.eln':component('Badge'),'playground/package.json':'{"name":"playground","type":"module"}\n',
      'playground/kit.ts':badgeUse,'playground/App.eln':appN}};
  yield {name:'a linked ordinary package whose files have a package.json of their own, behind which is a Surface file',steady:true,requires:surfaced(''),
    links:[['node_modules/plain-kit','packages/plain-kit']],
    files:{'package.json':pkg,'packages/plain-kit/package.json':plainManifest,'packages/plain-kit/src/package.json':'{"type":"module"}\n',
      'packages/plain-kit/src/index.ts':badgeIndex,'packages/plain-kit/src/Badge.eln':component('Badge'),'kit.ts':badgeUse,'App.eln':appN}};
  yield {name:'a package that names itself through its exports, behind which is a Surface file',steady:true,requires:surfaced(''),
    files:{'package.json':selfKit,'src/index.ts':badgeIndex,'src/Badge.eln':component('Badge'),'kit.ts':badgeUse,'App.eln':appN}};
  // A package with no Surface file is as before: an example app nested in
  // the package it imports by name, and a package that imports itself
  // through its own link, keep their own errors (a component used as a
  // value), and a linked TypeScript-only package is checked as the
  // workspace's own code.
  const ownUse=bare=>`${bare?'import {size} from "plain-kit";\n':'const size = 1;\n'}import Card from "./Card.eln";\nexport const s: number = size;\nexport const n: number = Card;\n`;
  const appCardUse='import {n} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (String(n))\n  }\n}\n';
  const valueUse=at=>appOnly(`${at}kit.ts 4 ELN-COMPONENT-USE`,`${at}kit.ts 4 TS2322`);
  yield {name:'a Surface component assigned to a number in another Surface file',steady:true,
    requires:appOnly('App.eln 3 ELN-IMPORT-USAGE','App.eln 3 TS2322'),
    files:{'package.json':pkg,'Card.eln':component('Card'),
      'App.eln':'import Card from "./Card.eln";\ncomponent App() {\n  state n: number = Card;\n  ui {\n    span n\n  }\n}\n'}};
  for(const bare of [true,false]){
    const named=bare?'importing it by name':'not importing it by name';
    yield {name:`an example app inside a package with no Surface file, ${named}`,steady:true,entry:'playground/App.eln',
      links:[['playground/node_modules/plain-kit','.']],requires:valueUse('playground/'),
      files:{'package.json':selfKit,'src/index.ts':'export const size = 1;\n','playground/package.json':'{"name":"playground","type":"module"}\n',
        'playground/Card.eln':component('Card'),'playground/kit.ts':ownUse(bare),'playground/App.eln':appCardUse}};
    yield {name:`a package with no Surface file that is the application, ${named} through its own link`,steady:true,
      links:[['node_modules/plain-kit','.']],requires:valueUse(''),
      files:{'package.json':selfKit,'src/index.ts':'export const size = 1;\n','Card.eln':component('Card'),'kit.ts':ownUse(bare),'App.eln':appCardUse}};
  }
  yield {name:'a linked ordinary package with no Surface file, checked as the workspace\'s own code',steady:true,
    links:[['node_modules/plain-kit','packages/plain-kit']],requires:appOnly('kit.ts 2 TS2322','packages/plain-kit/src/index.ts 2 TS2322'),
    files:{'package.json':pkg,'packages/plain-kit/package.json':plainManifest,'packages/plain-kit/src/index.ts':'export const size = 1;\nexport const wrong: number = "x";\n',
      'kit.ts':'import {size} from "plain-kit";\nexport const s: string = size;\n','App.eln':appPlain}};
  // A package's file is one whose real path is under node_modules, in
  // every tool: a module the application reaches by a relative path through
  // a link that leads into a package is that package's file. Nothing in it
  // is reported, by check:project as by the editor, and the path to it is
  // refused (see the cells for a relative path into node_modules below);
  // what the application's own module does with it is still checked.
  yield {name:'a module reached through a link that leads into an installed package',steady:true,links:[['vendor','node_modules/plain-kit/src']],requires:appOnly('App.eln 1 ELN-MODULE-PATH','kit.ts 2 TS2322'),
    files:{'package.json':pkg,'node_modules/plain-kit/package.json':plainManifest,'node_modules/plain-kit/src/index.ts':'export const size = 1;\nexport const wrong: number = "x";\n',
      'kit.ts':'import {size} from "./vendor/index.ts";\nexport const s: string = size;\n','App.eln':appPlain}};
  // So a relative path that names such a file is refused, by a module or a
  // Surface header, directly or through a link: the build would compile
  // as the application's own a module that no tool reviews. A package's
  // modules are imported by the package's name.
  const wrongDep={'node_modules/dep/package.json':'{"name":"dep","version":"1.0.0","type":"module"}\n','node_modules/dep/x.ts':'export const s: string = 1;\n'};
  yield {name:'a module imports a package\'s module by a relative path into node_modules',steady:true,requires:appOnly('App.eln 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...wrongDep,'kit.ts':'export {s} from "./node_modules/dep/x.ts";\n','App.eln':appPlain}};
  yield {name:'a module imports a package\'s module by a relative path through a link into node_modules',steady:true,links:[['vendor','node_modules/dep']],requires:appOnly('App.eln 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...wrongDep,'kit.ts':'export {s} from "./vendor/x.ts";\n','App.eln':appPlain}};
  yield {name:'a Surface header imports a package\'s module by a relative path into node_modules',steady:true,requires:appOnly('App.eln 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...wrongDep,'App.eln':appPlain.replace('./kit.ts','./node_modules/dep/x.ts')}};
  // What is a package's file is asked from the file's own project, whose
  // root is never inside a package: an application kept under some
  // node_modules path is application source in every tool, whatever folder
  // the editor opened, the application's own or one above the
  // node_modules segment. Its modules and those of the package that holds
  // it are checked, an asset is typed by Elnor's module, and what the
  // application installs is still a package's: a relative path into it is
  // refused. Its Surface file is open in the editor, whose index lists
  // nothing under node_modules.
  for(const [place,host] of [['node_modules/host','host'],['node_modules/@scope/host','@scope/host']]){
    const nestedApp='import {n} from "./kit.ts";\nimport {s} from "./node_modules/dep/x.ts";\nimport {shared} from "../shared.ts";\ncomponent App() {\n  state k: string = 2;\n  ui {\n    span (String(n) + s + shared + k)\n  }\n}\n';
    yield {name:`an application under ${place}, the editor opened above it`,steady:true,entry:`${place}/app/App.eln`,buffers:{[`${place}/app/App.eln`]:nestedApp},
      modules:[`${place}/app/kit.ts`,`${place}/shared.ts`],
      requires:appOnly(`${place}/app/App.eln 2 ELN-MODULE-PATH`,`${place}/app/App.eln 5 TS2322`,`${place}/app/kit.ts 2 TS2322`,`${place}/shared.ts 1 TS2322`),
      files:{'package.json':pkg,[`${place}/package.json`]:`{"name":"${host}","version":"1.0.0","type":"module"}\n`,[`${place}/shared.ts`]:'export const shared: string = 1;\n',
        [`${place}/app/package.json`]:pkg,[`${place}/app/logo.svg`]:'<svg/>\n',[`${place}/app/kit.ts`]:'import logo from "./logo.svg";\nexport const n: number = logo;\n',
        ...Object.fromEntries(Object.entries(wrongDep).map(([name,text])=>[`${place}/app/${name}`,text])),[`${place}/app/App.eln`]:nestedApp}};
  }
  // ELN-PACKAGE-SURFACE refuses every import of the name, an import only
  // types read included, in a module and in a Surface header: the package
  // cannot be typed as Elnor would compile it. It resolves to no module, so
  // nothing of the package is loaded, linked or installed.
  const typesOnlyUse='import type {Badge} from "plain-kit";\nexport type B = typeof Badge;\nexport const s = "";\n';
  const typesOnlyHeader='import type {Badge} from "plain-kit";\ncomponent App() {\n  ui {\n    span ("x")\n  }\n}\n';
  for(const [how,at,links] of [['linked','packages/plain-kit',[['node_modules/plain-kit','packages/plain-kit']]],['installed','node_modules/plain-kit',[]]]){
    yield {name:`a${how==='installed'?'n':''} ${how} ordinary package with a Surface file, imported by a module only for types`,steady:true,links,requires:surfaced(''),
      files:{'package.json':pkg,...plainKit(at),'kit.ts':typesOnlyUse,'App.eln':appPlain}};
    yield {name:`a${how==='installed'?'n':''} ${how} ordinary package with a Surface file, imported by a Surface header only for types`,steady:true,links,requires:appOnly('App.eln 1 ELN-PACKAGE-SURFACE'),
      files:{'package.json':pkg,...plainKit(at),'App.eln':typesOnlyHeader}};
    yield {name:`a${how==='installed'?'n':''} ${how} ordinary package with a Surface file, imported by a Surface header for a tag with an event handler`,steady:true,links,requires:appOnly('App.eln 1 ELN-PACKAGE-SURFACE'),
      files:{'package.json':pkg,...plainKit(at),'App.eln':'import {Badge} from "plain-kit";\ncomponent App() {\n  ui {\n    Badge label="Ready" {\n      on pressed(detail) => console.log(detail)\n    }\n  }\n}\n'}};
  }
  // A library that imports itself by its name, through its own elnor
  // condition, is a library import wherever the importer lies: its index and
  // Surface files are the application's source, and nothing is reported.
  yield {name:'a library that imports itself by its name',steady:true,requires:appOnly(),
    files:{'package.json':manifest(),'src/index.ts':index,'src/Button.eln':component('Button'),'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  // A package names itself from its importer's package scope, as Node does,
  // whatever package.json is nearer the file it resolves to.
  yield {name:'a package that names itself through its exports, its files under a package.json of their own',steady:true,requires:surfaced(''),
    files:{'package.json':selfKit,'src/package.json':'{"type":"module"}\n','src/index.ts':badgeIndex,'src/Badge.eln':component('Badge'),'kit.ts':badgeUse,'App.eln':appN}};
  // A Surface header that names a Surface file under node_modules by a
  // relative path: one ELN-IMPORT that says why, and nothing that follows.
  yield {name:'a Surface header names a Surface file under node_modules by a relative path',steady:true,requires:appOnly('App.eln 1 ELN-IMPORT'),
    files:{'package.json':pkg,...plainKit('node_modules/plain-kit'),'App.eln':'import Badge from "./node_modules/plain-kit/src/Badge.eln";\ncomponent App() {\n  ui {\n    Badge label="x"\n  }\n}\n'}};
  // A refusal affects only its import: the import resolves to no module and
  // the error stands at its specifier. It never changes what a file is. A
  // linked package's index the application also reaches by a relative path
  // is the workspace's own code, whose own TypeScript errors are reported,
  // whether a Surface header imports the package for types or as a value.
  const ownIndex='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\nexport const wrong: number = "x";\n';
  const ownKit={'packages/plain-kit/package.json':plainManifest,'packages/plain-kit/src/index.ts':ownIndex,'packages/plain-kit/src/Badge.eln':component('Badge')};
  const relativeKit='import {size} from "./packages/plain-kit/src/index.ts";\nexport const s: string = String(size);\n';
  for(const [how,header,body] of [['only for types','import type {size} from "plain-kit";','span (s)'],['as a value','import {size} from "plain-kit";','span (s + String(size))']])
    yield {name:`a Surface header imports a linked package that leads to a Surface file ${how}, the application reaching its index by a relative path`,steady:true,
      links:[['node_modules/plain-kit','packages/plain-kit']],requires:appOnly('App.eln 1 ELN-PACKAGE-SURFACE','packages/plain-kit/src/index.ts 3 TS2322'),
      files:{'package.json':pkg,...ownKit,'kit.ts':relativeKit,'App.eln':`${header}\nimport {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    ${body}\n  }\n}\n`}};
  // A library that imports itself by its name, with a peer range that leaves
  // this Elnor out: ELN-LIBRARY-VERSION at the import, and the application's
  // own errors all kept, in every tool.
  const ownButton='component Button(label: string) {\n  state n: number = "many";\n  ui {\n    span (label + String(n))\n  }\n}\n';
  const ownApp='import {Button} from "./kit.ts";\ncomponent App() {\n  state k: number = "x";\n  ui {\n    Button label="Ready"\n    span (String(k))\n  }\n}\n';
  yield {name:'a library that imports itself by its name, with an unsatisfied peer, keeps the application\'s own errors',steady:true,
    requires:appOnly('kit.ts 1 ELN-LIBRARY-VERSION','kit.ts 2 TS2322','App.eln 3 TS2322','src/Button.eln 2 TS2322'),
    files:{'package.json':manifest({peerDependencies:{elnor:'^99.0.0'}}),'src/index.ts':index,'src/Button.eln':ownButton,'kit.ts':'export {Button} from "my-kit";\nexport const bad: number = "x";\n','App.eln':ownApp}};
  // A library that holds the project root is the application: its files keep
  // the application's names in every tool, whatever its own imports of
  // itself, which are still classified.
  yield {name:'a library that imports itself by its name names its files as the application\'s',steady:true,
    requires:appOnly('kit.ts 2 TS2322'),
    files:{'package.json':manifest(),'src/index.ts':index,'src/Button.eln':component('Button'),'kit.ts':'export {Button} from "my-kit";\nexport const bad: number = "x";\n','App.eln':appModule}};
  // A package scope names itself only through its exports, as Node and
  // TypeScript find it: an application whose package.json has an installed
  // library's name and no exports imports the installed library, whose
  // files stay the library's.
  yield {name:'an application named like an installed library, with no exports, imports the library',steady:true,named:installed,
    requires:appOnly(dayError),files:{'package.json':'{"name":"my-kit","type":"module"}\n',...kit('node_modules/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  // With exports that do not list the subpath imported, Node refuses the
  // import of the application's own name (ERR_PACKAGE_PATH_NOT_EXPORTED)
  // and never reaches node_modules: every tool refuses it at its specifier
  // with the planner's error for a package it cannot resolve, and it
  // resolves to no module.
  yield {name:'an application named like an installed library, whose exports lack the subpath, refuses the import',steady:true,named:installed,
    requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE','kit.ts 2 ELN-PACKAGE-RESOLVE'),
    files:{'package.json':'{"name":"my-kit","type":"module","exports":{"./other":"./other.ts"}}\n','other.ts':'export const o = 1;\n',...kit('node_modules/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  // So is exports that list the subpath but give it no target for the
  // run's conditions (a null target, or conditions none of which match),
  // and exports Node refuses as invalid: Node refuses the import there too.
  for(const [how,exports] of [['a null target',{'.':null,'./other':'./other.ts'}],['conditions that match none of the run\'s',{'.':{nomatch:'./other.ts'},'./other':'./other.ts'}],
    ['exports that mix subpaths and conditions',{'./other':'./other.ts',import:'./other.ts'}]])
    yield {name:`an application named like an installed library, whose exports give the subpath ${how}, refuses the import`,steady:true,named:installed,
      requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE','kit.ts 2 ELN-PACKAGE-RESOLVE'),
      files:{'package.json':JSON.stringify({name:'my-kit',type:'module',exports})+'\n','other.ts':'export const o = 1;\n',...kit('node_modules/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  // A Surface header that imports that name only for types is refused at
  // its specifier too, and keeps the application's own errors.
  yield {name:'a Surface header imports for types the name of an application whose exports lack the subpath',steady:true,named:installed,
    requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE','App.eln 3 TS2322'),
    files:{'package.json':'{"name":"my-kit","type":"module","exports":{"./other":"./other.ts"}}\n','other.ts':'export const o = 1;\n',...kit('node_modules/my-kit'),
      'App.eln':'import type {formatDate} from "my-kit";\ncomponent App() {\n  state k: number = "x";\n  ui {\n    span (String(k))\n  }\n}\n'}};
  // A refused library's files under node_modules are a package's, even when
  // an import only types read loads its index: no tool reports TypeScript's
  // own errors in them, the index open in the editor or not.
  const brokenIndex=index+'export const broken: number = "a";\n';
  for(const opened of [[],['node_modules/my-kit/src/index.ts']])
    yield {name:`a library with an unsatisfied peer, imported from a module only for types, with a TypeScript error in its index${opened.length?', open in the editor':''}`,steady:true,named:installed,opened,
      requires:appOnly(dayError),files:{'package.json':pkg,...kit('node_modules/my-kit',{...refused['an unsatisfied peer'],files:{'src/index.ts':brokenIndex}}),'kit.ts':typesOnly,'App.eln':appDay}};
  // A relative .eln path into node_modules names no Surface file any tool
  // reads: it stays unresolved, as a missing module does.
  yield {name:'a module names a Surface file under node_modules by a relative path',steady:true,
    requires:appOnly('kit.ts 1 TS2307'),
    files:{'package.json':pkg,...plainKit('node_modules/plain-kit'),'kit.ts':'import Badge from "./node_modules/plain-kit/src/Badge.eln";\nexport const n: number = Badge;\nexport const s = "";\n','App.eln':appPlain}};
  // The same module under a node10 tsconfig, which gives the import and the
  // require() no resolution mode: VS Code's TypeScript, with or without
  // Elnor, holds one resolution of the name for both (shown below with
  // TypeScript alone), and the refused import's stands for it, so the library
  // error is told and the require()'s binding is any there, while
  // check:project, under its own profile (NodeNext), resolves the require()
  // apart and types it (docs/mvp/PROJECT-CHECK.md).
  const required='import {formatDate} from "my-kit";\nimport kit = require("my-kit");\nexport const day: number = formatDate(new Date());\nexport const n: number = kit.formatDate(new Date());\n';
  yield {name:'a library with an unsatisfied peer, imported and required by one module, under a node10 tsconfig',steady:true,named:installed,pluginOptions:node10,
    files:{'package.json':pkg,...kit('node_modules/my-kit',refused['an unsatisfied peer']),'kit.ts':required,'App.eln':appDay},
    differs:fixture=>{
      // TypeScript alone, under the workspace's node10 options: both forms
      // get one mode (none), and a program keeps one resolution for each
      // name and mode, so one answers for both.
      const options=node10(createTypeScriptOptions()),program=ts.createProgram([fixture.file('kit.ts')],options);
      const source=program.getSourceFile(fixture.file('kit.ts')),[imported,requiredName]=source.imports;
      const modes=[imported,requiredName].map(literal=>ts.getModeForUsageLocation(source,literal,options));
      assert.equal(modes[0],modes[1],'node10 gives an import and a require() one resolution mode');
      // And the workspace's module setting (esnext) refuses an import
      // assignment, TypeScript's own error there, which check:project's
      // NodeNext profile does not give.
      return {checkOnly:[written(fixture,'kit.ts',{line:4,code:'TS2322',message:"Type 'string' is not assignable to type 'number'."})],
        editorOnly:[written(fixture,'kit.ts',{line:2,code:'TS1202',message:"Import assignment cannot be used when targeting ECMAScript modules. Consider using 'import * as ns from \"mod\"', 'import {a} from \"mod\"', 'import d from \"mod\"', or another module format instead."})]};
    }};
  // A refused library imported as a value by a module that a Surface file
  // reaches only through types: the module is checked, so the import is
  // refused there, as in any module, whatever reaches it.
  const typeReached='import {formatDate} from "my-kit";\nexport const today = formatDate(new Date());\nexport type Day = typeof today;\nexport const n: number = formatDate(new Date());\n';
  const appTypes='import type {Day} from "./kit.ts";\ncomponent App() {\n  state d: Day = 1;\n  ui {\n    span (String(d))\n  }\n}\n';
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
    yield {name:`a library with an unsatisfied peer, imported by a module a Surface file reaches only through types${tsconfig}`,steady:true,named:installed,pluginOptions,
      files:{'package.json':pkg,...kit('node_modules/my-kit',refused['an unsatisfied peer']),'kit.ts':typeReached,'App.eln':appTypes}};
  // A refused library imported twice by one file, once only for types and
  // once as a value, in either order: TypeScript resolves the name once, so
  // both imports resolve to no module, and the error is reported where
  // check:project's planner meets it.
  const withFormat={...refused['an unsatisfied peer'],files:{'src/index.ts':index+'export type Format = (date: Date) => string;\n'}};
  const typeImport='import type {Format} from "my-kit";\n',valueImport='import {formatDate} from "my-kit";\n';
  for(const [order,imports] of [['the type-only import first',typeImport+valueImport],['the value import first',valueImport+typeImport]]){
    yield {name:`a library with an unsatisfied peer, imported by a module for types and as a value, ${order}`,steady:true,named:installed,
      files:{'package.json':pkg,...kit('node_modules/my-kit',withFormat),'kit.ts':imports+'export const day: number = formatDate(new Date());\nexport const f: Format = 1;\n','App.eln':appDay}};
    yield {name:`a library with an unsatisfied peer, imported by a Surface header for types and as a value, ${order}`,steady:true,named:installed,
      files:{'package.json':pkg,...kit('node_modules/my-kit',withFormat),'App.eln':imports+'component App() {\n  state f: Format = 1;\n  ui {\n    span (formatDate(new Date()))\n  }\n}\n'}};
  }
  // A JavaScript module inside a library: refused where the library's index
  // names it, by the library's name, in the index open in the editor.
  const withJs={files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {helper} from "./util.js";\n','src/util.js':'export const helper = "h";\n'}};
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
    yield {name:`a library with a JavaScript module${tsconfig}`,steady:true,named:installed,pluginOptions,opened:['node_modules/my-kit/src/index.ts'],
      files:{'package.json':pkg,...kit('node_modules/my-kit',withJs),'kit.ts':'import {helper} from "my-kit";\nexport {Button} from "my-kit";\nexport const h: number = helper;\n','App.eln':appModule}};
  // A library's source stays inside its package directory. A relative path
  // by which a library's module or Surface file names a file outside it (a
  // module of another package, a Surface file or a module of the
  // application) is refused where it is written, by the library's name, in
  // every tool: nothing is read, typed or compiled through it. So is an
  // index that a link inside the package leads out of it, at the import.
  const otherPackage={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module"}\n','node_modules/other/inner.ts':'export const inner: number = "wrong";\n'};
  const leavingModule={files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {inner} from "../../other/inner.ts";\n'}};
  const leavingSurface={files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport {default as Own} from "../../../Own.eln";\n'}};
  const appButton='import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n';
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]]){
    yield {name:`a library whose index names a module of another package by a relative path${tsconfig}`,steady:true,named:installed,pluginOptions,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:{'package.json':pkg,...kit('node_modules/my-kit',leavingModule),...otherPackage,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
    yield {name:`a library whose index re-exports a Surface file of the application${tsconfig}`,steady:true,named:installed,pluginOptions,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:{'package.json':pkg,...kit('node_modules/my-kit',leavingSurface),'Own.eln':component('Own'),'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  }
  // The library's Surface file is open in the editor, which shows a
  // Surface file's own errors only then.
  const leavingHeader={
    'a module of the application':['import {secret} from "../../../secret.ts";\n'+component('Button').replace('span label','span label\n    span secret'),{'secret.ts':'export const secret = "s";\n'}],
    'a Surface file of the application':['import Own from "../../../Own.eln";\n'+component('Button').replace('span label','Own label=(label)'),{'Own.eln':component('Own')}],
  };
  for(const [what,[button,own]] of Object.entries(leavingHeader))
    yield {name:`a library whose Surface file imports ${what}`,steady:true,named:installed,requires:appOnly('my-kit/src/Button.eln 1 ELN-LIBRARY-ENTRY'),buffers:{'node_modules/my-kit/src/Button.eln':button},
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/Button.eln':button}}),...own,'App.eln':appButton}};
  // An import only types read is held inside the package too: nothing is
  // compiled through it, but the library's types would come from a file of
  // another package, or of the application, that is no part of it. Refused
  // where it is written, in a module and in a Surface header, and what it
  // names is any, in every tool: a tag that gives the prop it types
  // another value reports nothing that follows.
  const otherTypes={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module"}\n','node_modules/other/inner.ts':'export type Inner = string;\n'};
  for(const [what,line] of [['imports a type','import type {Inner} from "../../other/inner.ts";\nexport const held: Inner = 1;\n'],['re-exports a type','export type {Inner} from "../../other/inner.ts";\n']])
    for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
      yield {name:`a library whose index ${what} of another package by a relative path${tsconfig}`,steady:true,named:installed,pluginOptions,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),
        files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\n'+line}}),...otherTypes,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  // However the path is written: an import type expression, a typeof of
  // one, or an import in a declaration file of the library. The escape is
  // decided from what a library's file resolves, not from what the build
  // plans, and told once where the path is.
  for(const [what,line] of [['names a type of another package by an import type expression','export const held: import("../../other/inner.ts").Inner = 1;\n'],
    ['takes the type of another package\'s module','export const held: typeof import("../../other/inner.ts") = 1;\n']])
    for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
      yield {name:`a library whose index ${what}${tsconfig}`,steady:true,named:installed,pluginOptions,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),
        files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\n'+line}}),...otherTypes,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
    yield {name:`a library whose declaration file imports a type of another package by a relative path${tsconfig}`,steady:true,named:installed,pluginOptions,
      opened:['node_modules/my-kit/src/index.ts','node_modules/my-kit/src/decl.d.ts'],requires:appOnly('my-kit/src/decl.d.ts 1 ELN-LIBRARY-ENTRY'),
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport type {Inner} from "./decl.js";\nexport const held: import("./decl.js").Inner = 1;\n',
        'src/decl.d.ts':'import type {Inner} from "../../other/inner.ts";\nexport type {Inner};\n'}}),...otherTypes,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  {
    const button='import type {Tone} from "../../../tone.ts";\ncomponent Button(label: string, tone?: Tone) {\n  ui {\n    span label\n  }\n}\n';
    yield {name:'a library whose Surface file imports a type of the application, used by a tag',steady:true,named:installed,requires:appOnly('my-kit/src/Button.eln 1 ELN-LIBRARY-ENTRY'),
      buffers:{'node_modules/my-kit/src/Button.eln':button},
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/Button.eln':button}}),'tone.ts':'export type Tone = "plain" | "loud";\n',
        'App.eln':'import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="Ready" tone=(5)\n  }\n}\n'}};
  }
  // One test decides every escape: the module a reference of a library's
  // file actually resolves, by its real path, wherever the reference is
  // written and whatever its form.
  // An import type expression outside the header of a library's Surface
  // file, in the component's parameters or in its body.
  for(const [where,button,line] of [['a parameter','component Button(label: string, tone?: import("../../other/inner.ts").Inner) {\n  ui {\n    span label\n  }\n}\n',1],
    ['its body','component Button(label: string, tone?: number) {\n  state held: import("../../other/inner.ts").Inner = 5;\n  ui {\n    span (label + String(held) + String(tone))\n  }\n}\n',2]])
    yield {name:`a library whose Surface file names a type of another package by an import type expression in ${where}`,steady:true,named:installed,
      requires:appOnly(`my-kit/src/Button.eln ${line} ELN-LIBRARY-ENTRY`),buffers:{'node_modules/my-kit/src/Button.eln':button},
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/Button.eln':button}}),...otherTypes,
        'App.eln':'import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="Ready" tone=(5)\n  }\n}\n'}};
  // A link inside the library that leads out of the package: the path
  // reads as the library's own, and what it resolves is another package's
  // file, or the application's, whether it is written with the name of the
  // file (.ts) or with TypeScript's name for its output (.js), for a type
  // and for a value.
  const beyond={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module"}\n','node_modules/other/inner.ts':'export type Inner = string;\nexport const inner: number = 1;\n',
    'shared/inner.ts':'export type Inner = string;\nexport const inner: number = 1;\n'};
  const throughLink={
    'imports a type':'import type {Inner} from "./out/inner.EXT";\nexport const held: Inner = 1;\n',
    'names a type by an import type expression':'export const held: import("./out/inner.EXT").Inner = 1;\n',
    'takes the type of a module':'export const held: typeof import("./out/inner.EXT") = 1;\n',
    're-exports a value':'export {inner} from "./out/inner.EXT";\n',
  };
  for(const [target,led] of [['node_modules/other','another package'],['shared','the application']])
    for(const [what,line] of Object.entries(throughLink))
      for(const extension of ['js','ts'])
        for(const [tsconfig,pluginOptions] of extension==='js'&&target==='node_modules/other'?[['',undefined],[', under a node10 tsconfig',node10]]:[['',undefined]])
          yield {name:`a library whose index ${what} through a link inside it that leads to ${led}, written .${extension}${tsconfig}`,steady:true,named:installed,pluginOptions,
            links:[['node_modules/my-kit/src/out',target]],opened:['node_modules/my-kit/src/index.ts'],requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),
            files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\n'+line.replace('EXT',extension)}}),...beyond,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  {
    const button='import type {Inner} from "./out/inner.js";\ncomponent Button(label: string, tone?: Inner) {\n  ui {\n    span label\n  }\n}\n';
    yield {name:'a library whose Surface file imports a type through a link inside it that leads to another package',steady:true,named:installed,
      links:[['node_modules/my-kit/src/out','node_modules/other']],requires:appOnly('my-kit/src/Button.eln 1 ELN-LIBRARY-ENTRY'),buffers:{'node_modules/my-kit/src/Button.eln':button},
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/Button.eln':button}}),...beyond,'App.eln':'import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="Ready" tone=(5)\n  }\n}\n'}};
  }
  // A triple-slash reference to a file outside the package, by the path as
  // written or through such a link, is refused where it is written as any
  // other reference. TypeScript loads a referenced file with no question
  // to any tool, so what it declares stays declared, in every tool alike:
  // the refusal is told, and no build goes on.
  const globals={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module"}\n','node_modules/other/glob.d.ts':'type Glob = string;\n'};
  for(const [how,written,links] of [['by its path','../../other/glob.d.ts',[]],['through a link inside it','./out/glob.d.ts',[['node_modules/my-kit/src/out','node_modules/other']]]])
    for(const [tsconfig,pluginOptions] of [['',undefined],[', under a node10 tsconfig',node10]])
      yield {name:`a library whose index names a declaration file of another package in a reference path, ${how}${tsconfig}`,steady:true,named:installed,pluginOptions,links,
        opened:['node_modules/my-kit/src/index.ts'],requires:appOnly('my-kit/src/index.ts 1 ELN-LIBRARY-ENTRY','my-kit/src/index.ts 3 TS2322'),
        files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':`/// <reference path="${written}" />\nexport {default as Button} from "./Button.eln";\nexport const held: Glob = 1;\n`}}),...globals,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  // What stays inside is not refused, however it is reached: the library's
  // own files (by an import type expression, with TypeScript's name for
  // the output, through a link inside the package that stays inside it,
  // in a reference path), another package by its name, and types through
  // @types. Each cell's own TypeScript error shows the type was read.
  {
    const own={'src/own.ts':'export type Own = string;\nexport const own: Own = "o";\n','lib/deep.ts':'export type Deep = string;\n','src/globals.d.ts':'type Local = string;\n'};
    const named={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module","exports":{".":"./inner.ts"}}\n','node_modules/other/inner.ts':'export type Inner = string;\nexport const inner: number = 1;\n',
      'node_modules/@types/zed/package.json':'{"name":"@types/zed","version":"1.0.0","types":"index.d.ts"}\n','node_modules/@types/zed/index.d.ts':'export type Z = string;\n'};
    const index='/// <reference path="./globals.d.ts" />\nexport {default as Button} from "./Button.eln";\nexport {own} from "./own.js";\n'
      +'export const a: import("./own.ts").Own = 1;\nexport const b: import("./own.js").Own = 2;\nexport const c: import("./alias/deep.js").Deep = 3;\n'
      +'export const d: import("other").Inner = 4;\nexport const e: typeof import("other") = 5;\nexport const f: import("zed").Z = 6;\nexport const g: Local = 7;\n';
    const kept=[4,5,6,7,8,9,10].map(line=>`my-kit/src/index.ts ${line} TS2322`);
    yield {name:'a library whose index reaches its own files, another package by name and types through @types',steady:true,named:installed,
      links:[['node_modules/my-kit/src/alias','node_modules/my-kit/lib']],opened:['node_modules/my-kit/src/index.ts'],requires:appOnly(...kept),
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':index,...own}}),...named,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
    // A linked workspace library is its own directory: its own files are
    // inside, and a path out of that directory leaves it.
    yield {name:'a linked workspace library whose index reaches its own files and a file of the workspace by a relative path',steady:true,named:{'packages/my-kit/':'my-kit/'},
      links:[['node_modules/my-kit','packages/my-kit']],opened:['packages/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 TS2322','my-kit/src/index.ts 3 TS2322','my-kit/src/index.ts 4 ELN-LIBRARY-ENTRY'),
      files:{'package.json':pkg,...kit('packages/my-kit',{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport const a: import("./own.ts").Own = 1;\nexport const b: import("./own.js").Own = 2;\nexport const c: import("../../../shared/inner.ts").Inner = 3;\n','src/own.ts':own['src/own.ts']}}),
        'shared/inner.ts':'export type Inner = string;\n','kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule}};
  }
  // A library that only Surface headers import, the usual way to consume a
  // component library: no module of the application names it, so the
  // editor's TypeScript learns of it from the Surface files alone. Its
  // modules are the application's source there as in check:project, with
  // every rule of a library's module: a reference that leaves the package,
  // a JavaScript module, and its own TypeScript errors. Linked in the
  // workspace, where its modules are the workspace's; and installed, its
  // modules open in the editor.
  {
    const headerOnly={'src/index.ts':'export {default as Button} from "./Button.eln";\nexport const c: import("../../../shared/inner.ts").Inner = 3;\nexport {held} from "./held.js";\nexport const wrong: number = "x";\n','src/held.js':'export const held = 1;\n'};
    const sharedTypes={'shared/inner.ts':'export type Inner = string;\n'};
    const told=['my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY','my-kit/src/index.ts 3 ELN-LIBRARY-ENTRY','my-kit/src/index.ts 4 TS2322'];
    yield {name:'a linked workspace library that only a Surface header imports, its index with an escape, a JavaScript module and an error of its own',steady:true,
      named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit']],requires:appOnly(...told),
      files:{'package.json':pkg,...kit('packages/my-kit',{files:headerOnly}),...sharedTypes,'App.eln':appButton}};
    yield {name:'an installed library that only a Surface header imports, its index with an escape, a JavaScript module and an error of its own',steady:true,
      named:installed,modules:['node_modules/my-kit/src/index.ts'],requires:appOnly(...told),
      files:{'package.json':pkg,...kit('node_modules/my-kit',{files:headerOnly}),...sharedTypes,'App.eln':appButton}};
    // A library that only a module of such a library imports: reached
    // through it and through nothing else, and no module of the first is
    // open. Its own modules are a library's all the same.
    const base='export const base: number = 1;\nexport const c: import("../../../shared/inner.ts").Inner = 3;\n';
    const through='export {default as Button} from "./Button.eln";\nexport {base} from "base-kit";\n';
    for(const [how,at,links] of [['linked workspace','packages',[['node_modules/my-kit','packages/my-kit'],['node_modules/base-kit','packages/base-kit']]],['installed','node_modules',[]]])
      yield {name:`a${how==='installed'?'n':''} ${how} library that only a module of a library a Surface header imports reaches, its index alone open`,steady:true,
        named:{[at+'/my-kit/']:'my-kit/',[at+'/base-kit/']:'base-kit/'},links,modules:[at+'/base-kit/src/index.ts'],requires:appOnly('base-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),
        files:{'package.json':pkg,...kit(at+'/my-kit',{files:{'src/index.ts':through}}),...kit(at+'/base-kit',{extra:{name:'base-kit'},files:{'src/index.ts':base}}),...sharedTypes,'App.eln':appButton}};
    // A module that only a library's Surface file reaches, with an import
    // only types read that leaves the package.
    const reaching='import {size} from "./util.ts";\ncomponent Button(label: string) {\n  ui {\n    span (label + String(size))\n  }\n}\n';
    const util='import type {Inner} from "../../../shared/inner.ts";\nexport const size: Inner = 1;\n';
    for(const [how,at,links,modules] of [['linked workspace','packages/my-kit',[['node_modules/my-kit','packages/my-kit']],undefined],['installed','node_modules/my-kit',[],['node_modules/my-kit/src/util.ts']]])
      yield {name:`a module of a${how==='installed'?'n':''} ${how} library that only its Surface file reaches, with a type import that leaves the package`,steady:true,
        named:{[at+'/']:'my-kit/'},links,modules,requires:appOnly('my-kit/src/util.ts 1 ELN-LIBRARY-ENTRY'),buffers:{[at+'/src/Button.eln']:reaching},
        files:{'package.json':pkg,...kit(at,{files:{'src/Button.eln':reaching,'src/util.ts':util}}),...sharedTypes,'App.eln':appButton}};
  }
  // A package manager's store: the library is a directory of the store,
  // node_modules/my-kit a link to it, and what the library depends on is
  // installed beside it in the store, not beside the link. Its module
  // resolves its own dependencies from its real path, in every tool,
  // whichever of the two paths the editor opened it by.
  {
    const store='node_modules/.pnpm/my-kit@1.0.0/node_modules';
    const stored={[`${store}/other/package.json`]:'{"name":"other","version":"1.0.0","type":"module","exports":{".":"./inner.ts"}}\n',[`${store}/other/inner.ts`]:'export type Inner = string;\n'};
    const index='export {default as Button} from "./Button.eln";\nimport type {Inner} from "other";\nexport const a: Inner = 1;\nexport const b: import("other").Inner = 2;\n';
    for(const [how,opened] of [['the link','node_modules/my-kit/src/index.ts'],['the store',`${store}/my-kit/src/index.ts`]])
      yield {name:`a library in a package manager's store that only a Surface header imports, its index opened by the path of ${how}`,steady:true,
        named:{[`${store}/my-kit/`]:'my-kit/'},links:[['node_modules/my-kit',`${store}/my-kit`]],modules:[opened],requires:appOnly('my-kit/src/index.ts 3 TS2322','my-kit/src/index.ts 4 TS2322'),
        files:{'package.json':pkg,...kit(`${store}/my-kit`,{files:{'src/index.ts':index}}),...stored,'App.eln':appButton}};
  }
  // The one test holds every reference whose resolved module is the
  // library's to name, a relative path or not: a name the package's own
  // "imports" map out of it through a link, an absolute path, and the
  // library's own name for a subpath whose target a link leads out of the
  // package. For a type and for a value, once where it is written.
  {
    const mapped={imports:{'#in':'./src/out/inner.ts','#own':'./src/own.ts'}};
    const through=[['node_modules/my-kit/src/out','node_modules/other']];
    const other={'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module"}\n','node_modules/other/inner.ts':'export type Inner = string;\nexport const inner: number = 1;\n'};
    const withIndex=(line,extra)=>({'package.json':pkg,...kit('node_modules/my-kit',{extra,files:{'src/index.ts':'export {default as Button} from "./Button.eln";\n'+line,'src/own.ts':'export type Own = string;\nexport const own: Own = "o";\n'}}),...other,'kit.ts':'export {Button} from "my-kit";\n','App.eln':appModule});
    for(const [what,line] of [['names a type by','export const held: import("#in").Inner = 1;\n'],['re-exports a value by','export {inner} from "#in";\n']])
      yield {name:`a library whose index ${what} a name its "imports" map out of the package through a link`,steady:true,named:installed,links:through,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:withIndex(line,mapped)};
    yield {name:'a library whose index names a type by a name its "imports" map to its own file',steady:true,named:installed,links:through,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 TS2322'),files:withIndex('export const held: import("#own").Own = 1;\n',mapped)};
    for(const [what,line] of [['names a type by','export const held: import("ABSOLUTE").Inner = 1;\n'],['re-exports a value by','export {inner} from "ABSOLUTE";\n']])
      yield {name:`a library whose index ${what} an absolute path to a file of another package`,steady:true,named:installed,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:root=>withIndex(line.replace('ABSOLUTE',slash(path.join(root,'node_modules/other/inner.ts'))))};
    // A name the "imports" map to another package's name is that package's
    // to answer, as the package's name itself is: typed by its module, and
    // as a value no path the build packages, as any name of "imports".
    const named={imports:{'#dep':'other'}};
    const exported={...other,'node_modules/other/package.json':'{"name":"other","version":"1.0.0","type":"module","exports":{".":"./inner.ts"}}\n'};
    yield {name:'a library whose index names a type by a name its "imports" map to another package\'s name',steady:true,named:installed,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 TS2322'),files:{...withIndex('export const held: import("#dep").Inner = 1;\n',named),...exported}};
    yield {name:'a library whose index re-exports a value by a name its "imports" map to another package\'s name',steady:true,named:installed,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('App.eln 1 ELN-MODULE-PATH'),files:{...withIndex('export {inner} from "#dep";\n',named),...exported}};
    const subpath={exports:{'.':{elnor:'./src/index.ts'},'./sub':{elnor:'./src/out/inner.ts'},'./own':{elnor:'./src/own.ts'}}};
    for(const [what,line] of [['names a type by','export const held: import("my-kit/sub").Inner = 1;\n'],['re-exports a value by','export {inner} from "my-kit/sub";\n']])
      yield {name:`a library whose index ${what} its own name for a subpath a link leads out of the package`,steady:true,named:installed,links:through,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:withIndex(line,subpath)};
    yield {name:'a library whose index names a type by its own name for a subpath of its own',steady:true,named:installed,links:through,opened:['node_modules/my-kit/src/index.ts'],
      requires:appOnly('my-kit/src/index.ts 2 TS2322'),files:withIndex('export const held: import("my-kit/own").Own = 1;\n',subpath)};
    // What TypeScript says of a path a refusal leaves unresolved only
    // follows from the refusal, whatever it says: a path without its
    // extension, or to a directory, has an error of its own there.
    for(const [what,written] of [['a path without its extension','../../other/inner'],['a directory','../../other']])
      yield {name:`a library whose index names a type of another package by ${what}`,steady:true,named:installed,opened:['node_modules/my-kit/src/index.ts'],
        requires:appOnly('my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'),files:withIndex(`export const held: import("${written}").Inner = 1;\n`)};
  }
  {
    const {'node_modules/my-kit/src/index.ts':leftIndex,'node_modules/my-kit/src/Button.eln':leftButton,...manifestOnly}=kit('node_modules/my-kit');
    yield {name:'a library whose index a link inside the package leads out of it',steady:true,links:[['node_modules/my-kit/src','outside']],requires:appOnly('App.eln 1 ELN-LIBRARY-ENTRY'),
      files:{'package.json':pkg,...manifestOnly,'outside/index.ts':leftIndex,'outside/Button.eln':leftButton,'App.eln':appButton}};
  }
  // Two installed copies of one library version, one nested in another
  // library: TypeScript would take them for one file (one package name and
  // version) and check only the first; each is a library of its own, so the
  // nested copy's error is reported, by the name check:project gives it.
  const nested='node_modules/other/node_modules/my-kit',hashed=`my-kit@1.0.0+${createHash('sha256').update(nested).digest('hex').slice(0,8)}/`;
  const other={'package.json':JSON.stringify({name:'other',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n',
    'src/index.ts':'export {Button as OtherButton} from "my-kit";\n'};
  yield {name:'two copies of one library version, the nested one with a TypeScript error in its index',steady:true,
    named:{[`${nested}/`]:hashed,'node_modules/other/':'other/',...installed},opened:[`${nested}/src/index.ts`],
    files:{'package.json':pkg,...kit('node_modules/my-kit'),...Object.fromEntries(Object.entries(other).map(([name,text])=>[`node_modules/other/${name}`,text])),
      ...kit(nested,{files:{'src/index.ts':'export {default as Button} from "./Button.eln";\nexport const broken: number = "a";\n'}}),
      'kit.ts':'export {Button} from "my-kit";\nexport {OtherButton} from "other";\n',
      'App.eln':'import {Button, OtherButton} from "./kit.ts";\ncomponent App() {\n  ui {\n    Button label="one"\n    OtherButton label="two"\n  }\n}\n'}};
  // The same copies, with a component used as a value in each copy's index
  // and in a module: each message names the component's copy as
  // check:project does, from the root of the project that reached it.
  const used='import Button from "./Button.eln";\nexport {Button};\nexport const used = Button;\n';
  yield {name:'two copies of one library version, a component used as a value in each library\'s index',steady:true,
    named:{[`${nested}/`]:hashed,'node_modules/other/':'other/',...installed},opened:[`${nested}/src/index.ts`,'node_modules/my-kit/src/index.ts'],
    files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':used}}),...Object.fromEntries(Object.entries(other).map(([name,text])=>[`node_modules/other/${name}`,text])),
      ...kit(nested,{files:{'src/index.ts':used}}),
      'kit.ts':'import {Button as Top} from "my-kit";\nexport {Button} from "my-kit";\nexport {OtherButton} from "other";\nexport const held = Top;\n',
      'App.eln':'import {Button, OtherButton} from "./kit.ts";\ncomponent App() {\n  ui {\n    Button label="one"\n    OtherButton label="two"\n  }\n}\n'}};
  // A TypeScript error and a component used as a value in the library's
  // index: check:project reports both, by the library's name, and so does
  // VS Code's TypeScript in the index open in the editor.
  const broken='import Button from "./Button.eln";\nexport {Button};\nexport const used = Button;\nexport const formatDate = (date: Date): string => date.toISOString();\nexport const broken: number = "a";\n';
  yield {name:'a library with a TypeScript error in its index',steady:true,named:installed,opened:['node_modules/my-kit/src/index.ts'],
    files:{'package.json':pkg,...kit('node_modules/my-kit',{files:{'src/index.ts':broken}}),'kit.ts':fromModule,'App.eln':appModule}};
  // A linked library (a workspace package, npm link): its files keep their
  // real paths, inside the workspace here, and are named by package.
  yield {name:'a linked library with a TypeScript error in its index',steady:true,named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit']],
    files:{'package.json':pkg,...kit('packages/my-kit',{files:{'src/index.ts':broken}}),'kit.ts':fromModule,'App.eln':appModule}};
  yield {name:'a linked library imported from a module, under a node10 tsconfig',steady:true,named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit']],pluginOptions:node10,
    files:{'package.json':pkg,...kit('packages/my-kit'),'kit.ts':fromModule,'App.eln':appModule}};
  // An ordinary package that TypeScript types but the build cannot resolve
  // at runtime in development or in production (esbuild's conditions:
  // browser, import, default and the mode) is ELN-PACKAGE-RESOLVE at a value
  // import, with the build's message, in every tool: an exports condition
  // for a mode listed before default whose target is missing, or a package
  // with only types. The import resolves to no module, so what it binds is
  // any. An import only types read needs no runtime target, and targets for
  // each mode that exist are normal npm practice.
  const modal=(manifest,files={})=>({'node_modules/modal/package.json':JSON.stringify({name:'modal',version:'1.0.0',type:'module',...manifest})+'\n',
    'node_modules/modal/index.d.ts':'export declare const value: number;\n',...Object.fromEntries(Object.entries(files).map(([name,text])=>[`node_modules/modal/${name}`,text]))});
  const modalUse='import {value} from "modal";\nexport const n: number = value;\nexport const s: string = value;\n';
  const modalHeader='import {value} from "modal";\ncomponent App() {\n  ui {\n    span (String(value))\n  }\n}\n';
  for(const mode of ['production','development']){
    const missing=modal({exports:{'.':{types:'./index.d.ts',[mode]:'./missing.js',default:'./index.js'}}},{'index.js':'export const value = 1;\n'});
    yield {name:`an ordinary package whose ${mode} target, listed before default, is missing, imported as a value by a module`,steady:true,
      requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE'),files:{'package.json':pkg,...missing,'kit.ts':modalUse,'App.eln':appN}};
    yield {name:`an ordinary package whose ${mode} target, listed before default, is missing, imported as a value by a Surface header`,steady:true,
      requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE'),files:{'package.json':pkg,...missing,'App.eln':modalHeader}};
  }
  for(const [how,manifest] of [['a types field',{types:'./index.d.ts'}],['exports with types alone',{exports:{'.':{types:'./index.d.ts'}}}]]){
    yield {name:`an ordinary package with only types, by ${how}, imported as a value by a module`,steady:true,
      requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE'),files:{'package.json':pkg,...modal(manifest),'kit.ts':modalUse,'App.eln':appN}};
    yield {name:`an ordinary package with only types, by ${how}, imported as a value by a Surface header`,steady:true,
      requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE'),files:{'package.json':pkg,...modal(manifest),'App.eln':modalHeader}};
    yield {name:`an ordinary package with only types, by ${how}, imported only for types`,steady:true,requires:appOnly(),
      files:{'package.json':pkg,...modal(manifest),'kit.ts':'import type {value} from "modal";\nexport const n: typeof value = 1;\nexport const s = "";\n','App.eln':appPlain}};
  }
  // Elnor's resolver decides where such an import runs, the build obeying
  // it: types from @types alone, a browser field that maps the entry to a
  // missing file, a main naming a directory whose package.json names a
  // missing file, and a package directory without a package.json are each
  // refused, in every tool, as the build refuses them.
  const declared='export declare const value: number;\n';
  for(const [how,files] of [
    ['types from @types alone',{'node_modules/@types/ghost/package.json':JSON.stringify({name:'@types/ghost',version:'1.0.0',types:'index.d.ts'})+'\n','node_modules/@types/ghost/index.d.ts':declared}],
    ['a browser field that maps the entry to a missing file',{'node_modules/ghost/package.json':JSON.stringify({name:'ghost',version:'1.0.0',main:'./index.js',types:'./index.d.ts',browser:{'./index.js':'./missing.js'}})+'\n',
      'node_modules/ghost/index.js':'export const value = 1;\n','node_modules/ghost/index.d.ts':declared}],
    ['a main naming a directory whose package.json names a missing file',{'node_modules/ghost/package.json':JSON.stringify({name:'ghost',version:'1.0.0',main:'./lib',types:'./index.d.ts'})+'\n',
      'node_modules/ghost/index.d.ts':declared,'node_modules/ghost/lib/package.json':JSON.stringify({main:'./nope.js'})+'\n'}],
    ['no package.json',{'node_modules/ghost/index.d.ts':declared}]])
    yield {name:`an ordinary package with ${how}, imported as a value by a module`,steady:true,requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE'),
      files:{'package.json':pkg,...files,'kit.ts':modalUse.replaceAll('"modal"','"ghost"'),'App.eln':appN}};
  // Elnor's resolver is asked for every subpath, whatever its extension: a
  // missing stylesheet or asset of an installed package, and a dotted
  // subpath typed but missing at runtime, are refused in every tool, as the
  // build refuses them. A name nothing provides is refused where TypeScript
  // reports nothing (an import with no bindings, a stylesheet, an asset);
  // a value import of it keeps TypeScript's TS2307 and the planner's error.
  const installedModal=modal({main:'./index.js'},{'index.js':'export const value = 1;\n','a.css':'p { color: red; }\n','logo.svg':'<svg/>\n','dist/socket.io.d.ts':declared});
  const sideHeader=specifier=>`import "${specifier}";\ncomponent App() {\n  ui {\n    span ("a")\n  }\n}\n`;
  for(const [what,kit,wanted] of [
    ['a missing stylesheet of an installed package','import "modal/missing.css";\nexport const s = "a";\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['a missing asset of an installed package','import url from "modal/missing.svg";\nexport const s = url;\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['a dotted subpath typed but missing at runtime','import {value} from "modal/dist/socket.io";\nexport const s = String(value);\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['a present stylesheet of an installed package','import "modal/a.css";\nexport const s = "a";\n',[]],
    // Typed by Elnor's asset declarations in every tool, the plugin's
    // included: the default export is the asset's URL.
    ['a present asset of an installed package','import url from "modal/logo.svg";\nexport const s = url;\nexport const n: number = url;\n',['kit.ts 3 TS2322']],
    ['an import with no bindings of a package not installed','import "missingpkg";\nexport const s = "a";\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['a stylesheet of a package not installed','import "missingpkg/a.css";\nexport const s = "a";\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['an asset of a package not installed','import url from "missingpkg/a.svg";\nexport const s = url;\n',['kit.ts 1 ELN-PACKAGE-RESOLVE']],
    ['a value import of a package not installed','import {value} from "missingpkg";\nexport const s = String(value);\n',['App.eln 1 ELN-PACKAGE-RESOLVE','kit.ts 1 TS2307']],
  ])yield {name:`${what}, imported by a module`,steady:true,requires:appOnly(...wanted),files:{'package.json':pkg,...installedModal,'kit.ts':kit,'App.eln':appPlain}};
  // A stylesheet import has no bindings: one that binds a name is
  // ELN-ASSET-IMPORT and nothing else, in every tool. TypeScript's own error
  // there would name the module Elnor types a stylesheet with, a file of
  // Elnor's that differs between the tools.
  for(const [what,clause] of [['a default','styles'],['a named','{styles}'],['a namespace','* as styles']])
    yield {name:`a stylesheet imported with ${what} binding by a module`,steady:true,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT'),
      files:{'package.json':pkg,'style.css':'p {}\n','kit.ts':`import ${clause} from "./style.css";\nexport const s = String(styles);\n`,'App.eln':appPlain}};
  yield {name:'a stylesheet imported with a default binding by a Surface header',steady:true,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT'),
    files:{'package.json':pkg,'style.css':'p {}\n','App.eln':'import styles from "./style.css";\ncomponent App() {\n  ui {\n    span (String(styles))\n  }\n}\n'}};
  // Every form of such a declaration TypeScript's resolution reaches gives
  // way alike, under whatever resolution the workspace's tsconfig sets:
  // style.d.css.ts, style.css.d.ts (which a bundler resolution finds by
  // adding an extension, with no flag), and a module named style.css.ts.
  const resolutions={bundler:options=>({...options,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,allowArbitraryExtensions:true}),
    node16:options=>({...options,module:ts.ModuleKind.Node16,moduleResolution:ts.ModuleResolutionKind.Node16,allowArbitraryExtensions:true}),
    nodenext:options=>({...options,allowArbitraryExtensions:true})};
  const classesDeclaration='declare const classes: {x: string};\nexport default classes;\n',iconDeclaration='declare const Icon: (props: {title?: string}) => string;\nexport default Icon;\n';
  for(const [resolution,pluginOptions] of Object.entries(resolutions)){
    for(const [name,text] of [['style.d.css.ts',classesDeclaration],['style.css.d.ts',classesDeclaration],['style.css.ts','const classes = {x: "x"};\nexport default classes;\n']])
      yield {name:`a stylesheet beside its own ${name}, imported with a binding by a module, under a ${resolution} tsconfig`,steady:true,pluginOptions,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT'),
        files:{'package.json':pkg,'style.css':'.x {}\n',[name]:text,'kit.ts':'import classes from "./style.css";\nexport const s: string = classes.nope;\n','App.eln':appPlain}};
    for(const name of ['logo.d.svg.ts','logo.svg.d.ts'])
      yield {name:`an asset beside its own ${name}, imported by a module, under a ${resolution} tsconfig`,steady:true,pluginOptions,requires:appOnly('kit.ts 3 TS2322'),
        files:{'package.json':pkg,'logo.svg':'<svg/>\n',[name]:iconDeclaration,'kit.ts':'import logo from "./logo.svg";\nexport const s: string = logo;\nexport const n: number = logo;\n','App.eln':appPlain}};
  }
  // Whatever else TypeScript says that would name the module Elnor types a
  // stylesheet or an asset with (an import type, a dynamic import, a use of
  // a namespace) is ELN-ASSET-IMPORT at that place in every tool, with one
  // text: the module is Elnor's file, at another path in each tool.
  for(const [what,kit,wanted] of [
    ['an import type of a stylesheet','export const s = "a";\nexport type T = typeof import("./style.css").default;\n',['kit.ts 2 ELN-ASSET-IMPORT']],
    ['a dynamic import of a stylesheet','export const s = "a";\nexport const p = import("./style.css").then(m => m.default);\n',['App.eln 1 ELN-MODULE-DYNAMIC','kit.ts 2 ELN-ASSET-IMPORT']],
    ['a dynamic import of a stylesheet, assigned','export const s = "a";\nexport async function f() { const n: number = await import("./style.css"); return n; }\n',['App.eln 1 ELN-MODULE-DYNAMIC','kit.ts 2 ELN-ASSET-IMPORT']],
    ['two stylesheets, one used through a dynamic import','import "./other.css";\nexport const s = "a";\nexport const p = import("./style.css");\nexport const q = p.then(m => m.default);\n',['App.eln 1 ELN-MODULE-DYNAMIC','kit.ts 4 ELN-ASSET-IMPORT']],
    ['an import type of an asset','export const s = "a";\nexport type T = typeof import("./logo.svg").nope;\n',['kit.ts 2 ELN-ASSET-IMPORT']],
    ['a namespace of an asset, used','import * as logo from "./logo.svg";\nexport const s = String(logo.nope);\n',['App.eln 1 ELN-ASSET-IMPORT','kit.ts 2 ELN-ASSET-IMPORT']],
  ])yield {name:`${what}, by a module`,steady:true,requires:appOnly(...wanted),
    files:{'package.json':pkg,'style.css':'p {}\n','other.css':'p {}\n','logo.svg':'<svg/>\n','kit.ts':kit,'App.eln':appPlain}};
  // A TypeScript error inside an event handler of a component tag is on
  // the line the handler is written on, in check:project as in the editor,
  // not on the tag's line above it.
  yield {name:'a TypeScript error in an event handler of a component tag',steady:true,requires:appOnly('App.eln 9 TS2345'),
    files:{'package.json':pkg,'Button.eln':'component Button(label: string) {\n  event pressed(detail: {id: number})\n  ui {\n    span label\n  }\n}\n',
      'App.eln':'import Button from "./Button.eln";\ncomponent App() {\n  state seen: number = 0;\n  action take(id: string) {\n    seen = id.length;\n  }\n  ui {\n    Button label=("x") {\n      on pressed(e) => take(e.id)\n    }\n  }\n}\n'}};
  // Elnor's resolution is its own profile, in the editor as in
  // check:project and the build, never the workspace's tsconfig: a
  // specifier that only the tsconfig's paths or baseUrl resolve is a module
  // Elnor cannot find, told as check:project tells it.
  // (A tsconfig's paths are read from its directory, the project's.)
  for(const [what,specifier,options] of [['a paths alias','@app/helper.ts',root=>({paths:{'@app/*':['./lib/*']},pathsBasePath:slash(root)})],['its baseUrl','lib/helper.ts',root=>({baseUrl:slash(root)})]])
    yield {name:`a module imports a local module through the tsconfig, by ${what}`,steady:true,pluginOptions:(defaults,root)=>({...defaults,...options(root)}),
      requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE','kit.ts 1 TS2307'),
      files:{'package.json':pkg,'lib/helper.ts':'export const helper = "h";\n','kit.ts':`import {helper} from "${specifier}";\nexport const s: string = helper;\n`,'App.eln':appPlain}};
  // So is an alias whose name npm does not accept, the usual form of one
  // (@/types.ts), or a baseUrl path in another case (Lib/types.ts), where
  // only types read the import, by its syntax or by its use: the build
  // bundles nothing, so Elnor refuses nothing, and TypeScript under Elnor's
  // profile finds no module, in the editor as in check:project.
  for(const [what,module,options] of [
    ['a type-only import of a paths alias npm rejects','import type {T} from "@/types.ts";\nexport const s: T = 1;\n',root=>({paths:{'@/*':['./lib/*']},pathsBasePath:slash(root)})],
    ['a value import of a paths alias npm rejects, used only as a type','import {T} from "@/types.ts";\nexport const s: T = 1;\n',root=>({paths:{'@/*':['./lib/*']},pathsBasePath:slash(root)})],
    ['a type-only import through its baseUrl of a name npm rejects','import type {T} from "Lib/types.ts";\nexport const s: T = 1;\n',root=>({baseUrl:slash(root)})]])
    yield {name:`a module imports a local module through the tsconfig, by ${what}`,steady:true,pluginOptions:(defaults,root)=>({...defaults,...options(root)}),requires:appOnly('kit.ts 1 TS2307'),
      files:{'package.json':pkg,'lib/types.ts':'export type T = string;\n','Lib/types.ts':'export type T = string;\n','kit.ts':module,'App.eln':appPlain}};
  // Only the handlers of a component tag are spared an implicit any that
  // follows from the tag's import. A call the user writes in the same
  // shape, of something typed any, keeps its own error.
  yield {name:'an implicit any in a call of an any value shaped as a component tag',steady:true,requires:appOnly('App.eln 4 TS7006'),
    files:{'package.json':pkg,'App.eln':'component App() {\n  state anyFn: any = null;\n  ui {\n    span (String(anyFn({}, {k: (x) => x})))\n  }\n}\n'}};
  // An extension counts in any case: Logo.SVG is an asset and Style.CSS a
  // stylesheet in every tool, typed as logo.svg and style.css are.
  yield {name:'an asset and a stylesheet with upper-case extensions, by a module',steady:true,requires:appOnly('kit.ts 4 TS2322'),
    files:{'package.json':pkg,'Style.CSS':'p {}\n','Logo.SVG':'<svg/>\n','kit.ts':'import "./Style.CSS";\nimport logo from "./Logo.SVG";\nexport const s: string = logo;\nexport const n: number = logo;\n','App.eln':appPlain}};
  yield {name:'an asset and a stylesheet with upper-case extensions, by a Surface file',steady:true,requires:appOnly('App.eln 4 TS2322'),
    files:{'package.json':pkg,'Style.CSS':'p {}\n','Logo.SVG':'<svg/>\n','App.eln':'import "./Style.CSS";\nimport logo from "./Logo.SVG";\ncomponent App() {\n  state n: number = logo;\n  ui {\n    span (logo)\n  }\n}\n'}};
  yield {name:'a stylesheet with an upper-case extension imported with a binding, by a module',steady:true,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT'),
    files:{'package.json':pkg,'Style.CSS':'p {}\n','kit.ts':'import style from "./Style.CSS";\nexport const s = String(style);\n','App.eln':appPlain}};
  yield {name:'an import type of a stylesheet, by a Surface file',steady:true,requires:appOnly('App.eln 3 ELN-ASSET-IMPORT'),
    files:{'package.json':pkg,'style.css':'p {}\n','App.eln':'component App() {\n  ui {\n    span (String(null as unknown as typeof import("./style.css").default))\n  }\n}\n'}};
  yield {name:'a namespace of an asset, used by a Surface file',steady:true,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT','App.eln 4 ELN-ASSET-IMPORT'),
    files:{'package.json':pkg,'logo.svg':'<svg/>\n','App.eln':'import * as logo from "./logo.svg";\ncomponent App() {\n  ui {\n    span (String(logo.nope))\n  }\n}\n'}};
  // A project's own declaration of one stylesheet or asset (style.d.css.ts),
  // which an editor's TypeScript reads under allowArbitraryExtensions and
  // check:project never does: Elnor's module types the import in every
  // tool, so a stylesheet has no bindings and an asset is its URL.
  const arbitrary=options=>({...options,allowArbitraryExtensions:true});
  yield {name:'a stylesheet with a declaration of its own, imported with a binding by a module',steady:true,pluginOptions:arbitrary,requires:appOnly('App.eln 1 ELN-ASSET-IMPORT'),
    files:{'package.json':pkg,'style.css':'.x {}\n','style.d.css.ts':'declare const classes: {x: string};\nexport default classes;\n',
      'kit.ts':'import classes from "./style.css";\nexport const s: string = classes.nope;\n','App.eln':appPlain}};
  yield {name:'an asset with a declaration of its own, imported by a module',steady:true,pluginOptions:arbitrary,requires:appOnly('kit.ts 3 TS2322'),
    files:{'package.json':pkg,'logo.svg':'<svg/>\n','logo.d.svg.ts':'declare const Icon: (props: {title?: string}) => string;\nexport default Icon;\n',
      'kit.ts':'import logo from "./logo.svg";\nexport const s: string = logo;\nexport const n: number = logo;\n','App.eln':appPlain}};
  // A project with no elnor.json and no elnor dependency whose Surface file
  // is in another branch of the tree than the module it imports, below it,
  // or in a project nested below the module's own: the plugin, which walks
  // no directory, answers for the module by the roots the extension sends,
  // and the editor says what check:project says.
  const unmarked='{"name":"app","private":true,"type":"module"}\n';
  const reaching=from=>`import {s} from "${from}";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n`;
  const kitOf=asset=>`import url from "${asset}";\nimport "missingpkg";\nexport const s: string = url;\nexport const n: number = url;\n`;
  yield {name:'a module reached by a Surface file in another branch of the tree, in a project with no mark',steady:true,entry:'src/components/App.eln',
    requires:appOnly('src/model/kit.ts 2 ELN-PACKAGE-RESOLVE','src/model/kit.ts 4 TS2322'),
    files:{'package.json':unmarked,'logo.svg':'<svg/>\n','src/components/App.eln':reaching('../model/kit.ts'),'src/model/kit.ts':kitOf('../../logo.svg')}};
  yield {name:'a module reached by a Surface file below it, in a project with no mark',steady:true,entry:'ui/App.eln',
    requires:appOnly('kit.ts 2 ELN-PACKAGE-RESOLVE','kit.ts 4 TS2322'),
    files:{'package.json':unmarked,'logo.svg':'<svg/>\n','ui/App.eln':reaching('../kit.ts'),'kit.ts':kitOf('./logo.svg')}};
  yield {name:'a module reached by a Surface file of a project nested below its own, with no mark',steady:true,entry:'ui/App.eln',
    requires:appOnly('kit.ts 2 ELN-PACKAGE-RESOLVE','kit.ts 4 TS2322'),
    files:{'package.json':unmarked,'ui/package.json':unmarked,'logo.svg':'<svg/>\n','ui/App.eln':reaching('../kit.ts'),'kit.ts':kitOf('./logo.svg')}};
  // A package path that leaves its package's directory is refused in every
  // tool, by a module and by a header.
  const outside={...installedModal,'node_modules/outside.js':'globalThis.outside = 1;\n'};
  yield {name:'a package path that leaves its package, imported by a module',steady:true,requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE'),
    files:{'package.json':pkg,...outside,'kit.ts':'import "modal/../outside.js";\nexport const s = "a";\n','App.eln':appPlain}};
  yield {name:'a package path that leaves its package, imported by a Surface header',steady:true,requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE'),
    files:{'package.json':pkg,...outside,'App.eln':sideHeader('modal/../outside.js')}};
  // So is one that leaves it through a link inside the package, which every
  // tool names with where it leads.
  yield {name:'a package path that leaves its package through a link, imported by a module',steady:true,requires:appOnly('kit.ts 1 ELN-PACKAGE-RESOLVE'),
    links:[['node_modules/modal/lib','shared']],
    files:{'package.json':pkg,...installedModal,'shared/x.js':'globalThis.outside = 1;\n','kit.ts':'import "modal/lib/x.js";\nexport const s = "a";\n','App.eln':appPlain}};
  // An application's own declaration of an asset pattern, which an editor's
  // TypeScript loads with the workspace and check:project does not: Elnor's
  // module types the import in every tool, and nothing is declared twice.
  yield {name:'an application with its own declaration of an asset pattern',steady:true,requires:appOnly('kit.ts 3 TS2322'),
    files:{'package.json':pkg,'logo.svg':'<svg/>\n','style.css':'p {}\n',
      'env.d.ts':'declare module "*.svg" { const Icon: (props: {title?: string}) => string; export default Icon; }\ndeclare module "*.css" { const sheet: {rules: number}; export default sheet; }\n',
      'kit.ts':'import "./style.css";\nimport url from "./logo.svg";\nexport const n: number = url;\nexport const s: string = url;\n','App.eln':appPlain}};
  // A module or a header that imports a name nothing provides both with no
  // bindings and as a value or a type: the import with no bindings is
  // refused, and the other keeps TypeScript's TS2307 (and the planner's
  // error at a value import), whatever their order.
  for(const [what,kit,wanted] of [
    ['with no bindings, then as a value','import "missingpkg";\nimport {value} from "missingpkg";\nexport const s = String(value);\n',['kit.ts 1 ELN-PACKAGE-RESOLVE','App.eln 1 ELN-PACKAGE-RESOLVE','kit.ts 2 TS2307']],
    ['as a value, then with no bindings','import {value} from "missingpkg";\nimport "missingpkg";\nexport const s = String(value);\n',['kit.ts 2 ELN-PACKAGE-RESOLVE','App.eln 1 ELN-PACKAGE-RESOLVE','kit.ts 1 TS2307']],
    ['with no bindings, then as a type','import "missingpkg";\nimport type {T} from "missingpkg";\nexport const s: T = "a" as any;\n',['kit.ts 1 ELN-PACKAGE-RESOLVE','kit.ts 2 TS2307']],
  ])yield {name:`a package not installed, imported ${what} by a module`,steady:true,requires:appOnly(...wanted),files:{'package.json':pkg,'kit.ts':kit,'App.eln':appPlain}};
  yield {name:'a package not installed, imported with no bindings, then as a value by a Surface header',steady:true,
    requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE','App.eln 2 ELN-PACKAGE-RESOLVE','App.eln 2 TS2307'),
    files:{'package.json':pkg,'App.eln':'import "missingpkg";\nimport {value} from "missingpkg";\ncomponent App() {\n  ui {\n    span (String(value))\n  }\n}\n'}};
  // A query or hash suffix on a package's specifier is ELN-MODULE-PATH, as
  // on a local path, in every tool, whether the file without it is there
  // or not.
  for(const [what,kit] of [['a stylesheet','import "modal/a.css?inline";\nexport const s = "a";\n'],
    ['a module','import {value} from "modal/index.js?v=1";\nexport const s = String(value);\n'],
    ['a module (a hash)','import "modal/index.js#top";\nexport const s = "a";\n']])
    yield {name:`${what} of an installed package with a query suffix, imported by a module`,steady:true,requires:appOnly('kit.ts 1 ELN-MODULE-PATH'),
      files:{'package.json':pkg,...installedModal,'kit.ts':kit,'App.eln':appPlain}};
  // A package file whose own name has a "#" is that file in every tool,
  // typed by its declaration.
  const hashedModal={...installedModal,'node_modules/modal/a#b.js':'export const hashed = "a";\n','node_modules/modal/a#b.d.ts':'export declare const hashed: string;\n'};
  yield {name:'a file of an installed package whose name has a hash, imported by a module',steady:true,requires:appOnly('kit.ts 3 TS2322'),
    files:{'package.json':pkg,...hashedModal,'kit.ts':'import {hashed} from "modal/a#b.js";\nexport const s = hashed;\nexport const n: number = hashed;\n','App.eln':appPlain}};
  yield {name:'a file of an installed package whose name has a hash, imported by a Surface header',steady:true,requires:appOnly(),
    files:{'package.json':pkg,...hashedModal,'App.eln':sideHeader('modal/a#b.js')}};
  yield {name:'a stylesheet of an installed package with a query suffix, imported by a Surface header',steady:true,requires:appOnly('App.eln 1 ELN-MODULE-PATH'),
    files:{'package.json':pkg,...installedModal,'App.eln':sideHeader('modal/a.css?inline')}};
  for(const [what,specifier] of [['an import with no bindings of a package not installed','missingpkg'],['a missing stylesheet of an installed package','modal/missing.css']])
    yield {name:`${what}, imported by a Surface header`,steady:true,requires:appOnly('App.eln 1 ELN-PACKAGE-RESOLVE'),files:{'package.json':pkg,...installedModal,'App.eln':sideHeader(specifier)}};
  yield {name:'an ordinary package with a development and a production target, both present',steady:true,requires:appOnly('kit.ts 3 TS2322'),
    files:{'package.json':pkg,...modal({exports:{'.':{types:'./index.d.ts',development:'./dev.js',production:'./prod.js',default:'./index.js'}}},
      {'dev.js':'export const value = 2;\n','prod.js':'export const value = 3;\n','index.js':'export const value = 1;\n'}),'kit.ts':modalUse,'App.eln':appN}};
}

// PARITY_CELLS: a pattern of the cell names to run, to work on a few.
const only=process.env.PARITY_CELLS?new RegExp(process.env.PARITY_CELLS):undefined;
const matrixCells=[...matrix()].filter(cell=>!only||only.test(cell.name));
// One test for each cell, in a suite, not one test with a subtest for each:
// a runner's time limit is for one test, and bun test gives a test's limit
// (--timeout) to all its subtests together, which the whole matrix outlasts.
// Each cell takes about a second.
describe(`the matrix: ${matrixCells.length} projects`,()=>{
  let started;
  before(()=>{started=Date.now();});
  after(()=>{console.log(`matrix runtime: ${((Date.now()-started)/1000).toFixed(1)} s`);});
  for(const cell of matrixCells){
    test(cell.name,async t=>{
      const result=await examine(t,cell);
      if(result.skip){skipForEnvironment(t,import.meta.url,result.skip);return;}
      const problems=verdict(cell,result);
      assert.ok(!problems.length,report(problems,result));
      // Which written-down differences the cell met.
      const met=[...(result.differs?.checkOnly??[]),...(result.differs?.editorOnly??[])].map(item=>JSON.parse(item).slice(0,3).join(' '));
      if(met.length)t.diagnostic(`written down: ${met.join('; ')}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Time: one project, one plugin host and one extension through a sequence of
// changes, compared with check:project after each.

async function session(t,cell){
  const fixture=project(cell);
  if(fixture.skip){fixture.remove();skipForEnvironment(t,import.meta.url,fixture.skip);return undefined;}
  const plugin=openPlugin(fixture,{modules:cell.modules});
  const extension=await openExtension(fixture);
  assert.equal(extension.failure,undefined);
  t.after(()=>{plugin.dispose();extension.dispose();fixture.remove();});
  return {fixture,plugin,extension,
    // The editor against check:project. disk: what check:project reads in
    // place of a file the editor holds unsaved, written for that run only.
    async compare(label,{disk={}}={}){
      const found=plugin.diagnostics(),reported=pluginDiagnostics(found);
      await extension.refresh();
      const language=await extension.language();
      extension.typescript(found);
      const editor=shownByEditor(fixture,language,reported),shown=extension.shown();
      const saved=Object.fromEntries(Object.keys(disk).map(name=>[name,readable(fixture.file(name))]));
      for(const [name,text] of Object.entries(disk))fixture.write(name,text);
      let checked;
      try{checked=runChecks(fixture);}finally{for(const [name,text] of Object.entries(saved))fixture.write(name,text);}
      const result={checked,editor,shown,language:sorted(language.map(d=>entry(fixture,d))),plugin:sorted(reported.map(d=>entry(fixture,d)))};
      const problems=verdict({},result);
      assert.ok(!problems.length,`${label}\n${report(problems,result)}`);
      return checked;
    }};
}
const timeProject=(kind,module)=>({'package.json':'{"type":"module"}\n','ui/Button.eln':component('Button'),'ui/index.ts':reexportButton+`export * from "./m.${kind}";\n`,
  [`ui/m.${kind}`]:module,'App.eln':app('./ui/index.ts')});

// An edit saved and reverted, and an unsaved one typed and undone: what the
// editor shows follows each, with nothing left over.
test('time: an edit then its revert, saved and unsaved',async t=>{
  for(const kind of ['ts','js']){
    const plain='export const q = 1;\n',broken='export {default as G} from "./Gone.eln";\n',name=`ui/m.${kind}`;
    const s=await session(t,{files:timeProject(kind,plain)});
    const before=await s.compare(`${kind}: before`);
    s.fixture.write(name,broken);s.plugin.touch();await s.extension.disk(name);
    const edited=await s.compare(`${kind}: a saved edit`);
    assert.notDeepEqual(edited,before);
    s.fixture.write(name,plain);s.plugin.touch();await s.extension.disk(name);
    assert.deepEqual(await s.compare(`${kind}: the saved edit reverted`),before);
    s.extension.open(name,broken);s.plugin.edit(name,broken);
    assert.deepEqual(await s.compare(`${kind}: an unsaved edit`,{disk:{[name]:broken}}),edited);
    s.extension.change(name,plain);s.plugin.edit(name,plain);
    assert.deepEqual(await s.compare(`${kind}: the unsaved edit undone`),before);
    s.extension.close(name);s.plugin.close(name);
    assert.deepEqual(await s.compare(`${kind}: closed`),before);
  }
});

// Whether a file can be read changes with no new text, no new program and no
// event: what the editor shows follows it, as check:project reads it anew.
test('time: a permission flip with no program change',async t=>{
  for(const [kind,target,module,targetText] of [
    ['ts','ui/locked.ts','export {x} from "./locked.ts";\n','export const x = 1;\n'],
    ['js','ui/locked.js','export {x} from "./locked.js";\n','export const x = 1;\n'],
    ['ts','ui/Locked.eln','export {default as L} from "./Locked.eln";\n',component('Locked')]]){
    const s=await session(t,{files:{...timeProject(kind,module),[target]:targetText}});
    const before=await s.compare(`${target}: readable`);
    const undo=deny(s.fixture.file(target));
    if(!undo){skipForEnvironment(t,import.meta.url,`this user can still read ${target}`);continue;}
    let denied;
    try{denied=await s.compare(`${target}: denied`);}
    finally{undo();}
    assert.ok(denied.some(item=>/ELN-(?:MODULE-RESOLVE|IMPORT)/.test(item)),denied.join('\n'));
    assert.deepEqual(await s.compare(`${target}: readable again`),before);
  }
});

// A library's manifest stops being readable, with no new text and no event
// for it: its size and modification time stay, and only its change time
// moves. The editor follows check:project at the next revision (another
// file is saved) and the next request, and back once it can be read again.
test('time: a library manifest that can no longer be read, with no event for it',async t=>{
  const manifest='node_modules/my-kit/package.json',kit='export {Button} from "my-kit";\n';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n',
    [manifest]:JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n',
    'node_modules/my-kit/src/index.ts':reexportButton,'node_modules/my-kit/src/Button.eln':component('Button'),'kit.ts':kit,'App.eln':app('./kit.ts')},modules:['kit.ts']});
  if(!s)return;
  const saved=async()=>{s.fixture.write('kit.ts',kit);s.plugin.touch();await s.extension.disk('kit.ts');};
  const before=await s.compare('readable');
  const undo=deny(s.fixture.file(manifest));
  if(!undo){skipForEnvironment(t,import.meta.url,'this user can still read the manifest');return;}
  let denied;
  try{await saved();denied=await s.compare('denied');}
  finally{undo();}
  assert.notDeepEqual(denied,before);
  await saved();
  assert.deepEqual(await s.compare('readable again'),before);
});

// A linked directory now leads elsewhere, with no event: what the editor
// shows follows it, as check:project reads it anew.
// A linked ordinary package changes on disk with no event the server hears
// of: its index gains a Surface re-export, then loses it. The editor follows
// check:project at the next request each time, with no edit to the module
// that imports the package.
test('time: a linked ordinary package comes to lead to a Surface file, and stops',async t=>{
  const plainManifest=JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}})+'\n';
  const plain='export const size = 1;\n',surfaced='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n',name='packages/plain-kit/src/index.ts';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','packages/plain-kit/package.json':plainManifest,'packages/plain-kit/src/Badge.eln':component('Badge'),[name]:plain,
    'kit.ts':'import {size} from "plain-kit";\nexport const s: string = String(size);\n','App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n'},
    links:[['node_modules/plain-kit','packages/plain-kit']],modules:['kit.ts']});
  if(!s)return;
  const surfaceIn=list=>list.some(item=>item.includes('ELN-PACKAGE-SURFACE'));
  assert.ok(!surfaceIn(await s.compare('before')));
  // The server hears of no change; the extension's watcher does.
  s.fixture.write(name,surfaced);await s.extension.disk(name);s.plugin.touch();
  assert.ok(surfaceIn(await s.compare('its index gains a Surface re-export')));
  s.fixture.write(name,plain);await s.extension.disk(name);s.plugin.touch();
  assert.ok(!surfaceIn(await s.compare('its index loses it')));
});

// The same, where a Surface header imports the package only for types: the
// language service validates the header again when the disk changes, with no
// edit to it, both ways, and when the Surface file it leads to changes, so
// that the message names the one on disk.
test('time: a header imports a linked package for types, which comes to lead to a Surface file, another, and none',async t=>{
  const plainManifest=JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}})+'\n';
  const plain='export const size = 1;\n',surfaced='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n',name='packages/plain-kit/src/index.ts';
  const moved='export {default as Chip} from "./Chip.eln";\nexport const size = 1;\n';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','packages/plain-kit/package.json':plainManifest,'packages/plain-kit/src/Badge.eln':component('Badge'),'packages/plain-kit/src/Chip.eln':component('Chip'),[name]:plain,
    'App.eln':'import type {size} from "plain-kit";\ncomponent App() {\n  ui {\n    span ("x")\n  }\n}\n'},links:[['node_modules/plain-kit','packages/plain-kit']]});
  if(!s)return;
  const surfaceIn=list=>list.some(item=>item.includes('ELN-PACKAGE-SURFACE'));
  assert.ok(!surfaceIn(await s.compare('before')));
  s.fixture.write(name,surfaced);await s.extension.disk(name);s.plugin.touch();
  assert.ok((await s.compare('its index gains a Surface re-export')).some(item=>item.includes('(plain-kit/src/Badge.eln)')));
  s.fixture.write(name,moved);await s.extension.disk(name);s.plugin.touch();
  assert.ok((await s.compare('its index re-exports another Surface file instead')).some(item=>item.includes('(plain-kit/src/Chip.eln)')));
  s.fixture.write(name,plain);await s.extension.disk(name);s.plugin.touch();
  assert.ok(!surfaceIn(await s.compare('its index loses it')));
});

// What a classification reads, changing with no edit to the workspace: each
// tool decides again from the watchers of what it read (the extension's
// per-file watchers, the plugin's server host watchers, which ask nothing
// more) and by its state at the next request, as check:project reads it
// anew. The server hears of nothing else (no touch).
test('time: a runtime file an ordinary import runs at is deleted, then restored',async t=>{
  const name='node_modules/modal/index.js',runtime='export const value = 1;\n';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n',
    'node_modules/modal/package.json':JSON.stringify({name:'modal',version:'1.0.0',type:'module',main:'./index.js',types:'./index.d.ts'})+'\n',
    'node_modules/modal/index.d.ts':'export declare const value: number;\n',[name]:runtime,
    'kit.ts':'import {value} from "modal";\nexport const s: string = String(value);\n','App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n'},modules:['kit.ts']});
  if(!s)return;
  const refused=list=>list.some(item=>item.includes('ELN-PACKAGE-RESOLVE'));
  assert.ok(!refused(await s.compare('before')));
  assert.ok(s.plugin.watched(name),'the plugin watches the runtime file its classification read');
  fs.unlinkSync(s.fixture.file(name));await s.extension.deleted(name);s.plugin.fire(name);
  assert.ok(refused(await s.compare('the runtime file is deleted')));
  s.fixture.write(name,runtime);await s.extension.created(name);s.plugin.fire(name);
  assert.ok(!refused(await s.compare('the runtime file is restored')));
});
test('time: a package imported with no bindings is installed, then removed',async t=>{
  // A name nothing provides is refused at an import with no bindings, until
  // its package directory appears where the resolver looked for it. The
  // project has no node_modules directory yet, so every place the resolver
  // looked at lies below one that is missing: that directory is what is
  // watched, as nothing appears below it before it does.
  const directory='node_modules/sidekit',missing='node_modules';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n',
    'kit.ts':'import "sidekit";\nexport const s = "a";\n','App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n'},modules:['kit.ts']});
  if(!s)return;
  const refused=list=>list.some(item=>item.includes('ELN-PACKAGE-RESOLVE'));
  assert.ok(refused(await s.compare('before')));
  assert.ok(s.plugin.watched(missing),'the plugin watches where the resolver looked for the package');
  s.fixture.write(`${directory}/package.json`,JSON.stringify({name:'sidekit',version:'1.0.0',main:'./index.js'})+'\n');
  s.fixture.write(`${directory}/index.js`,'globalThis.side = 1;\n');
  await s.extension.created(missing);s.plugin.fire(missing);
  assert.ok(!refused(await s.compare('the package is installed')));
  assert.ok(s.plugin.watched(directory),'the plugin watches the package it found');
  fs.rmSync(s.fixture.file(directory),{recursive:true,force:true});await s.extension.deleted(directory);s.plugin.fire(directory);
  assert.ok(refused(await s.compare('the package is removed')));
});
test('time: an installed library\'s source is edited',async t=>{
  // Its prop's type changes, so the application's use of it, in a file the
  // editor shows, becomes an error.
  const name='node_modules/my-kit/src/Button.eln',button=component('Button'),broken='component Button(label: number) {\n  ui {\n    span (String(label))\n  }\n}\n';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n',
    'node_modules/my-kit/package.json':JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n',
    'node_modules/my-kit/src/index.ts':'export {default as Button} from "./Button.eln";\n',[name]:button,
    'App.eln':'import {Button} from "my-kit";\ncomponent App() {\n  ui {\n    Button label="Ready"\n  }\n}\n'}});
  if(!s)return;
  const before=await s.compare('before');
  s.fixture.write(name,broken);await s.extension.disk(name);s.plugin.fire(name);
  const edited=await s.compare('the library\'s component takes a number');
  assert.ok(edited.some(item=>item.includes('App.eln')),edited.join('\n'));
  s.fixture.write(name,button);await s.extension.disk(name);s.plugin.fire(name);
  assert.deepEqual(await s.compare('the error is fixed'),before);
});
test('time: a file the Surface walk read inside an installed ordinary package is edited',async t=>{
  const manifest=JSON.stringify({name:'plain-kit',version:'1.0.0',type:'module',exports:{'.':'./src/index.ts'}})+'\n';
  const plain='export const size = 1;\n',surfaced='export {default as Badge} from "./Badge.eln";\nexport const size = 1;\n',name='node_modules/plain-kit/src/util.ts';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','node_modules/plain-kit/package.json':manifest,'node_modules/plain-kit/src/Badge.eln':component('Badge'),
    'node_modules/plain-kit/src/index.ts':'export * from "./util.ts";\n',[name]:plain,
    'kit.ts':'import {size} from "plain-kit";\nexport const s: string = String(size);\n','App.eln':'import {s} from "./kit.ts";\ncomponent App() {\n  ui {\n    span (s)\n  }\n}\n'},modules:['kit.ts']});
  if(!s)return;
  const surfaceIn=list=>list.some(item=>item.includes('ELN-PACKAGE-SURFACE'));
  assert.ok(!surfaceIn(await s.compare('before')));
  s.fixture.write(name,surfaced);await s.extension.disk(name);s.plugin.fire(name);
  assert.ok(surfaceIn(await s.compare('the walked file gains a Surface re-export')));
  s.fixture.write(name,plain);await s.extension.disk(name);s.plugin.fire(name);
  assert.ok(!surfaceIn(await s.compare('it loses it')));
});

test('time: restoring the first triple-slash reference restores its link for imports',async t=>{
  const reference=name=>`/// <reference path="./${name}/kit.ts" />\nexport {};\n`;
  const main='import "./a.ts";\nimport "./b.ts";\nimport {value} from "./shared/kit.ts";\nexport const result = value;\n';
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','App.eln':app('./ui/index.ts'),
    'ui/index.ts':reexportButton+'export * from "../main.ts";\n','ui/Button.eln':component('Button'),
    'main.ts':main,'shared/kit.ts':'export const value = 1;\n','a.ts':reference('first'),'b.ts':reference('second')},
    links:[['first','shared'],['second','shared']],modules:['main.ts','a.ts','b.ts','ui/index.ts']});
  if(!s)return;
  const {fixture,plugin}=s;
  function expectLink(name){
    plugin.diagnostics();
    const before={...plugin.counts};
    const definitions=plugin.service.getDefinitionAtPosition(slash(fixture.file('main.ts')),main.lastIndexOf('value'));
    assert.deepEqual(definitions?.map(d=>d.fileName),[slash(fixture.file(name+'/kit.ts'))]);
    plugin.diagnostics();
    assert.deepEqual(plugin.counts,before);
  }
  expectLink('first');
  plugin.edit('a.ts','export {};\n');
  expectLink('second');
  plugin.edit('a.ts',reference('first'));
  expectLink('first');
});

test('time: a fresh resolution after retargeting a project link sees the right types before diagnostics',async t=>{
  const source=ext=>`import {value} from "./one/lib.${ext}";\nexport const result = value;\n`;
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','App.eln':app('./ui/index.ts'),
    'ui/index.ts':reexportButton,'ui/Button.eln':component('Button'),'main.ts':source('js'),
    'one/lib.ts':'export const value = {first: 1};\n','two/lib.ts':'export const value = {second: 2};\n'},
    links:[['linked','one']],modules:['main.ts','linked/lib.ts','ui/index.ts']});
  if(!s)return;
  const {fixture,plugin}=s,link=fixture.file('linked'),file=slash(fixture.file('main.ts'));
  plugin.diagnostics();
  removeLink(link);
  assert.ok(linkDirectory(fixture.file('two'),link));
  plugin.edit('linked/lib.ts','export const value = {second: 2};\n');
  // Changing the specifier makes TypeScript ask for a fresh resolution.
  const text=source('ts');
  plugin.edit('main.ts',text);
  const info=plugin.service.getQuickInfoAtPosition(file,text.lastIndexOf('value'));
  assert.match(ts.displayPartsToString(info?.displayParts),/first/);
  plugin.edit('main.ts',text+'value.');
  const completions=plugin.service.getCompletionsAtPosition(file,text.length+6,{});
  assert.deepEqual(completions?.entries.map(entry=>entry.name),['first']);
});

test('time: a link retargeted with no event',async t=>{
  const s=await session(t,{files:{'package.json':'{"type":"module"}\n','ui/Button.eln':component('Button'),'one/lib.ts':'export const q = 1;\n',
    'two/lib.ts':'export {default as G} from "../Gone.eln";\n','ui/index.ts':reexportButton+'export * from "./linked/lib.ts";\n','App.eln':app('./ui/index.ts')},
    links:[['ui/linked','one']],modules:['ui/index.ts','ui/linked/lib.ts']});
  if(!s)return;
  const link=s.fixture.file('ui/linked');
  const retarget=target=>{removeLink(link);assert.ok(linkDirectory(s.fixture.file(target),link));};
  const before=await s.compare('linked to one');
  retarget('two');
  const after=await s.compare('linked to two');
  assert.ok(after.some(item=>item.includes('ELN-IMPORT')),after.join('\n'));
  retarget('one');
  assert.deepEqual(await s.compare('linked to one again'),before);
});

// Whether a reference of a library's file leaves its package is decided
// from the file it resolves, which a link inside the library decides: one
// retargeted from the library's own directory to the application's, with
// no event, makes the same path an escape at the next question, and
// retargeted back, the library's own again.
test('time: a link inside a library retargeted out of its package, with no event',async t=>{
  const manifest=JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n';
  const s=await session(t,{named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit'],['packages/my-kit/src/out','packages/my-kit/lib']],
    files:{'package.json':'{"type":"module"}\n','packages/my-kit/package.json':manifest,'packages/my-kit/src/Button.eln':component('Button'),
      'packages/my-kit/src/index.ts':reexportButton+'export const held: import("./out/inner.js").Inner = 1;\n','packages/my-kit/lib/inner.ts':'export type Inner = string;\n',
      'shared/inner.ts':'export type Inner = string;\n','kit.ts':'export {Button} from "my-kit";\n','App.eln':app('./kit.ts')}});
  if(!s)return;
  const link=s.fixture.file('packages/my-kit/src/out');
  const retarget=target=>{removeLink(link);assert.ok(linkDirectory(s.fixture.file(target),link));};
  const told=checked=>checked.map(item=>JSON.parse(item).slice(0,3).join(' '));
  const before=await s.compare('linked inside the library');
  assert.deepEqual(told(before),['my-kit/src/index.ts 2 TS2322']);
  retarget('shared');
  assert.deepEqual(told(await s.compare('linked to the application')),['my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY']);
  retarget('packages/my-kit/lib');
  assert.deepEqual(await s.compare('linked inside the library again'),before);
});

// What a module's project is does not depend on the folder the editor
// opened, for a module nothing reaches too: beside an application kept
// under a node_modules path whose Surface files reach no module, with the
// folder above the node_modules segment opened, the editor answers for it
// as for the same application elsewhere.
test('a module nothing reaches, beside an application under a node_modules path that reaches no module',async t=>{
  const shown={};
  for(const place of ['plain/app','node_modules/host/app']){
    const at=name=>`${place}/${name}`,appText='import Card from "./Card.eln";\ncomponent App() {\n  ui {\n    Card label="a"\n  }\n}\n';
    const result=await examine(t,{entry:at('App.eln'),buffers:{[at('App.eln')]:appText,[at('Card.eln')]:component('Card')},modules:[at('helper.ts')],
      files:{'package.json':'{"type":"module"}\n',[at('package.json')]:'{"type":"module"}\n',[at('App.eln')]:appText,[at('Card.eln')]:component('Card'),
        [at('helper.ts')]:'import Card from "./Card.eln";\nexport const p: Parameters<typeof Card>[0] = {label: 1};\n'}});
    if(result.skip){skipForEnvironment(t,import.meta.url,result.skip);return;}
    assert.deepEqual(result.checked,[],place);
    shown[place]=result.plugin.map(item=>{const [file,line,code]=JSON.parse(item);return `${file.slice(place.length+1)} ${line} ${code}`;}).sort();
  }
  assert.deepEqual(shown['plain/app'],['helper.ts 2 ELN-COMPONENT-USE','helper.ts 2 TS2322']);
  assert.deepEqual(shown['node_modules/host/app'],shown['plain/app']);
});

// The plugin learns a library that only Surface headers import from the
// Surface language service, through the extension, which may tell it after
// the server first answered: a module of the library it had resolved as
// any other module is a library's from the next request, with no edit.
test('time: a library only a Surface header imports is told to the plugin after its first answer',async t=>{
  const manifest=JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n';
  const fixture=project({named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit']],
    files:{'package.json':'{"type":"module"}\n','packages/my-kit/package.json':manifest,'packages/my-kit/src/Button.eln':component('Button'),
      'packages/my-kit/src/index.ts':reexportButton+'export const c: import("../../../shared/inner.ts").Inner = 3;\n','shared/inner.ts':'export type Inner = string;\n','App.eln':app('my-kit')}});
  if(fixture.skip){fixture.remove();skipForEnvironment(t,import.meta.url,fixture.skip);return;}
  const plugin=openPlugin(fixture),extension=await openExtension(fixture);
  t.after(()=>{plugin.dispose();extension.dispose();fixture.remove();});
  assert.equal(extension.failure,undefined);
  const told=()=>sorted(pluginDiagnostics(plugin.diagnostics()).map(d=>entry(fixture,d))).map(item=>JSON.parse(item).slice(0,3).join(' '));
  // Nothing told yet: the server's own answer, typed through the path.
  assert.deepEqual(told(),['my-kit/src/index.ts 2 TS2322']);
  await extension.refresh();
  plugin.plugin.onConfigurationChanged({...extension.configuration(),surfaceDocuments:[]});
  assert.deepEqual(told(),['my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY']);
  assert.deepEqual(told(),runChecks(fixture).map(item=>JSON.parse(item).slice(0,3).join(' ')));
});

// What the plugin knows as a library is what its projects reach now: the
// libraries the Surface headers import, as the Surface language service
// tells them, and those its own modules import. One that neither reaches
// any more (the import removed from the header or from the module, the
// library no longer installed) is no library there from the next request,
// and one a header comes to import is: at each step the editor's
// TypeScript answers as one started then does.
{
  const manifest=()=>JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n';
  const library=()=>({'package.json':'{"type":"module"}\n','packages/my-kit/package.json':manifest(),'packages/my-kit/src/Button.eln':component('Button'),
    'packages/my-kit/src/index.ts':reexportButton+'export const c: import("../../../shared/inner.ts").Inner = 3;\n','shared/inner.ts':'export type Inner = string;\n'});
  const plain='component App() {\n  ui {\n    span "a"\n  }\n}\n';
  const shownBy=(fixture,plugin)=>sorted(pluginDiagnostics(plugin.diagnostics()).map(d=>entry(fixture,d))).map(item=>JSON.parse(item).slice(0,3).join(' '));
  // The editor kept open over the changes, and one started now.
  // layout: where the library is (linked in the workspace unless it says
  // otherwise), and the modules open in the editor's TypeScript.
  async function editors(t,files,layout={named:{'packages/my-kit/':'my-kit/'},links:[['node_modules/my-kit','packages/my-kit']]}){
    const fixture=project({named:layout.named,links:layout.links,files}),modules=layout.modules;
    if(fixture.skip){fixture.remove();skipForEnvironment(t,import.meta.url,fixture.skip);return undefined;}
    const plugin=openPlugin(fixture,{modules}),extension=await openExtension(fixture);
    t.after(()=>{plugin.dispose();extension.dispose();fixture.remove();});
    assert.equal(extension.failure,undefined);
    const told=async(live,service)=>{await service.refresh();live.plugin.onConfigurationChanged({...service.configuration(),surfaceDocuments:[]});return shownBy(fixture,live);};
    return {fixture,plugin,extension,
      kept:()=>told(plugin,extension),
      // buffers: the unsaved texts the kept editor holds, which one
      // started now holds too.
      async fresh(buffers=new Map()){
        const plugin=openPlugin(fixture,{modules,buffers}),extension=await openExtension(fixture,{buffers});
        try{return await told(plugin,extension);}finally{plugin.dispose();extension.dispose();}
      }};
  }
  const refused=['my-kit/src/index.ts 2 ELN-LIBRARY-ENTRY'],typed=['my-kit/src/index.ts 2 TS2322'];
  test('time: a Surface header stops importing a library, and imports it again',async t=>{
    const s=await editors(t,{...library(),'App.eln':app('my-kit')});
    if(!s)return;
    assert.deepEqual(await s.kept(),refused);
    s.fixture.write('App.eln',plain);s.extension.change('App.eln',plain);
    assert.deepEqual(await s.kept(),typed);
    assert.deepEqual(await s.fresh(),typed);
    s.fixture.write('App.eln',app('my-kit'));s.extension.change('App.eln',app('my-kit'));
    assert.deepEqual(await s.kept(),refused);
    assert.deepEqual(await s.fresh(),refused);
  });
  test('time: a module stops importing a library, and imports it again',async t=>{
    const importing='export {Button} from "my-kit";\nexport const k = "a";\n',without='export const k = "a";\n';
    const s=await editors(t,{...library(),'kit.ts':importing,'App.eln':'import {k} from "./kit.ts";\ncomponent App() {\n  ui {\n    span k\n  }\n}\n'});
    if(!s)return;
    assert.deepEqual(await s.kept(),refused);
    s.fixture.write('kit.ts',without);s.plugin.touch();await s.extension.disk('kit.ts');
    assert.deepEqual(await s.kept(),typed);
    assert.deepEqual(await s.fresh(),typed);
    s.fixture.write('kit.ts',importing);s.plugin.touch();await s.extension.disk('kit.ts');
    assert.deepEqual(await s.kept(),refused);
    assert.deepEqual(await s.fresh(),refused);
  });
  for(const [what,files] of [['only a Surface header imports',{'App.eln':app('my-kit')}],
    ['a module imports',{'kit.ts':'export {Button} from "my-kit";\n','App.eln':app('./kit.ts')}]])
    test(`time: a library ${what} is no longer installed, and is installed again`,async t=>{
      const s=await editors(t,{...library(),...files});
      if(!s)return;
      const link=s.fixture.file('node_modules/my-kit'),index=item=>item.startsWith('my-kit/src/index.ts ');
      const before=await s.kept();
      assert.deepEqual(before.filter(index),refused);
      removeLink(link);
      try{
        const gone=await s.kept();
        assert.deepEqual(gone.filter(index),typed);
        assert.deepEqual(gone,await s.fresh());
      }finally{assert.ok(linkDirectory(s.fixture.file('packages/my-kit'),link));}
      assert.deepEqual(await s.kept(),before);
      assert.deepEqual(await s.fresh(),before);
    });
}

// An installed library that only a header imports, its module open in the
// editor: the usual way to consume one. Once nothing imports it, its
// module is a package's file again, and nothing is shown in it, in the
// editor kept open as in one started then, whether the import was dropped
// in an unsaved buffer or on disk, from a Surface header or from a module.
// The Surface file of the library that the language service read to
// follow the import is no document of the editor's: with nothing reaching
// it, it is no entry and gives no project of its own.
{
  const manifest=JSON.stringify({name:'my-kit',version:'1.0.0',type:'module',exports:{'.':{elnor:'./src/index.ts'}},peerDependencies:{elnor:`^${elnorVersion()}`}})+'\n';
  const installed={'package.json':'{"type":"module"}\n','node_modules/my-kit/package.json':manifest,'node_modules/my-kit/src/Button.eln':component('Button'),
    'node_modules/my-kit/src/index.ts':reexportButton+'export const wrong: number = "x";\n'};
  const plain='component App() {\n  ui {\n    span "a"\n  }\n}\n',own=['my-kit/src/index.ts 2 TS2322'];
  const shownBy=(fixture,plugin)=>sorted(pluginDiagnostics(plugin.diagnostics()).map(d=>entry(fixture,d))).map(item=>JSON.parse(item).slice(0,3).join(' '));
  async function editors(t,files,modules){
    const fixture=project({named:{'node_modules/my-kit/':'my-kit/'},files});
    const plugin=openPlugin(fixture,{modules}),extension=await openExtension(fixture);
    t.after(()=>{plugin.dispose();extension.dispose();fixture.remove();});
    assert.equal(extension.failure,undefined);
    const told=async(live,service)=>{await service.refresh();live.plugin.onConfigurationChanged({...service.configuration(),surfaceDocuments:[]});return shownBy(fixture,live);};
    return {fixture,plugin,extension,kept:()=>told(plugin,extension),
      async fresh(buffers=new Map()){
        const plugin=openPlugin(fixture,{modules,buffers}),extension=await openExtension(fixture,{buffers});
        try{return await told(plugin,extension);}finally{plugin.dispose();extension.dispose();}
      }};
  }
  for(const saved of [false,true])
    test(`time: a Surface header stops importing an installed library whose module is open, ${saved?'saved':'in an unsaved buffer'}`,async t=>{
      const s=await editors(t,{...installed,'App.eln':app('my-kit')},['node_modules/my-kit/src/index.ts']);
      assert.deepEqual(await s.kept(),own);
      if(saved)s.fixture.write('App.eln',plain);
      s.extension.change('App.eln',plain);
      assert.deepEqual(await s.kept(),[]);
      assert.deepEqual(await s.fresh(saved?undefined:new Map([['App.eln',plain]])),[]);
      if(saved)s.fixture.write('App.eln',app('my-kit'));
      s.extension.change('App.eln',app('my-kit'));
      assert.deepEqual(await s.kept(),own);
      assert.deepEqual(await s.fresh(),own);
    });
  // The Surface file of the library, and the modules it imports, leave the
  // program that types the application's Surface files with the import:
  // a global one of them declared is no longer declared, in the editor
  // kept open as in one started then, and as in check:project.
  for(const saved of [false,true])
    test(`time: a Surface header stops importing a library whose module declares a global it still uses, ${saved?'saved':'in an unsaved buffer'}`,async t=>{
      const button='import {tone} from "./theme.ts";\ncomponent Button(label: string) {\n  ui {\n    span (label + String(tone))\n  }\n}\n';
      const using='import {Button} from "my-kit";\ncomponent App() {\n  state n: number = kitTone;\n  ui {\n    Button label=(String(n))\n  }\n}\n';
      const dropped='\ncomponent App() {\n  state n: number = kitTone;\n  ui {\n    span (String(n))\n  }\n}\n';
      const s=await editors(t,{...installed,'node_modules/my-kit/src/index.ts':reexportButton,'node_modules/my-kit/src/Button.eln':button,
        'node_modules/my-kit/src/theme.ts':'export const tone = 1;\ndeclare global { var kitTone: number; }\n','App.eln':using},[]);
      const brief=list=>sorted(list.map(d=>entry(s.fixture,d))).map(item=>JSON.parse(item).slice(0,3).join(' '));
      const surface=async service=>{await service.refresh();return brief(await service.language());};
      const fresh=async buffers=>{const service=await openExtension(s.fixture,{buffers});try{return await surface(service);}finally{service.dispose();}};
      const undeclared=['App.eln 3 TS2304'];
      assert.deepEqual(await surface(s.extension),[]);
      if(saved)s.fixture.write('App.eln',dropped);
      s.extension.change('App.eln',dropped);
      assert.deepEqual(await surface(s.extension),undeclared);
      assert.deepEqual(await fresh(saved?new Map():new Map([['App.eln',dropped]])),undeclared);
      if(saved)assert.deepEqual(runChecks(s.fixture).map(item=>JSON.parse(item).slice(0,3).join(' ')),undeclared);
      if(saved)s.fixture.write('App.eln',using);
      s.extension.change('App.eln',using);
      assert.deepEqual(await surface(s.extension),[]);
      assert.deepEqual(await fresh(new Map()),[]);
    });
  test('time: a module stops importing an installed library whose module is open, in an unsaved buffer',async t=>{
    const importing='export {Button} from "my-kit";\nexport const k = "a";\n',without='export const k = "a";\n';
    const s=await editors(t,{...installed,'kit.ts':importing,'App.eln':'import {k} from "./kit.ts";\ncomponent App() {\n  ui {\n    span k\n  }\n}\n'},['kit.ts','node_modules/my-kit/src/index.ts']);
    assert.deepEqual(await s.kept(),own);
    s.plugin.edit('kit.ts',without);s.extension.open('kit.ts',without);
    assert.deepEqual(await s.kept(),[]);
    assert.deepEqual(await s.fresh(new Map([['kit.ts',without]])),[]);
    s.plugin.edit('kit.ts',importing);s.extension.change('kit.ts',importing);
    assert.deepEqual(await s.kept(),own);
    assert.deepEqual(await s.fresh(),own);
  });
}

// Whatever temporary directory a test above made and did not remove.
after(removeTemporaryDirectories);
