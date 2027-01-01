// The TypeScript server plugin that the VS Code extension ships. It runs inside
// VS Code's TypeScript server and receives that server's `typescript` instance:
// every host, program and language service object belongs to it. Elnor's own
// TypeScript only parses Surface headers into the contract text, through the
// same parser and contract function the checker uses.
//
// A relative `.eln` specifier in a TypeScript or JavaScript module of the
// application (not of a package: packageModule) resolves to
// the Surface file itself, whose script the server sees as its contract module:
// the import header, then the contract in place of the component. The server
// keeps its own record of the file (tsserver requires one for every program
// file, and watches it); only the text the program parses is replaced. Nothing
// else changes: the plugin adds resolution and Elnor's diagnostics.
//
// The editor loads the plugin in every TypeScript workspace, Elnor's or not.
// It answers only for the modules of a project Elnor owns (elnorFile): one
// whose project root, found as check:project finds an entry's, holds a
// Surface file, and whatever such a module imports while it imports it, as
// check:project checks what an entry reaches. Any other module keeps the
// server's own answers: its resolutions, its diagnostics, nothing added
// and nothing held back.
// Which roots hold Surface files is the editor's to tell: the VS Code
// extension sends them from the workspace's index (surfaceRoots), with
// the modules the Surface files reach (projectRoots), and keeps them
// current. The plugin itself walks no directory tree. Without them (another
// editor, or before the extension's first message) it knows a root as
// Elnor's by a mark (an elnor.json, an elnor dependency) or by a Surface
// file it knows or finds beside or above the module (surfaceRoot, a few
// reads): a project whose Surface files are all in another branch of the
// tree needs the mark there.
//
// A bare specifier whose package is an Elnor library resolves to the
// library's index, as check:project resolves it, whatever the workspace's
// tsconfig says; a library check:project refuses leaves the specifier
// unresolved and is reported there (see libraryOutcome). A bare specifier
// that Elnor's profile resolves to no module stays unresolved too, whatever
// the tsconfig would make of it (paths, baseUrl), as check:project and the
// build refuse it. Every other specifier keeps the server's resolution.
// Elnor's own TypeScript is loaded only where Elnor's planner or parser is
// needed: a Surface file, or a library error.
//
// Files are read through Node's fs, not the server host's system: whether a
// file can be read, and the read error that check:project's message gives,
// come from opening it, and the host's readFile only returns undefined.
// Real paths come from fs too. The plugin therefore needs the workspace on a
// local Node file system of the server's process; it only watches through
// the host.
import fs from 'node:fs';
import path from 'node:path';
import {parseSurface,surfaceHeader} from './parser.mjs';
import {componentContract} from './component-contract.mjs';
import {discoveryTargets} from './component-imports.mjs';
import {componentSymbol,componentUseDiagnostics,unreadableModuleDiagnostic,missingSurfaceDiagnostic,unreadableSurfaceDiagnostic,moduleSpecifiers,isImportCall,discoveredModule,unreadable,moduleNotFound,surfaceCase,miscasedSurfaceDiagnostic,withPathCase,pathCaseSites,miscasedModuleDiagnostic,reachedFiles,declarationsAt,stylesheetBinding,assetModuleError} from './component-imports.mjs';
import {sourceImport,sourcePath,sameRealPaths,queryLookup,queryReader,openedPath,surfaceResolution,pathCase,referenceName,packageFile,packagePath,nearestProject,libraryNames,logicalKey} from './source-identity.mjs';
import {lookUpModule} from './module-resolution.mjs';
import {bareSpecifier} from './specifiers.mjs';
import {createTypeScriptOptions,assetResolution,ASSET_MODULE_FILES} from './typescript-configuration.mjs';
import {elnorVersion,ELNOR_PACKAGE_NAME} from './elnor-version.mjs';
import {classificationHost,classifySpecifier,libraryOf,libraryEscape,escapableSpecifier,libraryCache,isLibraryPackage,refusesEveryImport,shareSurfaceWalks,surfaceWalksOf,inputsChanged,inputState} from './component-library.mjs';
import {classifyImport,createModulePlanner,libraryError,libraryRefusals,literalRefusal} from './module-plan.mjs';
import {runtimeModulePaths} from './import-validation.mjs';
import {projectSurface} from './language-projection.mjs';

const surfaceSpecifier=/^\.\.?\/.*\.eln$/;
const slash=file=>file.replaceAll('\\','/');
const surfaceFile=file=>/\.eln$/i.test(file);
// The language service host's resolveModuleNameLiterals, which the plugin
// decorates, appeared in TypeScript 5.0.
const minimum=[5,0];
// The name the decision of whether a module is Elnor's is kept under, among
// the decisions of the names the module writes: no specifier.
const ownership='\0elnor';

// The contract module of a Surface source. The header keeps its place, so the
// types the props name resolve, and the contract starts where the component
// does: an offset of the component's name is on the same line and column in
// both texts. A source that does not parse has its error, and exports nothing:
// no module resolves to it (see resolveModuleNameLiterals). headerEnd is where
// the text stops being the user's: offsets before it are the same in the
// source.
export function contractModule(source,file){
  try{
    const ir=parseSurface(source,file);
    const start=source.lastIndexOf('component',ir.nameSpan.start);
    return {ir,headerEnd:start,text:surfaceHeader(source,start,ir.page)+componentContract(ir)+'\n'};
  }catch(error){return {error,headerEnd:0,text:'export {};\n'};}
}

export default function init({typescript:ts}){
  // Unsaved Surface buffers forwarded by the extension, shared by every project,
  // and the workspace root the extension serves.
  const buffers=new Map(),instances=new Set();
  let revision=0,workspaceRoot;
  // Whether Elnor's modules for a stylesheet and an asset are where the
  // build places them, beside the bundle (scripts/build-typescript-plugin.mjs).
  const assetsShipped=ASSET_MODULE_FILES.every(file=>ts.sys.fileExists(file));
  // The project root of each module the workspace's Surface files reach, by
  // the key of its real path, as the Surface language service gives it
  // through the extension (projectRoots): the root check:project names a
  // library's files from, that of the first entry by path that reaches the
  // module. rootsVersion counts its changes.
  let projectRoots=new Map(),rootsVersion=0,sentRoots='[]';
  // The roots of those modules, and the project roots that hold the
  // workspace's Surface files, as the extension finds them in the editor's
  // index (surfaceRoots): each by the key of its path as sent and of its
  // real path, as a module's root may be named through either.
  let reachedRoots=new Set(),surfaceRoots=new Set(),sentSurfaceRoots='[]';
  // Those projects, by the root as sent (given) and by its real path
  // (real). Which of them a module is asked from says whether it is a
  // package's file (projectFor in create).
  let sentProjects={given:[],real:[]},projectReals=new Map();
  // What the Surface language service tells of the Surface files, which
  // the plugin reads only where a module imports one (surfaceRuns):
  // - the project root of every run (runRoots), so a module nothing
  //   reaches has its project wherever the editor's index does not look
  //   (under node_modules) and whatever the Surface files reach;
  // - each library a Surface header imports (sentLibraries), as
  //   {specifier, from, root}: the name the header writes, the Surface
  //   file's real path and its run's root. A run classifies each as
  //   check:project does (seed in create), so a library that only Surface
  //   files import is a library here too, with every rule of a library's
  //   module.
  let runRoots=[],sentRuns='[]',sentLibraries=[];
  const realRoot=given=>{
    if(!projectReals.has(given)){let real;try{real=sourcePath(given);}catch{real=given;}projectReals.set(given,real);}
    return projectReals.get(given);
  };
  const caseKey=file=>ts.sys.useCaseSensitiveFileNames?slash(file):slash(file).toLowerCase();
  // A Surface file is known by its real path, as discovery knows it: a buffer
  // forwarded by any path of the file (VS Code's, which in a workspace opened
  // through a link is not the real one) is that file's.
  const realKey=file=>caseKey(sourcePath(file));
  // A directory's keys: of its path, and of its real path where it has one.
  const directoryKeys=directory=>{const place=path.resolve(directory);try{return [caseKey(place),realKey(place)];}catch{return [caseKey(place)];}};
  function onConfigurationChanged(config){
    const next=new Map();
    for(const {file,text} of config?.surfaceDocuments??[]){
      if(typeof file!=='string'||typeof text!=='string')continue;
      let key;
      try{key=realKey(file);}catch{key=caseKey(path.resolve(file));}
      const prior=buffers.get(key);
      next.set(key,prior?.text===text?prior:{text,revision:++revision});
    }
    const changed=[...new Set([...buffers.keys(),...next.keys()])].filter(key=>buffers.get(key)!==next.get(key));
    buffers.clear();for(const [key,value] of next)buffers.set(key,value);
    const root=typeof config?.workspaceRoot==='string'&&config.workspaceRoot?path.resolve(config.workspaceRoot):undefined;
    const renamed=root!==workspaceRoot;
    workspaceRoot=root;
    // The roots are read again only when the list the extension sent
    // changed; their files are real paths already (the language service's).
    const sent=JSON.stringify(Array.isArray(config?.projectRoots)?config.projectRoots:[]),rerooted=sent!==sentRoots;
    if(rerooted){
      const roots=new Map();
      for(const pair of JSON.parse(sent)){
        const [file,at]=Array.isArray(pair)?pair:[];
        if(typeof file!=='string'||typeof at!=='string')continue;
        roots.set(caseKey(path.resolve(file)),path.resolve(at));
      }
      sentRoots=sent;projectRoots=roots;rootsVersion++;
      reachedRoots=new Set([...roots.values(),...runRoots].flatMap(directoryKeys));
    }
    // Which projects hold Surface files decides whose a module is: the
    // server is asked for diagnostics again, and each request reads every
    // module's ownership again (recheck).
    const held=JSON.stringify((Array.isArray(config?.surfaceRoots)?config.surfaceRoots:[]).filter(root=>typeof root==='string')),owned=held!==sentSurfaceRoots;
    if(owned){sentSurfaceRoots=held;surfaceRoots=new Set(JSON.parse(held).flatMap(directoryKeys));}
    const runs=JSON.stringify([(Array.isArray(config?.runRoots)?config.runRoots:[]).filter(root=>typeof root==='string'),
      (Array.isArray(config?.libraries)?config.libraries:[]).filter(library=>Array.isArray(library)&&library.length===3&&library.every(part=>typeof part==='string'))]),ran=runs!==sentRuns;
    if(ran){
      sentRuns=runs;
      const [roots,libraries]=JSON.parse(runs);
      runRoots=roots.map(root=>path.resolve(root));
      sentLibraries=libraries.map(([specifier,from,root])=>({specifier,from:path.resolve(from),root:path.resolve(root)}));
      // A library's files are named, and whose a module is is decided,
      // with them: what is kept by the roots is read again.
      rootsVersion++;
      reachedRoots=new Set([...projectRoots.values(),...runRoots].flatMap(directoryKeys));
    }
    if(rerooted||owned||ran){
      projectReals=new Map();
      const given=[...new Set([...projectRoots.values(),...runRoots,...JSON.parse(sentSurfaceRoots).map(root=>path.resolve(root))])];
      sentProjects={given,real:given.map(realRoot)};
    }
    for(const instance of instances){if(renamed)instance.renamed();instance.changed(changed);if(rerooted||owned||ran)instance.rerooted();}
  }
  function create(info){
    if(!supported)return unsupported(info);
    const host=info.languageServiceHost,service=info.languageService,project=info.project??{};
    const log=message=>project.projectService?.logger?.info?.(`[elnor] ${message}`);
    // The Elnor the bundle was built from, which may differ from the one the
    // project runs: its diagnostics are this Elnor's.
    log(`Elnor ${elnorVersion()}`);
    // The Surface files this project resolved, by the key of their real path,
    // each as {key, real, name}: name is the path the server knows it by
    // (openedName). The keys of those names; the importers of each Surface
    // file; the importers whose resolutions are stale because a Surface file
    // they name appeared, disappeared or changed in a buffer.
    const modules=new Map(),names=new Map(),contracts=new Map(),importers=new Map(),stale=new Set(),watchers=new Map();
    // An importer stays stale for the whole build that resolves it again:
    // TypeScript asks whether a file's resolutions hold more than once in
    // one build (a library's module found through its package's name and
    // then met as a root is processed twice), and an importer that stopped
    // being stale at its first resolution would keep its old ones at the
    // second. Those a build resolved (settled) stop being stale when the
    // next one starts (settle), unless something made them stale again
    // meanwhile (invalidate).
    const settled=new Set();
    const invalidate=importer=>{stale.add(importer);settled.delete(importer);};
    const settle=()=>{for(const importer of settled)stale.delete(importer);settled.clear();};
    const surfaceOf=file=>{const key=names.get(caseKey(file));return key===undefined?undefined:modules.get(key);};
    const original={
      resolve:host.resolveModuleNameLiterals?.bind(host),
      snapshot:host.getScriptSnapshot.bind(host),
      version:host.getScriptVersion.bind(host),
      kind:host.getScriptKind?.bind(host),
    };
    // The name of a Surface file, from its real path: under the workspace root
    // the extension gives, by the rule the Surface language service names a
    // file by (openedPath). A workspace opened through a link (a junction, a
    // symbolic link, a subst drive) keeps the path it was opened by, so a
    // definition opens the file the editor already knows, never a second copy
    // outside the workspace. Without a workspace root, under the directory the
    // project was opened by, or the nearest of its parents whose real path
    // holds the file. Elsewhere the real path stands.
    function openedName(real){
      if(workspaceRoot)return slash(openedPath(real,workspaceRoot));
      const opened=host.getCurrentDirectory?.();
      if(opened)for(let directory=path.resolve(opened);;){
        const relative=path.relative(sourcePath(directory),real);
        if(relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative))return slash(path.join(directory,relative));
        const parent=path.dirname(directory);
        if(parent===directory)break;
        directory=parent;
      }
      return slash(real);
    }
    // The contract module of a resolved Surface file, from the forwarded buffer
    // or the server's own snapshot of the file, versioned by both.
    function load(surface){
      const buffer=buffers.get(surface.key);
      const snapshot=original.snapshot(surface.name);
      if(!snapshot)return undefined;
      const stamp=`${original.version(surface.name)}:${buffer?.revision??'disk'}`;
      const cached=contracts.get(surface.key);
      if(cached?.stamp===stamp)return cached;
      const entry={stamp,...contractModule(buffer?buffer.text:snapshot.getText(0,snapshot.getLength()),surface.real)};
      contracts.set(surface.key,entry);
      return entry;
    }
    // A Surface file changed in a buffer, appeared or disappeared: its importers
    // resolve it again and the project is checked again.
    function changed(keys){
      let any=false;
      for(const key of keys){
        contracts.delete(key);
        if(modules.has(key))any=true;
        for(const importer of importers.get(key)??[]){invalidate(importer);any=true;}
      }
      if(!any)return;
      project.markAsDirty?.();
      project.refreshDiagnostics?.();
    }
    // The name a local module has in the program, from its real path alone,
    // so that whoever names it (a module by the path it writes, through
    // whatever link; a header by Elnor's lookup from the Surface file's real
    // path; a site by the real path discovery reads) gets one name, and the
    // program holds the file once and reads it as the server holds it: the
    // name under which the server already holds the same file (by the key of
    // its real path), or else its path under the workspace root as opened,
    // as check:project names it (moduleFileName).
    // - A file a triple-slash reference names, by the path the reference
    //   writes (references, below): TypeScript names it so, with no hook.
    // - A project file, by the name the server lists it by (its root files,
    //   which it reads through links, a directory reached first by one path
    //   and never again by another). The server holds that name whatever
    //   the plugin answers, so any other would be a second copy.
    // - Otherwise a file open in the editor, by the name it was opened by:
    //   the server holds its buffer by that name, and by no other.
    // An open file is listed by the project service (where the server
    // offers it), or else among the host's script names. A directory link
    // keeps a file's base name, so only project files of that base name are
    // compared by real path. The open files are listed once for each
    // resolution and each request for diagnostics (openNames). Only
    // sameRealPaths caches a project file's real path: a link may change
    // between resolutions, even before the next request for diagnostics.
    let openNames,rootNames;
    function openFiles(){
      if(openNames)return openNames;
      const service=project.projectService;
      const names=service?.openFiles?[...service.openFiles.keys()].map(key=>service.getScriptInfoForPath?.(key)?.fileName??key):host.getScriptFileNames?.()??[];
      openNames=new Map();
      for(const name of names){
        if(!project.getScriptInfo?.(name)?.isScriptOpen?.())continue;
        const key=realKey(name);
        if(!openNames.has(key))openNames.set(key,slash(name));
      }
      return openNames;
    }
    // The project files by the key of their base name, for the project
    // version they were listed at: the server bumps it when its root files
    // change.
    function projectFiles(){
      const version=host.getProjectVersion?.();
      if(rootNames&&version!==undefined&&rootNames.version===version)return rootNames.byBase;
      const byBase=new Map();
      for(const name of host.getScriptFileNames?.()??[]){
        const base=caseKey(path.basename(name));
        if(!byBase.has(base))byBase.set(base,[]);
        byBase.get(base).push(name);
      }
      rootNames={version,byBase};
      return byBase;
    }
    // The names triple-slash references hold files by, by the key of their
    // real path. TypeScript names a reference's file by the path it writes
    // (referenceName), with no hook, so a local module a reference names
    // takes that name before any other, wherever it is imported. Each
    // referencing file's references, by its name in the program: noted from
    // a file when its imports are resolved (so a module that references and
    // imports one file holds it once from the first build), and from every
    // file of each program built (a file with no import is never resolved),
    // dropped for a file that program does not hold. Rebuild in program
    // order so restoring a reference also restores its priority.
    const referencing=new Map(),scanned=new WeakSet();
    let references=new Map();
    function noteReferences(file,source){
      const found=new Map();
      for(const reference of source.referencedFiles??[]){
        const name=referenceName(ts,file,reference.fileName),key=realKey(name);
        if(!found.has(key))found.set(key,name);
      }
      if(found.size)referencing.set(caseKey(file),found);
      else referencing.delete(caseKey(file));
    }
    // Whether the names changed.
    function settleReferences(){
      const next=new Map();
      for(const found of referencing.values())for(const [key,name] of found)if(!next.has(key))next.set(key,name);
      const changed=next.size!==references.size||[...next].some(([key,name])=>references.get(key)!==name);
      references=next;
      return changed;
    }
    function scanReferences(program){
      if(scanned.has(program))return false;
      scanned.add(program);
      // Not an ordinary package's file: a library's is the application's.
      const {libraries,reached}=librariesIn(program);
      referencing.clear();
      for(const source of program.getSourceFiles()){
        // Classifying a file follows its real path. Only a reference can
        // contribute a name, and the previous program's names are gone.
        if(!source.referencedFiles?.length||program.isSourceFileDefaultLibrary(source)||hidden(source.fileName)||packageFile(source.fileName,libraries,reached))continue;
        noteReferences(source.fileName,source);
      }
      return settleReferences();
    }
    function heldName(real){
      const key=caseKey(real),referenced=references.get(key);
      if(referenced)return referenced;
      const listed=(projectFiles().get(caseKey(path.basename(real)))??[]).find(name=>realKey(name)===key);
      return listed?slash(listed):openFiles().get(key);
    }
    const moduleName=real=>heldName(real)??openedName(real);
    // Whether a file can be read comes from opening it (see the top of this
    // file). Every request asks it of every module the project resolved, so
    // a file found readable is opened again only once its size or one of
    // its times moved: its change time moves when its permissions do, as
    // the Surface language service takes it too (validation-cache.mjs). A
    // file that is missing, cannot be read or cannot be looked at is opened
    // on every request.
    const readable=new Map();
    function reading(file){
      const print=inputState(file);
      if(print!=='missing'&&readable.get(file)===print)return 'readable';
      readable.delete(file);
      try{fs.closeSync(fs.openSync(file,'r'));}
      catch(error){return unreadable(error)??'missing';}
      if(print!=='missing')readable.set(file,print);
      return 'readable';
    }
    // A Surface file or a module as reading it finds it now: 'missing', the
    // error that keeps it from being read, or else 'ready' for a Surface
    // file that parses, 'unparseable' for one that does not, 'readable' for a
    // module. A file the editor holds open is its buffer, as the Surface
    // language service reads it, whatever the disk says. A module is read by
    // the name the program reads it by: open, when the server holds that
    // name open (its buffer is what the program reads); otherwise from the
    // disk, as the server reads a name it holds no buffer for, even where the
    // editor holds the same file open by another name.
    function surfaceState(surface){
      const read=buffers.has(surface.key)?'readable':reading(surface.real);
      if(read!=='readable')return read;
      return load(surface)?.error?'unparseable':'ready';
    }
    const moduleState=(name,real)=>project.getScriptInfo?.(name)?.isScriptOpen?.()?'readable':reading(real);
    // A local module's name and state, one answer for its real path: the
    // state, or for a module that can be read, its name. A name that changes
    // (a file opened or closed, a project file added) is a new answer, so its
    // importers resolve again.
    function localModule(real){
      const name=moduleName(real),state=moduleState(name,real);
      return state==='readable'?name:state;
    }
    const sameState=(a,b)=>a===b||(typeof a==='object'&&typeof b==='object'&&a.code===b.code&&a.message===b.message);
    // What each resolution was decided on: the state of the file a literal
    // named, and the modules that named it. Nothing announces a permission
    // or a link that changed, so the states are read again on every request
    // for diagnostics (recheck), and a module whose target changed resolves
    // again.
    // Each importer's decisions are kept by the path as written (placed),
    // only while the importer still writes that path (forget): a path typed
    // and taken back, in a module or in a forwarded Surface buffer, leaves no
    // decision to read again on every request.
    const decisions=new Map(),placed=new Map();
    let pending=false;
    function decide(key,importer,check,name,{shared,versioned}={}){
      let decision=decisions.get(key);
      // Only different importers of the same browser declaration in one
      // versioned run can share a successful probe. Recheck always probes.
      const reuse=shared&&decision?.shared===shared&&decision.state==='readable'&&!decision.importers.has(importer);
      const state=versioned??(reuse?decision.state:check());
      if(!decision)decisions.set(key,decision={importers:new Set(),state,check});
      else if(!sameState(state,decision.state)){
        for(const other of decision.importers)if(other!==importer){invalidate(other);pending=true;}
        decision.state=state;
      }
      // A package or browser lookup belongs to one importer. Replace its
      // check on resolution even when the answer is unchanged: an edit
      // can change how the import is used without changing its name.
      if(versioned!==undefined){
        decision.check=check;
        decision.view=viewVersion;
        decision.known=knownVersion;
      }
      if(shared||decision.shared)decision.shared=shared;
      decision.importers.add(importer);
      if(!placed.has(importer))placed.set(importer,new Map());
      const keys=placed.get(importer);
      if(!keys.has(name))keys.set(name,new Set());
      keys.get(name).add(key);
      return state;
    }
    // The decisions of the paths an importer no longer writes: its places are
    // those of the source file being resolved (TypeScript resolves the names
    // of its imports and module augmentations, sometimes only some of them,
    // when it keeps the others' answers).
    let packagesRemoved=false;
    function forget(importer,sourceFile){
      const keys=placed.get(importer);
      if(!keys||!sourceFile)return;
      const written=new Set([...(sourceFile.imports??[]),...(sourceFile.moduleAugmentations??[])].filter(literal=>ts.isStringLiteralLike(literal)).map(literal=>literal.text));
      for(const [name,held] of keys){
        if(name===ownership&&sourceFile.fileName)continue;
        if(written.has(name))continue;
        if(name!==ownership&&bareSpecifier(name))packagesRemoved=true;
        keys.delete(name);
        for(const key of held){
          if([...keys.values()].some(other=>other.has(key)))continue;
          const decision=decisions.get(key);
          decision?.importers.delete(importer);
          if(decision&&!decision.importers.size)decisions.delete(key);
        }
      }
      if(!keys.size)placed.delete(importer);
    }
    function recheck(){
      // run() has checked the disk for the request. Only package outcomes
      // and browser targets depend solely on that view and known libraries.
      // Readability, links and ownership still need a fresh check.
      for(const decision of decisions.values()){
        if(decision.shared)decision.shared=undefined;
        if(decision.view===viewVersion&&decision.known===knownVersion)continue;
        const state=decision.check();
        if(decision.view!==undefined){
          decision.view=viewVersion;
          decision.known=knownVersion;
        }
        if(sameState(state,decision.state))continue;
        decision.state=state;
        for(const importer of decision.importers)invalidate(importer);
        pending=true;
      }
      if(!pending)return;
      pending=false;
      project.markAsDirty?.();
      project.refreshDiagnostics?.();
    }
    // The workspace root changed: every Surface file is named again.
    function renamed(){
      const keys=[...modules.keys()];
      modules.clear();names.clear();
      changed(keys);
    }
    function watch(surface){
      const {key,name}=surface;
      if(watchers.has(key)||!info.serverHost?.watchFile)return;
      // The project's watch options choose how, as for its own files.
      watchers.set(key,info.serverHost.watchFile(name,()=>changed([key]),ts.PollingInterval?.Medium??500,project.getWatchOptions?.()));
    }

    // Elnor libraries (component-library.mjs). VS Code's TypeScript resolves
    // the workspace's modules with the workspace's tsconfig, which knows
    // nothing of the elnor condition (and with node10 nothing of exports), so
    // the plugin answers for a bare specifier whose package is an Elnor
    // library, classified by the same code as check:project, with the
    // server's TypeScript and host, and resolved as check:project resolves
    // it: by Elnor's profile (lookUpModule), whatever the tsconfig says.
    // Ordinary packages in Node16 and NodeNext use browser conditions
    // (browserResolution). Other workspace resolvers keep their answer.
    // A library error (ELN-LIBRARY-ENTRY, ELN-LIBRARY-VERSION) that
    // check:project reports leaves the specifier unresolved, as there, so
    // what it binds is any, and it is reported at the specifier, alone.
    // check:project reports one where its module planner meets it: at a
    // value import of a Surface header, and at an import or export a
    // module keeps once TypeScript has dropped what only types use (an
    // import read only in types is elided, and resolves as any other). The
    // plugin asks the same planner, for the module it resolves, as if an
    // entry reached it: by the import itself, never by a place in a
    // generated text. In a library's module, so is a relative path to a
    // JavaScript file.
    const profile=createTypeScriptOptions(ts);
    // The disk as the server sees it, for the classifier, the planner and
    // the names of library files: a module open in the editor is its
    // buffer, as the program reads it.
    // A package's manifest is read once while its size, its modification
    // time and its change time stay the same (manifests): a request with no
    // change on disk reads none again, however often the classifier asks.
    // The change time moves when only its permissions do, so a manifest
    // that can no longer be read is read again, and found unreadable.
    const manifests=new Map();
    // A manifest decides how a bare import classifies, and the server
    // watches no path the plugin reads for its own resolution: each manifest
    // the plugin reads, and every path the classification read or looked for
    // (watchInputs: the candidates of the package resolutions, the files a
    // walk for Surface files read, a runtime file a package's import runs
    // at), is watched through the server host, as a Surface file is (watch).
    // A change to one alone starts a new run and reads every decision again
    // (recheck), which asks the editor for diagnostics again where one
    // changed.
    const libraryWatchers=new Map();
    let retiring;
    function watchLibraryInput(file){
      const key=caseKey(path.resolve(file));
      retiring?.delete(key);
      if(libraryWatchers.has(key)||!info.serverHost?.watchFile)return;
      libraryWatchers.set(key,info.serverHost.watchFile(file,()=>{
        if(!instances.has(instance))return;
        requests++;
        run();
        recheck();
        // A manifest can switch between two valid entries. No diagnostic
        // refresh follows in that case, so update the watches here too.
        if(retiring)watchInputs();
      },ts.PollingInterval?.Medium??500,project.getWatchOptions?.()));
    }
    function watchInputs(){
      for(const file of diskView.inputs?.keys()??[])watchLibraryInput(file);
      if(!retiring)return;
      for(const key of retiring){
        // The project root can have been checked while getProgram built
        // the project, before we started rebuilding the package inputs.
        if(path.basename(key)==='package.json'&&ownedRoots.get(caseKey(path.dirname(key)))?.request===requests)continue;
        libraryWatchers.get(key)?.close();
        libraryWatchers.delete(key);
        manifests.delete(key);
      }
      retiring=undefined;
    }
    function manifestText(file){
      watchLibraryInput(file);
      const absolute=path.resolve(file),state=inputState(absolute);
      if(state==='missing')return host.readFile(file);
      const key=caseKey(absolute),kept=manifests.get(key);
      if(kept?.state===state)return kept.text;
      const text=host.readFile(file);
      manifests.set(key,{state,text});
      return text;
    }
    const libraryHost={
      fileExists:queryLookup(file=>host.fileExists(file)),
      readFile:file=>{
        const open=openFiles().get(realKey(file)),snapshot=open&&original.snapshot(open);
        if(snapshot)return snapshot.getText(0,snapshot.getLength());
        return path.basename(file)==='package.json'?manifestText(file):host.readFile(file);
      },
      directoryExists:host.directoryExists&&queryLookup(directory=>host.directoryExists(directory)),
      getDirectories:host.getDirectories&&(directory=>host.getDirectories(directory)),
      realpath:queryLookup(file=>host.realpath?host.realpath(file):sourcePath(file)),
      getCurrentDirectory:()=>host.getCurrentDirectory(),
      useCaseSensitiveFileNames:()=>ts.sys.useCaseSensitiveFileNames,
    };
    // A run, as check:project has one: a library cache and a module planner
    // for a project version, and anew for each request for diagnostics,
    // which reads every decision again (recheck). A probe cache of the run
    // classifies what records no library of it (a name in an ordinary
    // package's file).
    // What a bare import classifies as is a fact of the disk, kept across
    // runs in one view of it (diskView: each manifest, where each name is
    // installed, how each import classified, the walks for Surface files,
    // component-library.mjs), which every run's caches share. The server
    // tells of no change inside a package, so each run first compares every
    // path the view read or looked for with the disk (inputsChanged, a stat
    // of each), and starts a new view where one moved: a request with
    // nothing changed classifies nothing again. viewVersion counts the
    // views.
    let diskView={store:new Map(),checked:true},viewVersion=0;
    let runKey,runLibraries,runPlanner,runManifests,runProbe,browserLookups,browserPaths,requests=0;
    // Rebuild the watched paths from the new view. Several imports may
    // share an input, so close unused watchers only after rechecking them.
    function resetView(){
      retiring=new Set(libraryWatchers.keys());
      diskView={store:new Map(),checked:true};
      viewVersion++;
    }
    function run(){
      const version=host.getProjectVersion?.();
      const key=`${version??''}:${requests}`;
      if(key!==runKey){
        runKey=key;
        if(inputsChanged(diskView))resetView();
        diskView.project=projectFor;
        browserLookups=version===undefined?undefined:new WeakMap();
        browserPaths=new WeakMap();
        // The known libraries answer from the same view: whether a
        // reference leaves a library is decided once in it (escapeOf).
        shareSurfaceWalks(known,diskView);
        runLibraries=shareSurfaceWalks(new Map(),diskView);runPlanner=undefined;runManifests=new Map();runProbe=shareSurfaceWalks(new Map(),diskView);
        seed();
      }
      return runLibraries;
    }
    // The libraries the Surface headers import (sentLibraries), classified
    // in the run as check:project classifies a header's import: one that
    // is a valid library import is a library of the run (the planner's and
    // the escape test's) and a known one, whether or not a module imports
    // it. seeded: each such import's library in the run, with its Surface
    // file's root.
    let seeded=[];
    function seed(){
      seeded=sentLibraries.map(({specifier,from,root})=>{
        let found;
        try{found=classifySpecifier(specifier,from,{ts,host:libraryHost,cache:runLibraries});}catch(error){log(error.stack??String(error));}
        if(found?.kind!=='library'||found.own)return undefined;
        learn(found);
        return {packageDir:found.packageDir,packageName:found.packageName,root};
      });
    }
    // What is known as a library is what the projects reach now (known):
    // the libraries the Surface headers import (seeded) and those the
    // program's own modules import (holders: by importer, the library each
    // name it writes resolved to, {file, names}). One that neither reaches
    // any more leaves (reconcile): its header import or its module import
    // was removed, or it is no longer installed.
    // Whether a module is a library's is read when the server resolves it,
    // so a module resolved before its library was known, or while one that
    // has left was, resolves again at the next request (fresh: those
    // libraries' directories; plain: the modules resolved as no library's,
    // by importer, each with its real path).
    const holders=new Map(),plain=new Map(),holdersSettled=new WeakSet();
    let fresh=[];
    function learn({packageDir,packageName}){
      if(known.has(packageDir))return;
      known.set(packageDir,{library:{packageDir,packageName}});knownVersion++;
      const inside=packageDir+path.sep;
      for(const real of plain.values())if(real.startsWith(inside)){fresh.push(packageDir);break;}
    }
    function hold(file,name,packageDir){
      const importer=caseKey(file),held=holders.get(importer);
      if(packageDir===undefined){
        if(held?.names.delete(name)&&!held.names.size)holders.delete(importer);
      }
      else if(held)held.names.set(name,packageDir);
      else holders.set(importer,{file,names:new Map([[name,packageDir]])});
    }
    // An importer the program no longer holds, or that no longer writes
    // the name, holds nothing by it, and what was decided for the name is
    // not read again (forget): the server asks nothing about a module
    // that has no import left, so this is read from the program, once for
    // each, before the decisions are.
    function settleHolders(program){
      if(holdersSettled.has(program))return;
      holdersSettled.add(program);
      // An ordinary package never enters holders. TypeScript may skip
      // resolution entirely when a file loses its last import or leaves.
      for(const [importer,keys] of placed){
        if(holders.has(importer))continue;
        if(![...keys.keys()].some(name=>name!==ownership&&bareSpecifier(name)))continue;
        forget(importer,program.getSourceFile(importer)??{imports:[]});
      }
      for(const [importer,{file,names}] of [...holders]){
        const source=program.getSourceFile(file);
        const written=new Set((source?.imports??[]).filter(literal=>ts.isStringLiteralLike(literal)).map(literal=>literal.text));
        for(const name of [...names.keys()])if(!written.has(name))names.delete(name);
        if(!names.size)holders.delete(importer);
        forget(importer,source??{imports:[]});
      }
    }
    function reconcile(){
      if(!known.size)return;
      const reached=new Set(seeded.filter(Boolean).map(library=>library.packageDir));
      for(const {names} of holders.values())for(const packageDir of names.values())reached.add(packageDir);
      for(const packageDir of [...known.keys()]){
        if(reached.has(packageDir))continue;
        known.delete(packageDir);knownVersion++;
        fresh.push(packageDir);
      }
    }
    const planner=()=>{run();return runPlanner??=createModulePlanner(libraryHost,{libraries:runLibraries});};
    // Every library a classification found, by its real directory: a
    // library's file carries no package identity in a resolution (held). A
    // package that is no longer a library's (its manifest lost the elnor
    // condition) leaves it at the next request (stillLibrary).
    // knownVersion counts its changes.
    const known=new Map();
    let knownVersion=0;
    // Whether a module is an ordinary package's (packageFile: its real path
    // is under node_modules, and it is no known library's), whose .eln paths
    // stay unresolved, as check:project leaves them. Decided from the real
    // path alone, by the one test every tool uses.
    // What is under node_modules is asked from the module's own project
    // (packagePath, runProject), the one answer every tool gives: the root
    // the Surface language service gives the module, that of the run it
    // belongs to (projectRoots); for a module no Surface file reaches, the
    // nearest project the extension sent that it is no package's file of
    // (nearestProject); and with none sent, or for a file every project
    // takes for a package's, the TypeScript project's own directory. The
    // folder the editor opened decides nothing: an application kept under
    // some node_modules path is the application, whether that folder or
    // one above it was opened.
    // The TypeScript project's directory, {given, real}, its real path
    // looked up once.
    let projectKept;
    function projectPlace(){
      const at=host.getCurrentDirectory?.();
      if(projectKept?.at!==at){
        let real;
        try{real=at&&sourcePath(at);}catch{real=at&&path.resolve(at);}
        projectKept={at,given:at&&path.resolve(at),real};
      }
      return projectKept;
    }
    function projectFor(real){
      const run=projectRoots.size?projectRoots.get(caseKey(real)):undefined;
      if(run!==undefined)return realRoot(run);
      return nearestProject(real,sentProjects.real,projectPlace().real);
    }
    // Whether a path as the program holds it, not yet its real path, is a
    // package's file for every project it could be asked from: the first
    // question of a module, with nothing read.
    const packagePlace=place=>place.includes('node_modules')&&packagePath(place,nearestProject(place,sentProjects.given,projectPlace().given));
    // A cache that answers for the module's project (packageFile reads it
    // there).
    const forProject=cache=>{surfaceWalksOf(cache).project=projectFor;return cache;};
    // How a reference of a library's file leaves its package, by the one
    // test of every tool (libraryEscape), with the run's view of the disk
    // and the server's TypeScript. reference: a triple-slash reference's
    // path.
    const escapeOf=(name,from,reference=false)=>{run();return libraryEscape(name,from,{cache:known,host:libraryHost,ts,reference});};
    const packageModule=file=>packageFile(file,forProject(known));
    function stillLibrary(packageDir){
      run();
      if(!runManifests.has(packageDir)){
        let manifest;
        try{manifest=JSON.parse(libraryHost.readFile(path.join(packageDir,'package.json'))??'');}catch{}
        runManifests.set(packageDir,isLibraryPackage(manifest));
      }
      if(!runManifests.get(packageDir)&&known.delete(packageDir))knownVersion++;
      return runManifests.get(packageDir);
    }
    // The root of the project a file that is no library's belongs to, as
    // check:project names a library's files from its entry's project root:
    // the root the Surface language service gives it (projectRoots), or,
    // for a module no Surface file reaches, the nearest directory above it
    // that holds a package.json, as check:project run from it would have.
    function rootOf(file){
      const place=path.resolve(file);
      if(projectRoots.size){
        let key;
        try{key=realKey(file);}catch{key=caseKey(place);}
        if(projectRoots.has(key))return projectRoots.get(key);
      }
      return scopeRoot(place);
    }
    // What a request reads to decide whose the modules are is read once for
    // each directory, however many modules it holds: kept for the request.
    const perRequest=()=>{
      let request=-1;const kept=new Map();
      return ()=>{if(request!==requests){request=requests;kept.clear();}return kept;};
    };
    // The nearest directory, a directory itself or one above it, that holds
    // a package.json (projectRoot), each directory on the way asked once a
    // request; null where none does.
    const scopes=perRequest();
    function packageScope(directory){
      const kept=scopes();
      if(kept.has(directory))return kept.get(directory);
      const parent=path.dirname(directory);
      const found=fs.existsSync(path.join(directory,'package.json'))?directory:parent===directory?null:packageScope(parent);
      kept.set(directory,found);
      return found;
    }
    const scopeRoot=place=>{const directory=path.dirname(place);return packageScope(directory)??directory;};
    // Whether a project is Elnor's, of the root check:project would give a
    // module (rootOf), decided for a module of it by a few reads, whatever
    // the size of the workspace; the plugin never walks a directory tree
    // nor watches a directory. Any of:
    // - the extension found a Surface file of that project in the editor's
    //   index (surfaceRoots), wherever in the project it is;
    // - an elnor.json in the root;
    // - the root's package.json names Elnor as a dependency;
    // - a Surface file the plugin already knows is of that project: one the
    //   program resolved, an unsaved one or a root the extension forwarded;
    // - a Surface file in the module's own directory or one above it, up to
    //   the root: only those directories are listed, never one below;
    // - the module itself imports a Surface file by its path (surfaceImporters).
    // Without the extension's roots, a project whose Surface files are all
    // elsewhere, with neither mark, is Elnor's only for the modules they
    // reach (adoptedBy) and for the modules that reach them. Read once for
    // each request, as the plugin's other answers from the disk are.
    const listed=new Map(),ownedRoots=new Map();
    function listsSurface(directory){
      const key=caseKey(directory),kept=listed.get(key);
      if(kept?.request===requests)return kept.found;
      let found=false;
      try{found=fs.readdirSync(directory,{withFileTypes:true}).some(entry=>entry.isFile()&&surfaceFile(entry.name));}catch{}
      listed.set(key,{request:requests,found});
      return found;
    }
    const rootKeyOf=file=>caseKey(scopeRoot(path.resolve(file)));
    function markedRoot(root){
      const key=caseKey(root),kept=ownedRoots.get(key);
      if(kept?.request===requests)return kept.found;
      let found=fs.existsSync(path.join(root,'elnor.json'));
      if(!found){
        try{
          const manifest=JSON.parse(libraryHost.readFile(path.join(root,'package.json'))??'');
          found=['dependencies','devDependencies','peerDependencies','optionalDependencies'].some(field=>manifest?.[field]&&typeof manifest[field]==='object'&&Object.hasOwn(manifest[field],ELNOR_PACKAGE_NAME));
        }catch{}
      }
      found||=directoryKeys(root).some(known=>surfaceRoots.has(known)||reachedRoots.has(known))
        ||[...modules.values()].some(surface=>rootKeyOf(surface.real)===key)||[...buffers.keys()].some(buffer=>rootKeyOf(buffer)===key);
      ownedRoots.set(key,{request:requests,found});
      return found;
    }
    // root: the module's project root by its path (scopeRoot), so the
    // answer is one for a directory, found once a request.
    const besides=perRequest();
    function surfaceRoot(root,file){
      const from=path.dirname(path.resolve(file)),kept=besides();
      if(kept.has(from))return kept.get(from);
      let found=markedRoot(root);
      const top=caseKey(root);
      for(let directory=from;!found;directory=path.dirname(directory)){
        found=listsSurface(directory);
        if(caseKey(directory)===top||path.dirname(directory)===directory||!caseKey(directory).startsWith(top))break;
      }
      kept.set(from,found);
      return found;
    }
    // A module's real path, for what is kept by one (the roots the editor
    // sent, the known libraries, what an Elnor module imports). Looked up
    // when the module is first asked about, and again once the real path of
    // the directory that anchors it changed, which is asked once a request:
    // the module's own directory, or, for a path under node_modules, its
    // package's, where the server resolves many files of one package. A
    // request with nothing changed looks up no module's real path.
    const anchors=perRequest(),reals=new Map(),inPackages=/[\\/]node_modules[\\/]/;
    function anchorOf(place){
      if(!inPackages.test(place))return path.dirname(place);
      const parts=place.split(/[\\/]/),at=parts.lastIndexOf('node_modules');
      if(at>=parts.length-2)return path.dirname(place);
      return parts.slice(0,at+(parts[at+1].startsWith('@')&&at<parts.length-3?3:2)).join(path.sep);
    }
    function realOf(place){
      const anchor=anchorOf(place),kept=anchors();
      if(!kept.has(anchor)){let real;try{real=sourcePath(anchor);}catch{real=anchor;}kept.set(anchor,real);}
      const now=kept.get(anchor),held=reals.get(place);
      if(held?.anchor===now)return held.real;
      let real;
      try{real=sourcePath(place);}catch{real=place;}
      reals.set(place,{anchor:now,real});
      return real;
    }
    // The real paths of modules the program no longer holds are dropped,
    // once for each program (which is never held here).
    const realsSettled=new WeakSet();
    function settleReals(program){
      if(realsSettled.has(program))return;
      realsSettled.add(program);
      for(const place of [...reals.keys()])if(!program.getSourceFile(place))reals.delete(place);
    }
    // What each Elnor module imports, by the importer's key: {file, targets},
    // targets being the key of the real path each specifier resolved to.
    // check:project checks whatever an entry reaches, a linked package's
    // module and a package's declaration file included, so a module an
    // Elnor module imports is Elnor's to answer for, wherever it lives
    // (adoptedBy), while the import is there: an importer's record follows
    // what it writes now (settleAdoptions), and goes with the importer.
    const adoptions=new Map();
    let adopters;
    function adoptedBy(key,seen){
      if(!adopters){
        adopters=new Map();
        for(const [importer,{targets}] of adoptions)for(const target of targets.values()){
          if(!adopters.has(target))adopters.set(target,new Set());
          adopters.get(target).add(importer);
        }
      }
      for(const importer of adopters.get(key)??[]){
        const from=adoptions.get(importer);
        if(from&&!seen.has(importer)&&elnorFile(from.file,seen))return true;
      }
      return false;
    }
    function adopt(importer,containingFile,name,resolved){
      const file=resolved?.resolvedFileName;
      let key;
      try{key=file&&surfaceOf(file)===undefined?caseKey(resolvedPath(resolved)):undefined;}catch{}
      let from=adoptions.get(importer);
      if(!key){if(from?.targets.delete(name))adopters=undefined;return;}
      if(!from)adoptions.set(importer,from={file:containingFile,targets:new Map()});
      if(from.targets.get(name)!==key){from.targets.set(name,key);adopters=undefined;}
    }
    // The records of importers the program no longer holds, and of
    // specifiers an importer no longer writes, are dropped: the server asks
    // nothing of a module that lost its last import.
    function settleAdoptions(program){
      for(const [importer,from] of adoptions){
        const source=program.getSourceFile(from.file);
        if(!source){adoptions.delete(importer);adopters=undefined;continue;}
        const written=new Set([...(source.imports??[]),...(source.moduleAugmentations??[])].filter(literal=>ts.isStringLiteralLike(literal)).map(literal=>literal.text));
        for(const name of [...from.targets.keys()])if(!written.has(name)){from.targets.delete(name);adopters=undefined;}
      }
    }
    // Whether a module is one Elnor answers for: a Surface file's contract
    // module, a module of a project Elnor owns (surfaceRoot), one the
    // workspace's Surface files reach (projectRoots), or one an Elnor module
    // imports (adoptedBy). seen: the importers already asked, on the way.
    // A file under node_modules, by its real path, is decided with no read
    // there, no manifest and no directory: the server resolves the
    // declaration files of every package, in every workspace. It is Elnor's
    // as a library's source the plugin knows (known), or as what an Elnor
    // module imports.
    // Whether the module's project is Elnor's is asked first, by the path
    // the program holds the module by, once a request for its directory
    // (surfaceRoot). A module of a project that is not, where nothing is
    // kept by a real path (no root sent, no library known, nothing an Elnor
    // module imports), is the server's with no more asked: in a workspace
    // that is not Elnor's, a request costs what its modules' directories
    // cost to read, whatever the number of modules.
    const surfaceImporters=new Set();
    function elnorFile(file,seen=new Set()){
      if(surfaceOf(file)!==undefined||surfaceFile(file)||surfaceImporters.has(caseKey(file)))return true;
      const place=path.resolve(file),owned=packagePlace(place)?undefined:surfaceRoot(scopeRoot(place),place);
      if(owned===false&&!projectRoots.size&&!known.size&&!adoptions.size)return false;
      const real=realOf(place),key=caseKey(real);
      if(projectRoots.has(key))return true;
      if(real.includes('node_modules')&&packagePath(real,projectFor(real))?!!libraryOf(real,{cache:known}):owned??surfaceRoot(scopeRoot(place),place))return true;
      seen.add(caseKey(file));
      return adoptedBy(key,seen);
    }
    // The library errors check:project reports in a module, by the name
    // the specifier writes (libraryRefusals): {code, message, starts},
    // starts being where the text of each specifier it reports is.
    function moduleRefusals(real){
      const found=new Map();
      for(const [name,errors] of libraryRefusals(planner().errors(real),real))found.set(name,{code:errors[0].code,message:errors[0].message,starts:errors.map(error=>error.start)});
      return found;
    }
    // The library error check:project reports at a Surface header's import
    // of name: one that projection reads as a value.
    function headerRefusal(surface,name){
      const entry=load(surface),ir=entry?.ir;
      const imports=ir?.imports.filter(imp=>imp.path===name)??[];
      if(!imports.length)return undefined;
      entry.runtime??=runtimeModulePaths(projectSurface(ir.source,ir.filename));
      if(!entry.runtime.has(name))return undefined;
      const resolved=planner().resolve(name,ir.filename,imports[0].binding);
      return libraryError(resolved)?{code:resolved.code,message:resolved.message,starts:imports.map(imp=>imp.pathSpan.start)}:undefined;
    }
    // What a name a module or a Surface header (surface) writes is to Elnor
    // now: {state} names the answer, for the decision kept of it.
    // - 'package': no library's;
    // - a library import, {found};
    // - a library error check:project reports there, {found, refusal};
    // - a library error it does not report (an import only types read),
    //   {found}, resolved by Elnor's profile as check:project resolves it;
    // - in a library's module, a relative path to JavaScript, {refusal}
    //   where check:project reports it, else 'module'.
    // In a package's file (packageModule), which the application does not
    // compile, a library's name is resolved by Elnor's profile, as
    // check:project resolves it, and nothing more: no refusal, and no library
    // of the program ({found, plain}). Every package a name reaches is noted.
    // commonjs(): whether the import is a require() of the module (its
    // resolution mode under Elnor's profile), which check:project never
    // refuses: TypeScript resolves it apart from the module's imports of the
    // name. It is asked only where a refusal could follow.
    // typeOnly(): whether every import of the name the module writes is one
    // only types read by its syntax (import type, export type, an import
    // type), which the build never bundles.
    // declaration: whether the module is a declaration file, whose imports
    // the planner never plans. What refuses a module's literal is the one
    // rule of every tool (literalRefusal).
    function libraryOutcome(name,containingFile,surface,commonjs=()=>false,typeOnly=()=>false,declaration=false){
      const from=surface?surface.real:sourcePath(containingFile);
      if(!surface&&packageModule(from)){
        if(/^\.\.?\//.test(name))return {state:'module'};
        run();
        const found=classifySpecifier(name,from,{ts,host:libraryHost,cache:runProbe,surface:false});
        return !found||found.kind==='package'?{state:'package'}:{state:`plain:${found.kind}`,found,plain:true};
      }
      const refused=found=>literalRefusal(name,found,{declaration,commonjs,inLibrary:()=>!!libraryOf(from,{cache:known}),refusals:()=>moduleRefusals(from)});
      // A reference by which a library's file leaves its package is refused
      // at every place the file writes it, however it is written (an
      // import type expression, a declaration file's import) and whatever
      // names it (a path, a name of the package's "imports", the library's
      // own name), as check:project decides it from what the file resolves.
      const escape=surface?undefined:escapeOf(name,from);
      if(escape)return {state:`refused:${escape.code}:${escape.message}:`,refusal:{code:escape.code,message:escape.message,starts:null}};
      if(/^\.\.?\//.test(name)){
        const refusal=surface?undefined:refused()?.refused;
        return refusal?{state:`refused:${refusal.code}:${refusal.message}:${refusal.starts}`,refusal}:{state:'module'};
      }
      const found=classifyImport(name,from,{ts,host:libraryHost,cache:run()});
      // A name TypeScript resolves to no module under Elnor's profile
      // (untyped) is resolved by that profile, to nothing, whatever the
      // workspace's tsconfig would make of it (paths, baseUrl): Elnor's
      // resolution is the profile's in check:project and the build, so in
      // the editor too ({found, profile}).
      const ordinary=found?.untyped?{state:'untyped',found,profile:true}:{state:'package'};
      if(!found||found.kind==='package')return ordinary;
      if(found.kind==='library'){
        // The application's own package (own) is no library of the program.
        if(!found.own)learn(found);
        return {state:`library:${found.file}`,found};
      }
      // An ordinary package that leads to a Surface file is refused at every
      // import of its name, one only types read included, in a header as in
      // a module, in every mode, as check:project refuses it; so is a
      // self-name whose exports give the subpath no target (refusesEveryImport).
      // An ordinary package the build cannot resolve at runtime is refused
      // where check:project's planner bundles it, as a library's error is;
      // elsewhere it is an ordinary package. An import only types read, by its syntax, is never
      // bundled: the planner need not be asked.
      if(found.runtime&&!surface&&typeOnly())return ordinary;
      const every={code:found.code,message:found.message,starts:null},told=surface?undefined:refused(found);
      let refusal=surface?refusesEveryImport(found)?every:headerRefusal(surface,name):told?.every?every:told?.refused;
      if(found.runtime&&!refusal)return ordinary;
      // A name nothing provides (absent) is reported where the planner
      // refuses it and holds no other literal (refusedSites): an import of
      // it the planner does not refuse keeps TS2307, as in check:project.
      if(refusal&&found.absent)refusal={...refusal,absent:true};
      return refusal?{state:`refused:${refusal.code}:${refusal.message}:${refusal.starts}`,found,refusal}:{state:`kept:${found.code}`,found};
    }
    // The resolution a program holds for a literal of one of its files.
    function resolutionAt(program,source,literal){
      const mode=ts.getModeForUsageLocation(source,literal,program.getCompilerOptions());
      // Program.getResolvedModule appeared in TypeScript 5.3; before it, a
      // source file held its resolutions.
      return program.getResolvedModule?program.getResolvedModule(source,literal.text,mode):source.resolvedModules?.get(literal.text,mode);
    }
    // A program's libraries, as a run's library cache records them: those
    // its resolutions resolved as a library's (elnorLibrary), and the files
    // its roots reach (reachedFiles), a library's file being the
    // application's source only when they reach it (packageFile). Each is
    // the answer of the resolution that made it, so a program another
    // reused resolutions for holds the same.
    const programLibraries=new WeakMap();
    function librariesIn(program){
      let found=programLibraries.get(program);
      if(found?.rootsVersion===rootsVersion)return found;
      const list=new Map(),importers=new Map();
      for(const source of program.getSourceFiles()){
        if(program.isSourceFileDefaultLibrary(source))continue;
        for(const literal of [...(source.imports??[]),...(source.moduleAugmentations??[])]){
          if(!ts.isStringLiteralLike(literal))continue;
          const library=resolutionAt(program,source,literal)?.elnorLibrary;
          if(!library)continue;
          if(!list.has(library.packageDir)){list.set(library.packageDir,library);importers.set(library.packageDir,new Set());}
          importers.get(library.packageDir).add(source.fileName);
        }
      }
      // And the libraries the Surface headers import (seed), each reached
      // by its Surface file's project.
      run();
      const headers=new Map();
      for(const library of seeded){
        if(!library)continue;
        const {packageDir,packageName,root}=library;
        if(!list.has(packageDir)){
          const version=runLibraries.get(packageDir)?.manifest?.version;
          list.set(packageDir,{packageDir,packageName,version:typeof version==='string'?version:undefined});
        }
        if(!headers.has(packageDir))headers.set(packageDir,[]);
        headers.get(packageDir).push({root});
      }
      const libraries=forProject(libraryCache([...list.values()]));
      // A library's files are named from the first by path (logicalKey) of
      // the roots of the projects that reach the library: a project's own
      // module reaches it with its root (rootOf), a library's module with
      // that library's. Libraries that import each other take their roots
      // from one another until none changes.
      const roots=new Map(),owners=new Map();
      for(const [packageDir,files] of importers)owners.set(packageDir,[...files].map(file=>{
        const owner=libraryOf(sourcePath(file),{cache:libraries});
        return owner?{library:owner.packageDir}:{root:rootOf(file)};
      }));
      for(const [packageDir,reachers] of headers)owners.set(packageDir,[...(owners.get(packageDir)??[]),...reachers]);
      const before=(a,b)=>b===undefined||logicalKey(a)<logicalKey(b);
      for(let changed=true;changed;){
        changed=false;
        for(const [packageDir,reachers] of owners)for(const reacher of reachers){
          const root=reacher.root??roots.get(reacher.library);
          if(root!==undefined&&before(root,roots.get(packageDir))){roots.set(packageDir,root);changed=true;}
        }
      }
      found={libraries,roots,rootsVersion,reached:libraries.size?reachedFiles(ts,program):undefined};
      programLibraries.set(program,found);
      return found;
    }
    // How a file's messages name a library's files, as check:project names
    // them from its entry's project root (libraryNames): the root of the
    // project the file is in, or for a library's file, of the project that
    // reached the library (rootOf, kept with its resolution). Undefined where
    // the program holds no library.
    function namesFor(program,file){
      const {libraries,roots}=librariesIn(program);
      if(!libraries.size)return undefined;
      const library=libraryOf(sourcePath(file),{cache:libraries});
      let key;
      try{key=realKey(file);}catch{key=caseKey(path.resolve(file));}
      const root=library?projectRoots.get(key)??roots.get(library.packageDir):rootOf(file);
      return libraryNames(libraries,root??path.dirname(path.resolve(file)),{host:libraryHost});
    }
    // An outcome Elnor could not find is logged, never thrown into the
    // server's resolution: the name keeps the server's answer.
    // The library an importer reaches by the name is noted with each
    // outcome (hold): a library import the application's own, and none in
    // a package's file.
    function outcomeOf(name,containingFile,surface,commonjs,typeOnly,declaration){
      let answer;
      try{answer=libraryOutcome(name,containingFile,surface,commonjs,typeOnly,declaration);}
      catch(error){log(error.stack??String(error));answer={state:'package'};}
      const found=answer.found;
      hold(containingFile,name,found?.kind==='library'&&!found.own&&!answer.plain?found.packageDir:undefined);
      return answer;
    }
    // Direct lookups for headers, linked libraries and hosts without a
    // resolver do not go through tsserver's package cache.
    const lookupHost=Object.create(host,{readFile:{value:queryReader((...args)=>host.readFile(...args))}});
    const union=(a=[],b=[])=>[...new Set([...a,...b])];
    // Node16 and NodeNext add "node" even when the workspace asks for
    // "browser". Use the same package lookup as check:project, retaining
    // workspace paths and the literal's import or require mode. Record the
    // probes the server did not make so a new browser target invalidates
    // the importer even when its package classification stays the same.
    // A bare import starts at the importer's real directory. Share only
    // that lookup within a versioned run. Keep each importer's own
    // decision and the places its server resolution watches.
    function browserLookup(name, from, mode, options) {
      const libraries = run();
      let answers = browserLookups?.get(options);
      if (browserLookups && !answers) {
        answers = new Map();
        browserLookups.set(options, answers);
      }
      const key = JSON.stringify([path.dirname(from), mode, name]);
      if (answers?.has(key)) return answers.get(key);
      const settings = {...options, customConditions:union(options.customConditions, ['browser'])};
      const answer = lookUpModule(name, from, settings, classificationHost(libraryHost, libraries), mode, ts);
      answers?.set(key, answer);
      return answer;
    }
    // The external module object is shared by importers of this exact
    // lookup. A preserved link or a local path still needs a fresh check.
    function resolvedPath(resolved) {
      return browserPaths.get(resolved)?.real ?? sourcePath(resolved.resolvedFileName);
    }
    const browserTarget = result => result.resolvedModule?.resolvedFileName ?? 'unresolved';
    function browserResolution(result, name, from, importer, mode, options) {
      const lookup = () => browserLookup(name, from, mode, options);
      const answer = lookup();
      decide(`browser:${importer}:${mode}:${name}`, importer, () => browserTarget(lookup()), name, {versioned:browserTarget(answer)});
      const resolved = answer.resolvedModule;
      if (resolved?.isExternalLibraryImport && !options.preserveSymlinks && !browserPaths.has(resolved)) {
        browserPaths.set(resolved, {real:sourcePath(resolved.resolvedFileName)});
      }
      return {...answer, failedLookupLocations:union(result?.failedLookupLocations, answer.failedLookupLocations),
        affectingLocations:union(result?.affectingLocations, answer.affectingLocations)};
    }
    // Whether every place a module writes a name is one only types read by
    // its syntax: an import or export declaration marked type, an import
    // type, or a JSDoc @import tag.
    function typeOnlyImports(sourceFile,name){
      const literals=[...(sourceFile.imports??[])].filter(literal=>ts.isStringLiteralLike(literal)&&literal.text===name);
      return literals.length>0&&literals.every(literal=>{
        const parent=literal.parent;
        if(ts.isImportDeclaration(parent))return !!parent.importClause?.isTypeOnly;
        if(ts.isExportDeclaration(parent))return !!parent.isTypeOnly;
        if(ts.isJSDocImportTag?.(parent))return true;
        return ts.isLiteralTypeNode(parent)&&ts.isImportTypeNode(parent.parent);
      });
    }
    // A resolution with no package identity: two copies of a library are two
    // libraries, each checked from its own files, where TypeScript would
    // take two installed copies of one name and version for one file
    // (heldModule, as check:project holds them).
    const unidentified=({packageId,...resolved})=>resolved;
    // The resolution of a library's name, from what the server answered
    // (result) and what the outcome says. The places Elnor's lookup looked
    // at are returned too, but the server watches only its own: a decision
    // reads the outcome again on every request for diagnostics (recheck).
    function libraryResolution(answer,literal,from,mode,surface,result){
      const name=literal.text;
      if(answer.refusal)return {resolvedModule:undefined,failedLookupLocations:result?.failedLookupLocations??[],affectingLocations:union(result?.affectingLocations,answer.found?.packageDir?[path.join(answer.found.packageDir,'package.json')]:[]),
        elnorRefused:answer.refusal};
      if(!answer.found)return result;
      // A header already resolved by Elnor's profile, in import mode.
      const looked=surface?result:lookUpModule(name,from,profile,lookupHost,mode,ts);
      const recorded=answer.found.kind==='library'&&!answer.plain&&!answer.found.own;
      const resolution={...looked,resolvedModule:looked.resolvedModule&&(recorded?unidentified(looked.resolvedModule):looked.resolvedModule),
        failedLookupLocations:union(result?.failedLookupLocations,looked.failedLookupLocations),affectingLocations:union(result?.affectingLocations,looked.affectingLocations)};
      if(recorded){
        const {packageDir,packageName}=answer.found,version=runLibraries.get(packageDir)?.manifest?.version;
        resolution.elnorLibrary={packageDir,packageName,version:typeof version==='string'?version:undefined};
      }
      return resolution;
    }

    // A file that check:project's program cannot load stays unresolved, as it
    // does there: a local module or a package file that exists but cannot be
    // read (which the server would read as an empty script), and a Surface
    // file that is missing, cannot be read or does not parse. TypeScript then
    // says "Cannot find module" at the specifier, which Elnor's diagnostic
    // there replaces (graphSites), and what the specifier binds is any: no
    // error follows from it. A file the editor holds open is read. Each
    // resolution looks up a real path once.
    host.resolveModuleNameLiterals=(literals,containingFile,redirected,options,sourceFile,reused)=>sameRealPaths(()=>{
      // A Surface file's header is ESM, as the build loads it: the server's
      // resolution is asked about it as an ESM file (TypeScript gives an .eln
      // file no format, which resolves as require() does), so that what it
      // watches for the header is what import mode looks up. What each path
      // resolves to is what check:project's projection resolves it to: the
      // same function (resolveModule), from the Surface file's real path,
      // under Elnor's own profile, in import mode, whatever the workspace's
      // tsconfig says, so a header types alike in every tool.
      // header: the Surface file whose contract module this is, if it is one.
      const header=surfaceOf(containingFile),importer=caseKey(containingFile);
      // The libraries the Surface headers import are known before the
      // first module is asked whether it is one's (seed).
      run();
      openNames=undefined;
      settled.add(importer);
      forget(importer,sourceFile);
      // A module of no project Elnor owns keeps the server's resolution,
      // untouched; whether it is one is read again on every request for
      // diagnostics, as a project becomes Elnor's with its first Surface
      // file.
      // A module that names a Surface file says so itself.
      if([...(sourceFile?.imports??literals)].some(literal=>ts.isStringLiteralLike(literal)&&surfaceSpecifier.test(literal.text)))surfaceImporters.add(importer);
      else surfaceImporters.delete(importer);
      if(decide(`elnor:${importer}`,importer,()=>elnorFile(containingFile)?'elnor':'plain',ownership)!=='elnor'){
        if(adoptions.delete(importer))adopters=undefined;
        return original.resolve?original.resolve(literals,containingFile,redirected,options,sourceFile,reused)
          :literals.map(literal=>ts.resolveModuleName(literal.text,containingFile,options,host,undefined,redirected,ts.getModeForUsageLocation(sourceFile,literal,options)));
      }
      if(sourceFile&&!header){noteReferences(containingFile,sourceFile);settleReferences();}
      const asWritten=header&&sourceFile?Object.create(sourceFile,{impliedNodeFormat:{value:ts.ModuleKind.ESNext}}):sourceFile;
      let results=original.resolve?original.resolve(literals,containingFile,redirected,options,asWritten,reused)
        :literals.map(literal=>ts.resolveModuleName(literal.text,containingFile,options,lookupHost,undefined,redirected,ts.getModeForUsageLocation(asWritten,literal,options)));
      if(header){
        const lookUp=name=>lookUpModule(name,header.real,profile,lookupHost,ts.ModuleKind.ESNext,ts);
        results=results.map((result,index)=>{
          const name=literals[index].text,elnor=lookUp(name);
          let first=elnor;
          // The server watches what its own resolution looked at, not what
          // Elnor's lookup did: a file only Elnor's lookup would find (such as
          // the browser types of a package) may appear with no event the
          // server hears of. What the lookup answers is therefore read again
          // on every request for diagnostics (recheck), as check:project
          // reads it anew on every run, and a header whose answer changed
          // resolves again. The places both looked at are returned.
          decide(`header:${importer}:${name}`,importer,()=>{const answer=first??lookUp(name);first=undefined;return answer.resolvedModule?.resolvedFileName??'unresolved';},name);
          return {...result,resolvedModule:elnor.resolvedModule,
            failedLookupLocations:union(result.failedLookupLocations,elnor.failedLookupLocations),affectingLocations:union(result.affectingLocations,elnor.affectingLocations)};
        });
      }
      const from=header?header.real:containingFile;
      // The real path a reference of this file is resolved from.
      const fromReal=header?header.real:sourcePath(containingFile),libraryFrom=()=>fromReal;
      // Whether the module is a library's (known, see held), noted for a
      // library that becomes known, or leaves, after it (plain).
      const inLibrary=!header&&!!libraryOf(fromReal,{cache:known});
      if(!header&&!inLibrary)plain.set(importer,fromReal);else plain.delete(importer);
      // A library's module resolves the names it writes from its real
      // path, as check:project resolves them: what a library depends on is
      // installed beside its real directory (a package manager's store),
      // not beside a link to it, and the server may hold the module by
      // either path. A relative path leads to the same file from both.
      if(inLibrary&&sourceFile&&caseKey(slash(libraryFrom()))!==importer){
        const real=slash(libraryFrom());
        results=results.map((result,index)=>{
          const literal=literals[index];
          if(/^\.\.?\//.test(literal.text))return result;
          const found=ts.resolveModuleName(literal.text,real,options,lookupHost,undefined,redirected,ts.getModeForUsageLocation(sourceFile,literal,options));
          return {...found,failedLookupLocations:union(result?.failedLookupLocations,found.failedLookupLocations),affectingLocations:union(result?.affectingLocations,found.affectingLocations)};
        });
      }
      // A literal's resolution mode as check:project gives it: under Elnor's
      // profile, from the module's format there (a header is ESM).
      let profiled;
      const modeOf=literal=>{
        if(header||!sourceFile)return ts.ModuleKind.ESNext;
        profiled??=Object.create(sourceFile,{impliedNodeFormat:{value:ts.getImpliedNodeFormatForFile(slash(sourcePath(containingFile)),undefined,libraryHost,profile)}});
        return ts.getModeForUsageLocation(profiled,literal,profile);
      };
      const answered=results.map((result,index)=>typed(elnorResolution(result,index),literals[index]));
      // What an Elnor module imports is Elnor's to answer for too (adopted).
      // A stylesheet or an asset that resolves to no module, refused or not,
      // or to a declaration of its own (which the workspace's tsconfig may
      // let the server read, and Elnor's profile never does), is typed by
      // Elnor's module for it, as in check:project (assetResolution), in
      // the format the server's program imports it in.
      function typed(result,literal){
        const asset=assetsShipped&&assetResolution(literal.text,asWritten?ts.getModeForUsageLocation(asWritten,literal,options):undefined,ts,result?.resolvedModule);
        adopt(importer,containingFile,literal.text,asset?undefined:result?.resolvedModule);
        return asset?{...result,resolvedModule:asset}:result;
      }
      function elnorResolution(result,index){
        const name=literals[index].text,relative=/^\.\.?\//.test(name);
        // A reference by which a library's file leaves its package
        // (escapeOf, the one test of every tool) resolves to no module,
        // in a library's module as in the contract module of a library's
        // Surface file, whatever its form, as in check:project. In a
        // module the outcome below tells it where it is written; a
        // Surface file's is told by the Surface language service.
        // Read again on every request: a link inside the library may be
        // retargeted with no event, and the library may be known only
        // after the file is first resolved.
        const leaving=(header||inLibrary)&&escapableSpecifier(name)&&decide(`escape:${importer}:${name}`,importer,()=>escapeOf(name,libraryFrom())?'outside':'inside',name)==='outside';
        if(header&&leaving)return {...result,resolvedModule:undefined};
        const escaping=inLibrary&&leaving;
        if(!surfaceSpecifier.test(name)||containingFile.endsWith('.eln')||escaping){
          // A library's name, answered as check:project answers it; the
          // outcome is read again on every request for diagnostics.
          if(!relative||inLibrary&&(escaping||/\.m?js$/i.test(name)||/\.m?js$/i.test(result?.resolvedModule?.resolvedFileName??''))){
            // Read the mode only for a lookup that needs it.
            let mode;
            const modeNow=()=>mode??=modeOf(literals[index]),commonjs=()=>modeNow()===ts.ModuleKind.CommonJS;
            const typeOnly=()=>!!sourceFile&&typeOnlyImports(sourceFile,name);
            const declaration=!!sourceFile?.isDeclarationFile;
            const answer=outcomeOf(name,containingFile,header,commonjs,typeOnly,declaration);
            const ordinary=answer.state==='package'||answer.state==='untyped';
            if(!ordinary&&answer.state!=='module'){
              let pending=answer;
              decide(`library:${importer}:${name}:${commonjs()?'require':'import'}`,importer,()=>{const outcome=pending??outcomeOf(name,containingFile,header,commonjs,typeOnly,declaration);pending=undefined;return outcome.state;},name);
              result=libraryResolution(answer,literals[index],sourcePath(from),modeNow(),header,result);
            }
            // An ordinary package's answer is decided again too, once the
            // disk is no longer as the view read it or another library is
            // known: a package that comes to lead to a Surface
            // file is refused at the next request, with no edit to the
            // importer, and a request with nothing changed decides nothing.
            else if(ordinary&&!relative){
              decide(`package:${importer}:${name}`,importer,
                ()=>outcomeOf(name,containingFile,header,commonjs,typeOnly,declaration).state,name,{versioned:answer.state});
              // Resolved by Elnor's profile where that finds no module.
              if(answer.profile)result=libraryResolution(answer,literals[index],sourcePath(from),modeNow(),header,result);
              else if(!header&&bareSpecifier(name)){
                const kind=ts.getEmitModuleResolutionKind?.(options)??options.moduleResolution;
                if(kind===ts.ModuleResolutionKind.NodeNext||kind===ts.ModuleResolutionKind.Node16){
                  // The server already determined the format under these
                  // Node modes. Keep explicit resolution-mode attributes.
                  const mode=sourceFile?ts.getModeForUsageLocation(sourceFile,literals[index],options):ts.ModuleKind.ESNext;
                  result=browserResolution(result,name,fromReal,importer,mode,options);
                }
              }
            }
          }
          const file=result?.resolvedModule?.resolvedFileName;
          if(!file)return result;
          const real=resolvedPath(result.resolvedModule),local=!result.resolvedModule.isExternalLibraryImport;
          // A library's file is the application's source wherever it lives,
          // and carries no package identity (unidentified), while its package
          // is a library's (read again on every request for diagnostics).
          const owner=!local&&libraryOf(real,{cache:known});
          const library=!!owner&&decide(`library-package:${caseKey(owner.packageDir)}`,importer,()=>stillLibrary(owner.packageDir)?'library':'package',name)==='library';
          // A package file keeps the name TypeScript gives it (its real path,
          // for a package found by name), and is read by that name. A local
          // module, a module or a header names, is named from its real path
          // (localModule), so the decision of its real path is one answer
          // whoever asks.
          const state=local?decide(`module:${caseKey(real)}`,importer,()=>localModule(real),name)
            :decide(`package:${caseKey(file)}`,importer,()=>moduleState(file,real),name,{shared:browserPaths.get(result.resolvedModule)});
          if(typeof state==='object')return {...result,resolvedModule:undefined};
          // A relative path in another case than the disk's is reported
          // where it is written (pathCaseSites), as check:project reports
          // it, in a local module and in a library's.
          const cased=relative&&(local||library)?pathCase(path.dirname(from),name,file):undefined;
          if(!local)return library?withPathCase({...result,resolvedModule:unidentified(result.resolvedModule)},cased?.specifier):result;
          const named=state==='missing'?moduleName(real):state;
          return withPathCase({...result,resolvedModule:{...result.resolvedModule,resolvedFileName:named}},cased?.specifier);
        }
        // A package's file is not the application's: Elnor reads no Surface
        // file it names, and the path stays unresolved, as in check:project
        // (what it names is any there). Decided again on every request, as
        // the package may be reached only after the file.
        if(decide(`package-module:${importer}`,importer,()=>packageModule(containingFile)?'package':'application',name)==='package')return {...result,resolvedModule:undefined};
        // A path in another case than the disk's names no file where case
        // counts: it stays unresolved, as a missing file does, and is
        // reported where it is written (graphSites). What is decided depends
        // on the path as written, so each place has its own decision: two
        // places that name one Surface file in different cases never share
        // one.
        if(decide(`case:${importer}:${name}`,importer,()=>surfaceCase({importer:containingFile,specifier:name})??'as on disk',name)!=='as on disk')return result;
        // Named from the real path of the importer, as discovery names it.
        const real=sourcePath(sourceImport(containingFile,name)),key=caseKey(real);
        // An ordinary package's Surface file is read by no tool, even where a
        // relative path names it: the path stays unresolved, as in
        // check:project.
        if(packageModule(real))return {...result,resolvedModule:undefined};
        const surface=modules.get(key)??{key,real:slash(real),name:openedName(real)};
        if(!importers.has(key))importers.set(key,new Set());
        importers.get(key).add(importer);
        watch(surface);
        if(decide(`surface:${key}`,importer,()=>surfaceState(surface),name)!=='ready')return result;
        modules.set(key,surface);
        names.set(caseKey(surface.name),key);
        // As a library file, the contract module is typed and navigable but
        // never a project file: no composite listing, no emit, no code fixes.
        // check:project and the editor resolve a .eln path the same way.
        return {resolvedModule:surfaceResolution(ts,surface.name)};
      }
      // The server keeps one resolution for a name in each of its own
      // resolution modes, which the workspace's tsconfig sets: where it sets
      // none (node10), a module's require() and import of one name are one
      // resolution there, and a refused import's answer stands for both, so
      // the library's error is told.
      const groups=new Map();
      if(!sourceFile)return answered;
      literals.forEach((literal,index)=>{
        if(!answered[index]?.elnorRefused)return;
        const id=JSON.stringify([literal.text,ts.getModeForUsageLocation(asWritten,literal,options)]);
        if(!groups.has(id))groups.set(id,answered[index]);
      });
      return groups.size?answered.map((result,index)=>groups.get(JSON.stringify([literals[index].text,ts.getModeForUsageLocation(asWritten,literals[index],options)]))??result):answered;
    });
    host.getScriptSnapshot=file=>{
      const surface=surfaceOf(file);
      if(surface===undefined)return original.snapshot(file);
      const entry=load(surface);
      return entry&&ts.ScriptSnapshot.fromString(entry.text);
    };
    host.getScriptVersion=file=>{
      const surface=surfaceOf(file);
      return surface!==undefined?load(surface)?.stamp??original.version(file):original.version(file);
    };
    // An importer of a changed Surface file resolves its imports again. The
    // server assigns this hook on every graph update; the plugin keeps
    // answering for its own importers on top of the server's answer. The
    // language service reads the hook once, when it starts to bring its
    // program up to date: what the build before it resolved is settled
    // there.
    let invalidated=host.hasInvalidatedResolutions;
    Object.defineProperty(host,'hasInvalidatedResolutions',{configurable:true,enumerable:true,
      get:()=>{settle();return invalidated||stale.size?file=>stale.has(caseKey(file))||!!invalidated?.(file):undefined;},
      set:value=>{invalidated=value;}});
    host.getScriptKind=file=>surfaceOf(file)!==undefined?ts.ScriptKind.TS:original.kind?original.kind(file):ts.ScriptKind.Unknown;

    const diagnostic=(source,start,length,code,messageText)=>({file:source,start,length,messageText,code,source:'elnor',category:ts.DiagnosticCategory.Error});
    // Elnor's diagnostics for a TypeScript or JavaScript module, as
    // check:project reports them. The linking errors check:project reports in
    // JavaScript modules, which the server does not check without checkJs, are
    // the Surface language service's: the extension publishes them for the
    // modules Surface files reach.
    // They walk every identifier of a module, so they are taken once per
    // program and module, and never in a program without Surface files, where
    // there is nothing to find: the server asks on every edit of any file.
    const checked=new WeakMap();
    function cachedDiagnostics(file){
      const program=service.getProgram();
      if(!program)return [];
      let entry=checked.get(program);
      // Its messages name libraries' files from the roots the editor gave.
      if(!entry||entry.rootsVersion!==rootsVersion){
        entry={surfaces:entry?.surfaces??program.getSourceFiles().some(source=>surfaceOf(source.fileName)!==undefined),files:new Map(),rootsVersion};
        checked.set(program,entry);
      }
      if(!entry.surfaces)return [];
      const key=caseKey(file);
      if(!entry.files.has(key))entry.files.set(key,elnorDiagnostics(program,file));
      return entry.files.get(key);
    }
    function elnorDiagnostics(program,file){
      const source=program.getSourceFile(file);
      // check:project looks for component uses in no declaration file.
      if(!source||source.isDeclarationFile)return [];
      // Nor in a package's file, which the application does not compile; a
      // library's is the application's own.
      const {libraries,reached}=librariesIn(program);
      if(packageFile(source.fileName,libraries,reached))return [];
      const isComponent=componentSymbol(ts,program.getTypeChecker(),{virtualOf:file=>surfaceOf(file)?.real});
      const names=namesFor(program,file);
      return componentUseDiagnostics(ts,program,source,isComponent,{libraries}).map(use=>diagnostic(source,use.start,use.length,use.code,names?names.text(use.message):use.message));
    }

    const proxy=Object.create(null);
    for(const [name,value] of Object.entries(service))proxy[name]=typeof value==='function'?value.bind(service):value;
    const hidden=file=>surfaceOf(file)!==undefined;
    // A location in a contract module is the component's name in its Surface
    // file, at the same line and column in both texts.
    function toSurface(location){
      const surface=surfaceOf(location.fileName);
      if(surface===undefined)return location;
      const ir=load(surface)?.ir;
      const {contextSpan,originalFileName,originalTextSpan,originalContextSpan,...rest}=location;
      return {...rest,fileName:surface.name,textSpan:ir?{...ir.nameSpan}:{start:0,length:0}};
    }
    const unique=locations=>{
      const seen=new Set();
      return locations.filter(location=>{const id=`${caseKey(location.fileName)}:${location.textSpan.start}`;if(seen.has(id))return false;seen.add(id);return true;});
    };
    const mapAll=locations=>locations&&unique(locations.map(toSurface));
    // A package's file (packageFile: its real path under node_modules, no
    // library's source) is not the application's: nothing in it is
    // reported, open in the editor or not, as check:project reports nothing
    // there. Decided from the real path, as packageModule decides it: a
    // linked workspace package a program holds by a node_modules path
    // (preserveSymlinks) is the workspace's own code.
    const packaged=file=>{
      const program=service.getProgram(),source=program?.getSourceFile(file);
      if(!source)return false;
      const {libraries,reached}=librariesIn(program);
      return packageFile(source.fileName,libraries,reached);
    };
    for(const name of ['getSyntacticDiagnostics','getSuggestionDiagnostics'])proxy[name]=file=>hidden(file)||elnorFile(file)&&packaged(file)?[]:service[name](file);
    // What check:project finds reading the graph, at the places discovery
    // follows in a module it reads (any module kind TypeScript loads,
    // declaration files included, which TypeScript need not check under
    // skipLibCheck): a Surface file that is missing or cannot be read is
    // ELN-IMPORT, a local module that cannot be read is ELN-MODULE-RESOLVE, at
    // the specifier without its quotes. A Surface file that does not parse is
    // reported in that file, by check:project and the Surface language
    // service, and nowhere else. Each of these left the specifier unresolved,
    // so TypeScript's "Cannot find module" there is replaced (span). A
    // specifier is resolved from the real path of the module, and the real
    // path of its target is read, as discovery resolves and reads them.
    // Read for every request: whether a file can be read changes with no
    // new program.
    // A package's file (packageModule) is read by none of this: the .eln
    // paths it writes stay unresolved, and TypeScript's "Cannot find module"
    // there is no one's to fix, so it is dropped with nothing in its place.
    function graphSites(source){
      if(!discoveredModule(source.fileName))return [];
      const found=[],packaged=packageModule(source.fileName);
      for(const literal of source.imports??moduleSpecifiers(ts,source)){
        const name=literal.text;
        if(!siteOf(literal)||!/^\.\.?\//.test(name))continue;
        if(packaged){if(surfaceSpecifier.test(name))found.push({span:`${literal.getStart(source)}:${literal.getWidth(source)}`});continue;}
        const start=literal.getStart(source)+1,line=source.getLineAndCharacterOfPosition(start).line+1;
        const origin={importer:source.fileName,specifier:name,start,length:name.length,line};
        const site=found=>({span:`${literal.getStart(source)}:${literal.getWidth(source)}`,found});
        if(surfaceSpecifier.test(name)){
          const stored=surfaceCase({importer:source.fileName,specifier:name});
          if(stored){found.push(site(miscasedSurfaceDiagnostic(origin,stored)));continue;}
          const real=sourcePath(sourceImport(source.fileName,name)),key=caseKey(real);
          const state=surfaceState(modules.get(key)??{key,real:slash(real),name:openedName(real)});
          if(state==='missing')found.push(site(missingSurfaceDiagnostic(origin)));
          else if(typeof state==='object')found.push(site(unreadableSurfaceDiagnostic(origin,state)));
          else if(state==='unparseable')found.push(site());
          continue;
        }
        if(!discoveredModule(name))continue;
        const target=sourceImport(source.fileName,name);
        for(const file of discoveryTargets(target,origin,ts,profile,host)){
          const state=localModule(sourcePath(file));
          if(typeof state==='object')found.push(site(unreadableModuleDiagnostic(origin,state)));
        }
      }
      return found.sort((a,b)=>(a.found?.start??0)-(b.found?.start??0)).map(({span,found})=>({span,diagnostic:found&&diagnostic(source,found.start,found.length,found.code,found.message)}));
    }
    // The library errors check:project reports in a source file, at the
    // specifiers it reports them at (reported: the text's start inside the
    // quotes and its length), and the literals a refusal leaves unresolved
    // (held: each from its opening quote to its end).
    function refusedSites(program,source){
      const reported=[],held=[];
      for(const literal of source.imports??[]){
        if(!ts.isStringLiteralLike(literal))continue;
        const refusal=resolutionAt(program,source,literal)?.elnorRefused;
        if(!refusal)continue;
        const start=literal.getStart(source),reports=!refusal.starts||refusal.starts.includes(start+1);
        if(reports||!refusal.absent)held.push({start,end:literal.end});
        if(reports)reported.push({start:start+1,length:literal.getWidth(source)-2,code:refusal.code,message:refusal.message});
      }
      // A triple-slash reference by which a library's file names a file
      // outside its package is refused as any other reference. The server
      // loads a referenced file with no question to the plugin, so what
      // the file declares stays declared, as in check:project.
      if(source.referencedFiles?.length&&known.size){
        const from=sourcePath(source.fileName);
        for(const reference of source.referencedFiles){
          const escape=escapeOf(reference.fileName,from,true);
          if(escape)reported.push({start:reference.pos,length:reference.end-reference.pos,code:escape.code,message:escape.message});
        }
      }
      return {reported,held};
    }
    // A message, or a chain of them, with each library file named by its
    // package (libraryNames).
    const namedText=(names,text)=>typeof text==='string'?names.text(text)
      :text&&{...text,messageText:names.text(text.messageText),...(text.next?{next:text.next.map(next=>namedText(names,next))}:{})};
    // Where a specifier literal is a place discovery follows: an import or
    // export declaration, a JSDoc @import tag, an import() call or an import
    // type. Undefined for any other, such as require().
    function siteOf(literal){
      const parent=literal.parent;
      if((ts.isImportDeclaration(parent)||ts.isExportDeclaration(parent)||ts.isJSDocImportTag?.(parent))&&parent.moduleSpecifier===literal)return parent;
      if(isImportCall(ts,parent)&&parent.arguments[0]===literal)return parent;
      if(ts.isLiteralTypeNode(parent)&&ts.isImportTypeNode(parent.parent))return parent.parent;
    }
    // Each request sees one state of the disk and of the editor's open files:
    // a real path is looked up, and the open files listed, once in it.
    proxy.getSemanticDiagnostics=file=>sameRealPaths(()=>semanticDiagnostics(file));
    const semanticDiagnostics=file=>{
      if(hidden(file))return [];
      openNames=undefined;requests++;
      // What each module imports now decides which modules are Elnor's.
      const held=service.getProgram();
      if(held){settleAdoptions(held);settleReals(held);settleHolders(held);}
      if(packagesRemoved){
        packagesRemoved=false;
        resetView();
        runKey=undefined;
      }
      run();
      recheck();
      // What is a library is what the projects reach now (reconcile). The
      // modules of one that became known after they were resolved, or
      // that has left, resolve again before the answer is given.
      reconcile();
      if(fresh.length){
        const dirs=fresh.map(directory=>directory+path.sep);fresh=[];
        for(const source of held?.getSourceFiles()??[]){
          if(held.isSourceFileDefaultLibrary(source))continue;
          const real=realOf(path.resolve(source.fileName));
          if(dirs.some(directory=>real.startsWith(directory))){invalidate(caseKey(source.fileName));pending=true;}
        }
        recheck();
      }
      // A reference the build found that no resolution saw names its file
      // anew: its importers resolve again, once, before the answer is given.
      // The server has built the program before it asks (and a host that has
      // not builds it here), so the answer comes from the program built after
      // that; one built while answering is scanned too.
      const early=service.getProgram();
      if(early&&scanReferences(early))recheck();
      let found=service.getSemanticDiagnostics(file);
      const built=service.getProgram();
      if(built&&scanReferences(built))recheck();
      watchInputs();
      // A module of no project Elnor owns has TypeScript's diagnostics, all
      // of them and no other.
      if(!elnorFile(file))return found;
      if(packaged(file))return [];
      try{
        const source=service.getProgram()?.getSourceFile(file);
        const sites=source?graphSites(source):[],replaced=new Set(sites.map(site=>site.span));
        found=found.filter(d=>!(moduleNotFound(d)&&d.file===source&&replaced.has(`${d.start}:${d.length}`)));
        // A stylesheet import that binds names is the planner's to tell
        // (ELN-ASSET-IMPORT), as in check:project.
        if(source)found=found.filter(d=>!(d.file===source&&stylesheetBinding(ts,source,d.start)));
        // What names the module Elnor types a stylesheet or an asset with
        // is ELN-ASSET-IMPORT there, once, as in check:project.
        if(source){
          const told=new Set();
          found=found.flatMap(d=>{
            const asset=d.file===source&&assetModuleError(ts,source,d);
            if(!asset)return [d];
            const key=`${d.start}:${d.length}:${asset.message}`;
            if(told.has(key))return [];
            told.add(key);
            return [diagnostic(source,d.start,d.length,asset.code,asset.message)];
          });
        }
        const cased=source?pathCaseSites(ts,service.getProgram(),source).map(({stored,...site})=>{
          const d=miscasedModuleDiagnostic(site,stored);
          return diagnostic(source,d.start,d.length,d.code,d.message);
        }):[];
        // A library error check:project reports here, at its specifier: what
        // TypeScript reports in its declaration only follows from it, and so
        // does a module not found where its import is left unresolved.
        const program=service.getProgram(),refused=source?refusedSites(program,source):{reported:[],held:[]};
        if(refused.held.length){
          // Whatever TypeScript says at a literal a refusal leaves unresolved
          // follows from the refusal (a module not found, a path without
          // its extension): check:project drops everything in its range.
          const ranges=[...declarationsAt(ts,source,new Set(refused.held.map(literal=>literal.start+1))),...refused.held];
          found=found.filter(d=>!(d.file===source&&ranges.some(range=>d.start>=range.start&&d.start<range.end)));
        }
        const names=source&&namesFor(program,file);
        const library=refused.reported.map(d=>diagnostic(source,d.start,d.length,d.code,names?names.text(d.message):d.message));
        // TypeScript's messages name a library's file by its package too.
        if(names)found=found.map(d=>({...d,messageText:namedText(names,d.messageText)}));
        return [...found,...sites.flatMap(site=>site.diagnostic?[site.diagnostic]:[]),...cased,...library,...cachedDiagnostics(file)];
      }
      catch(error){
        // Never silent: a failure of Elnor's analysis is itself an error.
        log(error.stack??String(error));
        const source=service.getProgram()?.getSourceFile(file);
        return source?[...found,diagnostic(source,0,0,'ELN-PLUGIN',`Elnor could not check component imports: ${error.message}`)]:found;
      }
    };
    for(const name of ['getDefinitionAtPosition','getTypeDefinitionAtPosition','getImplementationAtPosition'])proxy[name]=(...args)=>mapAll(service[name](...args));
    proxy.getDefinitionAndBoundSpan=(...args)=>{
      const result=service.getDefinitionAndBoundSpan(...args);
      return result&&{...result,definitions:mapAll(result.definitions)};
    };
    // The contract part of a Surface file is not the user's text: no
    // references, renames, workspace symbols or auto-imports point into it.
    // Its header is the user's text at the same offsets, so locations there stay.
    const shown=location=>!surfaceFile(location.fileName)||inSpan(location.fileName,location.textSpan);
    proxy.getReferencesAtPosition=(...args)=>service.getReferencesAtPosition(...args)?.filter(shown);
    proxy.findReferences=(...args)=>service.findReferences(...args)?.map(symbol=>({...symbol,definition:toSurface(symbol.definition),references:symbol.references.filter(shown)}));
    // A rename that also reached the contract part would rename a binding the
    // rest of the Surface file still uses by its old name. There the header
    // import keeps its local name: `{Tone}` becomes `{Shade as Tone}`.
    proxy.findRenameLocations=(...args)=>{
      const found=service.findRenameLocations(...args);
      if(!found)return found;
      const cut=new Set(found.filter(location=>!shown(location)).map(location=>caseKey(location.fileName)));
      return found.filter(shown).map(location=>{
        if(!surfaceFile(location.fileName)||!cut.has(caseKey(location.fileName))||location.prefixText||location.suffixText)return location;
        const local=importedName(location);
        return local?{...location,suffixText:` as ${local}`}:location;
      });
    };
    // The name an import specifier written without `as` binds, at a location.
    function importedName(location){
      const source=service.getProgram()?.getSourceFile(location.fileName);
      for(const statement of source?.statements??[]){
        const named=ts.isImportDeclaration(statement)&&statement.importClause?.namedBindings;
        if(!named||!ts.isNamedImports(named))continue;
        for(const element of named.elements)if(!element.propertyName&&element.name.getStart(source)===location.textSpan.start)return element.name.text;
      }
    }
    proxy.getNavigateToItems=(...args)=>service.getNavigateToItems(...args).filter(item=>!hidden(item.fileName));
    proxy.getCompletionsAtPosition=(...args)=>{
      const result=service.getCompletionsAtPosition(...args);
      return result&&{...result,entries:result.entries.filter(entry=>!(entry.data?.fileName&&hidden(entry.data.fileName)))};
    };
    // A Surface file is never TypeScript output, and TypeScript edits reach it
    // only in its header, the one part of the contract text the user wrote,
    // at the same offsets (a module the header imports may be renamed). The
    // library resolution already keeps it out of emit and fixes; this holds
    // even if a feature does not consult that.
    // A Surface file no module resolved is not known here: nothing of it is
    // treated as a header.
    function inSpan(file,span){
      const surface=surfaceOf(file),end=surface===undefined?-1:load(surface)?.headerEnd??-1;
      return span.start+span.length<=end;
    }
    const inHeader=change=>!surfaceFile(change.fileName)||change.textChanges.every(edit=>inSpan(change.fileName,edit.span));
    const keepChanges=changes=>changes?.flatMap(change=>{
      if(!surfaceFile(change.fileName))return [change];
      const textChanges=change.textChanges.filter(edit=>inSpan(change.fileName,edit.span));
      return textChanges.length?[{...change,textChanges}]:[];
    });
    proxy.getEmitOutput=(file,...rest)=>surfaceFile(file)?{outputFiles:[],emitSkipped:true,diagnostics:[]}:service.getEmitOutput(file,...rest);
    // Fixes and refactorings are applied whole: one that reaches past a header
    // is not offered, rather than applied in part.
    proxy.getCodeFixesAtPosition=(...args)=>service.getCodeFixesAtPosition(...args).filter(fix=>fix.changes.every(inHeader));
    proxy.getCombinedCodeFix=(...args)=>{const result=service.getCombinedCodeFix(...args);return result.changes.every(inHeader)?result:{changes:[]};};
    proxy.getEditsForRefactor=(...args)=>{
      const result=service.getEditsForRefactor(...args);
      return result&&(result.edits.every(inHeader)?result:{edits:[]});
    };
    for(const name of ['getEditsForFileRename','organizeImports'])proxy[name]=(...args)=>keepChanges(service[name](...args));
    for(const name of ['getFormattingEditsForDocument','getFormattingEditsForRange','getFormattingEditsAfterKeystroke'])proxy[name]=(file,...rest)=>surfaceFile(file)?[]:service[name](file,...rest);
    // Move to file lists every program file as a target and fails on an
    // extension it does not know; it sees the program without Surface files,
    // which it would not offer anyway (they are library files).
    if(service.getMoveToRefactoringFileSuggestions)proxy.getMoveToRefactoringFileSuggestions=(...args)=>{
      const program=service.getProgram();
      if(!program)return service.getMoveToRefactoringFileSuggestions(...args);
      const own=Object.prototype.hasOwnProperty.call(program,'getSourceFiles'),files=program.getSourceFiles;
      program.getSourceFiles=()=>files.call(program).filter(source=>!surfaceFile(source.fileName));
      try{return service.getMoveToRefactoringFileSuggestions(...args);}
      finally{if(own)program.getSourceFiles=files;else delete program.getSourceFiles;}
    };
    // New project roots rename libraries' files in what is reported, and
    // new roots of Surface files change whose a module is: the server is
    // asked for diagnostics again.
    const rerooted=()=>project.refreshDiagnostics?.();
    const instance={changed,renamed,rerooted};
    instances.add(instance);
    proxy.dispose=()=>{
      instances.delete(instance);
      for(const watcher of [...watchers.values(),...libraryWatchers.values()])watcher.close();
      watchers.clear();libraryWatchers.clear();
      service.dispose();
    };
    return proxy;
  }
  // A TypeScript before 5.0 has no host hook to resolve .eln specifiers with.
  // The plugin then leaves resolution alone and says once per module why its
  // Surface files do not resolve; a Surface file that exists is not reported
  // as missing, a misspelled one still is.
  const [major,minor]=String(ts.version).split('.').map(Number);
  const supported=major>minimum[0]||(major===minimum[0]&&minor>=minimum[1]);
  function unsupported(info){
    const service=info.languageService,system=info.serverHost??ts.sys,proxy=Object.create(null);
    for(const [name,value] of Object.entries(service))proxy[name]=typeof value==='function'?value.bind(service):value;
    proxy.getSemanticDiagnostics=file=>{
      const found=service.getSemanticDiagnostics(file),source=service.getProgram()?.getSourceFile(file);
      const specifiers=(source?.statements??[]).map(node=>(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier)
        .filter(node=>node&&ts.isStringLiteral(node)&&surfaceSpecifier.test(node.text));
      if(!specifiers.length)return found;
      const existing=new Set(specifiers.filter(node=>system.fileExists(sourceImport(file,node.text))).map(node=>node.getStart(source)));
      return [...found.filter(d=>!(moduleNotFound(d)&&existing.has(d.start))),
        {file:source,start:specifiers[0].getStart(source),length:specifiers[0].getWidth(source),code:'ELN-PLUGIN',source:'elnor',category:ts.DiagnosticCategory.Error,
          messageText:`Elnor's TypeScript plugin needs TypeScript ${minimum.join('.')} or later to resolve Surface (.eln) files; this workspace uses TypeScript ${ts.version}`}];
    };
    return proxy;
  }
  return {create,onConfigurationChanged};
}
