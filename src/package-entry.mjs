// The file a bare import of an ordinary package runs at, in each build mode:
// Elnor's own resolver, which check:project, the Surface language service,
// the TypeScript plugin and the build all ask. The build hands esbuild the
// file it gives (package-bundle-worker.mjs, resolveImports), so check and
// build agree by construction: what this refuses, both refuse.
//
// It follows esbuild's resolution with the build's options: platform
// browser, conditions browser, import and default with the mode
// (development or production), main fields browser, module and main, and
// esbuild's extensions. It is strict: where it finds no file, the import is
// refused, with the reason. A differential test (tests/package-entry.test.mjs)
// runs esbuild's own resolution over a matrix of layouts, so that it never
// refuses what esbuild resolves.
//
// - A package is looked for as node_modules/<name> in the importer's
//   directory and each parent's (never inside a node_modules directory
//   itself), with or without a package.json.
// - With "exports", the target its conditions give must be a file (a .js
//   path may name its TypeScript twin, as esbuild reads it); nothing else is
//   tried, and no outer node_modules either. A deprecated folder mapping
//   ("./lib/": "./dist/"), which esbuild still reads, gives a path read as
//   a subpath without exports is.
// - Without, a subpath names a file inside the package, with one of the
//   extensions, or a directory (its own package.json's fields, then its
//   index); the root is the first of the browser (a path), module and main
//   fields that names a file or a directory's index, else the package's
//   index. A browser field that maps files ({"./index.js": "./browser.js"})
//   then replaces the file found; one mapped to false is disabled, which
//   esbuild bundles as an empty module.
// Without exports, a package that yields no file is passed over for the next
// node_modules up, as esbuild does.
//
// One answer is not esbuild's, on purpose: a file outside the package's own
// directory is refused (contained), however the specifier or the manifest
// got there (a ".." in a subpath, in a pattern or percent-encoded, a "\\"
// on Windows, a target, a main field or a browser mapping that climbs out),
// where esbuild would bundle it. No package needs another's file, and a
// path that leaves its package is never followed.
import fs from 'node:fs';
import path from 'node:path';
import {exportsTarget} from './component-library.mjs';
import {namedPackage} from './specifiers.mjs';

export const ENTRY_MODES=['development','production'];
const ENTRY_EXTENSIONS=['.tsx','.ts','.jsx','.js','.css','.json'];
const slash=file=>file.split(path.sep).join('/');

// A host as the classifier has one (fileExists, readFile, and optionally
// directoryExists), recording every path asked (inputs): the files read and
// every candidate looked for, present or not.
function recording(host,inputs){
  const note=file=>{inputs?.add(path.resolve(file));};
  return {
    isFile:file=>{note(file);return !!host.fileExists(file);},
    isDirectory:file=>{
      note(file);
      if(host.directoryExists)return !!host.directoryExists(file);
      try{return fs.statSync(file).isDirectory();}catch{return false;}
    },
    read:file=>{note(file);return host.readFile(file);},
  };
}
// A package.json: {manifest}, {absent}, or {invalid} where it is not JSON.
function manifestAt(io,directory){
  const file=path.join(directory,'package.json');
  if(!io.isFile(file))return {absent:true};
  const text=io.read(file);
  if(text===undefined)return {absent:true};
  try{const manifest=JSON.parse(text.replace(/^﻿/,''));return manifest&&typeof manifest==='object'?{manifest}:{invalid:true};}
  catch{return {invalid:true};}
}
// The TypeScript files a JavaScript path may name, in esbuild's order
// (its rewrittenFileExtensions): .js and .jsx as .ts, then .tsx; .mjs as
// .mts; .cjs as .cts. The first that is a file, or undefined.
const TYPESCRIPT_TWINS={'.js':['.ts','.tsx'],'.jsx':['.ts','.tsx'],'.mjs':['.mts'],'.cjs':['.cts']};
function typescriptTwin(io,file){
  const extension=path.extname(file),stem=file.slice(0,file.length-extension.length);
  for(const twin of TYPESCRIPT_TWINS[extension]??[])if(io.isFile(stem+twin))return stem+twin;
  return undefined;
}
function loadAsFile(io,file){
  if(io.isFile(file))return file;
  for(const extension of ENTRY_EXTENSIONS)if(io.isFile(file+extension))return file+extension;
  return typescriptTwin(io,file);
}
function loadIndex(io,directory){
  for(const extension of ENTRY_EXTENSIONS){const file=path.join(directory,'index'+extension);if(io.isFile(file))return file;}
  return undefined;
}
const mainFields=manifest=>[typeof manifest?.browser==='string'?manifest.browser:undefined,manifest?.module,manifest?.main].filter(field=>typeof field==='string'&&field);
// A directory: its own package.json's fields, then its index. seen keeps a
// field that names its own directory from looping.
function loadAsDirectory(io,directory,seen=new Set()){
  if(seen.has(directory)||!io.isDirectory(directory))return undefined;
  seen.add(directory);
  const {manifest}=manifestAt(io,directory);
  for(const field of mainFields(manifest)){const file=loadAsFileOrDirectory(io,path.resolve(directory,field),seen);if(file)return file;}
  return loadIndex(io,directory);
}
function loadAsFileOrDirectory(io,file,seen){
  return loadAsFile(io,file)??loadAsDirectory(io,file,seen);
}
// The browser field's map, {"./index.js": "./browser.js" | false}, applied
// to a file found without exports: the key that names that file, with or
// without its leading "./". A file mapped to false stays the file esbuild
// resolves to, disabled (bundled as an empty module).
function browserMapped(io,packageDir,manifest,file){
  const map=manifest?.browser;
  if(!map||typeof map!=='object'||Array.isArray(map))return {file};
  const relative='./'+slash(path.relative(packageDir,file));
  for(const [key,value] of Object.entries(map)){
    if(!/^\.\.?\//.test(key)&&!key.includes('/')&&!/\.[a-z]+$/i.test(key))continue;
    const written='./'+slash(path.normalize(key.replace(/^\.\//,''))).replace(/^\.\//,'');
    if(written!==relative)continue;
    if(value===false)return {file,disabled:true};
    if(typeof value!=='string')return {reason:`its "browser" field maps ${key} to ${JSON.stringify(value)}, which is not a path`};
    const mapped=loadAsFileOrDirectory(io,path.resolve(packageDir,value));
    return mapped?{file:mapped}:{reason:`its "browser" field maps ${key} to ${value}, which does not exist`};
  }
  return {file};
}
// The file a subpath of one package directory runs at in a mode:
// {file} | {disabled} | {reason, final}, final where esbuild looks no
// further (exports, an invalid manifest, a browser mapping).
function resolveInPackage(io,packageDir,subpath,mode){
  const read=manifestAt(io,packageDir);
  if(read.invalid)return {reason:'its package.json is not valid JSON',final:true};
  const {manifest}=read;
  if(manifest&&manifest.exports!==undefined&&manifest.exports!==null){
    const conditions=['browser','import',mode];
    const reading=exportsTarget(manifest,subpath,conditions,{esbuild:true});
    if(reading.invalid)return {reason:`its "exports" are invalid: ${reading.invalid}`,final:true};
    if(reading.target===undefined)return {reason:`its "exports" give ${subpath==='.'?'the root':`"${subpath}"`} no target for the conditions browser, import, default and ${mode}`,final:true};
    // A folder mapping's target is read as a file with its extensions or a
    // directory, as a subpath without exports is; never where its join
    // gives the package's root ("./"), which esbuild refuses. The join
    // stops a ".." of the subpath at that root; the path is percent-decoded
    // after it, as esbuild decodes it.
    if(reading.folder&&reading.target==='./')return {reason:`exports target ./ names the package's own directory`,final:true};
    const target=path.resolve(packageDir,reading.target);
    const file=reading.folder?loadAsFileOrDirectory(io,target):io.isFile(target)?target:typescriptTwin(io,target);
    if(!file)return {reason:`exports target ${reading.target} ${reading.folder?'names no file':'does not exist'}`,final:true};
    return {file};
  }
  let file;
  if(subpath!=='.')file=loadAsFileOrDirectory(io,path.resolve(packageDir,subpath));
  else{
    // A main field names a file or a directory's index; esbuild reads no
    // package.json of that directory.
    for(const field of mainFields(manifest)){const named=path.resolve(packageDir,field);file=loadAsFile(io,named)??(io.isDirectory(named)?loadIndex(io,named):undefined);if(file)break;}
    file??=loadIndex(io,packageDir);
  }
  if(!file){
    const fields=mainFields(manifest);
    const named=subpath!=='.'?`${subpath} names no file`
      :fields.length?`${fields.map(field=>JSON.stringify(field)).join(', ')} and its index name no file`:'it has no "exports", "browser", "module" or "main" entry and no index file';
    return {reason:`${named}${manifest?'':' (it has no package.json)'}`};
  }
  const mapped=browserMapped(io,packageDir,manifest,file);
  return mapped.reason?{...mapped,final:true}:mapped;
}

// What resolveInPackage found, unless its file is outside the package: by
// the path it was found at, and by the real paths of both (a package linked
// into node_modules is its own directory; a link inside one that leads out
// of it is outside). The refusal is final, and tells where the path leads:
// a path that reads as the package's own left it through a link, which is
// named with the directory it leads to.
function contained(found,packageDir,host){
  if(!found.file)return found;
  const reason=escapeReason(packageDir,found.file,host);
  return reason?{reason,final:true}:found;
}
// How a file leaves a package's directory, or undefined for one inside it:
// by the real paths of both. The reason says how: by the path it is named
// by, or through a link inside the package, which is named with the
// directory it leads to. An
// Elnor library's source is held inside its package by the same test
// (libraryEscape in component-library.mjs).
// target: the file the name resolves to where that is another one (the
// source TypeScript loads for the name of its output), whose real path is
// the one tested. A path that names no file yet leads where the deepest
// directory that exists on it leads.
export function escapeReason(packageDir,named,host,target=named){
  const native=file=>{try{return path.resolve(host?.realpath?host.realpath(file):fs.realpathSync.native(file));}catch{return path.resolve(file);}};
  const exists=file=>host?.fileExists?host.fileExists(file)||(host.directoryExists?host.directoryExists(file):fs.existsSync(file)):fs.existsSync(file);
  const real=file=>{
    const tail=[];
    let current=path.resolve(file);
    while(!exists(current)){
      const parent=path.dirname(current);
      if(parent===current)return path.resolve(file);
      tail.unshift(path.basename(current));current=parent;
    }
    return path.join(native(current),...tail);
  };
  const leaves=(directory,file)=>{const relative=path.relative(directory,file);return !relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative);};
  const file=path.resolve(named),realDir=real(packageDir);
  target=path.resolve(target);
  // The real path decides alone: a path that reads as leaving the
  // directory and leads back into it is inside.
  if(!leaves(realDir,real(target)))return undefined;
  const names=`it names ${slash(path.relative(packageDir,file))}`;
  if(leaves(packageDir,file))return `${names}, outside the package's directory`;
  // The first part of the path whose real path is outside the package.
  let link=packageDir;
  for(const part of path.relative(packageDir,target).split(path.sep)){link=path.join(link,part);if(leaves(realDir,real(link)))break;}
  return `${names}, where ${slash(path.relative(packageDir,link))} is a link to ${path.resolve(real(link))}, outside the package's directory`;
}

// Where a bare specifier imported from `from` (a real path) runs in a mode:
// {file, packageDir} | {file, disabled, packageDir} | {reason, packageDir?},
// file named through the node_modules path it was found at (the caller
// takes its real path, as esbuild does), always inside packageDir.
// packageDir: the package found (scope: the importer's own package, which
// names itself through its exports, asked alone). inputs, a Set, receives
// every path read or looked for.
export function packageEntry(specifier,from,{host,mode,scope,inputs}){
  const named=namedPackage(specifier);
  if(!named)return {reason:`${specifier} names no package`};
  const io=recording(host,inputs);
  if(scope){
    const found=contained(resolveInPackage(io,scope,named.subpath,mode),scope,host);
    return {...found,packageDir:scope};
  }
  let first;
  for(let current=path.dirname(from);;current=path.dirname(current)){
    if(path.basename(current)!=='node_modules'){
      const packageDir=path.join(current,'node_modules',named.name);
      if(io.isDirectory(packageDir)){
        const found={...contained(resolveInPackage(io,packageDir,named.subpath,mode),packageDir,host),packageDir};
        if(!found.reason||found.final)return found;
        first??=found;
      }
    }
    if(path.dirname(current)===current)break;
  }
  return first??{reason:`${named.name} is not installed`};
}

// The message an import refused by packageEntry carries, in every tool and
// in the build: the modes that fail, each with its reason.
export function entryMessage(specifier,from,failures){
  const reasons=new Map();
  for(const [mode,reason] of failures){if(!reasons.has(reason))reasons.set(reason,[]);reasons.get(reason).push(mode);}
  const told=[...reasons].map(([reason,modes])=>`in ${modes.join(' and ')}: ${reason}`).join('; ');
  return `Cannot resolve package '${specifier}' from ${path.dirname(from)} ${told}`;
}
