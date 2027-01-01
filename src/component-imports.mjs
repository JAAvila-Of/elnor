import fs from 'node:fs';
import path from 'node:path';
import {getTs} from './typescript.mjs';
import {sourceKey,sourcePath,sourceImport,pathCase,moduleFileName,packageFile} from './source-identity.mjs';
import {fsErrorCode,fsErrorMessage} from './fs-errors.mjs';
import {classifySpecifier,libraryOf,libraryEscape} from './component-library.mjs';
import {assetModuleKind,assetModuleNamed,assetBindingMessage,createModuleResolutionOptions} from './typescript-configuration.mjs';
import {resolveModule} from './module-resolution.mjs';

// The modules discovery reads: every kind TypeScript loads as a module, by
// the same case-sensitive extension TypeScript goes by (./x.TS names no
// module TypeScript loads), declaration files included. A kind packaging
// refuses (.cts, .cjs, .tsx, .jsx) is still a module the program loads, and
// the Surface files it names are the program's: that refusal is reported
// where the module is named, and nothing it reaches goes unread.
const moduleExtensions=new Set(['.ts','.mts','.cts','.tsx','.js','.mjs','.cjs','.jsx']);
export const discoveredModule=file=>moduleExtensions.has(path.extname(file));
// Why a file that exists cannot be read, from an error reading it: undefined
// for a file that is not there (or not a file), which is missing.
export const unreadable=error=>['ENOENT','ENOTDIR','EISDIR'].includes(fsErrorCode(error))?undefined:error;
// TypeScript's "Cannot find module" codes: TS2307, TS2792 where the program
// resolves modules the classic way (a workspace tsconfig with module esnext
// and no moduleResolution), and TS2732 for a .json specifier without
// resolveJsonModule. Where Elnor says why a specifier is left unresolved,
// each of them is replaced alike.
export const moduleNotFound=d=>[2307,2732,2792].includes(d.code);

// Discovery and editor diagnostics must read the same files. A TypeScript
// source replaces its JS sibling. A declaration describes the runtime file,
// so both matter. Observe earlier candidates in case a new source appears.
export function discoveryTargets(target, site, ts, options, host, onDependency) {
  if (!site || !/\.[cm]?jsx?$/.test(site.specifier)) return [target];
  const lookup = {
    fileExists(candidate) {
      onDependency?.({file:candidate,kind:'file'});
      return host.fileExists(candidate);
    },
    // NodeNext also reads package.json for relative imports in node_modules.
    readFile: file => host.readFile(file)
  };
  const resolved = resolveModule(site.specifier, sourcePath(site.importer), options, lookup, ts.ModuleKind.ESNext, ts);
  if (!resolved) return [target];
  return ['.d.ts','.d.mts','.d.cts'].includes(resolved.extension)
    ? [resolved.resolvedFileName, target] : [resolved.resolvedFileName];
}

// The .eln files a local module reaches through its `import … from` and
// `export … from` declarations, its `import("…")` calls and its import types
// (JSDoc ones and @import tags in JavaScript), following relative local-module
// specifiers (an explicit file, never a directory index) and each module once,
// so cycles end. Type-only forms count: the program still loads the file. Only
// string-literal specifiers are followed. CommonJS forms (`require()`,
// `import x = require()`) are not: Elnor refuses them in local modules. A bare
// specifier that names an Elnor library is followed to the library's index,
// which is source as a local module is (component-library.mjs: libraries is
// the run's cache). Any other bare specifier names a package, whose files are
// not the application's: a library import that is not valid (refused, or
// only read in types, which the build drops) and an ordinary package alike.
// Nothing of a package is read, so no Surface file it names is either: Elnor
// reads Surface files only from the application and from valid library
// imports, and the .eln paths a package's files write stay unresolved there
// (packageFile in source-identity.mjs). URL specifiers are not followed, and
// a missing module is skipped because TypeScript reports it later. Parsing
// only.
// onSurface receives where each .eln specifier is written, so a missing Surface
// file can be reported at the module that names it. A module that exists but
// cannot be read goes to onUnreadable with the error and, for a module that
// another module names, where it is named (importer, specifier, start, length,
// line), once for every place that names it; without onUnreadable the error is
// thrown. What a module names depends on its path and text alone, so a cache
// (validation-cache.mjs) may keep it.
// onLibrary receives each library import a module on the way writes:
// {specifier, importer (the module's real path), library (how the import
// classified)}.
export function surfaceSpecifiersThrough(file,{readFile=file=>fs.readFileSync(file,'utf8'),onDependency,onSurface,onUnreadable,onLibrary,cache,libraries=new Map(),from,host=getTs().sys}={}){
  const ts=getTs(),found=new Map(),seen=new Set(),unread=new Map();
  const options=createModuleResolutionOptions();
  function visitImport(target, site, origin) {
    for (const file of discoveryTargets(target, site, ts, options, host, onDependency)) visit(file, origin);
  }
  function visit(file,origin){
    if(!discoveredModule(file))return;
    file=sourcePath(file);const key=sourceKey(file);
    // Each place that names a module that cannot be read has its own error.
    if(seen.has(key)){if(unread.has(key)&&origin)onUnreadable({file:path.resolve(file),error:unread.get(key),...origin});return;}
    seen.add(key);
    // A missing module is reported too, so a watcher sees it when it appears.
    onDependency?.({file:path.resolve(file),kind:'file'});
    let text;
    try{text=readFile(file);}catch(error){
      if(!unreadable(error))return;
      if(!onUnreadable)throw error;
      unread.set(key,error);
      onUnreadable({file:path.resolve(file),error,...origin});return;
    }
    const sites=cache?cache.get(JSON.stringify(['followed specifiers',key,text]),()=>followedSpecifiers(ts,file,text)):followedSpecifiers(ts,file,text);
    for(const {specifier,start,line} of sites){
      const named={importer:file,specifier,start,length:specifier.length,line};
      if(!isRelative(specifier)){
        const library=classifySpecifier(specifier,file,{ts,cache:libraries});
        if(library?.kind==='library'){onLibrary?.({specifier,importer:file,library});visit(library.file,named);}
        continue;
      }
      // A path that leaves the library its module is in is refused where
      // it is written (libraryEscape), and nothing is read through it.
      if(libraryEscape(specifier,file,{cache:libraries}))continue;
      const target=sourceImport(file,specifier);
      if(specifier.endsWith('.eln')){
        if(ordinarySurface(target,libraries))continue;
        found.set(sourceKey(target),target);
        onSurface?.({target,...named});
      }
      else visitImport(target,named,named);
    }
  }
  visitImport(file,from);
  return [...found.values()];
}
// The .eln files an IR's imports reach, in import order, each as {target, imp,
// direct}: the target of a `.eln` import (direct), or one reached through a
// relative local module or a library's index. Lazy, so a caller sees what a
// walk reports for one import before it handles the next. onDependency,
// onSurface and onUnreadable are those of surfaceSpecifiersThrough, and also
// receive the import as a second argument; without onUnreadable an unreadable
// module throws. surfacesOf walks one module (a caching walk may stand in for
// the default), importer names the file the IR's specifiers are relative to,
// and libraries is the run's library cache. A bare specifier that is no
// valid library import names a package, which is not read.
export function* surfaceFilesReachedBy(ir,{importer=ir.filename,surfacesOf=surfaceSpecifiersThrough,readFile,onDependency,onSurface,onUnreadable,onLibrary,libraries=new Map()}={}){
  for(const imp of ir.imports){
    // Nothing is read through a path that leaves the library the Surface
    // file is in (libraryEscape): it is refused where it is written.
    if(libraryEscape(imp.path,sourcePath(importer),{cache:libraries}))continue;
    if(imp.path.endsWith('.eln')){const target=sourceImport(importer,imp.path);if(!ordinarySurface(target,libraries))yield {target,imp,direct:true};continue;}
    let module;
    if(isRelative(imp.path))module=sourceImport(importer,imp.path);
    else{
      const library=classifySpecifier(imp.path,sourcePath(importer),{cache:libraries});
      if(library?.kind!=='library')continue;
      module=library.file;
    }
    const options={libraries,...(isRelative(imp.path)&&{from:{importer,specifier:imp.path}}),...(readFile&&{readFile}),...(onDependency&&{onDependency}),...(onLibrary&&{onLibrary}),
      ...(onSurface&&{onSurface:event=>onSurface(event,imp)}),...(onUnreadable&&{onUnreadable:event=>onUnreadable(event,imp)})};
    for(const surface of surfacesOf(module,options))yield {target:surface,imp,direct:false};
  }
}
const isRelative=specifier=>specifier.startsWith('./')||specifier.startsWith('../');
// Whether a Surface file is an ordinary package's: its real path is under
// node_modules, and it is no library's source (libraries: the run's cache).
// No tool reads one, even where a relative path names it: the path stays
// unresolved, as a missing module's does.
export const ordinarySurfaceMessage=specifier=>`'${specifier}' is a Surface file of a package: Surface files of packages are not read; import components from an Elnor library by name`;
export const ordinarySurface=(target,libraries)=>packageFile(target,libraries);
// The specifiers a module names that discovery follows, in source order, each
// with where its text starts (after the quote) and its line: relative ones,
// and the others, which name a library or nothing discovery reads.
function followedSpecifiers(ts,file,text){
  const source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,false);
  return moduleSpecifiers(ts,source).map(literal=>{
    const start=literal.getStart(source)+1;
    return {specifier:literal.text,start,line:source.getLineAndCharacterOfPosition(start).line+1};
  });
}

// The string-literal module specifiers of a module, in source order, that the
// local modules discovery follows may be named by: as TypeScript collects
// the names of the modules it loads. An import or export declaration counts
// only as a statement of the module itself. Nested in a block, it names no
// module that TypeScript loads: in an ambient module block (`declare module
// "name" { … }`) TypeScript takes a package name only, never a relative one,
// and in `declare global` or a namespace nothing. A JSDoc @import tag of a
// JavaScript module, an import() call and an import type count wherever they
// are, an ambient module block included.
export function moduleSpecifiers(ts,source){
  const found=[],javascript=/\.[cm]?jsx?$/i.test(source.fileName);
  function visit(node,parent){
    const literal=ts.isImportDeclaration(node)||ts.isExportDeclaration(node)?(parent===source?node.moduleSpecifier:undefined)
      :isJSDocImport(ts,node)?node.moduleSpecifier:importedModule(ts,node);
    if(literal&&ts.isStringLiteralLike(literal))found.push(literal);
    // JavaScript writes types in JSDoc, which forEachChild does not visit.
    if(javascript)for(const doc of node.jsDoc??[])visit(doc,node);
    ts.forEachChild(node,child=>visit(child,node));
  }
  visit(source);
  return found;
}
// A JSDoc @import tag. TypeScript before 5.5 has neither the tag nor its test,
// and the TypeScript server plugin runs with the workspace's TypeScript.
const isJSDocImport=(ts,node)=>!!ts.isJSDocImportTag?.(node);
// An import() call, as the TypeScript in use takes one: from TypeScript 5.9
// on, import.defer() too. (TypeScript's own test, isImportCall, is internal.)
export function isImportCall(ts,node){
  if(!ts.isCallExpression(node))return false;
  const callee=node.expression;
  if(callee.kind===ts.SyntaxKind.ImportKeyword)return true;
  return ts.isMetaProperty(callee)&&callee.keywordToken===ts.SyntaxKind.ImportKeyword&&callee.name.escapedText==='defer'&&deferredImports(ts);
}
function deferredImports(ts){
  const [major,minor]=String(ts.versionMajorMinor).split('.').map(Number);
  return major>5||(major===5&&minor>=9);
}
// The specifier of an import() call or an import type, or undefined. Of an
// import type, only a string literal, as TypeScript takes it.
function importedModule(ts,node){
  if(isImportCall(ts,node))return node.arguments[0];
  if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)&&ts.isStringLiteral(node.argument.literal))return node.argument.literal;
}

// The diagnostic of a local module that exists but cannot be read, where it
// is named: origin is the importer, the specifier and its location there. Why
// it cannot be read is said by Elnor's rule (fsErrorMessage), never by the
// runtime's text, so every tool on every runtime says it alike.
export function unreadableModuleDiagnostic({importer,specifier,start,length,line},error){
  return {code:'ELN-MODULE-RESOLVE',file:importer,line,start,length,message:`Cannot read local module '${specifier}': ${fsErrorMessage(error)}`};
}
// The diagnostics of a Surface file that a place names and that is missing,
// or that exists and cannot be read (error), where it is named.
export function missingSurfaceDiagnostic({importer,specifier,start,length,line}){
  return {code:'ELN-IMPORT',file:importer,line,start,length,message:`missing component import ${specifier}`};
}
export function unreadableSurfaceDiagnostic({importer,specifier,start,length,line},error){
  return {code:'ELN-IMPORT',file:importer,line,start,length,message:`Cannot read component import '${specifier}': ${fsErrorMessage(error)}`};
}

// A path that names a file by another case than the disk spells it resolves
// where the file system ignores case, and names no file where it heeds case,
// so the build fails there. Every tool says so where the path is written, by
// one rule (pathCase), with the path as the disk would have it written.
//
// A Surface file named so is taken as missing where it is named, as a file
// system that heeds case takes it, and is reported as reading the graph
// reports a missing one (ELN-IMPORT), which stops the check: the place says
// why, the path as the disk would have it.
export function surfaceCase({importer,specifier}){
  const base=path.dirname(sourcePath(importer));
  return pathCase(base,specifier,path.resolve(base,specifier))?.specifier;
}
export function miscasedSurfaceDiagnostic({importer,specifier,start,length,line},stored){
  return {code:'ELN-IMPORT',file:importer,line,start,length,message:`Component import '${specifier}' differs in case from the file on disk: '${stored}'`};
}
// A module named so is resolved by the names the disk spells (the program
// holds it once, by its own name, as VS Code's TypeScript holds a project
// file), and the path is reported where it is written (ELN-MODULE-RESOLVE),
// with no other effect on the check. The resolution a tool makes for it
// carries the path as the disk would have it (withPathCase), and the places
// are read back from the program (pathCaseSites), so a program that keeps a
// resolution keeps the report.
export function withPathCase(resolution,stored){return stored?{...resolution,elnorPathCase:stored}:resolution;}
export function miscasedModuleDiagnostic({importer,specifier,start,length,line},stored){
  return {code:'ELN-MODULE-RESOLVE',file:importer,line,start,length,message:`Local module path '${specifier}' differs in case from the file on disk: '${stored}'`};
}
// How check:project and the Surface language service hold a module that
// TypeScript resolved from `from`: by the name moduleFileName gives, with a
// relative path in another case than the disk's (pathCase) reported in a
// local module or in a library's file. A library's file carries no package
// identity: TypeScript takes two installed copies of one package name and
// version for one file (its packageId), and reads, checks and resolves from
// the first alone, while two copies of a library are two libraries, each
// compiled from its own files, so each is checked on its own (libraries: the
// run's library cache).
export function heldModule(resolved,name,from,{root,references,libraries}){
  const library=resolved.isExternalLibraryImport&&libraries?.size&&libraryOf(sourcePath(resolved.resolvedFileName),{cache:libraries});
  const cased=/^\.\.?\//.test(name)&&(!resolved.isExternalLibraryImport||library)?pathCase(path.dirname(from),name,resolved.resolvedFileName):undefined;
  const {packageId,...unidentified}=resolved;
  return withPathCase({resolvedModule:{...(library?unidentified:resolved),resolvedFileName:moduleFileName(resolved,root,references)}},cased?.specifier);
}
// The places in a source file of a program whose relative module path a tool
// resolved with withPathCase, each as {importer, specifier, start, length,
// line, stored}: start is the path's offset after its quote. Every name
// TypeScript resolves as a module counts: imports, exports, import() and
// require() calls, import types, and module augmentations.
export function pathCaseSites(ts,program,source){
  const found=[],options=program.getCompilerOptions();
  for(const literal of [...(source.imports??[]),...(source.moduleAugmentations??[])]){
    if(!ts.isStringLiteralLike(literal)||!/^\.\.?\//.test(literal.text))continue;
    const mode=ts.getModeForUsageLocation(source,literal,options);
    // Program.getResolvedModule appeared in TypeScript 5.3; before it, a
    // source file held its resolutions.
    const resolution=program.getResolvedModule?program.getResolvedModule(source,literal.text,mode):source.resolvedModules?.get(literal.text,mode);
    if(!resolution?.elnorPathCase)continue;
    const start=literal.getStart(source)+1;
    found.push({importer:source.fileName,specifier:literal.text,start,length:literal.text.length,line:source.getLineAndCharacterOfPosition(start).line+1,stored:resolution.elnorPathCase});
  }
  return found;
}

// A symbol names a component when it is, through any chain of aliases that
// TypeScript resolves, the default export (the contract) of the virtual module
// of a Surface file. Returns the absolute path of that .eln file. virtualOf
// maps a program file to the .eln file it projects, or undefined.
export function componentSymbol(ts,checker,{virtualOf}){
  return symbol=>{
    if(symbol&&symbol.flags&ts.SymbolFlags.Alias)symbol=checker.getAliasedSymbol(symbol);
    for(const declaration of symbol?.declarations??[]){
      const file=declaration.getSourceFile(),surface=virtualOf(file.fileName);
      if(surface===undefined)continue;
      const module=checker.getSymbolAtLocation(file);
      if(module&&checker.tryGetMemberInModuleExports('default',module)===symbol)return path.resolve(surface);
    }
  };
}
function tagsOf(nodes,tags=new Map()){
  for(const node of nodes??[]){
    if(node.kind==='component'){if(!tags.has(node.name))tags.set(node.name,[]);tags.get(node.name).push(node);}
    tagsOf(node.children,tags);
  }
  return tags;
}
// The IR without the component records of names that no tag renders. A
// component imported by name is a child only where a tag names it; otherwise,
// like a component an index re-exports and nothing renders, it contributes
// nothing to the build. Default .eln imports stay: they are ES imports.
export function renderedComponentImports(ir){
  if(!ir.imports.some(imp=>imp.component))return ir;
  const tags=tagsOf(ir.ui),imports=ir.imports.filter(imp=>!imp.component||tags.has(imp.local));
  return imports.length===ir.imports.length?ir:{...ir,imports};
}
// What an import binding that is not a component resolved to, as the message
// of a tag that names it.
// Undefined when the tag needs no error of its own.
function notComponent(ts,checker,{imported,local,typeOnly},node,via,{ir,virtualOf,unparsed,refused,libraries,reached,unresolved}){
  if(imported==='*')return `'${local}' is a namespace import; import the component by name: import {${local}} from '${via}'`;
  // The refusal of a module stands for every name resolved through it.
  if(throughRefused(ts,checker,node,refused,libraries,reached))return undefined;
  let symbol=node&&checker.getSymbolAtLocation(node);
  if(symbol&&symbol.flags&ts.SymbolFlags.Alias)symbol=checker.getAliasedSymbol(symbol);
  if(!symbol?.declarations?.length){
    // An unresolved name: TypeScript reports it where its chain of re-exports
    // breaks, at the import or in the module that names a missing source; the
    // tag points there. A Surface file that does not parse has its own error.
    const broken=brokenLink(ts,checker,node);
    const declaration=broken&&ts.findAncestor(broken,item=>ts.isImportDeclaration(item)||ts.isExportDeclaration(item));
    const specifier=declaration?.moduleSpecifier&&ts.isStringLiteral(declaration.moduleSpecifier)?declaration.moduleSpecifier.text:undefined;
    const module=broken?.getSourceFile().fileName;
    // An import that resolves to no module, refused by Elnor or not found,
    // has its own error where it is written, which stands for every name
    // it imports: nothing follows from it, here or in a tag's handlers
    // (untypedTagHandler).
    if(specifier===undefined||module===undefined||sourceKey(virtualOf(module)??module)===sourceKey(ir.filename))
      return unresolved?undefined:`'${local}' from '${via}' does not resolve to a component; see the error at the import`;
    if(specifier.endsWith('.eln')&&unparsed(sourceImport(module,specifier)))return undefined;
    // A library's module by its real path, which check:project and the
    // editor write by its package's name (libraryNames). Any other module
    // from the Surface file, both by real path: the program may hold one by
    // a path through a link above the project (macOS's /var) and the other
    // by where it leads.
    const library=libraries?.size&&libraryOf(sourcePath(module),{cache:libraries});
    const relative=library?sourcePath(module):path.relative(path.dirname(sourcePath(ir.filename)),sourcePath(module)).replaceAll(path.sep,'/');
    return `'${local}' from '${via}' does not resolve to a component; see the error at '${specifier}' in ${relative}`;
  }
  if(symbol.flags&ts.SymbolFlags.Value)return typeOnly
    ?`'${local}' from '${via}' is a value imported with 'type', not a component`
    :`'${local}' from '${via}' is a value, not a component`;
  return `'${local}' from '${via}' is only a type`;
}
// The declaration of the last alias TypeScript resolves on the way from an
// import binding to what it names: where the chain breaks.
function brokenLink(ts,checker,node){
  let symbol=node&&checker.getSymbolAtLocation(node),last;
  for(const seen=new Set();symbol&&symbol.flags&ts.SymbolFlags.Alias&&!seen.has(symbol);){
    seen.add(symbol);last=symbol;
    symbol=checker.getImmediateAliasedSymbol(symbol);
  }
  return last?.declarations?.[0];
}
// Whether a file is refused (refused: see refusedModules in
// import-validation.mjs): a module packaging refuses by its path. A refused
// library import refuses only itself: it changes nothing of what a file is.
export function refusedFile(refused,file){
  return !!refused?.size&&refused.has(sourceKey(file));
}
// The source keys of the files of a program that its roots reach through
// imports, exports, import() calls, import types, module augmentations,
// triple-slash references and type reference directives, other than those
// whose specifier a library's error is reported at (refusedAt(source,
// literal)): the files the build compiles, or that type what it compiles. A
// file TypeScript loads only through a refused library import is not among
// them.
export function reachedFiles(ts,program,{refusedAt=()=>false}={}){
  const reached=new Set(),queue=[...program.getRootFileNames()],options=program.getCompilerOptions();
  while(queue.length){
    const source=program.getSourceFile(queue.pop());
    if(!source)continue;
    const key=sourceKey(source.fileName);
    if(reached.has(key))continue;
    reached.add(key);
    for(const literal of [...(source.imports??[]),...(source.moduleAugmentations??[])]){
      if(!ts.isStringLiteralLike(literal)||refusedAt(source,literal))continue;
      const mode=ts.getModeForUsageLocation(source,literal,options);
      const resolution=program.getResolvedModule?program.getResolvedModule(source,literal.text,mode):source.resolvedModules?.get(literal.text,mode);
      if(resolution?.resolvedModule?.resolvedFileName)queue.push(resolution.resolvedModule.resolvedFileName);
    }
    for(const reference of source.referencedFiles)queue.push(ts.resolveTripleslashReference(reference.fileName,source.fileName));
    for(const directive of source.typeReferenceDirectives){
      const resolved=program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective?.(directive,source)?.resolvedTypeReferenceDirective;
      if(resolved?.resolvedFileName)queue.push(resolved.resolvedFileName);
    }
  }
  return reached;
}
// The ranges of the import and export declarations of a source file whose
// specifier's text starts at one of starts (offsets after the quote): where a
// library's error is reported, and what TypeScript reports within them only
// follows from it.
export function declarationsAt(ts,source,starts){
  const ranges=[];
  if(!starts.size)return ranges;
  for(const statement of source.statements){
    const specifier=ts.isImportDeclaration(statement)||ts.isExportDeclaration(statement)?statement.moduleSpecifier:undefined;
    if(specifier&&ts.isStringLiteral(specifier)&&starts.has(specifier.getStart(source)+1))ranges.push({start:statement.getStart(source),end:statement.end});
  }
  return ranges;
}
// Whether an offset of a source file is inside an import declaration that
// binds names from a stylesheet. A stylesheet import has no bindings, which
// the planner tells in the user's terms (ELN-ASSET-IMPORT); what TypeScript
// says of the same declaration names the module Elnor types a stylesheet
// with (stylesheet-module), a file of Elnor's the user never wrote and whose
// path differs between the tools. Every tool drops it.
export function stylesheetBinding(ts,source,start){
  if(start===undefined)return false;
  for(const statement of source.statements){
    if(start<statement.getStart(source)||start>=statement.end)continue;
    return ts.isImportDeclaration(statement)&&!!statement.importClause&&ts.isStringLiteral(statement.moduleSpecifier)&&assetModuleKind(statement.moduleSpecifier.text)==='stylesheet';
  }
  return false;
}
// What a TypeScript diagnostic that names the module Elnor types a
// stylesheet or an asset with is, in the user's terms: ELN-ASSET-IMPORT at
// the same place, {code, message}, or undefined for any other diagnostic.
// An import type, a dynamic import or a use of what one gives reads members
// the module does not have, and TypeScript says so by the module's name: a
// file of Elnor's the user never wrote, at another path in each tool. The
// message names the specifier where the place is inside the import that
// writes it, or where the file writes one such specifier alone.
export function assetModuleError(ts,source,diagnostic){
  const kind=assetModuleNamed(ts.flattenDiagnosticMessageText(diagnostic.messageText,' '));
  if(!kind)return undefined;
  return {code:'ELN-ASSET-IMPORT',message:assetBindingMessage(kind,source&&assetSpecifierAt(ts,source,diagnostic.start,kind))};
}
function assetSpecifierAt(ts,source,start,kind){
  const of=literal=>literal&&ts.isStringLiteralLike(literal)&&assetModuleKind(literal.text)===kind?literal.text:undefined;
  // The innermost import type or declaration that holds the place.
  let inside;
  const visit=node=>{
    if(start===undefined||start<node.getFullStart()||start>=node.end)return;
    const specifier=ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)?of(node.argument.literal)
      :ts.isImportDeclaration(node)||ts.isExportDeclaration(node)?of(node.moduleSpecifier):undefined;
    if(specifier!==undefined)inside=specifier;
    ts.forEachChild(node,visit);
  };
  visit(source);
  if(inside!==undefined)return inside;
  const written=new Set(moduleSpecifiers(ts,source).map(of).filter(specifier=>specifier!==undefined));
  return written.size===1?[...written][0]:undefined;
}
// The resolution a program holds for a literal of one of its files.
// Program.getResolvedModule appeared in TypeScript 5.3; before it, a source
// file held its resolutions.
function resolvedAt(ts,program,source,literal){
  const mode=ts.getModeForUsageLocation(source,literal,program.getCompilerOptions());
  return program.getResolvedModule?program.getResolvedModule(source,literal.text,mode):source.resolvedModules?.get(literal.text,mode);
}
// Whether a TypeScript diagnostic of a Surface file's projection is the
// implicit any (TS7006) of a parameter of an event handler of a component
// tag whose name has no type: the tag's import resolves to no module, or to
// no such name, and says so where it is written. The handler's parameters
// are typed by the component's events, so the error only follows from that
// one, in check:project and in the editor alike. Both projections write a
// tag as a call of its name with the handlers as its second argument, and
// say where they wrote each handler's parameters (handlerParams: generated
// ranges): a call the user writes in that shape, of a value typed any,
// keeps its own implicit any.
export function untypedTagHandler(ts,checker,source,diagnostic,handlerParams){
  if(diagnostic.code!==7006||diagnostic.start===undefined)return false;
  if(!handlerParams?.some(range=>diagnostic.start>=range.start&&diagnostic.start<range.end))return false;
  let parameter;
  const visit=node=>{
    if(diagnostic.start<node.getFullStart()||diagnostic.start>=node.end)return;
    if(ts.isParameter(node))parameter=node;
    ts.forEachChild(node,visit);
  };
  visit(source);
  const handler=parameter?.parent,property=handler&&ts.isArrowFunction(handler)?handler.parent:undefined;
  const handlers=property&&ts.isPropertyAssignment(property)?property.parent:undefined,call=handlers?.parent;
  if(!call||!ts.isCallExpression(call)||call.arguments[1]!==handlers||!ts.isIdentifier(call.expression))return false;
  return !!(checker.getTypeAtLocation(call.expression).flags&ts.TypeFlags.Any);
}
// Where a diagnostic of a Surface file is, from the line it is on and the
// text TypeScript reports it at: that text where the line has it once, else
// the line without its indentation. check:project knows a Surface file's
// TypeScript errors by line, so every tool places one this way.
export function lineSite(source,line,text){
  const lines=source.split('\n'),at=lines.slice(0,line-1).reduce((sum,each)=>sum+each.length+1,0),content=(lines[line-1]??'').replace(/\r$/,'');
  const first=text?content.indexOf(text):-1;
  if(first!==-1&&content.indexOf(text,first+1)===-1)return {start:at+first,length:text.length};
  const indent=content.length-content.trimStart().length;
  return {start:at+indent,length:content.trim().length};
}
// Whether an import or export declaration of a file names a module through a
// specifier a library's error is reported at (refusedModules): start is where
// the specifier's text starts in the file.
export const refusedImport=(refused,file,start)=>!!refused?.size&&refused.has(`${sourceKey(file)}#${start}`);
// Whether a declaration is an alias an import or export declaration makes
// through a refused specifier (refusedImport).
function refusedAlias(ts,declaration,refused){
  const statement=ts.findAncestor(declaration,item=>ts.isImportDeclaration(item)||ts.isExportDeclaration(item));
  const specifier=statement?.moduleSpecifier;
  if(!specifier||!ts.isStringLiteral(specifier))return false;
  const source=statement.getSourceFile();
  return refusedImport(refused,source.fileName,specifier.getStart(source)+1);
}
// Whether the way from an import binding to what it names passes through a
// refused file (refusedFile) or a refused specifier (refusedImport): an alias
// declared there, or what the last alias names.
function throughRefused(ts,checker,node,refused,libraries,reached){
  if(!refused.size)return false;
  let symbol=node&&checker.getSymbolAtLocation(node);
  for(const seen=new Set();symbol&&!seen.has(symbol);){
    seen.add(symbol);
    if(symbol.declarations?.some(declaration=>refusedFile(refused,declaration.getSourceFile().fileName)||refusedAlias(ts,declaration,refused)))return true;
    if(!(symbol.flags&ts.SymbolFlags.Alias))return false;
    symbol=checker.getImmediateAliasedSymbol(symbol);
  }
  return false;
}
// Resolve each binding that a Surface file imports from a local module (not a
// .eln file) with TypeScript's checker. Default .eln imports are already
// component records and are not repeated. Tags naming a binding that is not a
// component are ELN-COMPONENT-IMPORT at the tag. unparsed(file) tells a
// Surface file that exists but does not parse, whose error stands for the tags
// that name it. refused holds the modules packaging refuses by their path,
// the specifiers a library's error is reported at and the packages whose
// library import is refused (refusedModules), whose error stands for the tags
// that resolve through them; libraries is the run's library cache, and
// reached the files valid imports reach (reachedFiles).
export function resolveComponentImports(ts,program,records,{virtualOf,unparsed=()=>false,refused=new Set(),libraries,reached}){
  const checker=program.getTypeChecker(),isComponent=componentSymbol(ts,checker,{virtualOf});
  const files=new Map();
  for(const file of program.getSourceFiles()){const surface=virtualOf(file.fileName);if(surface!==undefined)files.set(sourceKey(surface),file);}
  const components=new Map(),diagnostics=[];
  for(const ir of records){
    const file=files.get(sourceKey(ir.filename));
    if(!file)continue;
    // The projected header declares the same bindings as the .eln header.
    const bindings=new Map();
    for(const statement of file.statements){
      const clause=ts.isImportDeclaration(statement)?statement.importClause:undefined;
      if(!clause)continue;
      if(clause.name)bindings.set(clause.name.text,clause.name);
      const named=clause.namedBindings;
      if(named&&ts.isNamespaceImport(named))bindings.set(named.name.text,named.name);
      else if(named)for(const element of named.elements)bindings.set(element.name.text,element.name);
    }
    const tags=tagsOf(ir.ui),found=[];
    // Whether the header's import of a path resolves to no module.
    const literals=new Map();
    for(const statement of file.statements)if(ts.isImportDeclaration(statement)&&ts.isStringLiteral(statement.moduleSpecifier)&&!literals.has(statement.moduleSpecifier.text))literals.set(statement.moduleSpecifier.text,statement.moduleSpecifier);
    const unresolved=specifier=>{const literal=literals.get(specifier);return !!literal&&!resolvedAt(ts,program,file,literal)?.resolvedModule;};
    for(const imp of ir.imports){
      if(imp.path.endsWith('.eln'))continue;
      for(const name of imp.names??[]){
        const node=bindings.get(name.local);
        const surface=name.imported!=='*'&&node?isComponent(checker.getSymbolAtLocation(node)):undefined;
        if(surface){
          found.push({path:surface,local:name.local,typeOnly:name.typeOnly,defaultOnly:true,binding:'default',component:true,via:imp.path,nameSpan:name.nameSpan,pathSpan:name.nameSpan});
          continue;
        }
        // A library's error at the import stands for every name it imports.
        if(!tags.has(name.local)||refusedImport(refused,ir.filename,imp.pathSpan.start))continue;
        const message=notComponent(ts,checker,name,node,imp.path,{ir,virtualOf,unparsed,refused,libraries,reached,unresolved:unresolved(imp.path)});
        if(message!==undefined)for(const tag of tags.get(name.local))diagnostics.push({code:'ELN-COMPONENT-IMPORT',file:ir.filename,line:tag.line,...tag.nameSpan,message});
      }
    }
    if(found.length)components.set(sourceKey(ir.filename),found);
  }
  return {components,diagnostics};
}

// New IRs whose imports carry the resolved component records right after the
// statement each came from, and whose componentNames lists every local that
// names a component (default .eln imports included). Applying it again
// replaces the records of an earlier resolution.
export function withComponentImports(graph,components){
  const resolved=new Map();
  for(const [file,ir] of graph){
    const found=components.get(sourceKey(ir.filename))??[],imports=[];
    for(const imp of ir.imports){
      if(imp.component)continue;
      imports.push(imp);
      for(const record of found)if(imp.names?.some(name=>name.local===record.local&&name.nameSpan.start===record.nameSpan.start))imports.push(record);
    }
    const componentNames=new Set(imports.filter(imp=>imp.component||(imp.path.endsWith('.eln')&&imp.defaultOnly)).map(imp=>imp.local));
    resolved.set(file,{...ir,imports,componentNames});
  }
  return resolved;
}

// JavaScript modules are not type-checked (allowJs without checkJs), yet their
// re-exports decide which component a name is. Every semantic error TypeScript
// gives within their export declarations and .eln imports (a missing module or
// name, an ambiguous star export, a name exported that nothing declares), and
// a .eln file named by import() or an import type that does not resolve, come
// from a second program that checks JavaScript; ordinary JavaScript stays
// unchecked. Returns that program's diagnostics, at the same offsets as in the
// scripts. host is a compiler host that resolves as the program did.
// rootNames roots the second program elsewhere than the first, as check:project
// roots its program; a script that program does not reach is not checked.
export function javascriptLinkingDiagnostics(ts,program,scripts,host,{rootNames=program.getRootFileNames()}={}){
  if(!scripts.length)return [];
  // checkJs does not change a declaration file, so the libraries are not parsed again.
  const shared=Object.create(host);
  shared.getSourceFile=(file,...rest)=>{const source=program.getSourceFile(file);return source?.isDeclarationFile?source:host.getSourceFile(file,...rest);};
  const checked=ts.createProgram({rootNames,options:{...program.getCompilerOptions(),checkJs:true},host:shared});
  const errors=[];
  for(const script of scripts){
    const source=checked.getSourceFile(script.fileName);
    if(!source)continue;
    const reported=new Set(program.getSemanticDiagnostics(script).map(d=>`${d.code}:${d.start}`));
    const declarations=source.statements.filter(node=>ts.isExportDeclaration(node)||
      (ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)&&node.moduleSpecifier.text.endsWith('.eln')));
    // A relative .eln specifier of import() or an import type that does not
    // resolve: discovery follows those, so it names a missing Surface file. A
    // package .eln specifier there is not followed by discovery, and its
    // "Cannot find module" (moduleNotFound) is left out, as it would be in
    // any statement but a declaration.
    const surfaces=new Set(moduleSpecifiers(ts,source).filter(literal=>/^\.\.?\/.*\.eln$/.test(literal.text)).map(literal=>literal.getStart(source)));
    for(const d of checked.getSemanticDiagnostics(source)){
      if(d.start===undefined||reported.has(`${d.code}:${d.start}`))continue;
      if(!declarations.some(node=>d.start>=node.getStart(source)&&d.start+d.length<=node.end)&&!(moduleNotFound(d)&&surfaces.has(d.start)))continue;
      errors.push(d);
    }
  }
  return errors;
}

// Every reference to a component in a TypeScript or JavaScript module, in a
// value or a type position. Import bindings (JSDoc @import tags too) and re-exports (`export … from`,
// `export {B}`, `export default B`) are not references: a component may only pass through. Each
// use is reported where it occurs. An import() call or an import type naming a
// Surface file is a use at its specifier; an import type's member is part of
// that use. Of another module, they are references only through the member read. isComponentSymbol(symbol) receives the
// symbol at the reference and returns the component's .eln path or undefined.
// libraries, the run's library cache: a library's component is written by its
// real path, which check:project and the editor write by its package's name
// (libraryNames), as anything they report names a library's file.
export function componentUseDiagnostics(ts,program,sourceFile,isComponentSymbol,{libraries}={}){
  const checker=program.getTypeChecker(),diagnostics=[];
  // A component is named by its path from the module's real path, which a
  // module opened through a link does not share.
  const from=path.dirname(sourcePath(sourceFile.fileName));
  // JavaScript writes types in JSDoc, which forEachChild does not visit.
  const javascript=/\.[cm]?jsx?$/i.test(sourceFile.fileName);
  function report(node,name,surface){
    let relative=path.relative(from,surface).replaceAll(path.sep,'/');
    if(!relative.startsWith('.'))relative='./'+relative;
    if(libraries?.size&&libraryOf(sourcePath(surface),{cache:libraries}))relative=sourcePath(surface);
    const start=node.getStart(sourceFile);
    diagnostics.push({code:'ELN-COMPONENT-USE',file:path.resolve(sourceFile.fileName),line:sourceFile.getLineAndCharacterOfPosition(start).line+1,start,length:node.getWidth(sourceFile),
      message:`'${name}' is the Surface component ${relative}; it can only be re-exported here and rendered as a tag in a .eln file`});
  }
  function visit(node){
    if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)||isJSDocImport(ts,node))return;
    // Only a Surface file named directly is a use as a whole. Of an ordinary
    // module, what is read from it may be: `import("./lib.ts").default` is the
    // reference to report, `import("./lib.ts").Helper` is not.
    const literal=importedModule(ts,node);
    if(literal&&ts.isStringLiteralLike(literal)&&/\.eln$/.test(literal.text)){
      const module=checker.getSymbolAtLocation(literal),contract=module&&checker.tryGetMemberInModuleExports('default',module);
      const surface=contract&&isComponentSymbol(contract);
      if(surface){
        report(literal,literal.text,surface);
        if(ts.isImportTypeNode(node))return;
      }
    }
    // `export default B` of an import binding re-exports it, as `export {B as default}` does.
    if(ts.isExportAssignment(node)&&!node.isExportEquals&&ts.isIdentifier(node.expression)&&
      (checker.getSymbolAtLocation(node.expression)?.flags&ts.SymbolFlags.Alias))return;
    if(javascript)for(const doc of node.jsDoc??[])visit(doc);
    if(ts.isIdentifier(node)){
      const symbol=ts.isShorthandPropertyAssignment(node.parent)&&node.parent.name===node
        ?checker.getShorthandAssignmentValueSymbol(node.parent):checker.getSymbolAtLocation(node);
      const surface=symbol&&isComponentSymbol(symbol);
      if(surface)report(node,node.text,surface);
    }
    // A member read with a literal key, `lib["B"]` or `(typeof lib)["B"]`: the
    // checker gives the member of the object's type at the key.
    if(ts.isStringLiteralLike(node)&&(ts.isElementAccessExpression(node.parent)&&node.parent.argumentExpression===node||
      ts.isLiteralTypeNode(node.parent)&&ts.isIndexedAccessTypeNode(node.parent.parent)&&node.parent.parent.indexType===node.parent)){
      const symbol=checker.getSymbolAtLocation(node),surface=symbol&&isComponentSymbol(symbol);
      if(surface)report(node,node.text,surface);
    }
    // A member read by destructuring, `const {B} = lib` or `{"B": local}`: the
    // binding name is a new variable, so the member is read from the types the
    // pattern destructures.
    if(ts.isBindingElement(node)&&ts.isObjectBindingPattern(node.parent)){
      const key=bindingKey(node),surface=key&&componentAmong(()=>bindingSources(node.parent),key.text);
      if(surface)report(key,key.text,surface);
    }
    // The same read in a destructuring assignment, `({B} = lib)`,
    // `({B: local} = lib)` or `({"B": local} = lib)`.
    if((ts.isShorthandPropertyAssignment(node)||ts.isPropertyAssignment(node))&&ts.isObjectLiteralExpression(node.parent)){
      const target=assignmentTarget(node.parent),key=target&&(ts.isIdentifier(node.name)?node.name:literalKey(node.name));
      const surface=key&&assignedComponent(node,key,target.spread);
      if(surface)report(key,key.text,surface);
    }
    ts.forEachChild(node,visit);
  }
  // The component a member named name of any of types is, or undefined. A
  // failure while typing leaves this one read unreported.
  function componentAmong(types,name){
    try{
      for(const type of types()){
        const symbol=type&&checker.getPropertyOfType(type,name),surface=symbol&&isComponentSymbol(symbol);
        if(surface)return surface;
      }
    }catch{return undefined;}
  }
  // The component a destructuring assignment reads, if any. TypeScript's query
  // takes an identifier key of a target it can type itself, and asserts on a
  // target reached through a spread; it also reads a nested target with a
  // default from the default alone. So the member is also read from every type
  // the target destructures. The query has always existed; it is guarded all
  // the same, as the plugin runs with the workspace's TypeScript.
  function assignedComponent(node,key,spread){
    // An element read by index is never the component itself, and the rest's
    // own members are those of an array.
    if(restIndex(node.parent,key.text)!==undefined)return undefined;
    if(!spread&&ts.isIdentifier(key)&&checker.getPropertySymbolOfDestructuringAssignment){
      let symbol;
      try{symbol=checker.getPropertySymbolOfDestructuringAssignment(key);}catch{symbol=undefined;}
      const surface=symbol&&isComponentSymbol(symbol);
      if(surface)return surface;
    }
    return componentAmong(()=>targetSources(node.parent),key.text);
  }
  // The index in the outer array that a numeric key of an object rest target
  // names, as in `[a, ...{0: b}]`: the elements before the rest, plus the key.
  // Undefined for any other target or key.
  function restIndex(object,name){
    const parent=object.parent;
    if(!ts.isSpreadElement(parent)||!ts.isArrayLiteralExpression(parent.parent)||!/^(?:0|[1-9]\d*)$/.test(name))return undefined;
    return parent.parent.elements.indexOf(parent)+Number(name);
  }
  const assigns=node=>ts.isBinaryExpression(node.parent)&&node.parent.operatorToken.kind===ts.SyntaxKind.EqualsToken&&node.parent.left===node;
  // Whether `target = value` is the default of an element of an outer target,
  // `[target = value]` or `{key: target = value}`, rather than the assignment.
  const isDefault=binary=>ts.isArrayLiteralExpression(binary.parent)||ts.isPropertyAssignment(binary.parent)&&binary.parent.initializer===binary;
  // Whether an object or array literal is the target of a destructuring
  // assignment (the left side of `=` or the target of `for…of`, directly or
  // nested in another such target, with a default or not), and whether a
  // spread is on the way. Undefined for any other literal. An object rest
  // target (`{...{B}}`) is rejected by JavaScript's grammar; it reads nothing.
  function assignmentTarget(literal){
    let spread=false;
    for(let node=literal;;){
      const parent=node.parent;
      if(assigns(node)&&!isDefault(parent))return {spread};
      if(ts.isForOfStatement(parent)&&parent.initializer===node)return {spread};
      const element=assigns(node)?parent:node,holder=element.parent;
      if(ts.isPropertyAssignment(holder)&&holder.initializer===element)node=holder.parent;
      else if(ts.isArrayLiteralExpression(holder))node=holder;
      else if(ts.isSpreadElement(holder)&&ts.isArrayLiteralExpression(holder.parent)){spread=true;node=holder.parent;}
      else return undefined;
      if(!ts.isObjectLiteralExpression(node)&&!ts.isArrayLiteralExpression(node))return undefined;
    }
  }
  // A string, numeric or literal computed key.
  function literalKey(name){
    if(ts.isStringLiteralLike(name)||ts.isNumericLiteral(name))return name;
    if(ts.isComputedPropertyName(name)&&(ts.isStringLiteralLike(name.expression)||ts.isNumericLiteral(name.expression)))return name.expression;
  }
  // The types a destructuring assignment target reads from: the assigned value,
  // the iterated element for `for…of`, or the member or element of an outer
  // target it is nested in; with a default, that default as well, which is
  // read when the value is undefined. An object target of an array rest reads
  // the remaining elements: by a numeric key the element that many places
  // after the rest, by any other key the array's own members.
  function targetSources(node){
    const parent=node.parent;
    if(assigns(node)){
      const value=checker.getTypeAtLocation(parent.right);
      return isDefault(parent)?[value,...targetSources(parent)]:[value];
    }
    if(ts.isForOfStatement(parent))return [elementOf(checker.getTypeAtLocation(parent.expression))];
    if(ts.isPropertyAssignment(parent)){
      const key=ts.isIdentifier(parent.name)?parent.name:literalKey(parent.name),index=key&&restIndex(parent.parent,key.text);
      if(index!==undefined)return elementSources(parent.parent.parent.parent,index);
      return key?targetSources(parent.parent).map(type=>memberType(type,key.text,parent)):[];
    }
    if(ts.isArrayLiteralExpression(parent))return elementSources(parent,parent.elements.indexOf(node));
    if(ts.isSpreadElement(parent)&&ts.isArrayLiteralExpression(parent.parent))return targetSources(parent.parent);
    return [];
  }
  // The types of the element at index of an array target, through the rests
  // it is the target of: the element of a rest is that of the outer array,
  // after the elements before the rest.
  function elementSources(array,index){
    const parent=array.parent;
    if(ts.isSpreadElement(parent)&&ts.isArrayLiteralExpression(parent.parent))return elementSources(parent.parent,parent.parent.elements.indexOf(parent)+index);
    return targetSources(array).map(type=>elementType(type,index,array));
  }
  // The types a binding pattern destructures: TypeScript's own type for it,
  // the declaration's value and default, and for a nested pattern the member
  // or element of every type its outer pattern destructures, with the
  // element's default. TypeScript types an element as any when the value has
  // none, as in `const [{B} = lib] = []`, though the default is still read.
  function bindingSources(pattern){
    const types=[checker.getTypeAtLocation(pattern)],parent=pattern.parent;
    if(parent.initializer)types.push(checker.getTypeAtLocation(parent.initializer));
    if(ts.isBindingElement(parent))types.push(...bindingSources(parent.parent).map(type=>bindingMember(type,parent)));
    return types;
  }
  // The type an element of a binding pattern takes from a type the pattern
  // destructures. A rest takes the type itself: its elements are those of the
  // outer array, after the elements before the rest.
  function bindingMember(type,element){
    const pattern=element.parent;
    if(!type||element.dotDotDotToken)return type;
    if(ts.isObjectBindingPattern(pattern)){
      const key=element.propertyName?(ts.isIdentifier(element.propertyName)?element.propertyName:literalKey(element.propertyName)):ts.isIdentifier(element.name)?element.name:undefined;
      if(!key)return undefined;
      // An object pattern of an array rest, `[a, ...{0: b}]`: a numeric key
      // names the element that many places after the rest.
      if(/^(?:0|[1-9]\d*)$/.test(key.text)&&restShift(pattern)!==undefined)return elementType(type,restShift(pattern)+Number(key.text),element);
      return memberType(type,key.text,element);
    }
    return elementType(type,pattern.elements.indexOf(element)+(restShift(pattern)??0),element);
  }
  // How many elements of the outer array come before a pattern that is the
  // target of an array rest, through rests of rests; undefined for a pattern
  // that is not one.
  function restShift(pattern){
    let shift;
    for(let inner=pattern;ts.isBindingElement(inner.parent)&&inner.parent.dotDotDotToken&&ts.isArrayBindingPattern(inner.parent.parent);inner=inner.parent.parent)
      shift=(shift??0)+inner.parent.parent.elements.indexOf(inner.parent);
    return shift;
  }
  function memberType(type,name,location){
    const member=type&&checker.getPropertyOfType(type,name);
    return member&&checker.getTypeOfSymbolAtLocation(member,location);
  }
  // Past the end of a tuple there is no element; an array has them all.
  function elementType(type,index,location){
    if(!type)return undefined;
    const member=checker.getPropertyOfType(type,String(index));
    if(member)return checker.getTypeOfSymbolAtLocation(member,location);
    return checker.isTupleType?.(type)?undefined:elementOf(type);
  }
  const elementOf=type=>type&&checker.getIndexTypeOfType?.(type,ts.IndexKind.Number);
  // The key of a destructured member that no identifier visit resolves: a
  // shorthand name, or a literal one. `{default: B}` is an identifier key. A
  // rest element reads no member by its name.
  function bindingKey(node){
    if(node.dotDotDotToken)return;
    const key=node.propertyName;
    if(!key)return ts.isIdentifier(node.name)?node.name:undefined;
    if(ts.isStringLiteralLike(key))return key;
    if(ts.isComputedPropertyName(key)&&ts.isStringLiteralLike(key.expression))return key.expression;
  }
  visit(sourceFile);
  return diagnostics;
}
