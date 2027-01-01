// Imports generated code from a temporary file. A data: URL would also work in
// Node, but Bun does not load the file: imports a data: module contains.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const directory=fs.mkdtempSync(path.join(os.tmpdir(),'elnor-generated-'));
process.once('exit',()=>fs.rmSync(directory,{recursive:true,force:true}));
let next=0;

export function importGenerated(code){
  const file=path.join(directory,'module-'+(next++)+'.mjs');
  fs.writeFileSync(file,code);
  return import(pathToFileURL(file).href);
}
