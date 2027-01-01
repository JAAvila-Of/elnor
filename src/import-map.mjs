import {createHash} from 'node:crypto';
import {localModuleDirectory,packageDirectory,assetDirectory,sharedModuleUrl} from './module-revision.mjs';

// One import map per page declares the integrity of every module the page
// loads when it opens. Its text is inline, so its hash goes in script-src.
// imports: URL remappings, such as a host page's stable entry to the build's.
export function createImportMap(modules,{imports={}}={}){
  const integrity=Object.fromEntries([...new Map(modules)].sort(([a],[b])=>a<b?-1:a>b?1:0));
  // No "<" can close the inline script early; the hash covers this exact text.
  const remapped=Object.fromEntries(Object.entries(imports).sort(([a],[b])=>a<b?-1:a>b?1:0));
  const text=JSON.stringify({imports:remapped,integrity}).replace(/</g,'\\u003c');
  return {text,sha256:"'sha256-"+createHash('sha256').update(text).digest('base64')+"'"};
}

// The modules a version 3 manifest declares, at the URLs a page producer
// serves them under (prefix is where the build output root is served), plus
// the pinned CDN modules, whose URLs are absolute. A stylesheet also has an
// integrity, but the page links it with that integrity: it is no module.
export function manifestModules(manifest,{prefix='/'}={}){
  const modules=[],generation='builds/'+manifest.buildId+'/';
  for(const record of manifest.files??[]){
    if(!record.integrity||!record.file.endsWith('.mjs'))continue;
    modules.push([prefix+record.file,record.integrity]);
    // Development builds also serve shared modules at revision URLs.
    const file=record.file.slice(generation.length);
    if(manifest.moduleRevision&&[localModuleDirectory,packageDirectory,assetDirectory].some(directory=>file.startsWith(directory)))
      modules.push([prefix+sharedModuleUrl(manifest.moduleRevision,file).slice(1),record.integrity]);
  }
  for(const module of manifest.cdn??[])if(module.type==='script')modules.push([module.url,module.integrity]);
  return modules;
}
