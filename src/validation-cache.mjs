import fs from 'node:fs';
import path from 'node:path';

// The fingerprints taken while sameFingerprints runs, by kind and path.
let prints;
// Runs run with each dependency fingerprinted once: a synchronous query sees
// one state of the disk, and many kept results may depend on one directory,
// whose fingerprint lists it. A fingerprint is kept for the query only, never
// across queries. A directory is still compared by its listing, not by its
// modification time, which some file systems keep coarsely.
export function sameFingerprints(run){
  if(prints)return run();
  prints=new Map();
  try{return run();}finally{prints=undefined;}
}
function fingerprint(dependency){
  if(!prints)return currentFingerprint(dependency);
  const id=dependency.kind+'\0'+dependency.file;
  if(!prints.has(id))prints.set(id,currentFingerprint(dependency));
  return prints.get(id);
}
// What a dependency looks like on disk now: a file's size and times, or a
// directory's sorted entry names. The change time also moves when only the
// permissions change, which decide whether a file can be read.
function currentFingerprint({file,kind}){
  try{
    if(kind==='directory')return JSON.stringify(fs.readdirSync(file).sort());
    const stat=fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  }catch(error){return error.code==='ENOENT'?'missing':'error:'+error.code;}
}

// Results kept by key across queries. The key holds every input that comes
// from the editor and that the caller knows before it computes; what a
// computation reads from disk it reports through onDependency. An entry is
// used again only while each of those dependencies looks the same as before
// it was read, with no watcher event needed, and, for an answered entry,
// while each answer it was given is the same. An entry that fails either test
// is computed again in place, under the same key. The least recently used
// entries go past limit, so text that was typed and replaced does not pile up.
export function createFingerprintCache({limit=2048}={}){
  const entries=new Map();
  // The entry under key, if it may be used again (current tells whether its
  // value still holds), as the most recently used.
  function lookup(key,current=()=>true){
    const entry=entries.get(key);
    if(!entry)return undefined;
    entries.delete(key);
    if(!entry.dependencies.every(([dependency,print])=>fingerprint(dependency)===print)||!current(entry))return undefined;
    entries.set(key,entry);
    return entry;
  }
  function store(key,compute,extra){
    // Each dependency is fingerprinted when it is first reported, before it
    // is read, so a change made while the computation runs is a miss later.
    const dependencies=new Map();
    const value=compute(({file,kind})=>{
      const dependency={file:path.resolve(file),kind},id=kind+'\0'+dependency.file;
      if(!dependencies.has(id))dependencies.set(id,[dependency,fingerprint(dependency)]);
    });
    entries.set(key,{value,dependencies:[...dependencies.values()],...extra?.()});
    for(const oldest of entries.keys()){if(entries.size<=limit)break;entries.delete(oldest);}
    return value;
  }
  return {
    // The value of compute(onDependency), kept by key.
    get(key,compute){
      const entry=lookup(key);
      return entry?entry.value:store(key,compute);
    },
    // The value of compute(ask, onDependency), kept by key while each answer
    // it was given is the same. compute asks through ask each question whose
    // answer it uses, and answer(question) gives that answer, now: it says
    // what the key cannot hold, such as what another kept result planned.
    // Answers are compared by their JSON. A kept entry whose answers changed
    // is computed again, once, and its new value is returned: whatever
    // changes while it runs is a miss on the next use, never a loop.
    answered(key,answer,compute){
      const same=({question,answer:given})=>JSON.stringify(answer(question))===JSON.stringify(given);
      const entry=lookup(key,entry=>entry.answers.every(same));
      if(entry)return entry.value;
      const given=new Map();
      const ask=question=>{
        const id=JSON.stringify(question);
        if(!given.has(id))given.set(id,{question,answer:answer(question)});
        return given.get(id).answer;
      };
      return store(key,onDependency=>compute(ask,onDependency),()=>({answers:[...given.values()]}));
    },
    clear(){entries.clear();},
  };
}
