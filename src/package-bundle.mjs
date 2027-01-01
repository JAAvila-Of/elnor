import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const worker=fileURLToPath(new URL('./package-bundle-worker.mjs',import.meta.url));
const modes=new Set(['development','production']);

// An import's identity survives edits to its source and even a move to
// another file in the same directory. Resolve its span on every build.
export function packageWarnings(records, imports) {
  if (!records.length) return [];
  const byId = new Map(imports.map(record => [record.id, record]));
  return records.map(({importId, code, message}) => {
    const {importer, line, start, length} = byId.get(importId);
    return {code, message, file: importer, line, start, length};
  });
}

// esbuild resolves each import from its importer only through plugins, which
// need its asynchronous API. A child process keeps this step synchronous for
// the build and never evaluates package code: the worker only runs esbuild.
// order: package imports ({id}) and remote stylesheets ({url}) in evaluation
// order; the result's stylesheets keep it, each run of local stylesheets
// bundled as one {file}. origins: the
// project's declared origins, which decide whether data: URLs are allowed.
// root: the project root; esbuild names inputs relative to it, and the worker
// renames those outside it, so no bundle names the building machine.
// libraries: the libraries the run's library imports reached
// ({packageDir, packageName, version}: librariesOf in component-library.mjs),
// whose files (stylesheets, assets) the bundle names by package, as the rest
// of the build does.
export function bundlePackages(imports,{outdir,mode='production',order=[],origins={},root,libraries=[],timeoutMs=120_000}={}){
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('Expected a positive package worker timeout in milliseconds');
  if(!modes.has(mode))throw Error('Expected development or production mode');
  if(typeof outdir!=='string'||!outdir)throw Error('An explicit output directory is required');
  if(!imports.length)return {entries:new Map(),files:[],inputs:[],warnings:[],errors:[],stylesheets:order.filter(item=>item.url!==undefined)};
  const run=spawnSync(process.execPath,[worker],{input:JSON.stringify({imports,outdir:path.resolve(outdir),mode,order,origins,root:root&&path.resolve(root),libraries}),
    encoding:'utf8',maxBuffer:256*1024*1024,windowsHide:true,timeout:timeoutMs,killSignal:'SIGKILL'});
  let value;
  try{value=JSON.parse(run.stdout);}catch{}
  if(run.error||run.status!==0||!value){
    const [first] = imports;
    const reason = run.error?.code === 'ETIMEDOUT'
      ? `worker timed out after ${timeoutMs} ms`
      : (run.error?.message || run.stderr || 'no result').trim().split('\n')[0];
    return {entries:new Map(),files:[],inputs:[],warnings:[],errors:[{code:'ELN-PACKAGE-BUNDLE',
      message:'Package bundling failed: '+reason,file:first.importer,line:first.line,start:first.start,length:first.length}]};
  }
  return {...value, entries: new Map(value.entries), warningRecords: value.warnings,
    warnings: packageWarnings(value.warnings, imports)};
}
