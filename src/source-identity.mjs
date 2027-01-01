import path from 'node:path';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {fsErrorCode} from './fs-errors.mjs';
import {libraryOf,libraryPortableName,librariesOf,surfaceWalksOf} from './component-library.mjs';

// The real paths found while sameRealPaths runs, by absolute path, the
// directory listings read, and whether a name in a directory is there
// (present).
let realPaths,listings,presences,hostAnswers;
// Runs run with each real path looked up once, and each directory listed
// once: a synchronous query sees one state of the disk, and asks about the
// same paths many times.
export function sameRealPaths(run){
  if(realPaths)return run();
  realPaths=new Map();listings=new Map();presences=new Map();
  try{return run();}finally{realPaths=undefined;listings=undefined;presences=undefined;hostAnswers=undefined;}
}
// Keep the host's answers separate from native real paths and from other
// hosts. Each resolution still records its own probes and failed lookups.
export function queryLookup(lookup){
  return file=>{
    if(!realPaths)return lookup(file);
    hostAnswers??=new Map();
    if(!hostAnswers.has(lookup))hostAnswers.set(lookup,new Map());
    const answers=hostAnswers.get(lookup);
    if(!answers.has(file))answers.set(file,lookup(file));
    return answers.get(file);
  };
}
// TypeScript can ask for the same manifest on every import.
export function queryReader(read){
  const manifest=queryLookup(read);
  return (file,...args)=>!args.length&&path.basename(file)==='package.json'?manifest(file):read(file,...args);
}
// The real path of a file, or of its nearest ancestor that has one, with the
// rest of the path kept: a file that does not exist, one behind links that
// lead back to each other (ELOOP), or one the system will not resolve for
// this user (EACCES, EPERM: a directory the user cannot enter, or on Windows
// a file denied to all) still has a path, and reading it then says why it
// cannot be read. A path for which the system gives UNKNOWN is kept the same
// way, whatever the path: on Windows, a UNC path whose server or share does
// not answer (\\server\no-share\...) gives it. Each error is known by its
// errno (fsErrorCode), as Bun spells UNKNOWN otherwise.
export function sourcePath(file){
  let current=path.resolve(file),real;
  const tail=[];
  for(;;){
    real=realPaths?.get(current);
    if(real!==undefined){
      if(!tail.length)return real;
      break;
    }
    try{real=path.join(fs.realpathSync.native(current));break;}
    catch(error){if(!['ENOENT','ENOTDIR','ELOOP','EACCES','EPERM','UNKNOWN'].includes(fsErrorCode(error)))throw error;}
    const parent=path.dirname(current);
    if(parent===current){real=current;break;}
    tail.push(current);
    current=parent;
  }
  // Probe each child first: it may itself be a link. Only when that fails
  // can sibling imports share the walk back to a resolvable ancestor.
  realPaths?.set(current,real);
  while(tail.length){
    const child=tail.pop();
    real=path.join(real,path.basename(child));
    realPaths?.set(child,real);
  }
  return real;
}
export function sourceImport(importer,specifier){return path.resolve(path.dirname(sourcePath(importer)),specifier);}
// Whether a file is on disk, as TypeScript's file system answers it: a file
// that cannot be looked at is not there.
export function fileOnDisk(file){try{return fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true;}catch{return false;}}
// The name a Surface file's projection has for TypeScript, in check:project
// and in the editor alike: beside the Surface file, so that TypeScript looks
// for what a relative path in it names from the Surface file's own directory,
// and at a name no file holds (taken: by default, a file on disk). That is
// the real path with .mts added (App.eln.mts), or, where that name is taken,
// .1.mts, .2.mts and so on. Resolving a module path reads the disk alone, so
// it never reaches a projection, and a real App.eln.mts is a module of its
// own: a projection is reached only by naming its Surface file.
export function projectionName(file,taken=fileOnDisk){
  const base=sourcePath(file).replaceAll('\\','/');
  for(let n=0;;n++){const name=`${base}${n?`.${n}`:''}.mts`;if(!taken(name))return name;}
}
// The module a Surface file is to whatever names it by its .eln path, in
// check:project and in the editor: a module at the Surface file's own real
// path (App.eln), as Elnor's TypeScript plugin has it, which re-exports the
// component of its projection. A message that names the module names it as
// the plugin does: by the Surface file's path, with no extension removed, and
// as a module whose format TypeScript leaves unset (an .eln file is neither
// .mts nor .cts), so with no resolution-mode either. The projection's name is
// never in a message about it.
// root: the directory the tool was given the project by (the workspace root
// in the editor and the plugin, the project root as check:project was given
// it). A Surface file under it is named by its path under that root, as
// Elnor's plugin names it (openedPath): a workspace opened through a link, a
// subst drive or a UNC path keeps that path in every tool. Elsewhere, or
// with no root, its real path.
export function facadeName(file,root){
  const real=sourcePath(file);
  return (root?openedPath(real,root):real).replaceAll('\\','/');
}
export function facadeText(file){return `export {default} from "./${path.basename(sourcePath(file))}";\n`;}
// How a .eln path resolves to a Surface file's module (facadeName), in every
// tool: as a library file, typed and navigable but never a project file.
export function surfaceResolution(ts,resolvedFileName){
  return {resolvedFileName,extension:ts.Extension.Ts,isExternalLibraryImport:true,resolvedUsingTsExtension:false};
}
// The key TypeScript holds a file by in a program: its path, in lower case
// where the file system ignores case.
export function programKey(ts,file){
  const name=path.resolve(file).replaceAll('\\','/');
  return ts.sys.useCaseSensitiveFileNames?name:name.toLowerCase();
}
// The files a program's triple-slash references (/// <reference path>) name,
// by programKey. TypeScript reads such a file by its path alone, and a
// program holds one file at a path, so a projection must not have one of
// these names: the plugin reads it from the disk.
export function referencedPaths(ts,program){
  const found=new Set();
  for(const source of program.getSourceFiles())for(const reference of source.referencedFiles)
    found.add(programKey(ts,ts.resolveTripleslashReference(reference.fileName,source.fileName)));
  return found;
}
const slash=file=>file.replaceAll('\\','/');
const belowRoot=name=>name.slice(path.parse(name).root.length);
// The names in a directory as the disk spells them, or undefined where it
// cannot be listed.
function listing(directory){
  if(listings?.has(directory))return listings.get(directory);
  let names;
  try{names=fs.readdirSync(directory);}catch{names=undefined;}
  listings?.set(directory,names);
  return names;
}
// The parts of an absolute path with TypeScript's separators (a root, C:/,
// //server/share/ or /, has no empty part after its separator); how many of
// them its root takes (C:, //server/share, or the empty part before / on
// POSIX); and the directory the parts before index make up.
const partsOf=file=>slash(path.resolve(file)).replace(/\/$/,'').split('/');
const rootParts=file=>slash(path.parse(path.resolve(file)).root).replace(/\/$/,'').split('/').length;
const directoryOf=(parts,index,root)=>parts.slice(0,index).join('/')+(index===root?'/':'');
// The name a directory holds an entry by: the name itself, or else the one
// entry the file system takes for it in another case. Undefined where there
// is none: a file system that heeds case (Linux, a case-sensitive volume
// anywhere) takes a name in another case for no entry, so the directory is
// asked whether the name is there at all, rather than any platform assumed.
function storedName(directory,name){
  const names=listing(directory);
  if(!names||names.includes(name))return names&&name;
  const lower=name.toLowerCase(),stored=names.find(entry=>entry.toLowerCase()===lower);
  return stored!==undefined&&present(path.join(directory,name))?stored:undefined;
}
// Whether a path names an entry, itself and not through a link: asked once
// while sameRealPaths runs, as the listing it is weighed against is read once.
function present(file){
  if(presences?.has(file))return presences.get(file);
  let found;
  try{found=fs.lstatSync(file,{throwIfNoEntry:false})!==undefined;}catch{found=false;}
  presences?.set(file,found);
  return found;
}
// Where a relative path names a file by another case than the disk spells it,
// in a part the path writes: the path as the disk would have it written, and
// the file by the names the disk spells. Undefined where no written part
// differs. base: the directory the path is resolved from; target: the file it
// resolves to, as resolving spells it (TypeScript adds or replaces an
// extension, and keeps the case the path is written in). Each part the path
// writes is compared with the entry its directory holds, through links,
// whatever the parts before it are called: a workspace opened by a path in
// another case is not the path's doing. In check:project, the editor and
// Elnor's TypeScript plugin alike.
export function pathCase(base,specifier,target){
  const parts=partsOf(target);
  if(belowRoot(slash(sourcePath(target)))===belowRoot(parts.join('/')))return undefined;
  // The parts the path writes, after its own . and .. steps, and how far it
  // climbs above base first.
  const written=specifier.split('/'),kept=[];let up=0;
  for(const [index,part] of written.entries()){
    if(part===''||part==='.')continue;
    if(part==='..'){if(kept.length)kept.pop();else up++;continue;}
    kept.push(index);
  }
  const first=partsOf(base).length-up,root=rootParts(target);
  let changed=false;
  for(const [offset,index] of kept.entries()){
    const at=first+offset;
    if(at<root||at>=parts.length)continue;
    const stored=storedName(directoryOf(parts,at,root),parts[at]);
    if(stored===undefined||stored===parts[at])continue;
    parts[at]=stored;
    // The written part, as far as the stored name spells it the same but
    // for case (an extension resolving added or replaced stays as written).
    const part=written[index];let same=0;
    while(same<part.length&&same<stored.length&&part[same].toLowerCase()===stored[same].toLowerCase())same++;
    const fixed=stored.slice(0,same)+part.slice(same);
    if(fixed!==part){written[index]=fixed;changed=true;}
  }
  return changed?{specifier:written.join('/'),file:parts.join('/')}:undefined;
}
// The path below directory that relative names (POSIX separators, no . or
// .. parts) as the disk spells it, where a part is written in another case
// than the one entry its directory holds by that name in any case. Undefined
// where every part is spelled as the disk spells it, or where a part names
// no entry, or several, in any case. The directory's listing decides, never
// the file system's rule, so a case-sensitive file system gives the answer
// the others give.
export function diskSpelling(directory,relative){
  const parts=relative.split('/');let changed=false,current=directory;
  for(const [index,part] of parts.entries()){
    const names=listing(current);
    if(!names)return undefined;
    if(!names.includes(part)){
      const lower=part.toLowerCase(),matches=names.filter(name=>name.toLowerCase()===lower);
      if(matches.length!==1)return undefined;
      parts[index]=matches[0];changed=true;
    }
    current=path.join(current,parts[index]);
  }
  return changed?parts.join('/'):undefined;
}
// The name a program holds a resolved module by, with TypeScript's
// separators, so that a message names the file as VS Code's TypeScript names
// it: a local module by its path under the root the tool was given (as
// facadeName names a Surface file's module), where VS Code's TypeScript holds
// a project file by the path the workspace was opened by; a package file, and
// a local module outside the root, by its real path, as TypeScript resolves a
// package through its links. A path that names a module by another case is
// reported where it is written (pathCase), as in Elnor's plugin.
// references: the names triple-slash references in the program hold local
// modules by, by sourceKey (referenceNames). TypeScript names a reference's
// file by the path the reference writes, with no hook, so a local module a
// reference names keeps that name wherever it is imported: the program holds
// it once.
export function moduleFileName(resolved,root,references){
  const real=sourcePath(resolved.resolvedFileName);
  const referenced=resolved.isExternalLibraryImport?undefined:references?.get(sourceKey(real));
  if(referenced)return referenced;
  return slash(root&&!resolved.isExternalLibraryImport?openedPath(real,root):real);
}
// The name a program holds the file a triple-slash reference names by: the
// path the reference writes, from the name of the file that writes it, as
// TypeScript resolves it, with the parts it writes in another case than the
// disk's by the disk's names (the root caseRoots adds first). A function of
// the two names alone, so every tool, and every build, gives one answer.
export function referenceName(ts,file,written){
  const target=ts.resolveTripleslashReference(written,file);
  written=slash(written);
  // An absolute path writes every part below its root.
  const absolute=path.isAbsolute(written);
  const base=absolute?path.parse(path.resolve(target)).root:path.dirname(file);
  return slash(pathCase(base,absolute?belowRoot(slash(path.resolve(written))):written,target)?.file??target);
}
// Whether a file of a program is a package's, not the application's own
// source: decided from its real path alone, by the design's rule, in every
// tool. A file whose real path is under node_modules is a package's unless
// it is library source: of a library the run's cache records (libraries,
// component-library.mjs) and, where the program says which files valid
// imports reach (reached: their source keys, reachedFiles in
// component-imports.mjs), one of those. Any other file is the workspace's
// own code, a linked package's that a program holds by a path through
// node_modules included. A refused import changes nothing here: it only
// resolves to no module.
// "Under node_modules" is asked from the file's own project (fileProject),
// as a project's root is never inside a package: an application whose own
// directory lies under some node_modules path is the application, and the
// packages it installs are packages (packagePath).
export function packageFile(file,libraries,reached){
  const real=sourcePath(file);
  if(!underPackages(real,libraries))return false;
  const library=libraries?.size&&libraryOf(real,{cache:libraries});
  return !(library&&(!reached||reached.has(sourceKey(file))));
}
// The same test for a path that is real already, with no question of what
// a program reaches: what a build reads (a watched input, a bundled file),
// which may not exist.
export function packageInput(real,libraries){
  return underPackages(real,libraries)&&!(libraries?.size&&libraryOf(real,{cache:libraries}));
}
const underPackages=(real,libraries)=>real.includes('node_modules')&&packagePath(real,libraries&&fileProject(libraries,real));
// The one answer to which project a file is asked from, for every tool and
// the build: its own project's real root. A tool says it once for the view
// of the disk its run's caches share (runProject), so every cache of the
// run, its probe caches too, gives the same answer:
// - a root, where one run checks one project: check:project and every
//   build, whose files are all the entry's project's;
// - a function of a file's real path, where one program holds the files of
//   several runs (the Surface language service and Elnor's TypeScript
//   plugin): the root of the run the file belongs to.
// Undefined where no tool said (a caller that names no project: any
// node_modules directory counts then).
export function runProject(libraries,project){
  const view=surfaceWalksOf(libraries);
  if(project!==undefined)view.project=typeof project==='function'?project:sourcePath(project);
  return view.project;
}
export function fileProject(libraries,real){
  const project=surfaceWalksOf(libraries).project;
  return typeof project==='function'?project(real):project;
}
// The project a file belongs to where no run names it, for a tool that
// holds several projects (roots: their real roots; base: the tool's own
// directory): the nearest project the file is no package's file of, by
// packagePath, which is the deepest such root; base where every project
// takes it for a package's file. A module of an application that no
// Surface file reaches is the application's; a file of a package the
// application installs is a package's for every project.
export function nearestProject(real,roots,base){
  let found;
  for(const root of roots)if((!found||root.length>found.length)&&!packagePath(real,root))found=root;
  return found??base;
}
// Whether a real path is under a node_modules directory, for a project
// (its real root; none: any such directory counts). The node_modules
// directories that hold the project itself do not count for the package
// the project is in: a project at .../node_modules/host/app is no file of
// a package, nor is a file of host beside it, while its own
// node_modules/dep, host's node_modules/dep and a sibling
// .../node_modules/dep are packages' files, as Node finds them from it.
export function packagePath(real,project){
  const parts=real.split(/[\\/]/),root=project?.split(/[\\/]/);
  return parts.some((part,at)=>{
    if(part!=='node_modules'||at===0)return false;
    if(!root)return at<parts.length-1;
    // A node_modules directory itself is where packages are, unless it is
    // one that holds the project.
    const named=at===parts.length-1?0:parts[at+1].startsWith('@')?2:1,end=at+1+named;
    return !(end<=root.length&&parts.slice(0,end).every((segment,index)=>segment===root[index]));
  });
}
// The files triple-slash references (/// <reference path>) in a program's
// own files (not TypeScript's library or an ordinary package's: packageFile)
// name, by referenceName, in the program's order.
export function referenceNames(ts,program,libraries,reached){
  const found=[];
  for(const source of program.getSourceFiles()){
    if(!source.referencedFiles?.length||program.isSourceFileDefaultLibrary(source)||packageFile(source.fileName,libraries,reached))continue;
    for(const reference of source.referencedFiles)found.push(referenceName(ts,source.fileName,reference.fileName));
  }
  return found;
}
// Adds to references (by sourceKey) the names a program's triple-slash
// references hold their files by, for files not named yet: the first name
// stays, so repeated builds settle. A reference that writes the name an
// import gets anyway (moduleFileName without references, under root) changes
// no name, and is not added: most references cost no build. Whether any was
// added.
export function addReferenceNames(ts,program,references,root,libraries,reached){
  let added=false;
  for(const name of referenceNames(ts,program,libraries,reached)){
    const key=sourceKey(name);
    if(references.has(key))continue;
    const real=sourcePath(name);
    if(name===slash(root?openedPath(real,root):real))continue;
    references.set(key,name);added=true;
  }
  return added;
}
// The files that triple-slash references (/// <reference path>) in a program
// name by a path in another case than the disk's (pathCase: only the parts a
// reference writes), by the names the disk spells: the roots the program
// must be built with, first, as VS Code's TypeScript holds every project file
// by its own name. No resolution hook sees such a reference, so TypeScript
// itself reports the difference where it is written (TS1149).
export function caseRoots(ts,program,libraries,reached){
  const found=new Set();
  for(const source of program.getSourceFiles()){
    if(!source.referencedFiles?.length||program.isSourceFileDefaultLibrary(source)||packageFile(source.fileName,libraries,reached))continue;
    for(const reference of source.referencedFiles){
      const target=ts.resolveTripleslashReference(reference.fileName,source.fileName),written=slash(reference.fileName);
      // An absolute path writes every part below its root.
      const base=path.isAbsolute(written)?path.parse(path.resolve(target)).root:path.dirname(source.fileName);
      const cased=pathCase(base,path.isAbsolute(written)?belowRoot(slash(path.resolve(written))):written,target);
      if(cased)found.add(cased.file);
    }
  }
  return found;
}
// The path an editor that opened a workspace by root knows a file by, from
// the file's real path: under the root as it was opened (a workspace opened
// through a junction, a symbolic link or a subst drive keeps that path), or
// the real path outside it. A name that only starts with two dots, such as
// `..lib`, is inside.
export function openedPath(file,root){
  const relative=path.relative(sourcePath(root),file);
  const inside=relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
  return inside?path.join(path.resolve(root),relative):file;
}
export function logicalKey(file){
  const resolved=path.resolve(file).replaceAll('\\','/');
  return process.platform==='win32'?resolved.toLowerCase():resolved;
}
export function sourceKey(file){return logicalKey(sourcePath(file));}
export function sourceHash(file){return createHash('sha256').update(sourceKey(file)).digest('hex');}

// The copy of a package that a bare import of its name reaches from the
// project root, as Node finds it (node_modules in the root, then in each
// directory above it, never inside a node_modules directory itself), by real
// path; undefined where none is installed. The disk is asked through host
// (fileExists, realpath: a TypeScript module-resolution host, such as
// tsserver's in Elnor's plugin; the file system by default), once a run
// (libraries: the run's cache) for a root and a package.
const fileSystem={fileExists:file=>fs.existsSync(file),realpath:file=>sourcePath(file)};
const rootCopies=new WeakMap();
function rootCopy(root,packageName,{libraries,host=fileSystem}){
  if(!rootCopies.has(libraries))rootCopies.set(libraries,new Map());
  const kept=rootCopies.get(libraries),key=JSON.stringify([logicalKey(root),packageName]);
  if(kept.has(key))return kept.get(key);
  const real=file=>host.realpath?host.realpath(file):sourcePath(file);
  let found;
  for(let current=real(root);;current=path.dirname(current)){
    if(path.basename(current)!=='node_modules'){
      const directory=path.join(current,'node_modules',...packageName.split('/'));
      if(host.fileExists(path.join(directory,'package.json'))){found=real(directory);break;}
    }
    if(path.dirname(current)===current)break;
  }
  kept.set(key,found);
  return found;
}
// The name a library file has (libraries: the run's cache, which says which
// library the file belongs to), or undefined for a file of no library the run
// reached. The copy of the package that a bare import reaches from the project
// root is named <package>/<path in the package> (my-kit/src/Button.eln); any
// other copy is <package>@<version>+<8 hex digits>/<path>, the digits those of
// a SHA-256 of the copy's directory relative to the project root, as the disk
// spells it, with "/" separators, and @<version> left out where the manifest
// gives no version or one that is not semver-like (only 0-9, A-Z, a-z, ".",
// "+" and "-"). A name depends on the project and the copy alone, never on
// which other copies a run reaches, so every tool and every entry gives a file
// one name. A name is only given with the project root: nothing here may
// depend on where the project lives.
export function libraryFileName(file,{libraries,root,host}){
  if(!root)throw Error('libraryFileName needs the project root: a library file is named within its project');
  const real=sourcePath(file),library=libraryOf(real,{cache:libraries});
  if(!library)return undefined;
  const plain=libraryPortableName(real,library);
  const top=rootCopy(root,library.packageName,{libraries,host});
  if(top&&logicalKey(top)===logicalKey(library.packageDir))return plain;
  const version=libraries.get(library.packageDir)?.manifest?.version;
  const place=path.relative(sourcePath(root),library.packageDir).split(path.sep).join('/');
  const prefix=library.packageName+(typeof version==='string'&&/^[0-9A-Za-z.+-]+$/.test(version)?'@'+version:'')
    +'+'+createHash('sha256').update(place).digest('hex').slice(0,8);
  return prefix+plain.slice(library.packageName.length);
}
// How a run names the files of the libraries it holds (libraries: its cache)
// in what it reports, the build, check:project and the Surface language
// service alike: file(path) is a library file's name (libraryFileName) or
// undefined for any other file; text(message) writes each path to a library
// file in a message by that name, from the package's directory, with either
// separator, up to a character no path in a message goes on with (a quote, a
// space, a bracket or the colon of a line number). Other paths are left as
// they are.
export function libraryNames(libraries,root,{host}={}){
  const file=name=>libraries?.size?libraryFileName(name,{libraries,root,host}):undefined;
  const directories=libraries?.size?librariesOf(libraries).map(({packageDir})=>packageDir).sort((a,b)=>b.length-a.length):[];
  const escape=text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const spellings=directories.flatMap(directory=>[...new Set([directory,directory.split(path.sep).join('/')])]).map(escape);
  const written=spellings.length?new RegExp(`(?:${spellings.join('|')})[\\\\/][^\\s'"\`()<>,;:]+`,process.platform==='win32'?'gi':'g'):undefined;
  const text=message=>typeof message==='string'&&written?message.replace(written,found=>file(path.resolve(found))??found):message;
  return {file,text};
}
// Diagnostics with every library file named by its package (libraryNames):
// an absolute file, and the paths a message writes. sources (file to text)
// gains each such file's text under its new name too, so a report shows the
// line. Returns {diagnostics, sources}.
export function nameLibraryFiles(diagnostics,sources,{libraries,root}){
  const names=libraryNames(libraries,root),named=new Map(sources??[]);
  return {sources:named,diagnostics:diagnostics.map(diagnostic=>{
    const file=typeof diagnostic.file==='string'&&path.isAbsolute(diagnostic.file)?names.file(diagnostic.file):undefined;
    if(file&&named.has(diagnostic.file))named.set(file,named.get(diagnostic.file));
    return {...diagnostic,...(file?{file}:{}),message:names.text(diagnostic.message)};
  })};
}
// How a published build names a source: by its place in the project, never by
// where the project lives. Files outside the root get a neutral name, so no
// path from the building machine reaches the output, absolute or relative.
// libraries: the run's library cache (component-library.mjs). A file of a
// library a library import of the run reached is named by its package
// (libraryFileName), wherever the package lives: installed, linked or in a
// package manager's store.
export function projectPath(file,root,{libraries}={}){
  const real=sourcePath(file),base=sourcePath(root);
  const named=libraries&&libraryFileName(real,{libraries,root});
  if(named)return named;
  const relative=path.posix.relative(logicalKey(base),logicalKey(real));
  if(relative&&!relative.startsWith('../')&&relative!=='..'&&!path.posix.isAbsolute(relative)){
    // The key may be lower case; keep the file's own spelling.
    const parts=real.replaceAll('\\','/').split('/');
    return parts.slice(parts.length-relative.split('/').length).join('/');
  }
  const parts=real.replaceAll('\\','/').split('/'),modules=parts.lastIndexOf('node_modules');
  if(modules>=0&&modules<parts.length-1)return parts.slice(modules+1).join('/');
  return 'external/'+createHash('sha256').update(relative).digest('hex').slice(0,16)+'/'+path.basename(real);
}
// The hash behind generated file names. Inside the root it covers the relative
// path; outside, the relative way out, which only the hash carries. Two files
// never share a hash, even when their readable names coincide. A library
// file's covers its portable name and the way from the root to its package's
// directory, so two copies of a library (two versions at different depths)
// are two sets of files, and no hash depends on where the project lives.
export function projectHash(file,root,{libraries}={}){
  const real=sourcePath(file),base=logicalKey(sourcePath(root));
  const library=libraries&&libraryOf(real,{cache:libraries});
  if(library)return createHash('sha256').update('library:'+libraryPortableName(real,library)+'\0'+path.posix.relative(base,logicalKey(library.packageDir))).digest('hex');
  const relative=path.posix.relative(base,logicalKey(real));
  const inside=relative&&!relative.startsWith('../')&&relative!=='..'&&!path.posix.isAbsolute(relative);
  return createHash('sha256').update((inside?'inside:':'outside:')+relative).digest('hex');
}

export function surfaceRecords(graph){
  const unique=new Map();
  for(const ir of graph.values()){
    const key=sourceKey(ir.filename),prior=unique.get(key);
    if(prior&&prior.source!==ir.source){
      const diagnostic={code:'ELN-SOURCE-CONFLICT',message:'Conflicting source versions for one Surface file',
        file:ir.filename,...ir.nameSpan,line:ir.source.slice(0,ir.nameSpan.start).split('\n').length};
      throw Object.assign(new Error(`${diagnostic.code}: ${diagnostic.message}`),{diagnostics:[diagnostic]});
    }
    if(!prior||ir.filename<prior.filename)unique.set(key,ir);
  }
  return [...unique].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,ir])=>ir);
}

export function surfaceOutputs(graph,{root,libraries}={}){
  const records=surfaceRecords(graph),counts=new Map(),reserved=new Set(['runtime','entry','preview-fixtures']);
  for(const ir of records){const stem=path.basename(sourcePath(ir.filename),'.eln').toLowerCase();counts.set(stem,(counts.get(stem)??0)+1);}
  return records.map(ir=>{
    const stem=path.basename(sourcePath(ir.filename),'.eln'),lower=stem.toLowerCase();
    const alias=/^[A-Za-z_]\w*$/.test(stem)&&counts.get(lower)===1&&!reserved.has(lower)?stem+'.mjs':undefined;
    return {source:sourcePath(ir.filename),name:ir.name,file:'.elnor-components/'+(root?projectHash(ir.filename,root,{libraries}):sourceHash(ir.filename))+'.mjs',...(alias?{alias}:{})};
  });
}
export function moduleSpecifier(fromFile,toFile){
  const relative=path.posix.relative(path.posix.dirname(fromFile),toFile);
  return relative.startsWith('.')?relative:'./'+relative;
}
