import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ORIGIN_KINDS} from './content-security-policy.mjs';
import {fsErrorMessage} from './fs-errors.mjs';
import {refusedLink} from './link-policy.mjs';
import {getTs} from './typescript.mjs';
import {createTypeScriptOptions} from './typescript-configuration.mjs';
import {originAllowed,remoteUrl} from './cdn-lock.mjs';

// A project is the nearest directory above the entry with a package.json. Its
// elnor.json declares the external origins the project trusts, per kind.
const code='ELN-PROJECT-CONFIG';
const loopback=new Set(['localhost','127.0.0.1','[::1]']);
const defaultPorts={https:'443',wss:'443',http:'80',ws:'80'};
const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const shape=/^(https|wss|http|ws):\/\/(\*\.)?(\[::1\]|[^/:?#@\s[\]]+)(?::(\d{1,5}))?$/;
const typesPackage=/^@types\/[a-z0-9-~][a-z0-9-._~]*$/;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const diagnostic=(file,message)=>({code,file,line:1,message:file+': '+message});

function parseOrigin(kind,raw){
  if(typeof raw!=='string')return {reason:'expected a string'};
  // Case folding would turn the Kelvin sign into an ASCII k.
  if(/[^\x00-\x7f]/.test(raw))return {reason:'origins must use ASCII characters'};
  let value=raw.toLowerCase();
  if(value==='data:')return kind==='image'||kind==='font'?{value}:{reason:'data: is only accepted for image and font'};
  if(value.endsWith('/')&&!value.endsWith('://'))value=value.slice(0,-1);
  const match=shape.exec(value);
  if(!match)return {reason:'expected scheme://host[:port] with https, wss, or http/ws on loopback, and no path, query, fragment or credentials'};
  const [,scheme,wildcard,host,port]=match;
  if(host!=='[::1]'&&!host.split('.').every(part=>label.test(part)))return {reason:'invalid host'};
  if(wildcard&&(loopback.has(host)||host.split('.').length<2))return {reason:'a wildcard needs at least two labels after *. and no loopback host'};
  if(port!==undefined&&!(Number(port)>=1&&Number(port)<=65535))return {reason:'the port must be between 1 and 65535'};
  if((scheme==='wss'||scheme==='ws')&&kind!=='connect')return {reason:scheme+':// is only accepted for connect'};
  if((scheme==='http'||scheme==='ws')&&!loopback.has(host))return {reason:scheme+':// is only accepted for localhost, 127.0.0.1 and [::1]'};
  // Compare the numeric port, so that 0443 and 443 normalize alike.
  const kept=port===undefined||String(Number(port))===defaultPorts[scheme]?'':':'+Number(port);
  return {value:scheme+'://'+(wildcard??'')+host+kept};
}

export function normalizeOrigins(value,file){
  const diagnostics=[],origins={};
  if(!isObject(value))return {origins,diagnostics:[diagnostic(file,'origins must be an object of origin lists')]};
  for(const kind of Object.keys(value)){
    if(!ORIGIN_KINDS.includes(kind)){diagnostics.push(diagnostic(file,'unknown origin kind origins.'+kind+'; expected one of '+ORIGIN_KINDS.join(', ')));continue;}
    if(!Array.isArray(value[kind])){diagnostics.push(diagnostic(file,'origins.'+kind+' must be an array of origins'));continue;}
  }
  for(const kind of ORIGIN_KINDS){
    if(!Array.isArray(value[kind]))continue;
    const accepted=new Set();
    value[kind].forEach((raw,index)=>{
      const parsed=parseOrigin(kind,raw);
      if(parsed.reason)diagnostics.push(diagnostic(file,'origins.'+kind+'['+index+'] '+JSON.stringify(raw)+' is not an accepted origin: '+parsed.reason));
      else accepted.add(parsed.value);
    });
    if(accepted.size)origins[kind]=[...accepted].sort();
  }
  return {origins:diagnostics.length?{}:origins,diagnostics};
}

// Declaration files the project adds to type checking: an @types package
// resolved from the project root, or a .d.ts file inside the root.
function readTypes(value,root,file,onDependency){
  if(value===undefined)return {types:[],diagnostics:[]};
  if(!Array.isArray(value))return {types:[],diagnostics:[diagnostic(file,'types must be an array of @types packages or ./ paths to .d.ts files')]};
  const ts=getTs(),types=[],diagnostics=[];
  value.forEach((entry,index)=>{
    const refuse=reason=>diagnostics.push(diagnostic(file,'types['+index+'] '+JSON.stringify(entry)+' '+reason));
    if(typeof entry==='string'&&typesPackage.test(entry)){
      if (entry === '@types/node') return refuse('declares Node globals unavailable in the browser');
      const lookup = ts.resolveTypeReferenceDirective(entry.slice('@types/'.length), file, createTypeScriptOptions(), ts.sys);
      // A manifest can redirect the declaration, and a nearer installation
      // can supersede the current package without changing its files.
      if (onDependency) {
        for (const candidate of [...(lookup.affectingLocations ?? []), ...(lookup.failedLookupLocations ?? [])]) {
          onDependency({file: path.resolve(candidate), kind: 'file'});
        }
      }
      const resolved = lookup.resolvedTypeReferenceDirective;
      if(!resolved?.resolvedFileName)return refuse('is not installed under node_modules/@types');
      types.push(path.resolve(resolved.resolvedFileName));onDependency?.({file:path.resolve(resolved.resolvedFileName),kind:'file'});return;
    }
    if(typeof entry!=='string'||!entry.startsWith('./')||!entry.endsWith('.d.ts'))
      return refuse('must be an @types/... package or a ./ path to a .d.ts file');
    const target=path.resolve(root,entry),relative=path.relative(root,target);
    if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return refuse('must stay inside the project root');
    onDependency?.({file:target,kind:'file'});
    let stat;
    try {
      // The workspace itself may be opened through a link. Only the path
      // declared inside it must be free of links, including junctions.
      const first = path.join(root, relative.split(path.sep)[0]);
      if (refusedLink(target, {root: first})) return refuse('must not traverse a link or junction');
      stat = fs.lstatSync(target, {throwIfNoEntry: false});
    } catch (error) {
      return refuse('cannot be inspected: ' + fsErrorMessage(error));
    }
    if(!stat||stat.isSymbolicLink()||!stat.isFile())return refuse('must be an existing regular file');
    types.push(target);
  });
  return {types:diagnostics.length?[]:types,diagnostics};
}

function readJSON(file){
  let text;
  try {
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return {absent: true};
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {diagnostics: [diagnostic(file, 'elnor.json must be a regular file, not a link or a directory')]};
    }
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return {diagnostics: [diagnostic(file, 'cannot read elnor.json: ' + fsErrorMessage(error))]};
  }
  // Windows editors and PowerShell 5.1 may write a byte order mark; JSON.parse does not accept one.
  try{return {value:JSON.parse(text.replace(/^\uFEFF/,''))};}
  catch(error){return {diagnostics:[diagnostic(file,'invalid JSON: '+error.message)]};}
}

// The project an entry belongs to: the nearest directory above it that holds
// a package.json, or null. The Surface language service names a document's
// library files from it, as check:project does.
export function projectRoot(entry,{onDependency}={}){
  for(let current=path.dirname(path.resolve(entry));;current=path.dirname(current)){
    const manifest=path.join(current,'package.json');
    onDependency?.({file:manifest,kind:'file'});
    if(fs.existsSync(manifest))return current;
    if(path.dirname(current)===current)return null;
  }
}
// Local advice only. The same project may be checked out under a different
// home directory on another machine, so keep this out of published files.
export function projectRootWarning(entry, root, home = os.homedir()) {
  if (!root) return;
  const relative = path.relative(path.dirname(path.resolve(entry)), root);
  if (!relative) return;
  const levels = relative.split(path.sep).length;
  if (levels < 4 && path.dirname(root) !== root && path.relative(home, root)) return;
  const manifest = '../'.repeat(levels) + 'package.json';
  return {
    code: 'ELN-PROJECT-ROOT', file: path.join(root, 'package.json'), line: 1,
    message: `Using ${manifest} relative to the entry for the project root. This determines elnor.json, elnor.lock.json and published source paths. Add a closer package.json if unintended.`
  };
}

export function readProjectFile(entry,{onDependency}={}){
  const root=projectRoot(entry,{onDependency});
  const none={root,file:null,origins:{},types:[],unpinned:[],diagnostics:[]};
  if(!root)return none;
  const file=path.join(root,'elnor.json');
  onDependency?.({file,kind:'file'});
  const read=readJSON(file);
  if(read.absent)return none;
  if(read.diagnostics)return {...none,file,diagnostics:read.diagnostics};
  const value=read.value,diagnostics=[];
  if(!isObject(value))return {...none,file,diagnostics:[diagnostic(file,'the root must be a JSON object')]};
  for(const key of Object.keys(value))
    if(!['$schema','version','origins','types','unpinned'].includes(key))diagnostics.push(diagnostic(file,'unknown key '+JSON.stringify(key)+'; expected $schema, version, origins, types or unpinned'));
  if(value.version!==1)diagnostics.push(diagnostic(file,'"version" must be 1'));
  let origins={};
  if(value.origins!==undefined){
    const normalized=normalizeOrigins(value.origins,file);
    diagnostics.push(...normalized.diagnostics);origins=normalized.origins;
  }
  const declared=readTypes(value.types,root,file,onDependency);diagnostics.push(...declared.diagnostics);
  const unpinned=readUnpinned(value.unpinned,origins,file);diagnostics.push(...unpinned.diagnostics);
  return {root,file,origins:diagnostics.length?{}:origins,types:diagnostics.length?[]:declared.types,unpinned:diagnostics.length?[]:unpinned.entries,diagnostics};
}

// Vendor scripts and stylesheets that cannot be pinned (no versioned files, or
// content that varies by browser): loaded without integrity, by name, with a
// reason that every check and build repeats.
function readUnpinned(value,origins,file){
  if(value===undefined)return {entries:[],diagnostics:[]};
  if(!Array.isArray(value))return {entries:[],diagnostics:[diagnostic(file,'unpinned must be an array of {url, type, reason}')]};
  const entries=[],diagnostics=[];
  value.forEach((entry,index)=>{
    const refuse=reason=>diagnostics.push(diagnostic(file,'unpinned['+index+'] '+reason));
    if(!isObject(entry)||Object.keys(entry).some(key=>!['url','type','reason'].includes(key)))return refuse('must be an object with only url, type and reason');
    if(!['script','style'].includes(entry.type))return refuse('type must be "script" or "style"');
    // https://, or http:// on loopback for local test hosts, as for origins.
    const url=remoteUrl(entry.url);
    if(!url)return refuse(JSON.stringify(entry.url)+' must be an https:// URL (http:// only on localhost, 127.0.0.1 and [::1])');
    if(typeof entry.reason!=='string'||!entry.reason.trim())return refuse('needs a reason: say why this file cannot be pinned');
    if(!originAllowed(entry.url,origins[entry.type]))return refuse(entry.url+': add '+url.origin+' to origins.'+entry.type);
    entries.push({url:entry.url,type:entry.type,reason:entry.reason});
  });
  return {entries,diagnostics};
}

// Resolve the declarations of one project without requiring an entry on disk.
// An invalid project file contributes no declarations.
export function workspaceTypes(root, options){
  return readProjectFile(path.join(path.resolve(root),'.elnor-workspace.eln'), options).types;
}
