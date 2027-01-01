import fs from 'node:fs';
import {pageHost} from './page-project.mjs';
import {checkPageLoaders} from './page-load.mjs';
import path from 'node:path';
import {typecheckGraph} from './checker.mjs';
import {describeTypeScriptConfiguration} from './typescript-configuration.mjs';
import {projectRoot,projectRootWarning,readProjectFile} from './project-file.mjs';
import {graphPackageImports,graphRemoteImports} from './compiler.mjs';
import {readCdnLock,validateRemoteImports,lockedModules} from './cdn-lock.mjs';
import {bundlePackages} from './package-bundle.mjs';
import {withComponentImports} from './component-imports.mjs';
import {readSurfaceGraph} from './surface-graph.mjs';
import {nameLibraryFiles,runProject,sourceKey} from './source-identity.mjs';

// The graph check:project reads before anything is type checked: see
// surface-graph.mjs, which the Surface language service reads it with too.
export {readSurfaceGraph};

// Sources are read only. The caller explicitly owns the generated check directory.
// bundle: also bundle the packages the graph imports, to report failures that
// only bundling finds. The language service never bundles.
// libraries: the run's library cache (component-library.mjs); a build passes
// its own, so that the check and the build classify each library once. What
// the check reports names each library file by its package, as the build
// names it (nameLibraryFiles: my-kit/src/Button.eln), and its source is kept
// under that name too.
export function checkSurfaceProject(entry,{outputDir,onDependency,onProgram,bundle=false,libraries=new Map(),pages,onPageHost}={}){
  if(typeof outputDir!=='string'||!outputDir)throw Error('An explicit generated check directory is required');
  const {root,file,origins,types,unpinned,diagnostics}=readProjectFile(entry,{onDependency});
  // What is a package's file is asked from this project (runProject).
  runProject(libraries,root??path.dirname(path.resolve(entry)));
  let modules;
  if(pages){
    try { modules=pageHost(pages,onDependency); }
    catch(error){
      if(error.code!=='ELN-PAGE')throw error;
      diagnostics.push({code:error.code,file:path.resolve(pages.directory,error.file),
        line:error.line??1,start:error.start??0,length:error.length??1,message:error.message});
    }
    if(modules)onPageHost?.(modules);
  }
  const snapshot = modules?.pageSources;
  const inputs = new Map();
  if (snapshot) {
    for (const [page, text] of snapshot) {
      const owner = projectRoot(page, {onDependency});
      if (!root || !owner || sourceKey(owner) !== sourceKey(root)) {
        diagnostics.push({code:'ELN-PAGE', file:page, line:1, message:'All pages must share the entry package.json'});
      }
      inputs.set(sourceKey(page), text);
    }
    if (!inputs.has(sourceKey(entry))) {
      diagnostics.push({code:'ELN-PAGE', file:entry, line:1, message:'Expected an entry from the pages directory'});
    }
  }
  const result=readSurfaceGraph(entry,{onDependency,libraries,
    additionalEntries:snapshot?.keys(),
    readSurface:snapshot ? file => inputs.get(sourceKey(file)) ?? fs.readFileSync(file,'utf8') : undefined
  });
  result.diagnostics.unshift(...diagnostics);
  // The graph returned carries the component records TypeScript resolved.
  let components;
  // The project root, as the entry was given (a workspace opened through a
  // link keeps its path), names each Surface file's module as the editor
  // names it.
  let client;
  const capture = snapshot ? value => { client = value; onProgram?.(value); } : onProgram;
  if(!result.diagnostics.length)result.diagnostics.push(...typecheckGraph(result.graph,{modules,extraFiles:types,root:root??undefined,onDependency,onProgram:capture,libraries,onComponents:value=>{components=value;}}));
  if(snapshot && !result.diagnostics.length) checkPageLoaders(modules, client, pages.directory, onDependency, result.diagnostics);
  if(components)result.graph=withComponentImports(result.graph,components);
  // Every check names each script or stylesheet that loads without integrity.
  let warnings=unpinned.map(item=>({code:'ELN-UNPINNED',file,line:1,message:`${item.url} loads without integrity (${item.type}): ${item.reason}`})),cdn=[];
  // Every remote the graph imports is pinned, rendered or not. Which remote
  // stylesheets a page links, and where, is the build's evaluation order.
  if(!result.diagnostics.length){
    const remotes=graphRemoteImports(result.graph,{libraries,modules});
    if(remotes.length){
      const lock=readCdnLock(root??path.dirname(path.resolve(entry)));onDependency?.({file:lock.file,kind:'file'});
      result.diagnostics.push(...lock.diagnostics);
      if(!lock.diagnostics.length){result.diagnostics.push(...validateRemoteImports(remotes,{origins,lock}));cdn=lockedModules(remotes,lock);}
    }
  }
  if(bundle&&!result.diagnostics.length){
    const imports=graphPackageImports(result.graph,{libraries,modules});
    if(imports.length){
      fs.mkdirSync(path.resolve(outputDir),{recursive:true});
      const scratch=fs.mkdtempSync(path.join(path.resolve(outputDir),'packages-'));
      // A check links no page, so every import is bundled in graph order.
      try{const bundled=bundlePackages(imports,{outdir:scratch,origins,order:imports.map(record=>({id:record.id}))});result.diagnostics.push(...bundled.errors);warnings=[...warnings,...bundled.warnings];}
      finally{fs.rmSync(scratch,{recursive:true,force:true});}
    }
  }
  // Published names are relative to the project, as the build's are.
  const rootWarning = projectRootWarning(entry, root);
  if (rootWarning) warnings.push(rootWarning);
  const naming={libraries,root:root??path.dirname(path.resolve(entry))};
  if(result.diagnostics.length)Object.assign(result,nameLibraryFiles(result.diagnostics,result.sources,naming));
  warnings=nameLibraryFiles(warnings,undefined,naming).diagnostics;
  return {...result,warnings,cdn,configuration:describeTypeScriptConfiguration(),project:{root,file,origins,types,unpinned}};
}
