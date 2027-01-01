// Pins the CDN modules that Surface entries import in the project's
// elnor.lock.json. This is the only Elnor command that uses the network.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {lockProject} from '../src/lock-project.mjs';

const usage='Usage: npm run lock:project -- <entry.eln> [more entries] [--update <url>]... [--prune]';
export async function main(args=process.argv.slice(2)){
  const entries=[],update=[];let prune=false;
  for(let index=0;index<args.length;index++){
    const arg=args[index];
    if(arg==='--prune')prune=true;
    else if(arg==='--update'&&args[index+1]!==undefined)update.push(args[++index]);
    else if(arg.endsWith('.eln'))entries.push(path.resolve(arg));
    else throw Error(usage);
  }
  if(!entries.length)throw Error(usage);
  const result=await lockProject(entries,{update,prune});
  for(const warning of result.warnings)console.warn(`${warning.code} ${warning.file}:${warning.line} ${warning.message}`);
  if(result.errors.length){
    for(const error of result.errors)console.error(`${error.code} ${error.file}:${error.line} ${error.message}`);
    console.error(`${path.basename(result.file)} was not changed.`);process.exitCode=1;return;
  }
  console.log(`${result.file}: ${result.added.length} added, ${result.verified.length} verified, ${result.removed.length} removed.`);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
