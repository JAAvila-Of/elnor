import fs from 'node:fs';
import path from 'node:path';

// Which links a path may pass through, for the directories Elnor writes,
// serves or watches (root: the output, the generated check directory, the
// watched directory, or a file's own directory). A link above root is the
// machine's or the user's choice of where root lives (macOS links /var and
// /tmp, so the temporary directory sits below one) and is accepted. Where
// packages are read (packageLinks: the watched directory and observed
// inputs), a link a package manager makes inside a node_modules directory
// (npm link, workspaces, pnpm's store) is accepted too. Any other link at
// root or below it would lead a write, a served file or a watched input
// somewhere root does not hold, and is refused: below a root Elnor writes
// (the output, the generated check directory), every link.
//
// The first such link on file's path, from the top, or undefined. A part of
// the path that does not exist yet is no link.
export function refusedLink(file,{root,packageLinks=false}){
  const base=path.resolve(root),target=path.resolve(file);
  const relative=path.relative(base,target);
  if(relative.startsWith('..'+path.sep)||relative==='..'||path.isAbsolute(relative))return undefined;
  const parts=relative?relative.split(path.sep):[];
  // base, then each directory down to file: chain[i] holds parts[0..i-1].
  for(let i=0;i<=parts.length;i++){
    // Below a node_modules directory of root, every link is a package's.
    if(packageLinks&&parts.slice(0,Math.max(0,i-1)).some(part=>part.toLowerCase()==='node_modules'))return undefined;
    const current=path.join(base,...parts.slice(0,i));
    let stat;
    try{stat=fs.lstatSync(current,{throwIfNoEntry:false});}
    catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))return undefined;throw error;}
    if(!stat)return undefined;
    if(stat.isSymbolicLink())return current;
  }
  return undefined;
}
