import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {checkSurfaceProject} from './project-check.mjs';
import {emitGraph} from './compiler.mjs';
import {sourceKey,sourcePath,projectPath,libraryNames,nameLibraryFiles} from './source-identity.mjs';
import {createPreviewPropsValidator} from './preview-props.mjs';
import {createContentSecurityPolicy} from './content-security-policy.mjs';
import {ownerEntryHash,ownsEntry,portableSource} from './project-output.mjs';
import {createHostFiles,validateBase} from './host-files.mjs';
import {refusedLink} from './link-policy.mjs';

const marker='.elnor-project-output.json';
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const fail=message=>{throw Object.assign(Error('ELN-PROJECT-OUTPUT: '+message),{code:'ELN-PROJECT-OUTPUT'});};
const within=(parent,file)=>{const relative=path.relative(parent,file);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));};
// A path the build writes below root (the output or the generated check
// directory) passes through no link at root or below it (refusedLink): links
// above it, such as macOS's /var, are where the user keeps the project.
function plainPath(file,root=file){
  const link=refusedLink(file,{root});
  if(link)fail('Output/cache paths must not traverse symlinks or junctions: '+link);
}
function regular(file){
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(stat&&(!stat.isFile()||stat.isSymbolicLink()))fail('Expected a regular owned metadata file: '+file);
  return stat;
}
function inspectOutput(output,entryKey){
  plainPath(output);
  const stat=fs.lstatSync(output,{throwIfNoEntry:false});
  if(!stat)return {owner:null,snapshot:null};
  if(!stat.isDirectory())fail('The output must be a directory');
  const names=fs.readdirSync(output);
  if(!names.length)return {owner:null,snapshot:null};
  const ownerFile=path.join(output,marker);
  if(!regular(ownerFile))fail('Refusing a nonempty output directory without project ownership');
  let owner;
  try{owner=JSON.parse(fs.readFileSync(ownerFile,'utf8'));}catch{fail('Invalid project output ownership');}
  if(!uuid.test(owner?.id)||!ownsEntry(owner,entryKey))
    fail('Output ownership does not match this entry');
  const manifestFile=path.join(output,'manifest.json');
  if(!regular(manifestFile))return {owner,snapshot:null};
  const snapshot=fs.readFileSync(manifestFile,'utf8');let manifest;
  try{manifest=JSON.parse(snapshot);}catch{fail('Invalid existing build manifest');}
  if(!['elnor-project-build-v1','elnor-project-build-v2','elnor-project-build-v3','elnor-project-build-v4','elnor-project-build-v5'].includes(manifest.kind)||manifest.ownerId!==owner.id||!uuid.test(manifest.buildId)
    // Since version 4 the entry is named relative to the project.
    ||(['elnor-project-build-v4','elnor-project-build-v5'].includes(manifest.kind)?!portableSource(manifest.entrySource):typeof manifest.entrySource!=='string'||sourceKey(manifest.entrySource)!==entryKey)
    ||typeof manifest.entryOutput!=='string'||!manifest.entryOutput.startsWith('builds/'+manifest.buildId+'/'))
    fail('Existing manifest is not owned by this entry');
  return {owner,snapshot};
}

// A failed build, with every library file in what it reports named by its
// package (libraryFileName: my-kit/src/Button.eln), as every published name
// of a library file is: a diagnostic's file, and each path to a library file
// written in a message, a diagnostic's or the error's own, with or without
// diagnostics. A diagnostic's source is kept under its new name too, so the
// failure shows the line. Paths of no library are left as they are.
// check:project names the files it reports the same way (nameLibraryFiles),
// so the check phase's diagnostics arrive named.
export function libraryFailure(error,sources,libraries,root){
  error.message=libraryNames(libraries,root).text(error.message);
  if(!error.diagnostics)return error;
  return Object.assign(error,nameLibraryFiles(error.diagnostics,sources,{libraries,root}));
}

// base: where a page Elnor did not generate serves the output; with it the
// build also writes entry.mjs, host.html and host.json (see host-files.mjs).
// libraries: the run's library cache (component-library.mjs), new for each
// run, for a caller that reads what the run classified afterwards, as the
// development server does to observe libraries' files and manifests.
export function buildSurfaceProject(entry,{pages,outputDir,checkOutputDir,onDependency,captureProps=false,hot=false,regionBackend=false,mode='production',packageCache,base,libraries=new Map()}={}){
  if(base!==undefined)validateBase(base);
  if(typeof outputDir!=='string'||!outputDir||typeof checkOutputDir!=='string'||!checkOutputDir)
    throw Error('Explicit project output and generated check directories are required');
  const output=path.resolve(outputDir),cache=path.resolve(checkOutputDir);
  plainPath(output);plainPath(cache);
  const outputRoot=sourcePath(output),cacheRoot=sourcePath(cache);
  if(within(outputRoot,cacheRoot)||within(cacheRoot,outputRoot))fail('Output and generated check directories must be disjoint');
  const entryKey=sourceKey(entry);
  if(within(outputRoot,sourcePath(entry)))fail('Output must not contain the entry source');
  const initial=inspectOutput(output,entryKey);
  let checkedProgram, pageModules;
  // One library cache for the run (libraries): the check and the build
  // classify each library import once, and name a library's files alike.
  const checked=checkSurfaceProject(entry,{pages,onPageHost:value=>{pageModules=value;},
    outputDir:cache,onDependency,onProgram:captureProps?value=>{checkedProgram=value;}:undefined,libraries});
  // Published names are relative to the project, never to the building machine.
  const projectRoot=checked.project.root??path.dirname(path.resolve(entry));
  if(checked.diagnostics.length)throw libraryFailure(Object.assign(Error('Project source has diagnostics'),{diagnostics:checked.diagnostics}),checked.sources,libraries,projectRoot);
  for(const file of checked.sources.keys())if(within(outputRoot,file))fail('Output must not contain imported Surface sources');
  const validateProps=captureProps?createPreviewPropsValidator(checkedProgram,entry):undefined;
  const pageSources = pageModules?.pageSources;
  const pageEntries = pageSources && new Map();
  if (pageSources && hot) throw Error('Page builds require hot mode to be disabled');

  // Plan and emit entirely in the caller-owned scratch area before output adoption.
  const buildId = randomUUID();
  fs.mkdirSync(cache, {recursive: true});
  const scratch = fs.mkdtempSync(path.join(cache, 'build-'));
  const stage = path.join(scratch, 'emit');
  let emitted, prepared;
  try {
    emitted = emitGraph(checked.graph, stage, {
      entry:pageSources ? [...pageSources.keys()].sort() : entry,
      modules:pageModules, root: projectRoot, hotEntry: hot ? entryKey : undefined, regionBackend, libraries,
      packages: {mode, dir: path.join(scratch, 'packages'), cache: packageCache,
        root: checked.project.root, onDependency, origins: checked.project.origins}
    });
    if (pageSources) {
      const outputs = new Map(emitted.components.map(item => [sourceKey(item.source), item.file]));
      const records = new Map([...checked.graph].map(([file, ir]) => [sourceKey(file), ir]));
      for (const file of pageSources.keys()) {
        const key = sourceKey(file);
        const name = records.get(key)?.page?.name;
        if (!name || !outputs.has(key)) throw Error('Missing compiled page: ' + file);
        pageEntries.set(name, outputs.get(key));
      }
    }
    prepared = copyGeneration({emitted, stage, output, entryKey, initial, buildId});
  } catch (error) {
    if (emitted) throw error;
    throw libraryFailure(error, error.sources, libraries, projectRoot);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
  const {main, owner, generation, prefix, files} = prepared;
  if (pageEntries) for (const [name, file] of pageEntries) pageEntries.set(name, prefix + file);
  const origins=checked.project.origins;
  // Every stylesheet the page links, in evaluation order: the build's own
  // segments with their integrity, and pinned CDN stylesheets, whose
  // integrity is in cdn.
  const stylesheets=emitted.stylesheets.map(item=>item.url!==undefined?{url:item.url}
    :{file:prefix+item.file,integrity:files.find(record=>record.file===prefix+item.file).integrity});
  const localWarnings = checked.warnings.filter(warning => warning.code === 'ELN-PROJECT-ROOT');
  const warnings = [...checked.warnings, ...emitted.warnings]
    .filter(warning => warning.code !== 'ELN-PROJECT-ROOT')
    .map(warning => typeof warning?.file === 'string' && path.isAbsolute(warning.file)
      ? {...warning, file: projectPath(warning.file, projectRoot, {libraries})} : warning);
  const manifest={kind:'elnor-project-build-v5',ownerId:owner.id,buildId,builtAt:new Date().toISOString(),stylesheets,
    profile:checked.configuration.profile,origins,contentSecurityPolicy:createContentSecurityPolicy({origins}),warnings,
    cdn:checked.cdn,unpinned:checked.project.unpinned,entrySource:projectPath(checked.entry,projectRoot,{libraries}),entryOutput:prefix+main.file,
    ...(emitted.moduleRevision?{moduleRevision:emitted.moduleRevision}:{}),
    components:emitted.components.map(component=>({...component,source:projectPath(component.source,projectRoot,{libraries}),file:prefix+component.file,...(component.alias?{alias:prefix+component.alias}:{})})),files};
  const json=JSON.stringify(manifest,null,2);
  fs.writeFileSync(path.join(generation,'manifest.json'),json,{flag:'wx'});
  // The previous manifest stays authoritative until all new files are present.
  const latest=inspectOutput(output,entryKey);
  if(latest.owner?.id!==owner.id||latest.snapshot!==initial.snapshot)fail('Output changed before manifest publication');
  const temporary=path.join(output,'.manifest-'+buildId+'.json');regular(temporary);
  fs.writeFileSync(temporary,json,{flag:'wx'});
  plainPath(output);regular(path.join(output,'manifest.json'));
  fs.renameSync(temporary,path.join(output,'manifest.json'));
  // Host files follow the manifest. Each is replaced by a rename, after every
  // file it references is in place; without a base, stale ones are removed.
  const hostNames={entry:'entry.mjs',html:'host.html',json:'host.json'},host={};
  if(base!==undefined){
    const contents=createHostFiles(manifest,{base});
    for(const [kind,name] of Object.entries(hostNames)){
      const target=path.join(output,name),staged=path.join(output,'.'+name+'-'+buildId+'.tmp');
      regular(staged);regular(target);
      fs.writeFileSync(staged,kind==='json'?JSON.stringify(contents.json,null,2)+'\n':contents[kind],{flag:'wx'});
      plainPath(output);fs.renameSync(staged,target);host[kind]=target;
    }
  }else for(const name of Object.values(hostNames)){const target=path.join(output,name);if(regular(target))fs.unlinkSync(target);}
  const result={output,root:projectRoot,...(base!==undefined?{host}:{}),manifest:path.join(output,'manifest.json'),buildId,entryOutput:manifest.entryOutput,warnings:[...warnings,...localWarnings],
    components:manifest.components.length,profile:manifest.profile};
  if(pageModules)Object.defineProperty(result,'matchPage',{value:pageModules.matchPage});
  if(pageEntries)Object.defineProperties(result,{
    pageEntries:{value:pageEntries},
    navigationOutput:{value:prefix+'page-navigation.mjs'}
  });
  if(pageModules?.loadPage)Object.defineProperty(result,'loadPage',{value:pageModules.loadPage});
  if(validateProps)Object.defineProperty(result,'validateProps',{value:validateProps});
  if(emitted.hotContract)Object.defineProperty(result,'hotContract',{value:emitted.hotContract});
  if(emitted.renderModuleProofs)Object.defineProperty(result,'renderModuleProofs',{value:emitted.renderModuleProofs});
  return result;
}

function copyGeneration({emitted, stage, output, entryKey, initial, buildId}) {
  const main=emitted.components.find(component=>sourceKey(component.source)===entryKey);
  if(!main)throw Error('ELN-PROJECT-ENTRY: Entry is missing from emitted components');
  const current=inspectOutput(output,entryKey);
  if(current.owner?.id!==initial.owner?.id||current.snapshot!==initial.snapshot)fail('Output changed during compilation');
  const id=current.owner?.id??randomUUID(),owner={kind:'elnor-project-output-v2',id,entryHash:ownerEntryHash(id,entryKey)};
  if(!current.owner){
    fs.mkdirSync(output,{recursive:true});
    if(fs.readdirSync(output).length)fail('Output changed before ownership could be established');
    fs.writeFileSync(path.join(output,marker),JSON.stringify(owner,null,2),{flag:'wx'});
  }else if(current.owner.kind!==owner.kind){
    // An output from before version 4: its marker held the entry's path.
    const temporary=path.join(output,'.owner-'+buildId+'.json');regular(temporary);
    fs.writeFileSync(temporary,JSON.stringify(owner,null,2),{flag:'wx'});
    plainPath(output);regular(path.join(output,marker));fs.renameSync(temporary,path.join(output,marker));
  }
  const generations=path.join(output,'builds');plainPath(generations,output);fs.mkdirSync(generations,{recursive:true});
  const generation=path.join(generations,buildId);fs.mkdirSync(generation);
  const prefix='builds/'+buildId+'/';const files=[];
  for(const file of emitted.files){
    const target=path.resolve(generation,file);
    if(!within(generation,target)||target===generation)fail('Invalid emitted output path');
    plainPath(target,output);fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(path.join(stage,file),target,fs.constants.COPYFILE_EXCL);
    const bytes=fs.readFileSync(target);
    // Modules also carry the integrity the page's import map declares for them.
    files.push({file:prefix+file,sha256:createHash('sha256').update(bytes).digest('hex'),
      ...(file.endsWith('.mjs')||file.endsWith('.css')?{integrity:'sha384-'+createHash('sha384').update(bytes).digest('base64')}:{})});
  }
  return {main, owner, generation, prefix, files};
}
