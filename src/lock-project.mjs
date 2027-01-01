import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {getTs} from './typescript.mjs';
import {projectRootWarning,readProjectFile} from './project-file.mjs';
import {readSurfaceGraph} from './project-check.mjs';
import {graphRemoteImports} from './compiler.mjs';
import {dynamicImport} from './module-plan.mjs';
import {readCdnLock,originAllowed,remoteUrl} from './cdn-lock.mjs';

const ts=getTs();
// The JavaScript MIME types of the WHATWG MIME Sniffing standard, the types
// HTML accepts for a module script.
const scriptTypes=new Set(['application/ecmascript','application/javascript','application/x-ecmascript','application/x-javascript',
  'text/ecmascript','text/javascript','text/javascript1.0','text/javascript1.1','text/javascript1.2','text/javascript1.3',
  'text/javascript1.4','text/javascript1.5','text/jscript','text/livescript','text/x-ecmascript','text/x-javascript']);
const mediaType=value=>value.split(';')[0].trim().toLowerCase();

// The imports of a fetched module: static, and dynamic (import() or
// import.defer(), which loads its module the same way) with a literal
// specifier. A dynamic import of a computed value cannot be pinned.
function moduleImports(source){
  const sf=ts.createSourceFile('module.js',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),found=[];let computed=false;
  const visit=node=>{
    if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier))found.push(node.moduleSpecifier.text);
    else if(dynamicImport(node)){
      const [argument]=node.arguments;
      if(argument&&ts.isStringLiteralLike(argument))found.push(argument.text);else computed=true;
    }
    ts.forEachChild(node,visit);
  };
  visit(sf);return {specifiers:found,computed};
}

// Pins the CDN modules that one or more entries of a project import, and the
// modules those import, in elnor.lock.json. Existing entries are verified and
// kept; a changed file is refused unless its URL is in update. Nothing is
// written when anything fails.
export async function lockProject(entries,{update=[],prune=false,fetch=globalThis.fetch,timeout=30_000}={}){
  const errors=[],warnings=[],roots=new Set(),remotes=[];let origins={};
  // One library cache for the run (component-library.mjs).
  const libraries=new Map();
  for(const entry of entries){
    const project=readProjectFile(entry);errors.push(...project.diagnostics);
    const warning = projectRootWarning(entry, project.root);
    if (warning && !warnings.some(item => item.file === warning.file)) warnings.push(warning);
    roots.add(project.root);origins=project.origins;
    const graph=readSurfaceGraph(entry,{libraries});errors.push(...graph.diagnostics);
    if(!graph.diagnostics.length)remotes.push(...graphRemoteImports(graph.graph,{libraries}));
  }
  if(roots.size>1)errors.push({code:'ELN-CDN-LOCK',file:entries[0],line:1,message:'The entries belong to different projects; lock each project separately'});
  const root=[...roots][0]??path.dirname(path.resolve(entries[0]));
  const lock=readCdnLock(root);errors.push(...lock.diagnostics);
  const result=extra=>({file:lock.file,added:[],verified:[],removed:[],warnings,errors,...extra});
  if(errors.length)return result();

  // Every URL the project or a fetched module names, locked or not: one that
  // failed has its own error, and --update may name it. scripts: the script
  // modules among them, whose imports are known once they are read.
  const reached=new Map(),queue=[],named=new Set(),scripts=new Set();
  for(const remote of remotes){
    named.add(remote.url);if(remote.type==='script')scripts.add(remote.url);
    if(!originAllowed(remote.url,origins[remote.type])){
      errors.push({code:'ELN-CDN-ORIGIN',file:remote.importer,line:remote.line,message:`The origin of ${remote.url} is not declared; add ${new URL(remote.url).origin} to origins.${remote.type} in elnor.json`});continue;
    }
    queue.push({url:remote.url,type:remote.type,from:remote});
  }
  const fail=(item,code,message)=>errors.push({code,file:item.from.importer??lock.file,line:item.from.line??1,message});
  // A request or a body read that failed; the timeout covers both.
  const unfetched=(item,error,signal)=>fail(item,'ELN-CDN-FETCH',error?.name==='TimeoutError'||signal.aborted?
    `Cannot fetch ${item.url}: the request timed out after ${timeout} ms`:`Cannot fetch ${item.url}: ${error.message}`);
  while(queue.length){
    const item=queue.shift();
    if(reached.has(item.url))continue;
    let response;
    const signal=AbortSignal.timeout(timeout);
    try{response=await fetch(item.url,{redirect:'manual',signal});}
    catch(error){unfetched(item,error,signal);continue;}
    if(response.status>=300&&response.status<400){fail(item,'ELN-CDN-FETCH',`${item.url} redirects${response.headers.get('location')?' to '+response.headers.get('location'):''}; import the final URL, which must not change`);continue;}
    if(!response.ok){fail(item,'ELN-CDN-FETCH',`${item.url} answered ${response.status}`);continue;}
    const type=response.headers.get('content-type')??'';
    const media=mediaType(type);
    if(!(item.type==='style'?media==='text/css':scriptTypes.has(media))){fail(item,'ELN-CDN-FETCH',`${item.url} is served as ${type||'no content type'}, not as a ${item.type==='style'?'stylesheet (text/css)':'JavaScript module'}`);continue;}
    let bytes;
    try{bytes=Buffer.from(await response.arrayBuffer());}
    catch(error){unfetched(item,error,signal);continue;}
    const entry={type:item.type,integrity:'sha384-'+createHash('sha384').update(bytes).digest('base64'),imports:[]};
    reached.set(item.url,entry);
    if(item.type!=='script')continue;
    const {specifiers,computed}=moduleImports(bytes.toString('utf8'));
    if(computed)warnings.push({code:'ELN-CDN-DYNAMIC',file:lock.file,line:1,message:`${item.url} imports a computed specifier with import() or import.defer(); that module cannot be pinned and loads without integrity`});
    for(const specifier of specifiers){
      const next={from:{importer:lock.file,line:1}};
      if(/^\.{0,2}\//.test(specifier))next.url=new URL(specifier,item.url).href;
      else if(remoteUrl(specifier))next.url=specifier;
      else {fail(next,'ELN-CDN-FETCH',`${item.url} imports the bare specifier '${specifier}', which a browser cannot load without an import map`);continue;}
      named.add(next.url);scripts.add(next.url);
      if(!originAllowed(next.url,origins.script)){fail(next,'ELN-CDN-ORIGIN',`${item.url} imports ${next.url}; add ${new URL(next.url).origin} to origins.script in elnor.json`);continue;}
      if(!entry.imports.includes(next.url))entry.imports.push(next.url);
      queue.push({...next,type:'script'});
    }
  }
  // A URL no module names is one the project does not import only if every
  // script module it names was read: one that failed to load, or whose
  // origin is not declared, may import it, and what it imports is unknown.
  const unread=[...scripts].filter(url=>!reached.has(url));
  for(const url of update)if(!named.has(url))errors.push({code:'ELN-CDN-LOCK',file:lock.file,line:1,message:unread.length?
    `--update ${url}: whether the project imports it cannot be checked, because ${unread.join(', ')} ${unread.length>1?'were':'was'} not loaded and may import it; fix ${unread.length>1?'those':'that'} first`
    :`--update ${url}: the project does not import it; remove it or lock the entry that imports it`});
  const added=[],verified=[];
  for(const [url,entry] of reached){
    const known=lock.modules.get(url);
    if(!known)added.push(url);
    else if(known.integrity===entry.integrity)verified.push(url);
    else if(!update.includes(url))errors.push({code:'ELN-CDN-CHANGED',file:lock.file,line:1,message:`${url} changed since it was pinned (${known.integrity}, now ${entry.integrity}); review it and run lock:project with --update ${url}`});
  }
  if(errors.length)return result({added,verified});
  const modules=new Map(prune?[]:lock.modules);
  for(const [url,entry] of reached)modules.set(url,entry);
  const removed=[...lock.modules.keys()].filter(url=>!modules.has(url));
  const sorted=Object.fromEntries([...modules].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([url,{type,integrity,imports}])=>
    [url,{type,integrity,...(imports.length?{imports:[...imports].sort()}:{})}]));
  fs.writeFileSync(lock.file,JSON.stringify({version:1,modules:sorted},null,2)+'\n');
  return result({added,verified,removed});
}
