// VS Code's file system watchers, as the extension's test doubles need them:
// each watcher hears only the events of the files its pattern matches, as
// VS Code delivers them. A recursive pattern (one with **) skips what
// files.watcherExclude excludes by default (**/node_modules/*/**), while a
// pattern that names one file of a directory is never excluded.
import fs from 'node:fs';
import path from 'node:path';

const baseOf=base=>typeof base==='string'?base:base?.fsPath??base?.uri?.fsPath;
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function matches(pattern,file){
  const base=baseOf(pattern.base),glob=pattern.pattern;
  const relative=path.relative(base,file);
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative))return false;
  if(!glob.includes('*'))return same(path.join(base,glob),file);
  const parts=relative.split(path.sep);
  // files.watcherExclude: **/node_modules/*/**.
  const modules=parts.findIndex(part=>part.toLowerCase()==='node_modules');
  if(modules!==-1&&parts.length-modules>2)return false;
  // Every path, a folder's included.
  if(glob==='**')return true;
  const name=glob.replace(/^\*\*\//,'');
  const choices=/^\*\.\{(.+)\}$/.exec(name);
  if(choices)return choices[1].split(',').some(extension=>file.endsWith('.'+extension));
  return path.basename(file)===name;
}
export function createWatchers(){
  const watchers=new Set(),patterns=[];
  function createFileSystemWatcher(pattern){
    patterns.push(pattern);
    const listeners={create:[],change:[],delete:[]};
    const listen=kind=>callback=>{listeners[kind].push(callback);return {dispose(){const at=listeners[kind].indexOf(callback);if(at!==-1)listeners[kind].splice(at,1);}};};
    const watcher={pattern,listeners,onDidCreate:listen('create'),onDidChange:listen('change'),onDidDelete:listen('delete'),dispose(){watchers.delete(watcher);}};
    watchers.add(watcher);
    return watcher;
  }
  // The callbacks of every live watcher whose pattern matches the file.
  async function fire(kind,file,uri){
    for(const watcher of [...watchers])if(matches(watcher.pattern,file))for(const callback of [...watcher.listeners[kind]])await callback(uri);
  }
  const live=()=>[...watchers].map(watcher=>watcher.pattern);
  return {createFileSystemWatcher,fire,patterns,live};
}

// VS Code's workspace index, as workspace.findFiles reads it for the
// extension: the files under the workspace folder that the include pattern
// matches (a glob from that folder: "**/*.eln", "apps/site/**/*.eln", or
// one file's path, a special character written in brackets), found without
// following a link to a directory, leaving out the folders the exclude
// pattern names ("**/{a,b}/**") and, since a pattern given as exclude still
// applies them, those the files.exclude setting hides (hidden: folder
// names, wherever they are). The search ignores case, as VS Code's does on
// Windows. links: whether a link to a file is listed.
export function findFiles(root,include,exclude,{hidden=[],links=true}={}){
  const glob=typeof include==='string'?include:include.pattern;
  let source='';
  for(let at=0;at<glob.length;){
    if(glob.startsWith('**/',at)){source+='(?:.*/)?';at+=3;}
    else if(glob[at]==='*'){source+='[^/]*';at++;}
    else if(glob[at]==='['&&glob[at+2]===']'){source+=glob[at+1].replace(/[.*+?^${}()|[\]\\]/g,'\\$&');at+=3;}
    else{source+=glob[at].replace(/[.*+?^${}()|[\]\\]/g,'\\$&');at++;}
  }
  const matching=new RegExp(`^${source}$`,'i');
  const skipped=new Set([...(/^\*\*\/\{(.+)\}\/\*\*$/.exec(exclude??'')?.[1].split(',')??[]),...hidden]);
  const found=[];
  const walk=directory=>{
    let entries;
    try{entries=fs.readdirSync(directory,{withFileTypes:true});}catch{return;}
    for(const entry of entries){
      const file=path.join(directory,entry.name);
      if(entry.isDirectory()){if(!skipped.has(entry.name))walk(file);}
      else if((links||!entry.isSymbolicLink())&&matching.test(path.relative(root,file).split(path.sep).join('/')))found.push(file);
    }
  };
  walk(root);
  return found.sort();
}
