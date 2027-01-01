import fs from 'node:fs';
import path from 'node:path';

// elnor.lock.json pins every CDN module an application loads: its type, the
// SHA-384 the browser verifies, and the CDN modules it imports. lock:project
// writes it from the network; check and the build only read it.
export const LOCK_FILE='elnor.lock.json';
const integrity=/^sha384-[A-Za-z0-9+/]{64}$/;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const lockError=(file,message)=>({code:'ELN-CDN-LOCK',file,line:1,message:file+': '+message});

// An https:// URL, or http:// on loopback, as origins are accepted in elnor.json.
export function remoteUrl(value){
  if(typeof value!=='string')return undefined;
  let url;try{url=new URL(value);}catch{return undefined;}
  if(url.protocol==='https:'&&!url.username&&!url.password)return url;
  if(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&!url.username&&!url.password)return url;
}

// Whether a URL's origin is in a normalized origin list, exactly or through a
// *. wildcard, which covers subdomains and not the domain itself, as in CSP.
export function originAllowed(value,list=[]){
  const url=remoteUrl(value);if(!url)return false;
  const scheme=url.protocol.slice(0,-1),port=url.port?':'+url.port:'';
  return list.some(origin=>{
    if(origin===url.origin)return true;
    const wildcard=/^([a-z]+):\/\/\*\.([^:]+)(:\d+)?$/.exec(origin);
    return Boolean(wildcard)&&wildcard[1]===scheme&&(wildcard[3]??'')===port&&url.hostname.endsWith('.'+wildcard[2]);
  });
}

export function readCdnLock(root){
  const file=path.join(root,LOCK_FILE),modules=new Map();
  let text;
  try{text=fs.readFileSync(file,'utf8');}
  catch(error){if(error.code==='ENOENT'||error.code==='ENOTDIR')return {file,modules,diagnostics:[]};return {file,modules,diagnostics:[lockError(file,'cannot read: '+error.message)]};}
  let value;
  try{value=JSON.parse(text.replace(/^﻿/,''));}catch(error){return {file,modules,diagnostics:[lockError(file,'invalid JSON: '+error.message)]};}
  const fail=message=>({file,modules:new Map(),diagnostics:[lockError(file,message+'; run npm run lock:project to write it again')]});
  if(!isObject(value)||value.version!==1||!isObject(value.modules)||Object.keys(value).some(key=>!['version','modules'].includes(key)))
    return fail('expected {"version": 1, "modules": {...}}');
  for(const [url,entry] of Object.entries(value.modules)){
    if(!remoteUrl(url))return fail('invalid module URL '+JSON.stringify(url));
    if(!isObject(entry)||!['script','style'].includes(entry.type)||!integrity.test(entry.integrity??'')
      ||(entry.imports!==undefined&&(!Array.isArray(entry.imports)||!entry.imports.every(item=>remoteUrl(item))))
      ||Object.keys(entry).some(key=>!['type','integrity','imports'].includes(key)))
      return fail('invalid entry for '+url);
    modules.set(url,{type:entry.type,integrity:entry.integrity,imports:entry.imports??[]});
  }
  return {file,modules,diagnostics:[]};
}

// The locked modules an application's URL imports reach, imports included,
// sorted by URL. URLs the lock does not have are left to validateRemoteImports.
export function lockedModules(remotes,lock){
  const reached=new Map(),pending=remotes.map(remote=>remote.url);
  while(pending.length){
    const url=pending.pop();
    if(reached.has(url)||!lock.modules.has(url))continue;
    const entry=lock.modules.get(url);reached.set(url,entry);pending.push(...entry.imports);
  }
  return [...reached].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([url,{type,integrity}])=>({url,type,integrity}));
}

// Offline checks of URL imports: the origin is declared for its kind and the
// lock pins the URL and everything it imports.
export function validateRemoteImports(remotes,{origins={},lock}){
  const diagnostics=[];
  const at=(remote,code,message)=>({code,file:remote.importer,line:remote.line,start:remote.start,length:remote.length,message});
  for(const remote of remotes){
    if(!originAllowed(remote.url,origins[remote.type]))
      diagnostics.push(at(remote,'ELN-CDN-ORIGIN',`The origin of ${remote.url} is not declared; add ${new URL(remote.url).origin} to origins.${remote.type} in elnor.json`));
    else if(!lock.modules.has(remote.url))
      diagnostics.push(at(remote,'ELN-CDN-LOCK',`${remote.url} is not pinned in ${LOCK_FILE}; run npm run lock:project -- <entry> to pin it`));
    else if(lock.modules.get(remote.url).type!==remote.type)
      diagnostics.push(at(remote,'ELN-CDN-LOCK',`${remote.url} is imported as a ${remote.type==='style'?'stylesheet':'module'} but pinned as a ${lock.modules.get(remote.url).type}; run npm run lock:project -- <entry> again`));
  }
  // Every module a pinned module imports must be pinned too, or the browser
  // would load it without integrity.
  const seen=new Set(),pending=remotes.filter(remote=>lock.modules.has(remote.url)).map(remote=>remote.url);
  while(pending.length){
    const url=pending.pop();if(seen.has(url))continue;seen.add(url);
    for(const next of lock.modules.get(url).imports){
      if(lock.modules.has(next)){pending.push(next);continue;}
      diagnostics.push({code:'ELN-CDN-LOCK',file:lock.file,line:1,message:`${lock.file}: ${url} imports ${next}, which is not pinned; run npm run lock:project -- <entry> again`});
    }
  }
  for(const module of lockedModules(remotes,lock)){
    if(!originAllowed(module.url,origins[module.type]))
      diagnostics.push({code:'ELN-CDN-ORIGIN',file:lock.file,line:1,message:`${lock.file}: ${module.url} is loaded by the application, but ${new URL(module.url).origin} is not in origins.${module.type}`});
  }
  return diagnostics;
}
