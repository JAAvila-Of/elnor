import path from 'node:path';
import {builtinModules} from 'node:module';
import {createHash} from 'node:crypto';
import {lazyTs} from './typescript.mjs';
import {resolveModule} from './module-resolution.mjs';
import {bindSource} from './binding-analysis.mjs';
import {createModuleResolutionOptions,assetBindingMessage} from './typescript-configuration.mjs';
import {sourceKey as canonical,sourceHash,projectHash,projectPath,sourcePath,sourceImport,logicalKey,packageFile} from './source-identity.mjs';
import {localModuleDirectory} from './module-revision.mjs';
import {classifySpecifier,libraryOf,libraryEscape,refusesEveryImport} from './component-library.mjs';
import {bareSpecifier} from './specifiers.mjs';

// Elnor's TypeScript, loaded at its first use rather than when this module
// is (lazyTs): Elnor's TypeScript server plugin bundles this module and must
// not load a second TypeScript for a project that never needs it.
const ts=lazyTs;
// The module options, read with the first module planned (see ts above).
let resolutionOptions;
const options=()=>resolutionOptions??=createModuleResolutionOptions();
const builtins=new Set(builtinModules.filter(name=>!name.startsWith('_')));
export const packagePrefix='elnor-package:';
// A specifier the planner reads as a package's: a bare one (specifiers.mjs),
// whose name the classifier holds to npm's rule, or a node: one.
export function isPackageSpecifier(specifier){return specifier.startsWith('node:')||bareSpecifier(specifier);}
export function isRemoteSpecifier(specifier){return /^https?:\/\//i.test(specifier);}
// The codes of a library import that is not valid, or of a module a library
// may not have: each is reported where its specifier is written.
export const libraryCode=code=>code==='ELN-LIBRARY-ENTRY'||code==='ELN-LIBRARY-VERSION'||code==='ELN-PACKAGE-SURFACE';
// An error reported where its specifier is written: a library's (libraryCode),
// or a refusal of the classifier's under another code (refusal: a self-name
// whose exports give the subpath no target, or an ordinary package the build
// cannot resolve at runtime in a mode, ELN-PACKAGE-RESOLVE), told apart
// from the planner's own error for a package it cannot resolve.
export const libraryError=error=>libraryCode(error.code)||error.refusal===true;
// A module's refused library imports, from the errors a planner reports for
// it (errors(file): its own and those of the modules it reaches), by the
// specifier each import writes: Map specifier -> the library errors of the
// module's own imports of it. TypeScript resolves a module's imports of one
// name (in one resolution mode) once, so every tool refuses all of them where
// any one is refused: an import read only in types beside one read as a
// value resolves to no module too, whatever their order.
export function libraryRefusals(errors,file){
  const key=canonical(file),found=new Map();
  for(const error of errors){
    if(!libraryError(error)||typeof error.start!=='number'||typeof error.specifier!=='string'||canonical(error.file)!==key)continue;
    if(!found.has(error.specifier))found.set(error.specifier,[]);
    if(!found.get(error.specifier).some(other=>other.start===error.start))found.get(error.specifier).push(error);
  }
  return found;
}
// What refuses a name a module writes, so that it resolves to no module:
// the one rule of check:project, the Surface language service and Elnor's
// TypeScript plugin for a module's literal (a Surface header's is refused
// by its place, refusedImport in component-imports.mjs).
// - {every: true}: the classifier refuses every import of the name, one
//   only types read included, in every resolution mode (refusesEveryImport).
// - {refused}: what the module's own refusals hold for the name (refusals():
//   libraryRefusals of the planner's errors for the module, or what a tool
//   keeps of them): a library's error or a refusal at a bare name, or, in a
//   library's module (inLibrary), a relative path the library may not
//   write. Never in a declaration file, which the planner does not plan,
//   nor for a require() (commonjs), which TypeScript resolves apart from
//   the module's imports of the name.
// - undefined: nothing refuses it.
// found: how the name classifies (classifyImport), undefined for a
// relative one. A name nothing provides (found.absent) is refused where the
// planner refuses it and still holds no literal: the caller leaves each of
// its imports to TypeScript's own TS2307.
export function literalRefusal(name,found,{declaration,commonjs,inLibrary,refusals}){
  if(refusesEveryImport(found))return {every:true};
  if(declaration||commonjs())return undefined;
  if(/^\.\.?\//.test(name)?!inLibrary():found?.kind!=='error')return undefined;
  const refused=refusals().get(name);
  return refused&&{refused};
}
const loopbackUrl=/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i;
export const stylesheetExtension=/\.css$/i;
export const assetExtension=/\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;
const refusedExtension=/\.(?:scss|sass|less|styl|wasm)$/i;
// Whether a file name is a declaration file's, by TypeScript's rule. Its own
// test, ts.isDeclarationFileName, is internal (not in typescript.d.ts), so a
// release may drop it: it is used while present, and a copy otherwise.
export function isDeclarationFileName(file,typescript=ts){
  return typeof typescript.isDeclarationFileName==='function'?typescript.isDeclarationFileName(file):declarationFileName(file);
}
// The copy of TypeScript's getDeclarationFileExtension: a name ending in
// .d.ts, .d.mts or .d.cts (without one trailing separator), or a name ending
// in .ts whose base name holds .d. (x.d.css.ts, for an arbitrary extension).
// Case counts. The base name is TypeScript's getBaseFileName: none when the
// root of the name spans all of it (//server, http://host).
export function declarationFileName(file){
  const name=/[\\/]$/.test(file)?file.slice(0,-1):file;
  if(['.d.ts','.d.mts','.d.cts'].some(extension=>name.endsWith(extension)))return true;
  if(!(file.length>'.ts'.length&&file.endsWith('.ts')))return false;
  return baseFileName(file).includes('.d.');
}
function baseFileName(file){
  let name=file.replaceAll('\\','/');
  if(rootLength(name)===name.length)return '';
  if(name.endsWith('/'))name=name.slice(0,-1);
  return name.slice(Math.max(rootLength(name),name.lastIndexOf('/')+1));
}
// TypeScript's getRootLength, of a name with forward slashes: a POSIX root,
// a UNC server, a drive, or a URL's scheme and authority.
function rootLength(name){
  if(!name)return 0;
  if(name[0]==='/'){
    if(name[1]!=='/')return 1;
    const end=name.indexOf('/',2);
    return end<0?name.length:end+1;
  }
  const volume=character=>/^[A-Za-z]$/.test(character??'');
  if(volume(name[0])&&name[1]===':'){
    if(name[2]==='/')return 3;
    if(name.length===2)return 2;
  }
  const scheme=name.indexOf('://');
  if(scheme<0)return 0;
  const authority=scheme+'://'.length,authorityEnd=name.indexOf('/',authority);
  if(authorityEnd<0)return name.length;
  const host=name.slice(authority,authorityEnd);
  if(name.slice(0,scheme)==='file'&&(host===''||host==='localhost')&&volume(name[authorityEnd+1])){
    const at=authorityEnd+2;
    const separatorEnd=name[at]===':'?at+1:name[at]==='%'&&name[at+1]==='3'&&/[aA]/.test(name[at+2]??'')?at+3:-1;
    if(separatorEnd!==-1){
      if(name[separatorEnd]==='/')return separatorEnd+1;
      if(separatorEnd===name.length)return separatorEnd;
    }
  }
  return authorityEnd+1;
}
// What a specifier names by its extension; a package entry is classified later,
// once the bundler resolves it.
function assetKind(specifier){
  if(refusedExtension.test(specifier))return 'refused';
  if(stylesheetExtension.test(specifier))return 'stylesheet';
  if(assetExtension.test(specifier))return 'asset';
}
// A dynamic import, and whether it is deferred: import() is 'import', and
// import.defer(), which loads its module the same way and evaluates it when
// one of its exports is first read, is 'defer'. Undefined for any other node. The callee of
// import.defer() is no import.meta.
export function dynamicImport(node){
  if(!ts.isCallExpression(node))return undefined;
  if(node.expression.kind===ts.SyntaxKind.ImportKeyword)return 'import';
  if(deferCallee(node.expression))return 'defer';
}
const deferCallee=node=>ts.isMetaProperty(node)&&node.keywordToken===ts.SyntaxKind.ImportKeyword&&node.name.text==='defer';
// import.meta, or another import.name that is not the callee of import.defer().
export const importMeta=node=>ts.isMetaProperty(node)&&node.keywordToken===ts.SyntaxKind.ImportKeyword&&!(deferCallee(node)&&ts.isCallExpression(node.parent)&&node.parent.expression===node);
// What packaging says of a dynamic import of either kind.
export const dynamicImportMessage=kind=>kind==='defer'?'Deferred dynamic import (import.defer()) is outside the local ESM packaging experiment':'Dynamic import is outside the local ESM packaging experiment';
// The import of a module without bindings (import "x"), with a default, named or namespace binding.
export function bindingOf(node){
  if(ts.isExportDeclaration(node))return node.exportClause&&!ts.isNamespaceExport(node.exportClause)?'named':'namespace';
  const clause=node.importClause;
  if(!clause)return 'none';
  if(clause.namedBindings)return ts.isNamespaceImport(clause.namedBindings)?'namespace':'named';
  return 'default';
}
// An installed browser package can supply a bare name such as "buffer".
// Declarations alone cannot, and node: always names the Node runtime.
export function classifyImport(specifier, importer, options) {
  const found = classifySpecifier(specifier, importer, options);
  if (!specifier.startsWith('node:')) {
    if (found?.kind !== 'package' || found.entries) return found;
    const [first, second] = specifier.split('/');
    if (!builtins.has(first) && !builtins.has(first + '/' + second)) return found;
  }
  return {kind: 'error', runtime: true, code: 'ELN-PACKAGE-NODE',
    message: `Node built-in modules do not run in the browser: '${specifier}'`};
}
export function retainedModuleSource(source,file='projection.ts'){
  return ts.transpileModule(source,{fileName:file,compilerOptions:{
    target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,
  }}).outputText;
}
const surfaceSpecifier=/^\.\.?\/.*\.eln$/,surfaceDeclaration=/\.d\.eln\.ts$/;
const importsDefault=elements=>elements.length>0&&elements.every(element=>(element.propertyName??element.name).text==='default');
// The forms in which a local module may name a Surface file: a re-export of its
// default (`export {default as X} from`, `export {default} from`), or an import
// of its default (`import X from`, `import {default as X} from`) to export it.
function surfaceReexportForm(node){
  if(ts.isExportDeclaration(node))return !!node.exportClause&&ts.isNamedExports(node.exportClause)&&importsDefault(node.exportClause.elements);
  const clause=node.importClause,named=clause?.namedBindings;
  if(!clause)return false;
  if(!named)return !!clause.name;
  return !clause.name&&ts.isNamedImports(named)&&importsDefault(named.elements);
}
// The statements that export a marker under each name of components (name to
// Surface file), placed at the start of code. The marker is a function behind
// a Proxy whose every trap throws ELN-COMPONENT-USE: reading the binding
// cannot fail, any use of the value does. It is defined here, so no module
// depends on another for it, and its names are ones code does not contain.
const markerTraps=['apply','construct','get','set','has','deleteProperty','defineProperty','getOwnPropertyDescriptor','ownKeys','getPrototypeOf','setPrototypeOf','isExtensible','preventExtensions'];
function componentMarkers(components,code,sourceName){
  let marker='__elnor_component';
  while(code.includes(marker))marker='_'+marker;
  const exportName=name=>/^[A-Za-z_$][\w$]*$/.test(name)?name:JSON.stringify(name);
  const lines=[`const ${marker} = (name, source) => {`,
    '  const fail = () => { throw new Error("ELN-COMPONENT-USE: " + name + " is the Surface component " + source + "; it can only be rendered as a tag in a .eln file"); };',
    `  return new Proxy(function () {}, { ${markerTraps.map(trap=>`${trap}: fail`).join(', ')} });`,
    '};'];
  const names=[];
  for(const [index,[name,surface]] of [...components].entries()){
    lines.push(`const ${marker}_${index} = /* @__PURE__ */ ${marker}(${JSON.stringify(name)}, ${JSON.stringify(sourceName(surface))});`);
    names.push(`${marker}_${index} as ${exportName(name)}`);
  }
  lines.push(`export { ${names.join(', ')} };`);
  return lines.join('\n')+'\n';
}
export function moduleEdges(sf){
  return sf.statements.filter(node=>(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier));
}

// Read and transpile a bounded local ESM graph. Nothing in this planner imports
// or evaluates user modules; its host can expose editor-owned unsaved sources.
// With a project root, module names hash the project-relative path, so the
// output names no location on the building machine.
// A bare specifier that names an Elnor library (component-library.mjs) is
// planned as a local module whose file is the library's TypeScript index:
// the library is compiled as the application's own source. Its modules
// follow the local rules restricted to TypeScript (a .js or .mjs module
// reached inside it is ELN-LIBRARY-ENTRY), and its own bare imports are
// package or library imports resolved from its directory. libraries: the
// run's library cache, shared with whatever else the run classifies; a
// library file's name is its package's (projectHash, projectPath).
// classifyHost: the host bare imports are classified with, where the
// planner's own records what it reads and the classification is kept
// another way (the Surface language service keeps a plan for the view of
// the disk it classified with).
export function createModulePlanner(host=ts.sys,{root,libraries=new Map(),classifyHost=host}={}){
  const records=new Map(),included=new Set(),counts={settleVisits:0},projectPaths=new Map();
  function emitModule(filename){
    // A program, rather than isolated transpilation, is required to erase
    // implicit type reexports through imported aliases and module barrels.
    // A Surface file is a type here (./X.eln resolves to X.d.eln.ts), so
    // TypeScript's own emit drops every re-export of a component, through any
    // chain, as it drops re-exports of types: the checker decides what names a
    // component, and no component's code reaches the emitted module. Each name
    // it exports as a component gets a marker in its place (see visit).
    const emitOptions={...options(),allowImportingTsExtensions:false,allowArbitraryExtensions:true,noLib:true,types:[],
      skipLibCheck:true,noEmitOnError:false,outDir:path.join(path.dirname(filename),'.elnor-virtual-output')};
    const emitHost=ts.createCompilerHost(emitOptions);
    emitHost.readFile=file=>surfaceDeclaration.test(file)?'declare interface Component {}\nexport default Component;\n':host.readFile(file);
    emitHost.fileExists=file=>surfaceDeclaration.test(file)||host.fileExists(file);
    if(host.directoryExists)emitHost.directoryExists=directory=>host.directoryExists(directory);
    emitHost.getSourceFile=(file,languageVersion)=>{
      const source=emitHost.readFile(file);
      return source===undefined?undefined:ts.createSourceFile(file,source,languageVersion,true);
    };
    const program=ts.createProgram([filename],emitOptions,emitHost);
    const input=program.getSourceFile(filename);
    if(!input)return undefined;
    // The bindings and re-exported names the checker resolves to a component.
    // A JavaScript module keeps its imports through emit, so these are removed
    // afterwards; a TypeScript module's emit has already dropped them.
    const checker=program.getTypeChecker(),locals=new Set(),exports=new Set();
    // The Surface file a symbol names, through any chain of aliases, or undefined.
    const surfaceOf=symbol=>{
      if(symbol&&symbol.flags&ts.SymbolFlags.Alias)symbol=checker.getAliasedSymbol(symbol);
      const file=symbol?.declarations?.map(declaration=>declaration.getSourceFile().fileName).find(file=>surfaceDeclaration.test(file));
      return file&&path.resolve(file.replace(surfaceDeclaration,'.eln'));
    };
    const component=name=>!!surfaceOf(checker.getSymbolAtLocation(name));
    // The names a module exports at runtime, as ES links them: its local
    // exports that are bindings at runtime, then the names of each star export
    // that is not type-only, which never carries a default and never shadows a
    // local export. TypeScript also lists names that only a type-only star or
    // a type-only import reaches, so the chain is followed here, one module at
    // a time; ambiguous star exports are TypeScript's error (TS2308). Star
    // exports and imports may form cycles, so the sets are the least fixed
    // point over every module reached: all start empty, and each is computed
    // again from the others until none grows. A name enters a set only through
    // a module that exports it, as ES resolves a cycle. A module's sets only
    // grow, and each change adds a name, so the iteration ends. A module is
    // computed when it is first reached, after the modules it reads that are
    // new, and again only when a set it read has grown since: in a chain each
    // is computed once, and only a cycle sends a module back.
    const runtime=new Map(),stale=new Set();
    let reader;
    const compute=entry=>{
      const outer=reader;reader=entry;counts.settleVisits++;
      const names=new Set(),local=new Set(entry.locals.map(symbol=>symbol.name));
      for(const symbol of entry.locals)if(runtimeBinding(symbol))names.add(symbol.name);
      for(const star of entry.stars)for(const name of runtimeNames(star))if(name!=='default'&&!local.has(name))names.add(name);
      reader=outer;
      if(names.size>entry.names.size){entry.names=names;for(const dependant of entry.readers)stale.add(dependant);}
    };
    const entryOf=module=>{
      let entry=runtime.get(module);
      if(entry)return entry;
      const file=module?.declarations?.find(ts.isSourceFile),surface=!!file&&surfaceDeclaration.test(file.fileName);
      entry={names:new Set(surface?['default']:[]),fixed:!file||surface,readers:new Set()};
      runtime.set(module,entry);
      if(!entry.fixed){
        entry.locals=checker.getExportsOfModule(module).filter(symbol=>symbol.declarations?.some(declaration=>declaration.getSourceFile()===file));
        entry.stars=file.statements.filter(statement=>ts.isExportDeclaration(statement)&&!statement.exportClause&&!statement.isTypeOnly&&statement.moduleSpecifier)
          .map(statement=>checker.getSymbolAtLocation(statement.moduleSpecifier));
        compute(entry);
      }
      return entry;
    };
    // A module's names as the module being computed reads them, once a new
    // module is computed: the reader is computed again if they grow later.
    const runtimeNames=module=>{const entry=entryOf(module);if(reader)entry.readers.add(reader);return entry.names;};
    const settle=module=>{
      const entry=entryOf(module);
      for(const dependant of stale){stale.delete(dependant);compute(dependant);}
      return entry.names;
    };
    // Whether an alias is a binding at runtime: no step of its chain is
    // type-only (`import type`, `export type {X}`, `{type X}`), and each step
    // that names a module (`import {X} from`, `export {X} from`, a default
    // import) reaches a name that module exports at runtime.
    const runtimeBinding=symbol=>{
      for(let current=symbol,seen=new Set();current&&current.flags&ts.SymbolFlags.Alias&&!seen.has(current);current=checker.getImmediateAliasedSymbol(current)){
        seen.add(current);
        for(const declaration of current.declarations??[]){
          if(ts.isTypeOnlyImportOrExportDeclaration(declaration))return false;
          const target=importedName(declaration);
          if(!target)continue;
          const module=checker.getSymbolAtLocation(target.specifier);
          if(module&&!runtimeNames(module).has(target.name))return false;
        }
      }
      return true;
    };
    // The module specifier and the name an import or re-export step reads.
    const importedName=declaration=>{
      if(ts.isImportClause(declaration))return {specifier:declaration.parent.moduleSpecifier,name:'default'};
      if(ts.isImportSpecifier(declaration))return {specifier:declaration.parent.parent.parent.moduleSpecifier,name:(declaration.propertyName??declaration.name).text};
      if(ts.isExportSpecifier(declaration)&&declaration.parent.parent.moduleSpecifier)return {specifier:declaration.parent.parent.moduleSpecifier,name:(declaration.propertyName??declaration.name).text};
    };
    // Every name the module exports at runtime that resolves to a component,
    // with its Surface file.
    const module=checker.getSymbolAtLocation(input),components=new Map();
    if(module){
      const names=settle(module);
      for(const symbol of checker.getExportsOfModule(module)){
        const surface=names.has(symbol.name)&&surfaceOf(symbol);
        if(surface)components.set(symbol.name,surface);
      }
    }
    for(const node of input.statements){
      if(ts.isImportDeclaration(node)&&node.importClause){
        const {name,namedBindings}=node.importClause;
        for(const binding of [name,...(namedBindings&&ts.isNamedImports(namedBindings)?namedBindings.elements.map(element=>element.name):[])])
          if(binding&&component(binding))locals.add(binding.text);
      }
      if(ts.isExportDeclaration(node)&&node.moduleSpecifier&&node.exportClause&&ts.isNamedExports(node.exportClause))
        for(const element of node.exportClause.elements)if(component(element.name))exports.add(element.name.text);
    }
    // Where each source statement that the emit keeps starts, so the output's
    // edges are matched to the statements they came from, not to the first
    // statement with the same specifier.
    const kept=new Set();
    let requireHelper = -1;
    const keep=()=>file=>{
      for(const statement of file.statements){const original=ts.getOriginalNode(statement);if(original.pos>=0&&original.getSourceFile()===input)kept.add(original.getStart(input));}
      // TypeScript adds a createRequire import to ESM for import = require().
      // The source already gets ELN-MODULE-CJS. Identify the synthetic edge
      // before printing so an explicit import of "module" keeps its own span.
      if (input.statements.some(ts.isImportEqualsDeclaration)) {
        requireHelper = moduleEdges(file).findIndex(edge =>
          ts.isImportDeclaration(edge) && edge.moduleSpecifier.text === 'module' &&
          ts.getOriginalNode(edge).pos < 0);
      }
      return file;
    };
    // An import or a re-export whose names are all components still evaluates
    // its module, as ES does, unless that module is side-effect free: it
    // becomes a bare import in its place, or goes. TypeScript would drop it as
    // a statement of types, and a JavaScript module would keep the components.
    // A module that goes is still where its components are evaluated, so its
    // record keeps that place in the evaluation order (pure, by start).
    const componentsOnly=new Map(),pure=new Map();
    for(const node of input.statements){
      if(!(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))||!node.moduleSpecifier||!ts.isStringLiteral(node.moduleSpecifier)||surfaceSpecifier.test(node.moduleSpecifier.text))continue;
      let names;
      if(ts.isExportDeclaration(node)){
        if(node.isTypeOnly||!node.exportClause||!ts.isNamedExports(node.exportClause))continue;
        names=node.exportClause.elements.filter(element=>!element.isTypeOnly).map(element=>element.name.text);
        if(!names.length||!names.every(name=>exports.has(name)))continue;
      }else{
        const clause=node.importClause;
        if(!clause||clause.isTypeOnly||(clause.namedBindings&&!ts.isNamedImports(clause.namedBindings)))continue;
        names=[clause.name,...(clause.namedBindings?.elements??[]).filter(element=>!element.isTypeOnly).map(element=>element.name)].filter(Boolean).map(name=>name.text);
        if(!names.length||!names.every(name=>locals.has(name)))continue;
      }
      const resolved=resolve(node.moduleSpecifier.text,filename);
      const target=resolved.file&&!resolved.asset?visit(resolved.file):undefined;
      const effectful=!(target&&sideEffectFree(target));
      componentsOnly.set(node,effectful);
      if(!effectful)pure.set(node.getStart(input),target);
    }
    const evaluate=context=>file=>componentsOnly.size?context.factory.updateSourceFile(file,file.statements.flatMap(statement=>{
      if(!componentsOnly.has(statement))return [statement];
      if(!componentsOnly.get(statement))return [];
      const bare=context.factory.createImportDeclaration(undefined,undefined,context.factory.createStringLiteral(statement.moduleSpecifier.text));
      return [ts.setOriginalNode(ts.setTextRange(bare,statement),statement)];
    })):file;
    let code;
    program.emit(input,(file,text)=>{if(/\.[cm]?js$/.test(file))code=text;},undefined,false,{before:[evaluate],after:[keep]});
    return code===undefined?undefined:{code,kept,locals,exports,pure,components,requireHelper};
  }
  function error(code,message,file,node,source){
    const start=node?.getStart?.()??0,length=node?.getWidth?.()??0;
    return {code,message,file,start,length,line:source.slice(0,start).split('\n').length};
  }
  const packageImports=new Map();
  // A package import is bundled later; here it must name a resolvable package.
  // typed: whether TypeScript resolves the specifier under Elnor's profile,
  // where the classifier already said (untyped); asked here otherwise.
  function resolvePackage(specifier,importer,typed){
    if(typed??resolveModule(specifier,sourcePath(importer),options(),host))return {package:true};
    // An installed package whose entry TypeScript does not resolve, such as a
    // stylesheet, is classified by the bundler once it resolves the file.
    if(installed(specifier,importer))return {package:true,kind:'asset-candidate'};
    return {code:'ELN-PACKAGE-RESOLVE',message:`Cannot resolve package '${specifier}' from ${path.dirname(sourcePath(importer))}; is it installed?`};
  }
  function installed(specifier,importer){
    const name=specifier.split('/').slice(0,specifier.startsWith('@')?2:1).join('/');
    for(let current=path.dirname(sourcePath(importer));;current=path.dirname(current)){
      if(host.fileExists(path.join(current,'node_modules',name,'package.json')))return true;
      if(path.dirname(current)===current)return false;
    }
  }
  // The binding is part of the identity: the bundler validates each binding of a
  // package that turns out to be a stylesheet or an asset.
  // entries: where Elnor's resolver runs the import in each mode
  // (package-entry.mjs), which the bundler hands esbuild.
  function recordPackage(specifier,importer,location,{binding='named',kind='module',local,entries}={}){
    const resolveDir=path.dirname(sourcePath(importer));
    const id=createHash('sha256').update(logicalKey(resolveDir)+'\0'+specifier+'\0'+binding).digest('hex').slice(0,16);
    if(!packageImports.has(id))packageImports.set(id,{id,specifier,resolveDir,importer:sourcePath(importer),line:location?.line??1,start:location?.start??0,length:location?.length??0,
      binding,kind,...(local?{local:true}:{}),...(entries?{entries}:{})});
    return packagePrefix+id;
  }
  const remoteImports=new Map();
  function recordRemote(url,importer,location,binding,type){
    const record={url,importer:sourcePath(importer),line:location?.line??1,start:location?.start??0,length:location?.length??0,binding,type};
    const key=JSON.stringify([url,logicalKey(record.importer),record.line,record.start]);
    if(!remoteImports.has(key))remoteImports.set(key,record);
  }
  // The library a bare specifier names, as resolve answers it: {file} for a
  // library import, {code, message} for one that is not valid; undefined for
  // an ordinary package.
  function resolveLibrary(specifier,importer){
    const library=classifyImport(specifier,sourcePath(importer),{ts,host:classifyHost,cache:libraries});
    if(library?.kind==='library')return {file:library.file};
    if(library?.kind==='package'&&library.entries)return {package:true,entries:library.entries,...(library.untyped?{untyped:true}:{})};
    if(library?.kind==='error')return {code:library.code,message:library.message,packageDir:library.packageDir,...((refusesEveryImport(library)||library.runtime)&&!libraryCode(library.code)?{refusal:true}:{}),
      ...(library.absent?{absent:true}:{})};
  }
  function resolve(specifier,importer,binding='named'){
    if(isRemoteSpecifier(specifier)){
      if(!/^https:\/\//i.test(specifier)&&!loopbackUrl.test(specifier))
        return {code:'ELN-CDN-ORIGIN',message:`URL imports use https:// (http:// only on localhost, 127.0.0.1 and [::1]): '${specifier}'`};
      let url;try{url=new URL(specifier);}catch{return {code:'ELN-CDN-ORIGIN',message:`Invalid URL import '${specifier}'`};}
      return {remote:true,type:stylesheetExtension.test(url.pathname)?'style':'script'};
    }
    // A library's file reaches nothing outside its package by a path
    // (libraryEscape, the one test of every tool): the build compiles
    // nothing through one. A reference only types read, which no edge
    // here meets, is refused where a program resolves it.
    const escape=libraryEscape(specifier,sourcePath(importer),{cache:libraries,host});
    if(escape)return {code:escape.code,message:escape.message};
    const asset=assetKind(specifier);
    if(asset==='refused')return {code:'ELN-ASSET-IMPORT',message:`Preprocessor and WebAssembly files are not supported: '${specifier}'`};
    if(asset==='stylesheet'&&binding!=='none')
      return {code:'ELN-ASSET-IMPORT',message:assetBindingMessage('stylesheet',specifier)};
    if(asset==='asset'&&(binding==='named'||binding==='namespace'))
      return {code:'ELN-ASSET-IMPORT',message:assetBindingMessage('asset',specifier)};
    if(isPackageSpecifier(specifier)){
      let library=resolveLibrary(specifier,importer);
      // A name nothing provides (absent) is refused where TypeScript reports
      // nothing and the bundler would be left to fail: an import with no
      // bindings, a stylesheet or an asset. Elsewhere TypeScript's TS2307
      // tells it, with resolvePackage's error at a value import.
      // Whether TypeScript resolves the name under Elnor's profile is the
      // classifier's answer where it gave one: a name nothing provides is
      // resolved by nothing, and an ordinary package says (untyped).
      const typed=library?.absent?false:library?.package?!library.untyped:undefined;
      if(library?.absent&&!asset&&binding!=='none')library=undefined;
      if(library&&!library.package)return library;
      // Where Elnor's resolver found the import's file in each mode, the
      // bundler uses it (entries).
      const entries=library?.entries;
      // Stylesheets, assets and side-effect imports may resolve to files that
      // TypeScript does not resolve (a package whose entry is CSS): the
      // bundler resolves and classifies them.
      if(asset||binding==='none'||entries&&library.untyped)return {package:true,kind:'asset-candidate',...(entries?{entries}:{})};
      const found=resolvePackage(specifier,importer,typed);
      return found.package&&entries?{...found,entries}:found;
    }
    if(asset){
      if(!/^\.\.?\//.test(specifier))return {code:'ELN-MODULE-PATH',message:`Only relative local asset paths are packaged: '${specifier}'`};
      const file=sourceImport(importer,specifier);
      if(!host.fileExists(file))return {code:'ELN-ASSET-RESOLVE',message:`Cannot find the ${asset==='stylesheet'?'stylesheet':'asset'} '${specifier}'`};
      return {asset:true,file:sourcePath(file)};
    }
    // A refused relative path names the module it refuses (module): the file
    // TypeScript loads for it, or the file it names. Never a declaration
    // file, which a valid path to its JavaScript loads as well. A declaration
    // file is one by TypeScript's rule: x.d.ts, or x.d.css.ts for an
    // arbitrary extension.
    if(!/^(\.\/|\.\.\/).+\.(?:mjs|js|mts|ts)$/.test(specifier)||isDeclarationFileName(specifier)){
      const refused={code:'ELN-MODULE-PATH',message:`Only relative local ESM module paths are packaged: '${specifier}'`};
      if(!/^\.\.?\//.test(specifier))return refused;
      const module=resolveModule(specifier,sourcePath(importer),options(),host)?.resolvedFileName??sourceImport(importer,specifier);
      return isDeclarationFileName(module)?refused:{...refused,module:sourcePath(module)};
    }
    const resolved=resolveModule(specifier,sourcePath(importer),options(),host);
    let file=resolved?.resolvedFileName;
    // TypeScript may resolve a JS contract to a declaration file. Package the
    // actual JS file when it exists, never a declaration as executable code.
    if(file&&isDeclarationFileName(file)){
      const runtime=sourceImport(importer,specifier);
      file=/\.[cm]?js$/.test(runtime)&&host.fileExists(runtime)?runtime:undefined;
    }
    if(!file||!(/\.(?:mts|ts|mjs|js)$/.test(file)))
      return {code:'ELN-MODULE-RESOLVE',message:`Cannot resolve executable local module '${specifier}'`};
    // A library's modules are TypeScript: TypeScript does not read JavaScript
    // inside node_modules, so a JavaScript module there would be untyped.
    const library=/\.m?js$/.test(file)&&libraryOf(sourcePath(importer),{cache:libraries});
    if(library)return {code:'ELN-LIBRARY-ENTRY',module:sourcePath(file),message:`${library.packageName} is an Elnor library, and its modules are TypeScript: '${specifier}' names the JavaScript file ${sourcePath(file)}; write the module in TypeScript (.ts in a "type": "module" package, or .mts)`};
    // A package's file (its real path is under node_modules, and it is no
    // library's source) is not the application's: no tool checks it, so
    // the build compiles none as a local module, however the path reaches
    // it (written into node_modules, or through a link that leads there).
    // The application's own files are not asked, wherever it lives.
    const real=sourcePath(file);
    if(packageFile(real,libraries)&&!packageFile(sourcePath(importer),libraries))
      return {code:'ELN-MODULE-PATH',module:real,message:`'${specifier}' names a file of a package under node_modules, which is not the application's source: import the package by its name`};
    return {file:real};
  }
  function visit(filename){
    filename=sourcePath(filename);
    const key=canonical(filename);
    if(records.has(key))return records.get(key);
    const name=(root?projectHash(filename,root,{libraries}):sourceHash(filename))+'.mjs';
    const record={filename,name,code:'',errors:[],dependencies:[],order:[],reexports:[],effects:false,pending:true};records.set(key,record);
    if(host.serverOnly?.(filename)){
      record.errors.push(error('ELN-PAGE-SERVER','A browser module cannot import a server module',filename,null,''));
      return record;
    }
    const source=host.readFile(filename);
    if(source===undefined){record.errors.push(error('ELN-MODULE-RESOLVE','Cannot read executable module',filename,null,''));return record;}
    if(ts.getImpliedNodeFormatForFile(filename,undefined,host,options())===ts.ModuleKind.CommonJS){
      record.errors.push(error('ELN-MODULE-CJS','The source file belongs to a CommonJS package context; use an ESM source',filename,null,source));return record;
    }
    const {sf,checker}=bindSource(source);
    const report=(code,message,node)=>record.errors.push(error(code,message,filename,node,source));
    if(sf.parseDiagnostics.length){
      for(const d of sf.parseDiagnostics)record.errors.push({code:'ELN-MODULE-PARSE',message:ts.flattenDiagnosticMessageText(d.messageText,' '),file:filename,start:d.start??0,length:d.length??0,line:source.slice(0,d.start??0).split('\n').length});
      return record;
    }
    function inspect(node){
      if(ts.isTypeNode(node))return;
      const dynamic=dynamicImport(node);
      if(dynamic)report('ELN-MODULE-DYNAMIC',dynamicImportMessage(dynamic),node);
      if(importMeta(node))report('ELN-MODULE-META','import.meta and relative assets need a separate output contract',node);
      if(ts.isImportEqualsDeclaration(node)||(ts.isExportAssignment(node)&&node.isExportEquals))report('ELN-MODULE-CJS','CommonJS module constructs are not packaged',node);
      if(ts.isIdentifier(node)&&['require','module','exports','__dirname','__filename'].includes(node.text)){
        const parent=node.parent;
        const key=(ts.isPropertyAccessExpression(parent)&&parent.name===node)||
          (ts.isPropertyAssignment(parent)&&parent.name===node)||
          (ts.isBindingElement(parent)&&parent.propertyName===node);
        const symbol=ts.isShorthandPropertyAssignment(parent)?checker.getShorthandAssignmentValueSymbol(parent):checker.getSymbolAtLocation(node);
        if(!key&&!symbol)report('ELN-MODULE-CJS','CommonJS environment references are not packaged',node);
      }
      ts.forEachChild(node,inspect);
    }
    inspect(sf);
    const emit=emitModule(filename);
    if(emit===undefined){report('ELN-MODULE-EMIT','TypeScript did not emit executable source',sf);return record;}
    const emitted=emit.code;
    const output=ts.createSourceFile('module.mjs',emitted,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    const originals=moduleEdges(sf),edits=[];
    for(const node of originals){
      const specifier=node.moduleSpecifier.text;
      if(surfaceSpecifier.test(specifier)&&!surfaceReexportForm(node))report('ELN-MODULE-PATH',
        `A local module may name a Surface file only to re-export its component: export {default as X} from '${specifier}', or import X from '${specifier}' and export {X}`,node.moduleSpecifier);
    }
    // A Surface file is never a module here: nothing at runtime may read a
    // component (the checker reports the usual uses, and the marker exported
    // in its place fails at any other). A statement naming a .eln file
    // that the emit kept is removed, as are the bindings and re-exported names
    // the checker resolved to a component (a JavaScript module keeps its
    // imports), with the local re-exports of those bindings.
    const removed=new Set(),surfaceLocals=new Set(emit.locals);
    for(const node of output.statements){
      if(!((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier)&&surfaceSpecifier.test(node.moduleSpecifier.text)))continue;
      removed.add(node);
      const clause=ts.isImportDeclaration(node)?node.importClause:undefined;
      if(clause?.name)surfaceLocals.add(clause.name.text);
      if(clause?.namedBindings)for(const element of ts.isNamedImports(clause.namedBindings)?clause.namedBindings.elements:[clause.namedBindings])surfaceLocals.add(element.name.text);
    }
    for(const node of output.statements){
      if(removed.has(node))continue;
      if(ts.isImportDeclaration(node)&&node.importClause&&!node.importClause.isTypeOnly){
        // The module is still evaluated for its other bindings; an import of
        // components alone goes, as TypeScript drops an import of types alone.
        const clause=node.importClause,named=clause.namedBindings&&ts.isNamedImports(clause.namedBindings)?clause.namedBindings.elements:[];
        const name=clause.name&&!surfaceLocals.has(clause.name.text)?clause.name:undefined;
        const kept=named.filter(element=>!surfaceLocals.has(element.name.text));
        if(name===clause.name&&kept.length===named.length)continue;
        const namespace=clause.namedBindings&&ts.isNamespaceImport(clause.namedBindings)?clause.namedBindings:undefined;
        const bindings=[...(name?[name.getText(output)]:[]),...(namespace?[namespace.getText(output)]:[]),...(kept.length?[`{ ${kept.map(element=>element.getText(output)).join(', ')} }`]:[])];
        if(bindings.length)edits.push({start:clause.getStart(output),end:clause.end,text:bindings.join(', ')});
        else removed.add(node);
        continue;
      }
      if(ts.isExportAssignment(node)&&ts.isIdentifier(node.expression)&&surfaceLocals.has(node.expression.text))removed.add(node);
      if(!ts.isExportDeclaration(node)||!node.exportClause||!ts.isNamedExports(node.exportClause))continue;
      const elements=node.exportClause.elements;
      const kept=node.moduleSpecifier?elements.filter(element=>!emit.exports.has(element.name.text)):elements.filter(element=>!surfaceLocals.has((element.propertyName??element.name).text));
      if(kept.length===elements.length)continue;
      if(kept.length)edits.push({start:node.exportClause.getStart(output),end:node.exportClause.end,text:`{ ${kept.map(element=>element.getText(output)).join(', ')} }`});
      else removed.add(node);
    }
    for(const node of removed)edits.push({start:node.getStart(output),end:node.end,text:''});
    // Evaluation order interleaves the Surface files the source names with the
    // modules it imports. Each output edge comes from the next source statement
    // the emit kept; only when that cannot be told is it matched by specifier.
    const outputEdges=moduleEdges(output),keptEdges=originals.filter(node=>emit.kept.has(node.getStart()));
    if (emit.requireHelper >= 0) outputEdges.splice(emit.requireHelper, 1);
    const aligned=keptEdges.length===outputEdges.length;
    let cursor=0;
    const surfacesUntil=target=>{
      for(;cursor<originals.length;cursor++){
        const node=originals[cursor],text=node.moduleSpecifier.text;
        if(node===target){cursor++;return;}
        const typeOnly=ts.isExportDeclaration(node)?node.isTypeOnly:node.importClause?.isTypeOnly;
        if(surfaceSpecifier.test(text)&&!typeOnly)record.order.push({surface:sourcePath(sourceImport(filename,text))});
        else if(emit.pure.has(node.getStart()))record.order.push(emit.pure.get(node.getStart()));
      }
    };
    // Which module each re-export evaluates: a local module, or null for a
    // package or a URL, which is never side-effect free here.
    const reexports=new Map();
    for(const [index,edge] of outputEdges.entries()){
      const specifier=edge.moduleSpecifier.text,binding=bindingOf(edge);
      if(surfaceSpecifier.test(specifier)||removed.has(edge))continue;
      const from=aligned?keptEdges[index]:originals.slice(cursor).find(node=>node.moduleSpecifier.text===specifier);
      // An edge added during emit must not advance the source cursor.
      if(from||aligned)surfacesUntil(from);
      if(ts.isExportDeclaration(edge))reexports.set(edge,null);
      const resolved=resolve(specifier,filename,binding);
      const original=from?.moduleSpecifier;
      if(resolved.code){
        const found=error(resolved.code,resolved.message,filename,original,source);
        // A library's error is reported where the specifier's text is (as
        // check:project, the editor and Elnor's plugin report it), not as a
        // packaging error of the module that reaches it.
        if(libraryError(resolved)&&original){found.start=original.getStart()+1;found.length=original.getWidth()-2;found.specifier=original.text;}
        record.errors.push({...found,...(resolved.refusal?{refusal:true}:{}),...(resolved.module?{module:resolved.module}:{}),...(resolved.packageDir?{packageDir:resolved.packageDir}:{})});continue;
      }
      const location=original?{line:source.slice(0,original.getStart()).split('\n').length,start:original.getStart(),length:original.getWidth()}:undefined;
      if(resolved.remote){
        recordRemote(specifier,filename,location,binding,resolved.type);
        // The page links a remote stylesheet; as a module import it would fail.
        // It keeps its place in the evaluation order, which the page follows.
        if(resolved.type==='style'){edits.push({start:edge.getStart(output),end:edge.end,text:''});record.order.push({remote:specifier});}
        continue;
      }
      if(resolved.package||resolved.asset){
        const planned=resolved.asset?recordPackage(resolved.file,filename,location,{binding,kind:'asset-candidate',local:true})
          :recordPackage(specifier,filename,location,{binding,kind:resolved.kind,entries:resolved.entries});
        edits.push({start:edge.moduleSpecifier.getStart(output),end:edge.moduleSpecifier.end,text:JSON.stringify(planned)});
        record.order.push(planned);continue;
      }
      const dependency=visit(resolved.file);
      // `export *` of a module that is side-effect free adds no name that the output keeps and nothing to evaluate: it goes, as an import of its components alone does.
      // Its components are still evaluated here, so it keeps its place in the order.
      if(ts.isExportDeclaration(edge)&&!edge.exportClause&&!edge.isTypeOnly&&sideEffectFree(dependency)){reexports.delete(edge);removed.add(edge);edits.push({start:edge.getStart(output),end:edge.end,text:''});record.order.push(dependency);continue;}
      record.dependencies.push(dependency);record.order.push(dependency);
      if(ts.isExportDeclaration(edge))reexports.set(edge,dependency);
      edits.push({start:edge.moduleSpecifier.getStart(output),end:edge.moduleSpecifier.end,text:JSON.stringify('./'+dependency.name)});
    }
    surfacesUntil();
    // What remains once components are removed: only re-exports (and the
    // empty export TypeScript leaves for erased types) may keep it free of
    // side effects of its own.
    record.reexports=[];
    for(const node of output.statements){
      if(removed.has(node))continue;
      if(reexports.has(node))record.reexports.push(reexports.get(node));
      else if(!(ts.isExportDeclaration(node)&&!node.moduleSpecifier&&node.exportClause&&ts.isNamedExports(node.exportClause)&&!node.exportClause.elements.length))record.effects=true;
    }
    record.pending=false;
    record.code=edits.sort((a,b)=>b.start-a.start).reduce((code,edit)=>code.slice(0,edit.start)+edit.text+code.slice(edit.end),emitted);
    // A component exported here leaves no runtime binding of its own; the
    // module exports, under the same name, a marker that fails at any use.
    // The marker names the Surface file and never imports it, so a module
    // that is emitted carries none of a component's code or stylesheet. The
    // markers come before the module's own code (after a hashbang, which must
    // stay first), so code that reaches one through an import cycle while the
    // module evaluates finds it initialized.
    if(emit.components.size){
      // A Surface file is named in every module that re-exports it, and its
      // project path costs real path lookups: it is found once per planner.
      record.markers=componentMarkers(emit.components,record.code,surface=>{
        if(root){if(!projectPaths.has(surface))projectPaths.set(surface,projectPath(surface,root,{libraries}));return projectPaths.get(surface);}
        const relative=path.relative(path.dirname(filename),surface).replaceAll(path.sep,'/');
        return relative.startsWith('.')?relative:'./'+relative;
      });
      const hashbang=record.code.match(/^#![^\n]*\n?/)?.[0]??'';
      record.code=hashbang+record.markers+record.code.slice(hashbang.length);
    }
    return record;
  }
  // A module is side-effect free when, after its components are removed, it
  // only re-exports from local modules that are side-effect free in turn. A
  // module the planner cannot package is never side-effect free, so including
  // it reports why.
  function sideEffectFree(record,seen=new Set()){
    // A module still being read, in an import cycle, is taken to have effects.
    if(record.pending)return false;
    if(seen.has(record))return true;seen.add(record);
    return !record.errors.length&&!record.effects&&record.reexports.every(dependency=>dependency&&sideEffectFree(dependency,seen));
  }
  // The modules the included paths reach.
  function reachedRecords(){
    const reached=new Set(),reach=record=>{if(reached.has(record))return;reached.add(record);record.dependencies.forEach(reach);};
    included.forEach(reach);
    return [...records.values()].filter(record=>reached.has(record));
  }
  function collect(record,seen=new Set()){
    if(seen.has(record))return [];seen.add(record);
    return [...record.errors,...record.dependencies.flatMap(dependency=>collect(dependency,seen))];
  }
  return {
    include(specifier,importer,location,binding='named'){
      const resolved=resolve(specifier,importer,binding);
      // By the importer's real path, as a module's own errors name it, so a
      // tool given the project through a link names it as check:project does.
      if(resolved.code)return {errors:[{...resolved,file:sourcePath(importer),line:location?.line??1,...(location?{start:location.start,length:location.length}:{})}]};
      if(resolved.remote){recordRemote(specifier,importer,location,binding,resolved.type);return {path:specifier,errors:[]};}
      if(resolved.asset)return {path:recordPackage(resolved.file,importer,location,{binding,kind:'asset-candidate',local:true}),errors:[]};
      if(resolved.package)return {path:recordPackage(specifier,importer,location,{binding,kind:resolved.kind,entries:resolved.entries}),errors:[]};
      const record=visit(resolved.file);included.add(record);
      return {path:'./'+localModuleDirectory+record.name,errors:collect(record)};
    },
    // What include resolves a specifier to from importer, reading no module:
    // {file} for a local module; otherwise a package, a URL, an asset, or an
    // error with its code and message.
    resolve(specifier,importer,binding='named'){return {...resolve(specifier,importer,binding)};},
    // The errors include reports for a local module: its own and those of the
    // local modules it reaches. Asking does not include the module.
    errors(file){return collect(visit(file));},
    // Whether a local module, given as a file or as a specifier resolved from
    // importer, is side-effect free; only a local module can be. Asking does
    // not include the module in the output.
    sideEffectFree(file,importer){
      if(importer!==undefined){const resolved=resolve(file,importer);if(!resolved.file||resolved.asset)return false;file=resolved.file;}
      return sideEffectFree(visit(file));
    },
    packages(){return [...packageImports.values()].map(record=>({...record}));},
    remotes(){return [...remoteImports.values()].map(record=>({...record}));},
    // The package imports ({id}) and remote stylesheets ({url}) an included
    // path reaches, depth first in import statement order: the order in which
    // their modules evaluate. At its place in that order, onSurface(file)
    // returns the items that a Surface file a local module names contributes:
    // none unless the application renders it.
    packageOrder(planned,onSurface){
      const ids=[],seen=new Set();
      const walk=item=>{
        if(typeof item==='string'){
          if(item.startsWith(packagePrefix))ids.push({id:item.slice(packagePrefix.length)});
          else if(item.startsWith('./'+localModuleDirectory))walk([...records.values()].find(record=>'./'+localModuleDirectory+record.name===item));
          else if(isRemoteSpecifier(item)&&stylesheetExtension.test(new URL(item).pathname))ids.push({url:item});
          return;
        }
        if(item?.remote){ids.push({url:item.remote});return;}
        if(item?.surface){ids.push(...(onSurface?.(item.surface)??[]));return;}
        if(!item||seen.has(item))return;seen.add(item);
        for(const next of item.order)walk(next);
      };
      walk(planned);return ids;
    },
    // The modules the included paths reach; a module only asked about is not emitted.
    files(){
      return new Map(reachedRecords().map(record=>[localModuleDirectory+record.name,record.code]));
    },
    // The component markers each emitted module starts with, by file: they hold
    // no state and no code of the module's own, so a proof about the module's
    // functions reads the module without them.
    markers(){
      return new Map(reachedRecords().filter(record=>record.markers).map(record=>[localModuleDirectory+record.name,record.markers]));
    },
    // The work planning has done so far: how many times the runtime names of
    // a module were computed.
    stats(){return {...counts};},
  };
}
