// Verifies Elnor on the Bun version pinned in scripts/bun: the build and
// the unit suite run with `bun test`, then the browser matrix is served by Bun.
// It never uses a globally installed Bun, and fails if either half fails.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {checkBunSkips} from './bun-skips.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
// The npm package names its binary bun.exe on every platform. ELNOR_BUN
// replaces it only to test this script.
const setup=path.join(root,'scripts','bun');
const version=JSON.parse(fs.readFileSync(path.join(setup,'package.json'),'utf8')).devDependencies.bun;
const bun=process.env.ELNOR_BUN??path.join(setup,'node_modules','bun','bin','bun.exe');
if(!fs.existsSync(bun)){console.error('The pinned Bun is missing. Run npm run setup:bun.');process.exit(1);}
// With install scripts disabled (npm ci --ignore-scripts), the package keeps a
// placeholder instead of the binary; its own install script replaces it.
const probe=spawnSync(bun,['--version'],{encoding:'utf8'});
if(probe.status!==0||probe.stdout.trim()!==version){
  console.error(`The pinned Bun does not run or differs from ${version}. Run npm run setup:bun.`);
  process.exit(1);
}
const run=(args,env=process.env)=>spawnSync(bun,args,{cwd:root,stdio:'inherit',env}).status;

function units(){
  const base=path.join(root,'.elnor','bun');
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'run-'));
  const report=path.join(dir,'tests.xml'),log=path.join(dir,'environment.jsonl');
  fs.writeFileSync(log,'');
  console.log('Bun results: '+dir);
  const status=run(['test','--timeout','120000','--reporter=junit','--reporter-outfile='+report,'tests/'],
    {...process.env,ELNOR_BUN_SKIP_LOG:log});
  if(status!==0)return status;
  try{
    checkBunSkips(fs.readFileSync(report,'utf8'),fs.readFileSync(log,'utf8'));
    return 0;
  }catch(error){
    console.error(error.message);
    return 1;
  }
}

console.log('Bun '+probe.stdout.trim());
const build=run(['src/cli.mjs','build']);
const unit=build===0?units():1;
const browser=run(['scripts/browser-matrix.mjs']);
console.log(`Bun build and unit suite: ${unit===0?'PASS':'FAIL'}. Browser matrix: ${browser===0?'PASS':'FAIL'}.`);
process.exitCode=unit===0&&browser===0?0:1;
