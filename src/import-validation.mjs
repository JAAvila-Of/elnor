import {lazyTs} from './typescript.mjs';
import {createModulePlanner,retainedModuleSource,moduleEdges,dynamicImport,importMeta,dynamicImportMessage,libraryCode,libraryError} from './module-plan.mjs';
import {projectSurface} from './language-projection.mjs';
import {sourceKey,sourcePath,sourceImport} from './source-identity.mjs';
import {ordinarySurface} from './component-imports.mjs';
import {bareSpecifier} from './specifiers.mjs';
import {classifySpecifier,libraryEscape,refusesEveryImport,shareSurfaceWalks,surfaceWalksOf} from './component-library.mjs';

// Elnor's TypeScript, loaded at its first use rather than when this module
// is (lazyTs): Elnor's TypeScript server plugin bundles this module and must
// not load a second TypeScript for a project that never needs it.
const ts=lazyTs;

// Use TypeScript's configured default import elision to distinguish executable
// imports from imports used only in types. Transpilation never loads user code.
export function runtimeModulePaths(projection){
  return new Set(retainedEdges(projection).map(node=>node.moduleSpecifier.text));
}
// The local names of the import bindings the module reads as values: default,
// namespace and named. The same elision drops a binding that is never read,
// or read only in types.
export function readImportBindings(projection){
  const names=new Set();
  for(const node of retainedEdges(projection)){
    const clause=node.importClause;
    if(!clause)continue;
    if(clause.name)names.add(clause.name.text);
    const named=clause.namedBindings;
    if(named&&ts.isNamespaceImport(named))names.add(named.name.text);
    else if(named)for(const element of named.elements)names.add(element.name.text);
  }
  return names;
}
function retainedEdges(projection){
  const emitted=retainedModuleSource(projection.map.source);
  return moduleEdges(ts.createSourceFile('imports.mjs',emitted,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS));
}
// Where a Surface import's specifier sits, for diagnostics about what it reaches.
export function importLocation(ir,imp){
  const {start,length}=imp.pathSpan;
  return {line:ir.source.slice(0,start).split('\n').length,start,length};
}
// ELN-PACKAGE-SURFACE for a bare import of an ordinary package that leads to
// a Surface file, or ELN-PACKAGE-RESOLVE for a self-name whose exports do
// not list the subpath (refusesEveryImport, component-library.mjs), or
// undefined: classified with a cache of its own, which records no library
// of the run.
function surfaceRefusal(specifier,importer,libraries){
  if(!bareSpecifier(specifier))return undefined;
  const found=classifySpecifier(specifier,sourcePath(importer),{cache:probeFor(libraries)});
  return refusesEveryImport(found)?found:undefined;
}
// The mark an error of a refusal under a code that is no library's carries
// (libraryError), so that every tool tells it where its specifier is.
const refusalFlag=found=>libraryCode(found.code)?{}:{refusal:true};
// A probe cache for a run's library cache, sharing its walks.
const probes=new WeakMap();
function probeFor(libraries){
  if(!libraries)return new Map();
  if(!probes.has(libraries))probes.set(libraries,shareSurfaceWalks(new Map(),surfaceWalksOf(libraries)));
  return probes.get(libraries);
}
// The local modules that packaging refuses by their path (ELN-MODULE-PATH) on
// the way of a value import of the Surface records, by source key: what
// validateImports includes, followed by include through value imports alone.
// What TypeScript reports in such a module, or through it, only repeats that
// refusal. So does what it reports through an import a library's error is
// reported at (ELN-LIBRARY-ENTRY, ELN-LIBRARY-VERSION), held as the source
// key of its file, "#" and where its specifier's text starts
// (component-imports.mjs: refusedImport); a refusal changes nothing of what
// a file is. include is a planner's include, or one that answers as it
// does; runtimePaths(ir) gives runtimeModulePaths of the record's projection.
// An import of an ordinary package that leads to a Surface file
// (ELN-PACKAGE-SURFACE) is refused whatever reads it, types alone included
// (surfaceRefusal; libraries: the run's library cache).
export function refusedModules(records,{include,libraries,runtimePaths=ir=>runtimeModulePaths(projectSurface(ir.source,ir.filename))}){
  const refused=new Set();
  for(const ir of records){
    const paths=runtimePaths(ir);
    for(const imp of ir.imports){
      // A reference by which a library's Surface file leaves its package
      // (libraryEscape) is refused whatever it imports: a Surface file, a
      // module, or types alone.
      if(libraryEscape(imp.path,sourcePath(ir.filename),{cache:libraries})){refused.add(`${sourceKey(ir.filename)}#${imp.pathSpan.start}`);continue;}
      // A Surface file of an ordinary package is read by no tool: what
      // TypeScript says of its path only follows from that (ordinarySurface).
      if(imp.path.endsWith('.eln')){
        if(ordinarySurface(sourceImport(ir.filename,imp.path),libraries))refused.add(`${sourceKey(ir.filename)}#${imp.pathSpan.start}`);
        continue;
      }
      // An import only types read is refused where the classifier refuses
      // every import of its name (surfaceRefusal).
      if(!paths.has(imp.path)){
        if(surfaceRefusal(imp.path,ir.filename,libraries))refused.add(`${sourceKey(ir.filename)}#${imp.pathSpan.start}`);
        continue;
      }
      for(const error of include(imp.path,ir.filename,importLocation(ir,imp),imp.binding).errors){
        if(error.code==='ELN-MODULE-PATH'&&error.module)refused.add(sourceKey(error.module));
        if(!libraryError(error))continue;
        if(typeof error.start==='number')refused.add(`${sourceKey(error.file)}#${error.start}`);
      }
    }
  }
  return refused;
}
// Reports the errors of a Surface file's imports. A packaging error of a
// local module it reaches is reported at its import, with the module's place.
// A library's error (ELN-LIBRARY-ENTRY, ELN-LIBRARY-VERSION) is reported
// where its specifier is written: at the import, or, in a module it reaches,
// through place(diagnostic), as check:project, the editor and Elnor's plugin
// report it there. Without place, it is reported at the import as the
// module's other errors are. libraries: the run's library cache.
export function validateImports(ir,projection,report,{sf:bound,checker,moduleHost,libraries,include=createModulePlanner(moduleHost,{libraries}).include,place}){
  const runtimePaths=runtimeModulePaths(projection);
  for(const imp of ir.imports){
    // A reference by which a library's Surface file leaves its package is
    // told here whatever it imports (libraryEscape, the one test): a
    // Surface file, a module the build would plan, or types alone. Nothing
    // is planned through it.
    const escape=libraryEscape(imp.path,sourcePath(ir.filename),{cache:libraries});
    if(escape){report(escape.code,escape.message,imp.pathSpan);continue;}
    if(imp.path.endsWith('.eln')){
      if(!imp.defaultOnly)report('ELN-IMPORT-FORM',
        'This spike implements only a single default import from a Surface component',imp.pathSpan);
    }else if(!runtimePaths.has(imp.path)){
      const surface=surfaceRefusal(imp.path,ir.filename,libraries);
      if(surface)report(surface.code,surface.message,imp.pathSpan,refusalFlag(surface));
    }else if(runtimePaths.has(imp.path)){
      for(const error of include(imp.path,ir.filename,importLocation(ir,imp),imp.binding).errors){
        const here=sourceKey(error.file)===sourceKey(ir.filename);
        const flag=error.refusal?{refusal:true}:{};
        if(libraryError(error)&&here)report(error.code,error.message,imp.pathSpan,flag);
        else if(libraryError(error)&&place)place({code:error.code,message:error.message,file:error.file,line:error.line,start:error.start,length:error.length,...flag});
        else report(error.code,`${error.message} (${error.file}:${error.line})`,imp.pathSpan);
      }
    }
  }
  const typeComponents=new Set(ir.imports.filter(imp=>imp.typeOnly&&imp.path.endsWith('.eln')).map(imp=>imp.local));
  const tags=new Set();
  function walk(nodes){
    for(const node of nodes){
      if(node.kind==='component')tags.add(node.nameSpan.start);
      if(node.kind==='component'&&typeComponents.has(node.name))report('ELN-IMPORT-TYPE',
        `Cannot render type-only component import '${node.name}'`,node.nameSpan);
      if(node.children)walk(node.children);
    }
  }
  walk(ir.ui);
  const surfaceSymbols=new Map();
  // A component is bound by a default .eln import or, once resolved, by name.
  for(const statement of bound.statements.filter(ts.isImportDeclaration)){
    const clause=statement.importClause,named=clause?.namedBindings;
    const names=[clause?.name,...(named&&ts.isNamedImports(named)?named.elements.map(element=>element.name):[])].filter(Boolean);
    for(const name of names){
      const imp=ir.imports.find(imp=>imp.local===name.text&&imp.path.endsWith('.eln')&&(imp.component||name===clause.name));
      if(imp)surfaceSymbols.set(checker.getSymbolAtLocation(name),imp);
    }
  }
  function use(node,symbol){
    const imp=surfaceSymbols.get(symbol);
    if(!imp)return;
    const span=projection.map.toOriginal(node.getStart(bound),node.getWidth(bound));
    if(!span||tags.has(span.start))return;
    report(imp.typeOnly?'ELN-IMPORT-TYPE':'ELN-IMPORT-USAGE',imp.typeOnly
      ? `Cannot use type-only component import '${imp.local}' as a value`
      : 'Surface imports can only be used as component tags in this spike',span);
  }
  function references(node){
    if(ts.isImportDeclaration(node)||ts.isTypeNode(node))return;
    const dynamic=dynamicImport(node);
    if(dynamic||importMeta(node)){
      const span=projection.map.toOriginal(node.getStart(bound),node.getWidth(bound));
      if(span)report(dynamic?'ELN-MODULE-DYNAMIC':'ELN-MODULE-META',
        dynamic?dynamicImportMessage(dynamic):'import.meta and relative assets need a separate output contract',span);
    }
    if(ts.isShorthandPropertyAssignment(node))use(node.name,checker.getShorthandAssignmentValueSymbol(node));
    else if(ts.isIdentifier(node))use(node,checker.getSymbolAtLocation(node));
    ts.forEachChild(node,references);
  }
  references(bound);
}
