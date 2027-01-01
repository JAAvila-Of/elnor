// File system helpers the tests share: how a fixture's link is removed, a
// temporary directory that does not outlive its test file, and whether the
// file system the fixtures are made on heeds case.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Removes a link, never what it leads to: unlink removes a symbolic link, and
// a junction on Windows, where rmdir fails on a symbolic link elsewhere. A
// link already gone is no error; any other failure is.
export function removeLink(link){
  try{fs.unlinkSync(link);}catch(error){if(error.code!=='ENOENT')throw error;}
}

// Removes a directory a test made, with what it holds: every link in it
// first, as a link (removeLink), so that nothing a link leads to is ever
// deleted through it, then the directory. One already gone is no error.
export function removeTree(directory){
  // Given a link, it removes the link, and reads nothing through it.
  if(fs.lstatSync(directory,{throwIfNoEntry:false})?.isSymbolicLink())return removeLink(directory);
  const unlink=at=>{
    let entries;
    try{entries=fs.readdirSync(at,{withFileTypes:true});}catch{return;}
    for(const entry of entries){
      const file=path.join(at,entry.name);
      if(entry.isSymbolicLink())removeLink(file);
      else if(entry.isDirectory())unlink(file);
    }
  };
  unlink(directory);
  fs.rmSync(directory,{recursive:true,force:true});
}
// A temporary directory, as fs.mkdtempSync makes it from a path prefix,
// that does not outlive the tests that made it, whether they passed,
// failed or threw: a test that removes it sooner (t.after, a finally)
// still may. A test file removes those made so far when its tests end
// (after(removeTemporaryDirectories)): a runner that runs every file in
// one process (bun test) would otherwise keep them all until its end. What
// is still there when the process ends is removed then. Nothing a test
// wrote is left in the machine's temporary directory.
const temporary=[];
let watched=false;
export function temporaryDirectory(prefix){
  if(!watched){watched=true;process.on('exit',removeTemporaryDirectories);}
  const directory=fs.mkdtempSync(prefix);
  temporary.push(directory);
  return directory;
}
export function removeTemporaryDirectories(){
  for(const directory of temporary.splice(0).reverse()){try{removeTree(directory);}catch{/* A file still held, or denied: left for the system to clear. */}}
}

// Whether the file system of the temporary directory, where the tests make
// their projects, heeds case: a file made there, looked for by its name in
// another case. Asked of the disk, not of the platform: macOS ignores case by
// default, and Linux can mount a volume that does too. Where it heeds case, a
// path in another case names another file, which is missing.
let answer;
export function heedsCase(){
  if(answer===undefined){
    const directory=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-case-'));
    try{fs.writeFileSync(path.join(directory,'probe'),'');answer=!fs.existsSync(path.join(directory,'PROBE'));}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
  return answer;
}
