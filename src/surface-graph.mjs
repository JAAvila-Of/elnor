import fs from 'node:fs';
import path from 'node:path';
import {parseSurface} from './parser.mjs';
import {sourceKey,sourcePath} from './source-identity.mjs';
import {fsErrorCode,fsErrorMessage} from './fs-errors.mjs';
import {surfaceFilesReachedBy,surfaceSpecifiersThrough,unreadable,unreadableModuleDiagnostic,missingSurfaceDiagnostic,unreadableSurfaceDiagnostic,surfaceCase,miscasedSurfaceDiagnostic} from './component-imports.mjs';

// The Surface graph from an entry, as check:project reads it before anything
// is type checked, and what reading it finds. check:project and the Surface
// language service both read it here, so they agree on what blocks a check.
//
// From the entry, each Surface file's imports and the local modules they
// name (surfaceFilesReachedBy) lead to more Surface files, as do the valid
// library imports; nothing of any other package is read, so no Surface file
// a package names is either. What is found:
// - a Surface file that is missing, or that exists and cannot be read, is
//   ELN-IMPORT at every place that names it (a Surface file's import, a
//   local module's re-export, import() or import type), the second saying
//   why it cannot be read;
// - a place that names a Surface file by a path in another case than the
//   disk's is ELN-IMPORT there, with the path as the disk would have it, and
//   nothing is read from that place, as where the file system heeds case;
// - a local module that exists and cannot be read is ELN-MODULE-RESOLVE at
//   every place that names it;
// - a Surface file that does not parse has its parser's error, in that file,
//   and nothing past it is read.
// Any of these blocks the check: the program is not built.
//
// readSurface(file) gives a Surface file's text, or throws as reading it
// does; parse(text, file) gives its IR, or throws its parse error; surfacesOf
// walks a local module (a caching walk may stand in for the default);
// onDependency hears of each file read; libraries is the run's library cache
// (component-library.mjs), through which library imports lead to a library's
// Surface files.
export function readSurfaceGraph(entry,{readSurface=file=>fs.readFileSync(file,'utf8'),parse=parseSurface,surfacesOf=surfaceSpecifiersThrough,onDependency,libraries=new Map(),additionalEntries=[]}={}){
  if(typeof entry!=='string'||!entry.endsWith('.eln'))throw Error('Expected a .eln entry file');
  onDependency?.({file:path.resolve(entry),kind:'file'});
  entry=sourcePath(path.resolve(entry));
  const graph=new Map(),sources=new Map(),seen=new Set(),diagnostics=[];
  // Each place has its own error to fix, however many ways lead to it.
  const reported=new Set(),report=diagnostic=>{
    const place=`${sourceKey(diagnostic.file)}:${diagnostic.start}`;
    if(reported.has(place))return;reported.add(place);
    diagnostics.push(diagnostic);
  };
  // The Surface files that cannot be read, by key: undefined when missing,
  // or why they cannot be read.
  const failed=new Map();
  const reportFailed=(key,origin)=>{const error=failed.get(key);report(error?unreadableSurfaceDiagnostic(origin,error):missingSurfaceDiagnostic(origin));};
  // A place that names a Surface file by a path in another case than the
  // disk's names no file where case counts: it is reported, and nothing is
  // read from it (surfaceCase).
  const miscased=origin=>{
    const stored=surfaceCase(origin);
    if(stored)report(miscasedSurfaceDiagnostic(origin,stored));
    return !!stored;
  };
  // Where local modules name each Surface file they re-export.
  const named=new Map(),onSurface=origin=>{
    if(miscased(origin))return;
    const key=sourceKey(origin.target);
    if(failed.has(key))return reportFailed(key,origin);
    if(!named.has(key))named.set(key,[]);
    named.get(key).push(origin);
  };
  function visit(file,origins=[]){
    onDependency?.({file:path.resolve(file),kind:'file'});
    file=sourcePath(file);const key=sourceKey(file);
    if(seen.has(key)){if(failed.has(key))for(const origin of origins)reportFailed(key,origin);return;}
    seen.add(key);
    let source,ir;
    try{source=readSurface(file);}
    catch(error){
      // A Surface file named somewhere is reported where it is named. The
      // entry itself has no such place.
      if(origins.length&&error?.code&&!String(error.code).startsWith('ELN-')){
        failed.set(key,unreadable(error));
        for(const origin of origins)reportFailed(key,origin);
        return;
      }
      diagnostics.push({code:fsErrorCode(error)??'ELN-PROJECT-SOURCE',file,line:1,message:fsErrorMessage(error)});return;
    }
    sources.set(file,source);
    try{ir=parse(source,file);}
    catch(error){
      // Only Elnor's own errors carry a source line. JavaScriptCore (Bun) adds a
      // line property to every Error, which would point into Elnor's code.
      const own=String(error.code).startsWith('ELN-');
      diagnostics.push({code:error.code??'ELN-PROJECT-SOURCE',file,line:own?error.line??1:1,start:own?error.start:undefined,length:own?error.length:undefined,message:error.message});return;
    }
    graph.set(file,ir);
    // A local module may re-export the components this file names. One that
    // exists but cannot be read is reported where it is named, once per place,
    // however many Surface files reach the module.
    const where=imp=>{const {start,length}=imp.pathSpan;return {importer:file,specifier:imp.path,start,length,line:source.slice(0,start).split('\n').length};};
    const onUnreadable=({error,...found},imp)=>report(unreadableModuleDiagnostic({...where(imp),...found},error));
    for(const {target,imp,direct} of surfaceFilesReachedBy(ir,{surfacesOf,onDependency,onSurface,onUnreadable,libraries})){
      if(direct){if(!miscased(where(imp)))visit(target,[where(imp)]);}
      // A Surface file a module names only by paths in another case, or
      // that failed, has been reported where it is named.
      else if(named.has(sourceKey(target)))visit(target,named.get(sourceKey(target)));
    }
  }
  visit(entry);
  for(const file of additionalEntries)visit(file);
  return {entry,graph,sources,diagnostics};
}
