import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from './project-build.mjs';
import {createProjectPreview,createPreviewInputs} from './project-preview.mjs';
import {sourcePath,logicalKey,packageInput,runProject} from './source-identity.mjs';
import {shareSurfaceWalks,surfaceWalksOf,classificationInputs} from './component-library.mjs';
import {projectRoot} from './project-file.mjs';
import {refusedLink} from './link-policy.mjs';

const within=(parent,file)=>{const relative=path.relative(parent,file);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));};
const fail=message=>{throw Error('ELN-PROJECT-DEV: '+message);};
// Besides sources, the project's package and project files change what a build produces.
// Lockfiles describe what is installed, so they decide when packages rebundle.
const projectFiles=new Set(['package.json','elnor.json','elnor.lock.json','package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb']);
// Sources, stylesheets and the assets they reference are watched alike.
const watchedFile=/\.(?:eln|[cm]?ts|[cm]?js|css|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|bmp|cur)$/i;

function renderProofStatus(build){
  const modules=build.renderModuleProofs;
  if(!modules)return '';
  const passed=new Set(),outside=new Set();
  let unsupportedModules=0;
  for(const module of modules){
    if(module.issue)unsupportedModules+=1;
    for(const item of module.functions)(item.readOnly?passed:outside).add(item.name);
  }
  const messages=[];
  if(passed.size)messages.push('Read-only render analysis passed for '+[...passed].join(', ')+' with plain data inputs.');
  if(outside.size)messages.push('Outside the read-only render subset: '+[...outside].join(', ')+'.');
  if(unsupportedModules)messages.push('Modules outside the render analysis subset: '+unsupportedModules+'.');
  return messages.length?' '+messages.join(' '):'';
}

// Poll content rather than platform-specific watcher events, including failed imports.
// previousBuilds sets how many earlier builds the preview keeps (see
// createProjectPreview).
export function createProjectDev({entry,outputDir,checkOutputDir,watchDir,props={},propsFile,cssFile,hot=false,intervalMs=500,onStatus=()=>{},packageCache={runs:0},previousBuilds}={}){
  if(typeof entry!=='string'||!entry.endsWith('.eln')||typeof outputDir!=='string'||!outputDir||typeof checkOutputDir!=='string'||!checkOutputDir)
    fail('Explicit .eln entry, output and generated check directories are required');
  if(!Number.isInteger(intervalMs)||intervalMs<25)fail('Polling interval must be an integer of at least 25 ms');
  entry=sourcePath(entry);outputDir=path.resolve(outputDir);checkOutputDir=path.resolve(checkOutputDir);
  watchDir=path.resolve(watchDir??path.dirname(entry));
  if(!fs.statSync(watchDir).isDirectory())fail('The watch directory must contain the entry');
  // Links above the watch directory are where the project lives (macOS's
  // /var); the directory itself must be no link (refusedLink).
  if(refusedLink(watchDir,{root:watchDir}))fail('Watch directory must not traverse symlinks or junctions');
  const givenWatchDir=watchDir;
  watchDir=sourcePath(watchDir);
  const generatedRoots=[sourcePath(outputDir),sourcePath(checkOutputDir)];
  if(!within(watchDir,entry))fail('The watch directory must contain the entry');
  if(generatedRoots.some(root=>within(root,watchDir)))fail('Generated directories must not contain the watch directory');
  const generatedPaths=[outputDir,checkOutputDir,...generatedRoots];
  const isGenerated=file=>generatedPaths.some(root=>within(root,file));
  let validateProps;
  const previewInputs=createPreviewInputs({props,propsFile,cssFile,validateProps(serialized,file){
    if(!validateProps)throw Error('No checked entry contract in this session. Wait for a successful source build, then reload.');
    return validateProps(serialized,file);
  }});let inputStatusKey;
  const dependencies=new Map();let baseline=new Map();
  // An observed input passes through no link except those above the
  // project (ancestors of the watch directory, such as macOS's /var) and
  // those a package manager makes inside node_modules: refusedLink from the
  // deepest directory the input shares with the watch directory. The watch
  // directory is asked as given and as its real path, so an input named
  // through either is read.
  const shared=(directory,file)=>{let current=directory;while(!within(current,file)&&path.dirname(current)!==current)current=path.dirname(current);return current;};
  function inputLink(file){
    const links=[...new Set([watchDir,givenWatchDir])].map(directory=>refusedLink(file,{root:shared(directory,file),packageLinks:true}));
    return links.every(Boolean)?links[0]:undefined;
  }
  // What the classification of a bare import read or looked for (linked) is
  // read through any link, as the build reads it: TypeScript's candidates
  // reach every node_modules up to the drive's root, and a link among them
  // (a linked node_modules above the project, which it may never use) is no
  // reason to refuse what the build accepts. Such an input is observed
  // through its links, the input itself included.
  function inputState({file,kind,linked}){
    const link=!linked&&inputLink(file);
    if(link)fail('Linked dependency paths are outside the watch contract: '+link);
    let stat;
    try{stat=(linked?fs.statSync:fs.lstatSync)(file,{throwIfNoEntry:false});}catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
    if(!stat)return 'missing';
    if(kind==='directory')return stat.isDirectory()?'directory':'not-directory';
    if(!stat.isFile())return 'not-file';
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  // Extends the baseline at first observation, without swallowing changes to
  // already observed sources made while the synchronous build is running.
  // state: the input's state when the run read it, where known.
  function observe(file,kind,state,linked=false){
    const key=kind+':'+logicalKey(file);
    if(dependencies.has(key))return;
    const record={file,kind,...(linked?{linked}:{})};dependencies.set(key,record);
    baseline.set(key,state??inputState(record));
  }
  const segment=(file,name)=>file.split(path.sep).some(part=>part.toLowerCase()===name);
  // The current run's library cache (component-library.mjs) and the inputs
  // under a node_modules path it reported before they could be claimed.
  let libraries=new Map(),held=[],realDirectories=new Map();
  // An input's path with its directory's real path, each directory resolved
  // once a run: TypeScript reports many files and probes of the same
  // package directories, and a package manager's links are directories.
  const realInput=file=>{
    const directory=path.dirname(file);
    if(!realDirectories.has(directory))realDirectories.set(directory,sourcePath(directory));
    return path.join(realDirectories.get(directory),path.basename(file));
  };
  // The project's own files and a library's, installed or linked, are
  // source: an input under a node_modules path is observed unless it is a
  // package's file, by the one test of every tool (packageInput, by its
  // real path, asked from the run's project: an application kept under
  // some node_modules path is watched as anywhere else), and ignored when
  // it is one that no library import reached. What is read before the
  // run names its project, or before a library's import is classified,
  // waits for the end of the run (claimHeld).
  function onDependency(input){
    const file=path.resolve(input.file),kind=input.kind;
    if(isGenerated(file)||segment(file,'.git'))return;
    if(kind==='file'&&!(watchedFile.test(file)||projectFiles.has(path.basename(file))))return;
    if(segment(file,'node_modules')){
      const real=runProject(libraries)===undefined?undefined:realInput(file);
      if(real&&!packageInput(real,libraries))observe(real,kind);
      else held.push({file,kind});
      return;
    }
    observe(file,kind);
  }
  function claimHeld(){
    // A run that failed before it named its project is the entry's.
    if(runProject(libraries)===undefined)runProject(libraries,projectRoot(entry)??path.dirname(entry));
    for(const {file,kind} of held){const real=realInput(file);if(!packageInput(real,libraries))observe(real,kind);}
    held=[];
  }
  // Every manifest the classification reads, as it reads it: a package a
  // bare import names is entered in the run's cache once its manifest is
  // read, so an edit to the manifest decides the package's answer again
  // (a library's refusal, or an ordinary package that becomes a library).
  function observedLibraries(){
    const cache=new Map(),enter=cache.set;
    cache.set=function(packageDir,entry){
      if(!this.has(packageDir))observe(path.join(packageDir,'package.json'),'file');
      return enter.call(this,packageDir,entry);
    };
    // The walks for Surface files in ordinary packages keep the files they
    // read and the places a missing relative import was looked for, with
    // their modification times (checked), so that they are observed too.
    return shareSurfaceWalks(cache,{store:new Map(),checked:true});
  }
  // What the run's classification read or looked for (classificationInputs:
  // the candidates of the package resolutions, a runtime file a package's
  // import runs at, the files and places the walks for Surface files read),
  // and the files those walks read: one that changed since it was read
  // starts from a state that differs from any, so the next poll rebuilds.
  // Each is read through its links (linked), as the classification read it.
  function observeWalks(){
    const modified=file=>{try{return fs.statSync(file).mtimeMs;}catch{return undefined;}};
    for(const [key,record] of surfaceWalksOf(libraries).store){
      if(key.startsWith('["start"'))continue;
      for(const [file,time] of record.files??[])observe(path.resolve(file),'file',modified(file)===time?undefined:'changed during the build',true);
    }
    for(const {file,kind,changed} of classificationInputs(libraries))
      if(!isGenerated(file))observe(file,kind,changed?'changed during the build':undefined,true);
  }
  function snapshot(){
    const hash=createHash('sha256');
    function visit(directory){
      for(const item of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
        const file=path.join(directory,item.name);
        if(isGenerated(file)||item.name==='node_modules'||item.name==='.git')continue;
        if(item.isSymbolicLink())fail('Linked paths are outside the watch contract: '+file);
        if(item.isDirectory())visit(file);
        // Stylesheets and assets count once an import observes them, so an
        // unrelated file in the tree never rebuilds.
        else if(item.isFile()&&(/\.(?:eln|ts|mts|js|mjs)$/.test(item.name)||projectFiles.has(item.name))){
          hash.update(JSON.stringify(path.relative(watchDir,file)));
          hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
        }
      }
    }
    visit(watchDir);
    return {tree:hash.digest('hex'),inputs:new Map([...dependencies].map(([key,input])=>[key,inputState(input)]))};
  }
  const signature=(tree,inputs)=>JSON.stringify([tree,[...inputs].sort(([a],[b])=>a<b?-1:a>b?1:0)]);
  let acceptedTree=snapshot().tree,pending=null,lastBuild=null,current,settled,timer;
  function update(state,error){
    const availability=lastBuild?'Showing the last successful build from this session.':'No successful build in this session. A verified earlier build, if available, is shown below.';
    const message=state==='ready'?'Last successful build: '+lastBuild.buildId+'. Save watched sources to rebuild and reload automatically.'+renderProofStatus(lastBuild):
      state==='pending'?'Saved changes detected; waiting for stable content. '+availability:
        state==='scan-error'?'Watch scan failed; automatic rebuild is paused. '+availability+' Fix the watch scope; scanning will retry.':
          'Build failed. '+availability+' Fix the errors shown in the terminal and save.';
    current={state,message,watchDir,lastBuild,error};onStatus(status());
  }
  function attempt(){
    libraries=observedLibraries();held=[];realDirectories=new Map();
    try{
      try{
        lastBuild=buildSurfaceProject(entry,{outputDir,checkOutputDir,onDependency,captureProps:true,hot,mode:'development',packageCache,libraries});
      }finally{claimHeld();observeWalks();}
      validateProps=lastBuild.validateProps;
      previewInputs.invalidate();inputStatusKey=undefined;update('ready');
    }
    catch(error){if(error.code==='ELN-PROJECT-OUTPUT')throw error;update('error',error);}
    settled=current;
  }
  attempt();
  function poll(){
    let value;
    try{value=snapshot();}
    catch(error){pending=null;if(current.state!=='scan-error')update('scan-error',error);return false;}
    const key=signature(value.tree,value.inputs);
    if(key===signature(acceptedTree,baseline)){
      pending=null;if(current.state==='pending'||current.state==='scan-error'){current=settled;onStatus(status());}
      return false;
    }
    if(key!==pending){pending=key;update('pending');return false;}
    acceptedTree=value.tree;baseline=value.inputs;pending=null;
    try{attempt();}catch(error){update('error',error);settled=current;}
    return true;
  }
  const server=createProjectPreview({outputDir,expectedEntry:entry,expectedBuildId:()=>lastBuild?.buildId,allowUnbuilt:true,previousBuilds,
    hotContract:hot?()=>lastBuild?.hotContract:undefined,
    autoReload:()=>current.state==='ready',liveStyles:cssFile!==undefined,
    readInputs({validOnly=false}={}){
      try{
        const inputs=previewInputs.read();
        return validOnly&&previewInputs.status().state!=='ready'?undefined:inputs;
      }
      finally{
        const next=JSON.stringify(previewInputs.status());
        if(next!==inputStatusKey){inputStatusKey=next;onStatus(status());}
      }
    },
    statusText:()=>current.message+'\nWatch scope: '+watchDir+'\nSaved source files in this scope and observed local dependency paths are watched.\nObserved dependency files: '+[...dependencies.values()].filter(input=>input.kind==='file').length+'. Resolution directory probes: '+[...dependencies.values()].filter(input=>input.kind==='directory').length+'.\n'+previewInputs.status().message+'\nUnobserved paths and package files under node_modules that no library import reached are not watched.'});
  function start(){if(!timer)timer=setInterval(poll,intervalMs);}
  function stop(){if(timer){clearInterval(timer);timer=undefined;}}
  server.once('close',stop);server.once('error',stop);
  function status(){return {...current,previewInputs:previewInputs.status(),dependencies:[...dependencies.values()].map(input=>({...input}))};}
  return {server,start,stop,poll,status};
}
