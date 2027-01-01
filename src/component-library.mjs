// Whether a bare specifier names an ordinary package, which Elnor pre-bundles,
// or an Elnor library, whose TypeScript index and Surface files the consuming
// project compiles as its own source (docs/mvp/COMPONENT-LIBRARIES-DESIGN.md).
//
// A package is a library when an `elnor` condition appears anywhere in its
// `exports`. An import of it is a library import when the subpath it names
// carries the condition; the file is the one TypeScript resolves with the
// shared profile (lookUpModule). Elnor also reads `exports` by Node's
// algorithm with the profile's runtime conditions (elnor, browser, import,
// and default, which always matches): the path that wins must go through
// `elnor`, at any depth, and its target must be the file TypeScript gives.
// Every other case in a library is an error: ELN-LIBRARY-ENTRY for the entry,
// and ELN-LIBRARY-VERSION when the library's peer range on `elnor` does not
// admit the running Elnor.
//
// An ordinary package whose module, the one TypeScript resolves a bare import
// to, writes a .eln specifier, or leads to one through the relative imports
// it writes inside the same package directory, is ELN-PACKAGE-SURFACE at that
// import (packageSurface): a package whose components are imported is a
// library and says so. So is a package that names itself through its
// exports (the application imports itself). The walk reads only that
// package's modules, never one under a node_modules inside it, with the
// run's resolution, and is kept in the run's cache by package directory.
//
// The importer's package scope is asked for a name before node_modules, as
// Node and TypeScript ask it, and only where its package.json has the name
// and exports. Where those exports give the subpath imported no target for
// the run's conditions, or are invalid, Node refuses the import
// (ERR_PACKAGE_PATH_NOT_EXPORTED, ERR_INVALID_PACKAGE_CONFIG) and reaches no
// node_modules: so does Elnor, with the planner's error for a package it
// cannot resolve (ELN-PACKAGE-RESOLVE), at the import's specifier. Both it
// and ELN-PACKAGE-SURFACE refuse every import of the name, one only types
// read included (refusesEveryImport).
//
// An ordinary package's import runs at the file Elnor's resolver gives in
// each build mode (package-entry.mjs), which the build obeys. Where a mode
// finds no file (ordinaryOutcome), the import is ELN-PACKAGE-RESOLVE, with
// the failing modes and why, flagged runtime: it is refused where the build
// bundles the import (a value import), as a library's error is, and an
// import only types read keeps it. A name nothing provides is flagged
// absent too: the planner refuses it only where TypeScript reports nothing
// (an import with no bindings, a stylesheet or an asset), and elsewhere
// keeps TypeScript's TS2307 and its own error.
//
// A bare specifier with a "?" or a "#" names the file of that very name
// where there is one ("pkg/a#b.js"), as a local path does and as esbuild
// and TypeScript read it. Where nothing has that name it is a query or hash
// suffix ("pkg/a.css?inline"): ELN-MODULE-PATH, flagged runtime, as a local
// path with one is, since Elnor resolves package paths alone.
//
// classifySpecifier classifies bare specifiers only. For any other one
// (relative, absolute, #imports, node: or another scheme) it returns
// undefined rather than throwing: it runs inside tsserver, where a throw
// would break resolution for the whole file.
//
// The manifest. Node reads package.json as strict JSON; TypeScript's reader
// also takes comments and trailing commas. A manifest Node refuses but
// TypeScript reads with an elnor condition would be typed as a library that
// runtime cannot load, so it is ELN-LIBRARY-ENTRY. Any other manifest Node
// refuses, and one that cannot be read at all, classifies as an ordinary
// package, as before: no tool reads exports from it (TypeScript sees none
// either), so nothing can split, and the package path reports the failure.
//
// The run's cache. Every consumer (the module planner, check:project, the
// language service, the TypeScript server plugin, the development server)
// creates one Map per program or run and passes it to every classifySpecifier
// and libraryOf call of that run. It is keyed by a package's real directory,
// and holds that package's manifest, read once, its version verdicts, how
// each import of it classified (by specifier and importing directory, so
// TypeScript resolves it once) and, once an import of it classified as a
// library, the library itself. A
// manifest that changes during a run is therefore not read again; the next
// run, with a new cache, reads it. libraryOf answers only from the libraries
// recorded there: a file is library source when a library import of this run
// reached the package whose real directory holds it. The cache holds nothing
// else, and nothing else writes to it.
//
// The view of the disk. Which libraries a run reached is the cache's own.
// Everything else a classification finds is a fact of the disk, whoever
// asks: a manifest, where a name is installed from a directory, what an
// import of it classifies as, where it runs, the walks for Surface files.
// It is kept in the cache's view (surfaceWalksOf), which several caches
// share (shareSurfaceWalks): a run's probe caches share their run's, and an
// editor keeps one for as long as the disk stays as the view read it, so
// that an edit to a buffer classifies nothing again. Every path a view read
// or looked for is recorded in it (classificationInputs); a view that is
// checked keeps each one's state, and inputsChanged tells when one moved:
// the editor then starts a new view.
//
// Files are looked at through the TypeScript module-resolution host the
// caller passes (fileExists, readFile, realpath, directoryExists), so the
// plugin can classify with tsserver's own host and TypeScript. One question
// goes to the disk: how the package directory spells the index's path, which
// the project's path-case rule reads from directory listings in every tool
// (diskSpelling in source-identity.mjs).
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {getTs} from './typescript.mjs';
import {lookUpModule} from './module-resolution.mjs';
import {createTypeScriptOptions} from './typescript-configuration.mjs';
import {elnorVersion,ELNOR_PACKAGE_NAME} from './elnor-version.mjs';
import {diskSpelling,queryLookup} from './source-identity.mjs';
import {isBuiltin} from 'node:module';
import {packageEntry,entryMessage,escapeReason,ENTRY_MODES} from './package-entry.mjs';
import {bareSpecifier,namedPackage,packageName} from './specifiers.mjs';

const CONDITION='elnor';

// Node's test for a target or pattern segment that is empty, ".", ".." or
// "node_modules", in any case and percent-encoded.
const invalidSegment=/(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))?(\\|\/|$)/i;

// Node's three ways a package's exports fail: an invalid configuration and an
// invalid module specifier stop the lookup; an invalid target is skipped by
// an array that has another one.
class InvalidExports extends Error{
  constructor(message,kind){super(message);this.kind=kind;}
}

// PATTERN_KEY_COMPARE: the longer prefix before the "*" first, then the
// longer key. A folder key ("./lib/", with no "*") is all prefix, and ranks
// among the patterns as esbuild ranks it: by the prefix before the "*",
// without the "*" itself (Node counts it, which orders patterns among
// themselves alike), so "./lib/a/" comes before "./lib/a*".
function patternKeyCompare(a,b){
  const baseA=a.includes('*')?a.indexOf('*'):a.length,baseB=b.includes('*')?b.indexOf('*'):b.length;
  if(baseA>baseB)return -1;
  if(baseB>baseA)return 1;
  if(!a.includes('*'))return 1;
  if(!b.includes('*'))return -1;
  if(a.length>b.length)return -1;
  if(b.length>a.length)return 1;
  return 0;
}
// The value `exports` gives a subpath ("." or "./forms"), with the part a
// pattern matched: PACKAGE_EXPORTS_RESOLVE up to the target, and
// PACKAGE_IMPORTS_EXPORTS_RESOLVE for a subpath. Undefined when no key
// matches. As esbuild reads exports (esbuild), the deprecated folder
// mapping is read too (Node dropped it in version 17): a key ending in "/"
// is never matched whole, but matches any subpath it starts, itself
// included, ranked with the patterns, and gives the rest of the subpath
// (folderMatch, empty for the key itself).
function exportsEntry(exports,subpath,esbuild){
  if(exports===undefined||exports===null)return undefined;
  if(typeof exports==='object'&&!Array.isArray(exports)){
    const keys=Object.keys(exports),subpaths=keys.filter(key=>key.startsWith('.'));
    if(subpaths.length&&subpaths.length!==keys.length)
      throw new InvalidExports('its "exports" mixes subpaths (keys starting with ".") with conditions','configuration');
    if(subpaths.length){
      if(subpath==='.')return Object.hasOwn(exports,'.')?{value:exports['.']}:undefined;
      const isFolder=key=>esbuild&&key.endsWith('/')&&!key.includes('*');
      if(Object.hasOwn(exports,subpath)&&!subpath.includes('*')&&!isFolder(subpath))return {value:exports[subpath]};
      const patterns=keys.filter(key=>isFolder(key)||key.indexOf('*')!==-1&&key.indexOf('*')===key.lastIndexOf('*')).sort(patternKeyCompare);
      for(const pattern of patterns){
        if(isFolder(pattern)){
          if(subpath.startsWith(pattern))return {value:exports[pattern],folderMatch:subpath.slice(pattern.length)};
          continue;
        }
        const star=pattern.indexOf('*'),base=pattern.slice(0,star),trailer=pattern.slice(star+1);
        if(subpath.startsWith(base)&&subpath!==base&&(!trailer||(subpath.endsWith(trailer)&&subpath.length>=pattern.length)))
          return {value:exports[pattern],patternMatch:subpath.slice(base.length,subpath.length-trailer.length)};
      }
      return undefined;
    }
  }
  // A string, an array or conditions alone are the package's root export.
  return subpath==='.'?{value:exports}:undefined;
}
// esbuild's test for a target or subpath segment it refuses: ".", ".." or
// "node_modules", exactly, after the first segment (findInvalidSegment).
// An empty segment is no error to it, nor a percent-encoded one.
const esbuildInvalidSegment=text=>text.split(/[\\/]/).slice(1).some(segment=>segment==='.'||segment==='..'||segment==='node_modules');
// PACKAGE_TARGET_RESOLVE with the given conditions ("default" always
// matches, as in Node): {target, conditions}, the conditions being the keys on
// the path that won, outermost first; null where the package refuses the
// subpath; undefined where no condition matches. A folder mapping's target
// (folderMatch) is a directory the rest of the subpath is joined to, inside
// the package: "./" where the join gives the package's root. As esbuild
// reads it (esbuild), with esbuild's segment rules.
function resolveTarget(target,patternMatch,conditions,folderMatch,esbuild){
  if(typeof target==='string'){
    if(esbuild){
      // A folder target without its "/" is an invalid specifier, which
      // stops an array, as esbuild has it; for the folder key itself it is
      // read as it is.
      if(folderMatch&&!target.endsWith('/'))throw new InvalidExports(`the folder target "${target}" does not end with "/"`,'specifier');
      if(!target.startsWith('./'))throw new InvalidExports(`the target "${target}" does not start with "./"`,'target');
      if(esbuildInvalidSegment(target))throw new InvalidExports(`the target "${target}" has a ".", ".." or "node_modules" segment`,'target');
      const rest=patternMatch??folderMatch;
      if(rest!==undefined&&esbuildInvalidSegment(rest))
        throw new InvalidExports(`the subpath gives "${target}" "${rest}", which has a ".", ".." or "node_modules" segment after its first`,'specifier');
      if(patternMatch!==undefined)return {target:target.replaceAll('*',patternMatch),conditions:[]};
      if(folderMatch===undefined)return {target,conditions:[]};
      // esbuild joins a folder target and the rest under the package's
      // root ("/"), so a ".." that leads the rest stops there and never
      // leaves the package; a "\\" is no separator to that join.
      const joined=path.posix.join('/',target,folderMatch);
      return {target:'.'+(joined.length>1?joined.replace(/\/$/,''):joined),conditions:[]};
    }
    if(!target.startsWith('./'))throw new InvalidExports(`the target "${target}" does not start with "./"`,'target');
    if(invalidSegment.test(target.slice(2)))
      throw new InvalidExports(`the target "${target}" has an empty, ".", ".." or "node_modules" segment`,'target');
    if(patternMatch===undefined)return {target,conditions:[]};
    if(invalidSegment.test(patternMatch))
      throw new InvalidExports(`the subpath fills the pattern of "${target}" with "${patternMatch}", which has an empty, ".", ".." or "node_modules" segment`,'specifier');
    return {target:target.replaceAll('*',patternMatch),conditions:[]};
  }
  if(Array.isArray(target)){
    if(!target.length)return null;
    let last;
    for(const element of target){
      let resolved;
      try{resolved=resolveTarget(element,patternMatch,conditions,folderMatch,esbuild);}
      catch(error){if(error instanceof InvalidExports&&error.kind==='target'){last=error;continue;}throw error;}
      if(resolved===undefined)continue;
      if(resolved===null){last=null;continue;}
      return resolved;
    }
    if(last instanceof Error)throw last;
    return last;
  }
  if(target===null)return null;
  if(typeof target==='object'){
    const keys=Object.keys(target);
    if(keys.some(key=>/^\d+$/.test(key)))throw new InvalidExports('its "exports" has numeric condition keys','configuration');
    for(const key of keys){
      if(key!=='default'&&!conditions.includes(key))continue;
      const resolved=resolveTarget(target[key],patternMatch,conditions,folderMatch,esbuild);
      if(resolved===undefined)continue;
      return resolved&&{target:resolved.target,conditions:[key,...resolved.conditions]};
    }
    return undefined;
  }
  throw new InvalidExports(`the target ${JSON.stringify(target)} is not a string, an object, an array or null`,'target');
}

// The target `exports` gives a subpath for these conditions, as Node's
// PACKAGE_EXPORTS_RESOLVE does ("default" always matches, keys are read in
// the manifest's order): {target, conditions}, where target is the "./" path
// inside the package and conditions the condition keys on the path that won,
// outermost first (empty for a plain string); {absent: true} when no key
// matches the subpath or no condition leads to a target (a null target
// included); {invalid} with the reason when Node would refuse the package.
// Whether elnor won is for the caller to read in conditions. With
// esbuild, exports are read as esbuild reads them: the deprecated folder
// mapping too, a target it gives marked folder (the subpath appended to a
// directory, read as a file or a directory), esbuild's segment rules, and
// its post-conditions: a target with an encoded "/" or "\\" is refused, any
// other percent-encoding decoded.
export function exportsTarget(manifest,subpath,conditions,{esbuild=false}={}){
  try{
    const entry=exportsEntry(manifest?.exports,subpath,esbuild);
    if(!entry)return {absent:true};
    const resolved=resolveTarget(entry.value,entry.patternMatch,conditions,entry.folderMatch,esbuild);
    if(!resolved)return {absent:true};
    if(esbuild){
      if(/%2f|%5c/i.test(resolved.target))throw new InvalidExports(`the target "${resolved.target}" encodes a "/" or "\\"`,'specifier');
      try{resolved.target=decodeURIComponent(resolved.target);}
      catch{throw new InvalidExports(`the target "${resolved.target}" has an invalid percent-encoding`,'specifier');}
    }
    return {...resolved,...(entry.folderMatch!==undefined?{folder:true}:{})};
  }catch(error){
    if(error instanceof InvalidExports)return {invalid:error.message};
    throw error;
  }
}

// Whether a condition key appears anywhere in an exports value.
function hasCondition(value){
  if(Array.isArray(value))return value.some(hasCondition);
  if(value===null||typeof value!=='object')return false;
  return Object.keys(value).some(key=>key===CONDITION||hasCondition(value[key]));
}
// A package is an Elnor library when `elnor` is a condition anywhere in its
// exports.
export function isLibraryPackage(manifest){return hasCondition(manifest?.exports);}

// The directory of the package a name means from a file: node_modules/<name>
// in the file's directory or the nearest of its parents, as Node and
// TypeScript look (never inside a directory named node_modules itself).
function installedDirectory(name,from,host){
  for(let current=path.dirname(from);;current=path.dirname(current)){
    if(path.basename(current)!=='node_modules'){
      const directory=path.join(current,'node_modules',name);
      if(host.fileExists(path.join(directory,'package.json')))return directory;
    }
    if(path.dirname(current)===current)return undefined;
  }
}
function realPath(host,file){
  if(!host.realpath)return path.resolve(file);
  try{return path.resolve(host.realpath(file));}catch{return path.resolve(file);}
}
// A package's manifest, as Node reads it (strict JSON). One that Node refuses
// but TypeScript reads (TypeScript allows comments and trailing commas) is
// kept as {lenient: true, position} when TypeScript's reading has an elnor
// condition: TypeScript would type it as a library that runtime cannot load.
// TypeScript (ts, or the local one when undefined) is only loaded for a
// manifest that is not strict JSON.
function readManifest(host,file,ts){
  const text=host.readFile(file);
  if(text===undefined)return {};
  try{return {manifest:JSON.parse(text.replace(/^\uFEFF/,''))};}catch{}
  ts??=getTs();
  const {config,error}=ts.parseConfigFileTextToJson(file.replaceAll('\\','/'),text);
  return !error&&isLibraryPackage(config)?{lenient:true,position:laxPosition(ts,text)}:{};
}
// Where a text TypeScript reads as JSON departs from strict JSON: its first
// comment or trailing comma, as "line L, column C" (1-based), or undefined.
function laxPosition(ts,text){
  const scanner=ts.createScanner(ts.ScriptTarget.Latest,false,ts.LanguageVariant.Standard,text),{SyntaxKind}=ts;
  const start=()=>scanner.getTokenStart?.()??scanner.getTokenPos();
  let comma,at;
  for(let kind=scanner.scan();kind!==SyntaxKind.EndOfFileToken;kind=scanner.scan()){
    if(kind===SyntaxKind.SingleLineCommentTrivia||kind===SyntaxKind.MultiLineCommentTrivia){at=start();break;}
    if(kind===SyntaxKind.WhitespaceTrivia||kind===SyntaxKind.NewLineTrivia)continue;
    if(comma!==undefined&&(kind===SyntaxKind.CloseBraceToken||kind===SyntaxKind.CloseBracketToken)){at=comma;break;}
    comma=kind===SyntaxKind.CommaToken?start():undefined;
  }
  if(at===undefined)return undefined;
  const lines=text.slice(0,at).split('\n');
  return `line ${lines.length}, column ${lines.at(-1).length+1}`;
}

const error=(code,message)=>({kind:'error',code,message});
// Whether a classification refuses every import of its name, one only types
// read included, in every mode, the name resolving to no module: an
// ordinary package that leads to a Surface file (ELN-PACKAGE-SURFACE), and
// a self-name whose exports give the subpath no target (ELN-PACKAGE-RESOLVE).
// An ordinary package the build cannot resolve at runtime (ELN-PACKAGE-RESOLVE
// with runtime) is refused only where the build bundles it, at a value
// import, as a library's error is: one only types read needs no runtime.
export const refusesEveryImport=found=>found?.code==='ELN-PACKAGE-SURFACE'||(found?.code==='ELN-PACKAGE-RESOLVE'&&!found.runtime);
// How many walks for Surface files the classifier has made (packageSurface):
// a count no caller can change, for tests that measure the walks.
let walkCount=0;
export const surfaceWalkCount=()=>walkCount;
// How many imports the classifier has decided from the disk, rather than
// answered from what a view keeps: for tests that measure what an edit or a
// request costs.
let classifiedCount=0;
export const classificationCount=()=>classifiedCount;
// Whether file is one of the package's own, at packageDir: below it, and not
// under a node_modules directory inside it, which holds other packages.
const inPackage=(packageDir,file)=>{const relative=path.relative(packageDir,file);return !!relative&&!relative.startsWith('..')&&!path.isAbsolute(relative)&&!/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(relative);};
// A cache's view of the disk (surfaceWalksOf): with the cache, for the run,
// unless another cache's is shared (shareSurfaceWalks), as a run's probe
// cache shares its run's, or a view that outlives the cache is given, as
// the Surface language service and Elnor's TypeScript server plugin keep
// one while the disk stays as it was read, every revision or request having
// a cache of its own. {store, checked}: store holds the walks for Surface
// files; checked, whether the state of each path read is kept
// (inputsChanged), and the modification times of the files a walk read.
// The rest of what a view keeps is made when first asked (keptIn).
const surfaceStores=new WeakMap();
export function surfaceWalksOf(cache){
  if(!surfaceStores.has(cache))surfaceStores.set(cache,{store:new Map(),checked:false});
  return surfaceStores.get(cache);
}
export function shareSurfaceWalks(cache,walks){surfaceStores.set(cache,walks);return cache;}
const keptIn=(view,name)=>view[name]??=new Map();
// A directory's real path, looked up once in a view.
function realDirectory(view,host,directory){
  const kept=keptIn(view,'directories');
  if(!kept.has(directory))kept.set(directory,realPath(host,directory));
  return kept.get(directory);
}
// A package's entry in the run's cache, by its real directory: what the
// view knows of the package (its manifest, read once by read, its version
// verdicts, how each import of it classified, how the disk spells its
// index), and the library the run recorded for it, which is the cache's own.
function entryOf(cache,packageDir,read){
  let entry=cache.get(packageDir);
  if(!entry){
    const packages=keptIn(surfaceWalksOf(cache),'packages');
    if(!packages.has(packageDir))packages.set(packageDir,{...read(),verdicts:new Map(),classified:new Map(),spellings:new Map()});
    entry={...packages.get(packageDir)};
    cache.set(packageDir,entry);
  }
  return entry;
}
const modified=file=>inputMetadata(file)?.mtimeMs;
// The real path of the module TypeScript resolves a bare name to from an
// importer, with the run's resolution, or undefined. Kept by the importer's
// directory and the name, so that a store that outlives the run resolves
// nothing again either.
function typescriptStart(specifier,from,packageDir,{ts,host,cache}){
  const shared=surfaceWalksOf(cache??new Map()),kept=shared.store,key=JSON.stringify(['start',path.dirname(from),specifier]);
  const manifestFile=path.join(packageDir,'package.json');
  if(!kept.has(key)||shared.checked&&kept.get(key).time!==modified(manifestFile)){
    const resolved=lookUpModule(specifier,from,createTypeScriptOptions(ts),host,ts.ModuleKind.ESNext,ts).resolvedModule?.resolvedFileName;
    kept.set(key,{start:resolved&&realPath(host,resolved),manifestFile,time:shared.checked?modified(manifestFile):undefined});
  }
  return kept.get(key).start;
}
// The first .eln specifier the module a bare specifier resolves to writes,
// itself or through the relative imports it writes inside the package
// directory, depth first in source order: its path inside the package, with
// POSIX separators; undefined where none does. Kept by the module the walk
// starts at: in the package's cache entry, for the run, or in the store the
// run's cache shares (shareSurfaceWalks).
function surfaceInPackage(specifier,from,packageDir,{ts,host,cache}){
  // The walk is kept by the module it starts at.
  const shared=surfaceWalksOf(cache??new Map()),kept=shared.store;
  const options=createTypeScriptOptions(ts);
  const manifestFile=path.join(packageDir,'package.json');
  const start=typescriptStart(specifier,from,packageDir,{ts,host,cache});
  if(!start||!inPackage(packageDir,start))return undefined;
  const known=kept.get(start);
  if(known&&!(shared.checked&&known.files.some(([file,time])=>modified(file)!==time)))return known.surface;
  walkCount++;
  // The modules it read, and the places a relative import that resolved to
  // nothing was looked for: one that appears changes the answer.
  const seen=new Set(),missing=new Set();
  const walk=file=>{
    if(seen.has(file))return undefined;
    seen.add(file);
    const text=host.readFile(file);
    if(text===undefined)return undefined;
    for(const {fileName} of ts.preProcessFile(text,true,true).importedFiles){
      if(!/^\.\.?\//.test(fileName))continue;
      if(/\.eln$/i.test(fileName)){
        const target=path.resolve(path.dirname(file),fileName);
        if(inPackage(packageDir,target))return path.relative(packageDir,target).split(path.sep).join('/');
        continue;
      }
      const lookup=lookUpModule(fileName,file,options,host,ts.ModuleKind.ESNext,ts),next=lookup.resolvedModule?.resolvedFileName;
      if(!next){for(const location of lookup.failedLookupLocations??[])if(inPackage(packageDir,path.resolve(location)))missing.add(path.resolve(location));continue;}
      const real=realPath(host,next);
      if(real&&inPackage(packageDir,real)){const found=walk(real);if(found)return found;}
    }
    return undefined;
  };
  const surface=walk(start);
  kept.set(start,{surface,files:shared.checked?[...seen,manifestFile,...missing].map(file=>[file,modified(file)]):[]});
  return surface;
}
// ELN-PACKAGE-SURFACE for an ordinary package whose module leads to a
// Surface file (surfaceInPackage), or undefined.
function packageSurface(specifier,name,manifest,from,packageDir,options){
  // options: {ts, host, cache}.
  const surface=surfaceInPackage(specifier,from,packageDir,options);
  if(!surface)return undefined;
  const packageName=typeof manifest?.name==='string'&&manifest.name?manifest.name:name;
  return error('ELN-PACKAGE-SURFACE',`${packageName} contains Surface components (${packageName}/${surface}) but is not an Elnor library; add an "elnor" condition to its exports and elnor to its peerDependencies`);
}
// Where an ordinary package's bare import runs, in each build mode, by
// Elnor's resolver (package-entry.mjs), which the build obeys: {entries}
// (by mode, the file, or null where esbuild is left a file the browser
// field disables), or {failures} ([mode, reason] for each mode that finds
// no file); what it reads is recorded in the run's view
// (classificationHost). Asked once in a view for each importer directory
// and name; for a package of the importer's own scope (scope), in it alone.
function ordinaryEntry(specifier,from,{host,cache,scope}){
  const kept=keptIn(surfaceWalksOf(cache),'entries'),key=JSON.stringify([path.dirname(from),specifier,scope??null]);
  if(!kept.has(key)){
    classifiedCount++;
    const entries={},failures=[];
    let packageDir;
    for(const mode of ENTRY_MODES){
      const found=packageEntry(specifier,from,{host,mode,scope});
      packageDir??=found.packageDir;
      if(found.reason)failures.push([mode,found.reason]);
      // By its real path, as esbuild names what it resolves (a workspace
      // package linked into node_modules is its own files).
      else entries[mode]=found.disabled?null:realPath(host,found.file);
    }
    kept.set(key,{entries,failures,packageDir});
  }
  return kept.get(key);
}
// The classification of a bare import of an ordinary package (surface: one
// the workspace or a library writes), by where it runs: {kind: 'package',
// entries}, or ELN-PACKAGE-RESOLVE flagged runtime where a mode finds no
// file, with the build's message naming each failing mode and why. Every
// subpath is asked, whatever its extension: a stylesheet or an asset runs
// at the file the resolver gives, as any other import does. A name nothing
// provides (no node_modules directory for it, not the importer's own scope,
// and nothing TypeScript resolves, such as @types/<name> alone) is flagged
// absent as well: the planner refuses it only where TypeScript reports
// nothing.
// Either answer is flagged untyped where TypeScript resolves the name to
// no module under Elnor's profile: check:project then says so (TS2307), and
// so must an editor whose own tsconfig would resolve it (paths, baseUrl),
// as Elnor's resolution is the profile's in every tool.
function ordinaryOutcome(specifier,from,{ts,host,cache,scope}){
  const answer=ordinaryEntry(specifier,from,{host,cache,scope});
  // A package not installed is named by where it would be installed.
  const packageDir=answer.packageDir??path.join(path.dirname(from),'node_modules',namedPackage(specifier).name);
  const untyped=typescriptStart(specifier,from,packageDir,{ts,host,cache})?{}:{untyped:true};
  if(!answer.failures.length)return {kind:'package',entries:answer.entries,...untyped};
  const refused={...error('ELN-PACKAGE-RESOLVE',entryMessage(specifier,from,answer.failures)),runtime:true,packageDir,...untyped};
  return answer.packageDir||!untyped.untyped?refused:{...refused,absent:true};
}
// A package that names itself through its exports, as Node and TypeScript
// find it, before any node_modules entry for its name: the importer's
// package scope (the nearest directory above it that holds a package.json),
// where that package.json has the name and an exports field, as {from,
// packageDir, entry}; undefined for any other. Asked once in a view for
// each directory and name.
function selfPackage(name,from,host,ts,cache){
  const view=surfaceWalksOf(cache),scopes=keptIn(view,'scopes'),manifests=keptIn(view,'packages'),start=path.dirname(from);
  // The importer directory's scope, found once in a view for each
  // directory; its manifest read once for each scope.
  if(!scopes.has(start)){
    let scope=null;
    for(let current=start;;current=path.dirname(current)){
      if(host.fileExists(path.join(current,'package.json'))){scope=current;break;}
      if(path.basename(current)==='node_modules'||path.dirname(current)===current)break;
    }
    scopes.set(start,scope);
  }
  const scope=scopes.get(start);
  if(!scope)return undefined;
  if(!manifests.has(scope))manifests.set(scope,{...readManifest(host,path.join(scope,'package.json'),ts),verdicts:new Map(),classified:new Map(),spellings:new Map()});
  const known=manifests.get(scope);
  if(known.manifest?.name!==name||known.manifest.exports==null)return undefined;
  // Recorded in the run's cache only where the name is its own.
  return {from,packageDir:scope,entry:entryOf(cache,scope)};
}
const entryError=message=>error('ELN-LIBRARY-ENTRY',message);

// Whether the running Elnor is one the library declares it supports, matched
// as npm matches it (an optional peer counts the same).
function versionVerdict(manifest,name,version){
  const range=manifest.peerDependencies?.[ELNOR_PACKAGE_NAME];
  if(typeof range!=='string')
    return error('ELN-LIBRARY-VERSION',`${name} is an Elnor library but does not declare which Elnor it supports; add "${ELNOR_PACKAGE_NAME}" to its peerDependencies`);
  if(semver.validRange(range)===null)
    return error('ELN-LIBRARY-VERSION',`${name} declares an invalid Elnor range in its peerDependencies: "${range}"; give "${ELNOR_PACKAGE_NAME}" a semver range, such as "^${version}"`);
  if(!semver.satisfies(version,range,{includePrerelease:true}))
    return error('ELN-LIBRARY-VERSION',`${name} supports Elnor ${range} (its peerDependencies), but this is Elnor ${version}; install a version of ${name} made for Elnor ${version}, or an Elnor its range allows`);
  return undefined;
}

// The first condition Elnor does not use that holds an elnor condition, in
// an exports value: why Node's algorithm never reaches that elnor.
function unusedAbove(value,conditions){
  if(Array.isArray(value)){
    for(const element of value){const found=unusedAbove(element,conditions);if(found)return found;}
    return undefined;
  }
  if(value===null||typeof value!=='object')return undefined;
  for(const [key,inner] of Object.entries(value)){
    if(!hasCondition(inner))continue;
    if(key!==CONDITION&&key!=='default'&&!conditions.includes(key))return key;
    const found=unusedAbove(inner,conditions);
    if(found)return found;
  }
  return undefined;
}
// The conditions listed before `elnor` in the entry's own condition object.
function conditionsBefore(value){
  if(value===null||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,CONDITION))return [];
  const keys=Object.keys(value);
  return keys.slice(0,keys.indexOf(CONDITION));
}

// The package a name means from importer, with its entry in the run's cache
// (its manifest read once): {from, packageDir, entry}, where from is the
// importer under its real directory, as Node resolves a module from it;
// undefined where no such package is installed. Where a name is installed
// from a directory is found once in a view.
function installedPackage(name,importer,host,ts,cache){
  const view=surfaceWalksOf(cache),places=keptIn(view,'installed'),key=JSON.stringify([path.dirname(importer),name]);
  if(!places.has(key)){
    const directory=realDirectory(view,host,path.dirname(importer)),installed=installedDirectory(name,path.join(directory,path.basename(importer)),host);
    places.set(key,{directory,installed,packageDir:installed&&realPath(host,installed)});
  }
  const {directory,installed,packageDir}=places.get(key);
  if(!installed)return undefined;
  return {from:path.join(directory,path.basename(importer)),packageDir,entry:entryOf(cache,packageDir,()=>readManifest(host,path.join(installed,'package.json'),ts))};
}

// The Elnor library package a bare specifier imported from importer names,
// whatever its exports give the subpath, its manifest read as
// classifySpecifier reads it: {packageName, packageDir}; undefined for an
// ordinary package, one not installed, or a specifier that is not bare. For
// the package bundler, which must never bundle any file of a library: an
// ordinary package cannot import one. TypeScript is loaded only for a
// manifest that is not strict JSON (or when no host is given).
export function libraryPackageOf(specifier,importer,{ts,host=(ts??getTs()).sys,cache=new Map()}={}){
  const named=namedPackage(specifier);
  if(!named)return undefined;
  const found=installedPackage(named.name,importer,host,ts,cache);
  if(!found)return undefined;
  const {packageDir,entry}=found;
  if(!entry.lenient&&!(entry.manifest&&isLibraryPackage(entry.manifest)))return undefined;
  const name=entry.manifest?.name;
  return {packageName:typeof name==='string'&&name?name:named.name,packageDir};
}

// The host a run classifies with. Every package.json it reads (the
// classifier's, Elnor's entry resolver's, TypeScript's resolution's) is read
// once in the run's view. Every path it reads or asks about (files read,
// candidates looked for and not found, directories) is recorded there
// (surfaceWalksOf), for the run's probe caches too: what a classification
// depends on (classificationInputs), which the tools watch.
const classificationHosts=new WeakMap();
// A path's state for a view that is checked: its kind, size, modification
// time and change time, or missing. The change time moves when only the
// permissions do, which decide whether a manifest can be read
// (validation-cache.mjs takes a file's state the same way).
// Classification and the editor's readability checks see one state per
// synchronous query. Outside sameRealPaths every call samples the disk.
const inputMetadata=queryLookup(file=>{
  try{
    const stat=fs.statSync(file,{throwIfNoEntry:false});
    if(stat)return {mtimeMs:stat.mtimeMs,state:`${stat.isDirectory()?'d':'f'}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`};
  }catch{return undefined;}
});
export const inputState=file=>inputMetadata(file)?.state??'missing';
// Records a path a classification depends on in a view. In a view that is
// checked, a path that is missing below a directory that is missing too is
// recorded as the highest such directory: the path cannot appear before
// the directory does, and the candidates of a resolution name many paths
// below one node_modules directory that is not there.
function recordInput(walks,file,kind){
  let at=path.resolve(file);
  walks.inputs??=new Map();
  if(walks.inputs.has(at)||walks.covered?.has(at))return;
  if(!walks.checked){walks.inputs.set(at,{kind,state:undefined});return;}
  const state=inputState(at);
  if(state==='missing'){
    const asked=at;
    for(let parent=path.dirname(at);parent!==at&&(walks.inputs.get(parent)?.state??inputState(parent))==='missing';parent=path.dirname(at)){at=parent;kind='directory';}
    if(at!==asked)(walks.covered??=new Set()).add(asked);
  }
  if(!walks.inputs.has(at))walks.inputs.set(at,{kind,state});
}
export function classificationHost(host,cache){
  const walks=surfaceWalksOf(cache);
  if(!classificationHosts.has(walks))classificationHosts.set(walks,new WeakMap());
  const hosts=classificationHosts.get(walks);
  if(!hosts.has(host)){
    const texts=new Map(),wrapped=Object.create(host);
    const record=(file,kind)=>recordInput(walks,file,kind);
    wrapped.fileExists=file=>{record(file,'file');return host.fileExists(file);};
    if(host.directoryExists)wrapped.directoryExists=directory=>{record(directory,'directory');return host.directoryExists(directory);};
    wrapped.readFile=(file,...rest)=>{
      record(file,'file');
      if(path.basename(file)!=='package.json')return host.readFile(file,...rest);
      const key=path.resolve(file);
      if(!texts.has(key))texts.set(key,host.readFile(file,...rest));
      return texts.get(key);
    };
    hosts.set(host,wrapped);hosts.set(wrapped,wrapped);
  }
  return hosts.get(host);
}
// What the classifications of a run (its cache and the probe caches that
// share its walks) read or looked for: {file, kind ('file' or
// 'directory'), changed}, changed where a checked store's path is no longer
// in the state it was read in.
export function classificationInputs(cache){
  const walks=surfaceWalksOf(cache);
  return [...(walks.inputs??new Map())].map(([file,{kind,state}])=>({file,kind,changed:walks.checked&&state!==inputState(file)}));
}
// Whether any path a checked view's classifications read changed since it
// was read or last asked here; each is then taken as it is now. An editor
// asks it before it answers from a view it kept (the Surface language
// service once a revision, the TypeScript plugin once a request), and
// starts a new view where it says so.
export function inputsChanged(walks){
  let changed=false;
  for(const [file,record] of walks?.inputs??[]){
    const now=inputState(file);
    if(now!==record.state){record.state=now;changed=true;}
  }
  return changed;
}
// How a bare specifier imported from `importer` is to be compiled:
// {kind: 'package'} for an ordinary package (or one not installed: the package
// path reports it), {kind: 'library', file, packageDir, packageName, subpath}
// for a library import, whose file is the real path of the library's index,
// or {kind: 'error', code, message, packageDir}, packageDir being the real
// directory of the package the import is refused, so that a tool reports
// nothing that follows from the refusal. Only bare specifiers are classified:
// for any other (relative, absolute, #imports, node: or another scheme) it
// returns undefined, never throws, as it runs inside tsserver.
// surface: whether to look for an ordinary package's Surface files
// (ELN-PACKAGE-SURFACE); not for a name an installed package's file writes,
// which no tool checks.
export function classifySpecifier(specifier,importer,{ts=getTs(),host=ts.sys,cache=new Map(),version=elnorVersion(),surface=true}={}){
  host=classificationHost(host,cache);
  if(!bareSpecifier(specifier))return undefined;
  const named=namedPackage(specifier);
  // A name npm does not accept (My-Kit) names its package only where the
  // file system ignores case, and one that names no package ("@scope"
  // alone) names nothing: refused where the build would bundle the import,
  // on every platform, as a path with a suffix is below (a suffix on the
  // name itself, "pkg?x", is told as one).
  // Flagged untyped, as an ordinary package's answer is (ordinaryOutcome),
  // where TypeScript resolves it to no module under Elnor's profile: an
  // import of it only types read is refused nowhere, and an editor whose
  // tsconfig would resolve it (an alias such as "@/types.ts") must leave
  // it unresolved as check:project does.
  if(surface&&!(named&&packageName(named.name.replace(/[?#].*$/,'')))){
    const packageDir=named?installedDirectory(named.name,importer,host)??path.join(path.dirname(importer),'node_modules',named.name):path.join(path.dirname(importer),'node_modules');
    const from=path.join(realDirectory(surfaceWalksOf(cache),host,path.dirname(importer)),path.basename(importer));
    return {...error('ELN-MODULE-PATH',`Only packages with a valid npm name, in lower case, are packaged: '${specifier}'`),runtime:true,
      ...(named?{packageDir}:{}),...(typescriptStart(specifier,from,packageDir,{ts,host,cache})?{}:{untyped:true})};
  }
  if(!named)return {kind:'package'};
  const found=classifyNamed(specifier,named,importer,{ts,host,cache,version,surface});
  // A "?" or a "#" is part of the path where the whole specifier names a
  // library's entry or a file in every mode, as on a local path. Anywhere
  // else it is a query or hash suffix, which is no part of a package's
  // path: refused (ELN-MODULE-PATH) where the build would bundle the
  // import, whether the file without the suffix is there or not. The
  // refusal names the package it would be read from (packageDir),
  // installed or not; what the classification looked for is recorded, so
  // a tool decides again once a file of that name appears.
  if(surface&&/[?#]/.test(specifier)&&!(found.kind==='library'||found.kind==='package'&&found.entries))
    return {...error('ELN-MODULE-PATH',`Only package paths without a query or hash suffix are packaged: '${specifier}'`),runtime:true,
      packageDir:installedDirectory(named.name,importer,host)??path.join(path.dirname(importer),'node_modules',named.name)};
  return found;
}
// classifySpecifier for a bare specifier that names a package.
function classifyNamed(specifier,named,importer,{ts,host,cache,version,surface}){
  // A name may be the importer's own package, which names itself through
  // its exports (selfPackage), asked first, as Node and TypeScript do:
  // classified as an installed package is, a library's or an ordinary
  // one's. A library that is the importer's own package is the application
  // (own): its import is classified, its version checked, but none of its
  // files becomes a library's, so each keeps the application's name.
  const real=()=>path.join(realDirectory(surfaceWalksOf(cache),host,path.dirname(importer)),path.basename(importer));
  const self=surface?selfPackage(named.name,real(),host,ts,cache):undefined;
  const found=self??installedPackage(named.name,importer,host,ts,cache);
  // No package.json for the name: a directory without one, a package
  // TypeScript types from @types alone, or nothing; a Node built-in is the
  // planner's to refuse.
  if(!found)return surface&&!isBuiltin(named.name)?ordinaryOutcome(specifier,real(),{ts,host,cache}):{kind:'package'};
  // An import of the same subpath from the same directory classifies alike
  // within a run: TypeScript's resolution is asked once.
  const {entry}=found,own=!!self,memo=entry.classified??=new Map(),memoKey=JSON.stringify([specifier,path.dirname(found.from),version,surface,own]);
  if(!memo.has(memoKey)){
    classifiedCount++;
    const result=classifyInstalled(specifier,named,found,{ts,host,version,cache,surface,own});
    memo.set(memoKey,result.kind==='error'?{...result,packageDir:found.packageDir}:result);
  }
  const result=memo.get(memoKey);
  if(result.kind==='library'&&!result.own)entry.library={packageDir:result.packageDir,packageName:result.packageName};
  return {...result};
}
// classifySpecifier for a package that is installed.
function classifyInstalled(specifier,{name,subpath},{from,packageDir,entry},{ts,host,version,cache,surface,own}){
  const {manifest}=entry;
  // The application's own name, through exports that give the subpath no
  // target for the run's runtime conditions (no key for it, a null target,
  // conditions none of which match) or that Node refuses as invalid: Node
  // refuses the import, as the planner refuses a package it cannot resolve.
  // A library's own is told below (ELN-LIBRARY-ENTRY).
  if(own&&!entry.lenient&&!isLibraryPackage(manifest)){
    const reading=exportsTarget(manifest,subpath,[...createTypeScriptOptions(ts).customConditions,'import']);
    if(reading.absent||reading.invalid)
      return error('ELN-PACKAGE-RESOLVE',`Cannot resolve package '${specifier}' from ${path.dirname(from)}; is it installed?`);
  }
  if(entry.lenient)
    return entryError(`${name}'s package.json is not valid JSON${entry.position?` (at ${entry.position})`:''}: Node refuses it, while TypeScript reads its "${CONDITION}" condition; make it strict JSON, without comments or trailing commas`);
  // A manifest nothing reads (missing, unreadable, or not JSON even to
  // TypeScript) is not a library's: TypeScript and the bundler see no exports
  // in it either, and the package path reports it.
  if(!manifest||!isLibraryPackage(manifest))
    return surface?packageSurface(specifier,name,manifest,from,packageDir,{ts,host,cache})??ordinaryOutcome(specifier,from,{ts,host,cache,scope:own?packageDir:undefined}):{kind:'package'};
  const packageName=typeof manifest.name==='string'&&manifest.name?manifest.name:name;

  // The version first: a library made for another Elnor may well use an
  // entry this one does not read.
  if(!entry.verdicts.has(version))entry.verdicts.set(version,versionVerdict(manifest,name,version));
  const verdict=entry.verdicts.get(version);
  if(verdict)return verdict;

  const where=subpath==='.'?`the root export of ${name}`:`the "${subpath}" export of ${name}`,Where='T'+where.slice(1);
  let matched;
  try{matched=exportsEntry(manifest.exports,subpath);}
  catch(failure){
    if(!(failure instanceof InvalidExports))throw failure;
    return entryError(`${name}'s package.json is not valid for Node: ${failure.message}; fix its "exports"`);
  }
  if(!matched)return entryError(`${name} is an Elnor library but does not export "${subpath}"; import a subpath its "exports" lists`);
  if(!hasCondition(matched.value))
    return entryError(`${Where} has no "${CONDITION}" condition, but ${name} is an Elnor library: every subpath an Elnor project imports must carry one; add "${CONDITION}" to the "${subpath}" entry, naming its TypeScript index`);
  // Node's algorithm with the profile's runtime conditions must take a path
  // through elnor; TypeScript's own condition (types) is checked below.
  const options=createTypeScriptOptions(ts),conditions=[...options.customConditions,'import'];
  const listed=[...conditions,'default'].join(', ');
  const reading=exportsTarget(manifest,subpath,conditions);
  if(reading.invalid)return entryError(`${Where} is not a valid package target: ${reading.invalid}`);
  const nest=reading.absent&&unusedAbove(matched.value,conditions);
  if(nest)
    return entryError(`In ${where}, "${CONDITION}" is nested under "${nest}", a condition Elnor does not use (Elnor's conditions: ${listed}); move "${CONDITION}" out of it, naming the TypeScript index`);
  if(reading.absent)
    return entryError(`The "${CONDITION}" condition of ${where} leads to no file for Elnor's conditions (${listed}); make it name the TypeScript index ("${CONDITION}": "./src/index.ts")`);
  if(!reading.conditions.includes(CONDITION)){
    const won=reading.conditions.length?reading.conditions.map(key=>`"${key}"`).join(' then '):'a target without conditions';
    return entryError(`In ${where}, ${won} wins over "${CONDITION}" for Elnor's conditions (${listed}) and names ${reading.target}; list "${CONDITION}" first, naming the TypeScript index, so types and runtime come from one file`);
  }

  const {target}=reading,file=path.resolve(packageDir,target),names=`The "${CONDITION}" condition of ${where} names`;
  if(/\.eln$/i.test(target)){
    const base=path.posix.basename(target),component=base.replace(/\.eln$/i,'');
    return entryError(`${names} a Surface file (${target}); a library exports its components by name from a TypeScript index, as in export {default as ${component}} from "./${base}"`);
  }
  const typescriptModule='a TypeScript module: .ts in a "type": "module" package, or .mts';
  if(/\.d\.([^./\\]+\.)?[cm]?ts$/i.test(target))return entryError(`${names} a declaration file (${target}); it must name the index's source, ${typescriptModule}`);
  if(/\.cts$/i.test(target))return entryError(`${names} a CommonJS module (${target}); the index must be ${typescriptModule}`);
  if(/\.[cm]?jsx?$/i.test(target))return entryError(`${names} a JavaScript file (${target}); a library's modules are TypeScript, and the index must be ${typescriptModule}`);
  if(!/\.m?ts$/.test(target))return entryError(`${names} ${target}; the index must be ${typescriptModule}`);
  // A target in another case than the disk's names a file where the file
  // system ignores case, and none where it heeds case: every platform says
  // so, by the package directory's listing (diskSpelling), before asking
  // whether the file exists.
  // The listings that say so are the view's inputs: a file renamed to
  // another case changes its directory, not itself.
  entry.spellings??=new Map();
  if(!entry.spellings.has(target)){
    entry.spellings.set(target,diskSpelling(packageDir,target.slice(2)));
    for(let directory=path.dirname(file);;directory=path.dirname(directory)){
      recordInput(surfaceWalksOf(cache),directory,'directory');
      if(directory===packageDir||path.dirname(directory)===directory)break;
    }
  }
  const spelled=entry.spellings.get(target);
  if(spelled)return entryError(`${names} ${target}, which differs in case from the file on disk: ./${spelled}; write it as the disk spells it, so that every file system finds it`);
  if(!host.fileExists(file)){
    // A host without directoryExists cannot tell a directory from nothing.
    if(!host.directoryExists)return entryError(`${names} ${target}, which is not a file in ${name}`);
    if(host.directoryExists(file))return entryError(`${names} ${target}, which is a directory; Elnor does not look up a directory's index: name the index file`);
    return entryError(`${names} ${target}, which does not exist in ${name}`);
  }
  if(target.endsWith('.ts')&&ts.getImpliedNodeFormatForFile(file.replaceAll('\\','/'),undefined,host,options)!==ts.ModuleKind.ESNext)
    return entryError(`${name}'s index ${target} is a .ts file outside a "type": "module" package, so TypeScript reads it as CommonJS; add "type": "module" to ${name}'s package.json, or name the index .mts`);

  // A library's source stays inside its package: an index that a link
  // inside the package leads out of it is another directory's file.
  const escape=escapeReason(packageDir,file,host);
  if(escape)return entryError(`The "${CONDITION}" condition of ${where} leaves ${name}: ${escape}; a library's source stays inside its package`);
  // TypeScript gives the file; the reader only says which one `elnor` names.
  const resolved=lookUpModule(specifier,from,options,host,ts.ModuleKind.ESNext,ts).resolvedModule?.resolvedFileName;
  const real=realPath(host,file);
  if(resolved===undefined||path.resolve(resolved)!==real){
    const inside=resolved&&path.relative(packageDir,path.resolve(resolved));
    // A file outside the package (through a link inside it, which TypeScript
    // follows) is told as such: a message never names a place on the machine.
    const shown=resolved===undefined?'no file':inside&&!inside.startsWith('..')&&!path.isAbsolute(inside)?'./'+inside.split(path.sep).join('/'):`a file outside ${name} (through a link in it)`;
    const before=conditionsBefore(matched.value);
    if(before.length)
      return entryError(`In ${where}, ${before.map(key=>`"${key}"`).join(', ')} ${before.length>1?'are':'is'} listed before "${CONDITION}", and TypeScript resolves ${specifier} to ${shown} instead of ${target}; list "${CONDITION}" first, so types and runtime come from one file`);
    return entryError(`TypeScript resolves ${specifier} to ${shown}, but the "${CONDITION}" condition of ${where} names ${target}; make "${CONDITION}" the first condition TypeScript reaches for "${subpath}", so both name one file`);
  }
  if(own)return {kind:'library',file:real,packageDir,packageName,subpath,own};
  entry.library={packageDir,packageName};
  return {kind:'library',file:real,packageDir,packageName,subpath};
}

// A library's source stays inside its package directory. The one test of
// it, for every tool and the build, and for every module reference a
// library's file makes (importer: its real path): a Surface header's
// import, an import or export declaration, an import type expression or a
// typeof of one wherever it is written, a declaration file's import, an
// import() and, with reference, a triple-slash reference's path.
// The references held are those the library's own package answers for:
// a path, relative or absolute; a name its package.json "imports" map to
// a path (#name); and the library's own name, for a subpath of itself.
// Another package's name is that package's to answer, wherever it is
// installed, and so is a name "imports" map to one ("#dep": "other").
// What decides is the file the reference actually resolves, by its real
// path: the module TypeScript loads for the specifier under Elnor's
// profile (the source x.ts for x.js, the name of its output; a declaration
// beside a module; the target "imports" or "exports" give a name) and,
// for a path, the file it names where there is one (a stylesheet, an
// asset, a Surface file, the JavaScript a declaration types), each
// through every link on its way. One that is outside the package's
// directory, or a file of a package installed inside it, is refused:
// ELN-LIBRARY-ENTRY, naming the escape, {code, message}.
// Undefined for another package's name, an importer that is no library's
// of the run (cache), a name that resolves to no module, or a reference
// that stays inside. The build compiles a library as the application's
// own source, and check:project reviews only that: a module of another
// package reached by a path would be compiled unreviewed, and a type read
// from one would make the library's types another package's. A library
// names another package by its name.
// Decided once in the run's view of the disk, with what the decision
// looked at as the view's inputs: a link that is retargeted, or a file
// that appears where the reference resolves first, decides it again.
export function libraryEscape(specifier,importer,{cache,host,ts=getTs(),reference=false}={}){
  if(!cache?.size)return undefined;
  const written=reference||writtenPath(specifier),own=written||specifier.startsWith('#')?undefined:namedPackage(specifier)?.name;
  if(!written&&!specifier.startsWith('#')&&own===undefined)return undefined;
  // Most names are other packages': no library of the run has that name.
  if(own!==undefined&&!namesLibrary(cache,own))return undefined;
  const library=libraryOf(importer,{cache});
  if(!library||own!==undefined&&own!==library.packageName)return undefined;
  const view=surfaceWalksOf(cache),kept=keptIn(view,'escapes'),key=JSON.stringify([library.packageDir,path.dirname(importer),specifier,reference]);
  if(!kept.has(key))kept.set(key,referenceEscape(library.packageDir,specifier,importer,{ts,host:classificationHost(host??ts.sys,cache),view,reference,written}));
  const reason=kept.get(key);
  return reason&&error('ELN-LIBRARY-ENTRY',`${library.packageName} is an Elnor library, and its source stays inside its package: '${specifier}' leaves it (${reason}); import another package by its name`);
}
function namesLibrary(cache,name){
  for(const {library} of cache.values())if(library?.packageName===name)return true;
  return false;
}
// Whether a specifier is a path, relative or absolute, and not a name.
const writtenPath=specifier=>/^\.\.?\//.test(specifier)||path.isAbsolute(specifier);
// Whether a specifier is one libraryEscape may hold, by its form alone: a
// caller asks it before it looks up a file's library.
export const escapableSpecifier=specifier=>writtenPath(specifier)||specifier.startsWith('#')||!!namedPackage(specifier);
// How what a reference of a library's file resolves leaves the library's
// package (libraryEscape), or undefined. host records what it looks at.
// written: the reference is a path, which names a file itself; a name
// names only what it resolves to, by the path it was found at.
function referenceEscape(packageDir,specifier,importer,{ts,host,view,reference,written}){
  const named=reference?path.resolve(ts.resolveTripleslashReference(specifier,importer)):written?path.resolve(path.dirname(importer),specifier):undefined;
  const targets=new Set();
  if(!reference){
    // In import mode, and as a require() where that resolves nothing (a
    // path without its extension).
    const options=createTypeScriptOptions(ts);
    const resolved=[ts.ModuleKind.ESNext,ts.ModuleKind.CommonJS].reduce((found,mode)=>found??lookUpModule(specifier,importer,options,host,mode,ts).resolvedModule,undefined);
    // TypeScript gives a name's module by its real path, and the path it
    // found it at beside it.
    const found=resolved&&path.resolve(resolved.originalPath??resolved.resolvedFileName);
    // A name of "imports" is held where it is mapped to a path, which is
    // found in the package's own directory. Mapped to another package's
    // name, it is found in that package, wherever it is installed (inside
    // the library too), and is that package's to answer, as its name is.
    if(found&&specifier.startsWith('#')&&!ownPath(packageDir,found))return undefined;
    if(found)targets.add(found);
  }
  if(named!==undefined&&(host.fileExists(named)||!targets.size))targets.add(named);
  // Every directory from the package's down to each file is a place a link
  // may come to be.
  for(const target of targets){
    for(let directory=path.dirname(target);inPackagePath(packageDir,directory);directory=path.dirname(directory))recordInput(view,directory,'directory');
  }
  for(const target of targets){
    const reason=escapeReason(packageDir,named??target,host,target);
    if(reason)return reason;
    const inside=path.relative(realPath(host,packageDir),realPath(host,target));
    if(/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(inside))return `it names ${path.relative(packageDir,named??target).split(path.sep).join('/')}, a file of a package installed inside it`;
  }
  return undefined;
}
// Whether a path, as written or as found, is the package's own: in its
// directory, and in no package installed inside it.
const ownPath=(packageDir,file)=>inPackagePath(packageDir,file)&&!path.relative(packageDir,file).split(path.sep).includes('node_modules');
const inPackagePath=(packageDir,file)=>{const relative=path.relative(packageDir,file);return !!relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};

// The library a resolved file belongs to, from the library imports the run's
// cache recorded: the deepest library whose real directory holds the file's
// real path with no node_modules in between (a library's own dependencies are
// ordinary packages). `file` is a real path, as module resolution gives it.
export function libraryOf(file,{cache}){
  const target=path.resolve(file);
  let found;
  for(const {library} of cache.values()){
    if(!library)continue;
    const relative=path.relative(library.packageDir,target);
    if(!relative||path.isAbsolute(relative))continue;
    const segments=relative.split(path.sep);
    if(segments[0]==='..'||segments.includes('node_modules'))continue;
    if(!found||library.packageDir.length>found.packageDir.length)found=library;
  }
  return found&&{packageDir:found.packageDir,packageName:found.packageName};
}

// The portable name of a library file: the package's name, then the file's
// path inside the package, with POSIX separators.
export function libraryPortableName(file,{packageDir,packageName}){
  return `${packageName}/${path.relative(packageDir,path.resolve(file)).split(path.sep).join('/')}`;
}

// The libraries the run's cache records, each with the version its manifest
// gives (undefined where it gives none): every copy of a package a library
// import of the run reached. packageName narrows them to one package's copies.
export function librariesOf(cache,packageName){
  const found=[];
  for(const entry of cache.values()){
    if(!entry.library||(packageName!==undefined&&entry.library.packageName!==packageName))continue;
    const version=entry.manifest?.version;
    found.push({...entry.library,version:typeof version==='string'?version:undefined});
  }
  return found;
}
// A cache that records exactly these libraries (librariesOf), for a process
// that names a run's files without classifying anything: the package bundle
// worker. Nothing classifies through it.
export function libraryCache(libraries){
  return new Map(libraries.map(({packageDir,packageName,version})=>
    [packageDir,{manifest:version===undefined?{}:{version},verdicts:new Map(),library:{packageDir,packageName}}]));
}
