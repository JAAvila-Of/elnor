import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createContentSecurityPolicy} from './content-security-policy.mjs';
import {createImportMap,manifestModules} from './import-map.mjs';
import {remoteUrl,originAllowed} from './cdn-lock.mjs';
import {normalizeOrigins} from './project-file.mjs';
import {sourceKey} from './source-identity.mjs';
import {ownerKinds,ownsEntry,portableSource} from './project-output.mjs';
import {localModuleDirectory,localModuleFile,packageDirectory,packageModuleFile,assetDirectory,assetFile,moduleGraphRevision,sharedModuleUrl} from './module-revision.mjs';
import {hotReloadNotice,hotReloadReason} from './hot-contract.mjs';
import {refusedLink} from './link-policy.mjs';
// Builds made before libraries existed keep their v1 profile; both load.
const acceptedProfiles=new Set(['elnor-browser-v1','elnor-browser-v2']);

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const digest=/^[a-f0-9]{64}$/;
const propsRevision=serialized=>createHash('sha256').update(serialized).digest('hex');
// The subresource integrity of bytes, as a page declares it.
const sriOf=bytes=>'sha384-'+createHash('sha384').update(bytes).digest('base64');
const stylePath=revision=>'/preview/inputs/'+revision+'/style.css';
const fail=message=>{throw Error('ELN-PROJECT-PREVIEW: '+message);};
// Content types of the files a build may hold.
const contentTypes={'.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png',
  '.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.avif':'image/avif','.ico':'image/x-icon','.cur':'image/x-icon',
  '.bmp':'image/bmp','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.otf':'font/otf','.eot':'application/vnd.ms-fontobject'};
export const contentType=file=>contentTypes[path.extname(file).toLowerCase()];
// A file of the build output (root), read through no link at root or below
// it (refusedLink), or a file given by path (root: the file itself), which
// must be no link while the directories above it may be (macOS's
// /tmp/style.css).
function readPlain(file,root=path.resolve(file)){
  if(refusedLink(file,{root}))fail('Paths must not traverse symlinks or junctions');
  if(!fs.lstatSync(file).isFile())fail('Expected a regular file');
  return fs.readFileSync(file);
}
function json(file,root){return JSON.parse(readPlain(file,root).toString('utf8'));}
function loadBuild(root,entryKey){
  try{
    const owner=json(path.join(root,'.elnor-project-output.json'),root),manifest=json(path.join(root,'manifest.json'),root);
    if(manifest?.kind==='elnor-project-build-v1')fail('Build output uses manifest version 1; rebuild it with this version of Elnor');
    // Version 3 adds stylesheets, assets and the CDN; version 4 names the
    // entry relative to the project; version 5 lists stylesheets in order.
    const v5=manifest?.kind==='elnor-project-build-v5',portable=manifest?.kind==='elnor-project-build-v4'||v5,assets=manifest?.kind==='elnor-project-build-v3'||portable;
    if(!ownerKinds.includes(owner?.kind)||!uuid.test(owner.id)||(owner.kind==='elnor-project-output-v1'?typeof owner.entryKey!=='string':!/^[0-9a-f]{64}$/.test(owner.entryHash??''))
      ||(entryKey!==undefined&&!ownsEntry(owner,entryKey))
      ||!['elnor-project-build-v2','elnor-project-build-v3','elnor-project-build-v4','elnor-project-build-v5'].includes(manifest?.kind)||manifest.ownerId!==owner.id||!uuid.test(manifest.buildId)
      ||!acceptedProfiles.has(manifest.profile)
      // Older builds name the entry by its path.
      ||(portable?!portableSource(manifest.entrySource):typeof manifest.entrySource!=='string'||!ownsEntry(owner,sourceKey(manifest.entrySource)))
      ||!Array.isArray(manifest.files)||!manifest.files.length)fail('Invalid owned build manifest');
    // The policy is recomputed from validated origins, never trusted as text.
    const {origins,diagnostics}=normalizeOrigins(manifest.origins,'manifest.json');
    if(diagnostics.length||JSON.stringify(origins)!==JSON.stringify(manifest.origins)
      ||manifest.contentSecurityPolicy!==createContentSecurityPolicy({origins}))fail('Invalid owned build manifest');
    const prefix='builds/'+manifest.buildId+'/',files=new Map(),shared=[];
    for(const record of manifest.files){
      const name=record?.file;
      // Version 3 builds also hold the stylesheet and assets, under .elnor-assets/.
      const asset=assets&&typeof name==='string'&&assetFile.test(name.slice(prefix.length));
      if(typeof name!=='string'||!name.startsWith(prefix)||!(name.endsWith('.mjs')||asset)
        ||!name.split('/').every(part=>/^[A-Za-z0-9_.-]+$/.test(part)&&part!=='.'&&part!=='..')
        ||files.has('/'+name)||!(/^[a-f0-9]{64}$/.test(record.sha256)))fail('Invalid module allowlist');
      const bytes=readPlain(path.join(root,...name.split('/')),root);
      if(createHash('sha256').update(bytes).digest('hex')!==record.sha256)fail('Module checksum mismatch');
      // The integrity a page declares for a module or stylesheet must be that
      // of the bytes served, or the browser refuses the file.
      if(record.integrity!==undefined&&record.integrity!==sriOf(bytes))fail('Module checksum mismatch');
      files.set('/'+name,bytes);
      const localFile=name.slice(prefix.length);
      // Local modules and bundled packages share one revision and stable URLs.
      // The assets their modules name by URL are served beside them.
      if(manifest.moduleRevision!==undefined&&(localFile.startsWith(localModuleDirectory)||localFile.startsWith(packageDirectory)||localFile.startsWith(assetDirectory))){
        if(!localModuleFile.test(localFile)&&!packageModuleFile.test(localFile)&&!assetFile.test(localFile))fail('Invalid shared module path');
        shared.push([localFile,record.sha256]);
      }
    }
    if(!files.has('/'+manifest.entryOutput))fail('Entry is not an allowed module');
    // URLs that reach the page are checked against the validated origins.
    const sri=/^sha384-[A-Za-z0-9+/]{64}$/;
    const remote=(url,type)=>Boolean(remoteUrl(url))&&originAllowed(url,origins[type]);
    const pinnedStyle=url=>manifest.cdn.some(item=>item.url===url&&item.type==='style');
    if(assets&&(!Array.isArray(manifest.cdn)||(!v5&&!Array.isArray(manifest.cdnStylesheets))||!Array.isArray(manifest.unpinned)
      ||!manifest.cdn.every(item=>['script','style'].includes(item?.type)&&remote(item.url,item.type)&&sri.test(item.integrity??''))
      ||(!v5&&!manifest.cdnStylesheets.every(pinnedStyle))
      ||!manifest.unpinned.every(item=>['script','style'].includes(item?.type)&&remote(item.url,item.type))
      ||!manifest.files.every(record=>!record.file.endsWith('.mjs')||sri.test(record.integrity??''))))fail('Invalid owned build manifest');
    // Every stylesheet the page links, in order: {url} for a pinned CDN
    // stylesheet, {file, integrity} for one of the build's own.
    const ownStylesheet=file=>typeof file==='string'&&file.endsWith('.css')&&files.has('/'+file);
    let stylesheets;
    if(v5){
      const listed=item=>item!==null&&typeof item==='object'&&(Object.keys(item).length===1?pinnedStyle(item.url)
        :Object.keys(item).length===2&&ownStylesheet(item.file)&&sri.test(item.integrity??'')&&manifest.files.some(record=>record.file===item.file&&record.integrity===item.integrity));
      if(!Array.isArray(manifest.stylesheets)||manifest.stylesheet!==undefined||manifest.cdnStylesheets!==undefined||!manifest.stylesheets.every(listed))fail('Invalid build stylesheets');
      stylesheets=manifest.stylesheets;
    }else{
      // Older builds linked their CDN stylesheets before their own one. Its
      // link carries the integrity of its file record, checked above against
      // the bytes, when the record has one.
      if(manifest.stylesheet!==undefined&&!ownStylesheet(manifest.stylesheet))fail('Invalid build stylesheet');
      const integrityOf=file=>manifest.files.find(record=>record.file===file).integrity;
      stylesheets=[...(manifest.cdnStylesheets??[]).map(url=>({url})),...(manifest.stylesheet!==undefined?[{file:manifest.stylesheet,integrity:integrityOf(manifest.stylesheet)}]:[])];
    }
    if(manifest.moduleRevision!==undefined){
      // A version 5 revision covers modules only, as the compiler computes
      // it now. Older builds hashed every shared file, stylesheets and assets
      // included, and their modules import shared URLs under that revision.
      const modules=v5?shared.filter(([file])=>file.endsWith('.mjs')):shared;
      if(!modules.length||moduleGraphRevision(modules)!==manifest.moduleRevision)fail('Module graph revision mismatch');
      // A stylesheet is linked from its build, so it has no shared URL.
      for(const [file] of shared)if(!file.endsWith('.css'))files.set(sharedModuleUrl(manifest.moduleRevision,file),files.get('/'+prefix+file));
    }
    // The policy is recomputed from validated origins, never trusted as text.
    return {manifest,files,origins,stylesheets};
  }catch(error){if(error.message.startsWith('ELN-PROJECT-PREVIEW:'))throw error;fail('Cannot load verified build: '+error.message);}
}
function propsJSON(props){
  const visit=value=>{
    if(value===null||typeof value==='string'||typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)))return;
    if(typeof value!=='object'||(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype))fail('Props must contain only JSON values');
    for(const item of Object.values(value))visit(item);
  };
  if(!props||Array.isArray(props)||typeof props!=='object')fail('Props must be a JSON object');
  try{visit(props);return JSON.stringify(props);}catch(error){fail('Invalid props: '+error.message);}
}

// A development-only input pair. A rejected candidate never replaces active bytes.
export function createPreviewInputs({props={},propsFile,cssFile,validateProps}={}){
  const fallback=propsJSON(props);let active,error,usable=false,checked=false;
  function validate(serializedProps){
    const diagnostics=validateProps?.(serializedProps,propsFile??'<preview props>')??[];
    if(diagnostics.length)throw Object.assign(Error('Props do not match the current component contract. '+diagnostics.map(d=>d.code+' '+d.path+': '+d.message).join('\n')),{diagnostics});
  }
  function read(){
    checked=true;
    try{
      const serializedProps=propsFile===undefined?fallback:propsJSON(json(path.resolve(propsFile)));
      const style=cssFile===undefined?undefined:readPlain(path.resolve(cssFile));
      validate(serializedProps);
      const hash=createHash('sha256').update(JSON.stringify([serializedProps,style===undefined?'absent':'css']));
      if(style)hash.update(style);
      active={revision:hash.digest('hex'),serializedProps,style};error=undefined;usable=true;
    }catch(next){
      error=next;usable=false;
      if(active){try{validate(active.serializedProps);usable=true;}catch{}}
      if(!usable)throw next;
    }
    return active;
  }
  function status(){
    const message=error?'Preview inputs failed. '+(usable?'Using the last valid props/CSS revision.':'No valid props/CSS revision for the current contract.')+' Fix the input files and reload. '+error.message:
      checked?'Props/CSS are valid. Reload to apply changed props.':'Props/CSS will be validated on navigation.';
    return {state:error?'error':checked?'ready':'unread',revision:usable?active?.revision:undefined,error:error?.message,diagnostics:error?.diagnostics?.map(d=>({...d}))??[],message};
  }
  function invalidate(){checked=false;usable=false;error=undefined;}
  return {read,status,invalidate};
}

// Read-only local preview. Application code executes only in the consuming browser.
// previousBuilds, leaseMs and clock set how long builds are kept (see below).
export function createProjectPreview({outputDir,props={},cssFile,expectedEntry,expectedBuildId,statusText,allowUnbuilt=false,readInputs,autoReload,liveStyles=false,hotContract,
  previousBuilds=8,leaseMs=5*60*1000,clock=Date.now}={}){
  if(typeof outputDir!=='string'||!outputDir)fail('An explicit build output directory is required');
  const root=path.resolve(outputDir),serializedProps=propsJSON(props),routes=new Map(),entries=new Map();
  const styleUpdates=new Map(),hotEntries=new Map(),signatures=new Map();
  const entryKey=expectedEntry===undefined?undefined:sourceKey(expectedEntry);
  const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const notice=()=>statusText?'<aside id="project-dev-status" role="status"><pre>'+escape(statusText())+'</pre></aside>':'';
  const reloadPath='/.elnor/dev/reload.mjs';
  const reloadTag=(build='',propsId,hotRevision)=>autoReload?'<script type="module" id="project-dev-reload" data-build="'+build+'"'+(propsId?' data-props="'+propsId+'"':'')+(hotRevision?' data-hot-revision="'+hotRevision+'"':'')+' src="'+reloadPath+'"></script>':'';
  // Responses carry the policy of the latest verified build, or the default before one.
  let policy=createContentSecurityPolicy({connectSelf:Boolean(autoReload)});
  if(autoReload){
    const bytes=fs.readFileSync(new URL('./project-dev-client.mjs',import.meta.url));
    routes.set(reloadPath,{bytes,type:'text/javascript; charset=utf-8'});
  }
  let style;
  try{if(cssFile!==undefined)style=readPlain(path.resolve(cssFile));}catch(error){fail('Cannot read explicit CSS: '+error.message);}
  if(style)routes.set('/preview/style.css',{bytes:style,type:'text/css; charset=utf-8'});
  // The preview keeps the builds an open page can reference: the current
  // one, the previousBuilds before it, and every build an open page named
  // in a status poll within the last leaseMs, as the build it shows or the
  // one whose modules it runs. Each poll renews that lease, so a page that
  // keeps polling keeps its builds; one that stops (closed or asleep) loses
  // them and reloads when it asks again. The lease is five minutes by
  // default, a design assumption no test checks: a browser may run the
  // timers of a tab hidden for a while as rarely as about once a minute, so
  // its polls may come that far apart. Each build owns
  // the routes it published; a route goes with the last kept build that
  // owns it, so a module several builds share stays while any of them does.
  const retained=[],owned=new Map(),leases=new Map();
  function retain(buildId,urls){
    const own=owned.get(buildId);
    if(own){for(const url of urls)own.add(url);return;}
    owned.set(buildId,new Set(urls));retained.push(buildId);
    collect();
  }
  function renew(buildId){if(owned.has(buildId))leases.set(buildId,clock()+leaseMs);}
  function collect(){
    const recent=new Set(retained.slice(-(previousBuilds+1))),now=clock();
    for(const buildId of [...retained])if(!recent.has(buildId)&&!(leases.get(buildId)>now))forget(buildId);
  }
  function forget(buildId){
    const urls=owned.get(buildId);
    retained.splice(retained.indexOf(buildId),1);
    owned.delete(buildId);leases.delete(buildId);signatures.delete(buildId);entries.delete(buildId);hotEntries.delete(buildId);
    for(const url of urls)if(![...owned.values()].some(other=>other.has(url)))routes.delete(url);
  }
  function navigation(){
    const inputs=readInputs?readInputs():{serializedProps,style};
    const {manifest,files,origins,stylesheets}=loadBuild(root,entryKey);
    if(expectedBuildId&&manifest.buildId!==expectedBuildId())fail('Another build writer changed this output. Restart development or save a source change to rebuild with this session.');
    const boot='/preview/'+manifest.buildId+(readInputs?'/'+inputs.revision:'')+'/entry.mjs';
    const css=readInputs?stylePath(inputs.revision):'/preview/style.css';
    const contract=hotContract?.();
    const own=stylesheets.filter(item=>item.file!==undefined);
    const hotBuild=hotContract?{contract,moduleRevision:manifest.moduleRevision,policy:manifest.contentSecurityPolicy,ownStylesheets:own.length>0}:undefined;
    if(entries.has(manifest.buildId)&&entries.get(manifest.buildId)!==manifest.entryOutput)fail('A published entry changed; restart the preview');
    // Never replace bytes already referenced by an open page, even if disk changes.
    for(const [url,bytes] of files){
      if(routes.has(url)&&!routes.get(url).bytes.equals(bytes))fail('A published generation changed; restart the preview');
    }
    const entry='/'+manifest.entryOutput;
    const script=contract
      ?`import {mountHot} from ${JSON.stringify(entry)};\nimport {startHotMount} from ${JSON.stringify(reloadPath)};\nstartHotMount(mountHot, JSON.parse(${JSON.stringify(inputs.serializedProps)}));\n`
      :`import {mount} from ${JSON.stringify(entry)};\ntry {\n  mount(document.getElementById('app'),JSON.parse(${JSON.stringify(inputs.serializedProps)}));\n} catch (error) {\n  document.getElementById('preview-status').textContent='Preview failed: '+error.message;\n  throw error;\n}\n`;
    if(routes.has(boot)&&routes.get(boot).bytes.toString('utf8')!==script)fail('A published entry changed; restart the preview');
    for(const [url,bytes] of files)routes.set(url,{bytes,type:contentType(url)});
    entries.set(manifest.buildId,manifest.entryOutput);
    if(hotBuild)hotEntries.set(manifest.buildId,hotBuild);
    // What an open page depends on besides its own stylesheets: modules,
    // policy and the files the page links, with the place of each of its own
    // stylesheets among them. Builds that differ only in those stylesheets
    // can move them to the new build without reloading.
    const generation='builds/'+manifest.buildId+'/';
    signatures.set(manifest.buildId,{modules:JSON.stringify(manifest.files.filter(record=>record.file.endsWith('.mjs')).map(record=>[record.file.slice(generation.length),record.sha256]).sort()),
      page:JSON.stringify([origins,manifest.cdn??[],stylesheets.map(item=>item.url??null),manifest.unpinned??[]])});
    if(inputs.style){
      routes.set(css,{bytes:inputs.style,type:'text/css; charset=utf-8'});
      styleUpdates.delete(css);
    }
    routes.set(boot,{bytes:Buffer.from(script),type:'text/javascript; charset=utf-8'});
    retain(manifest.buildId,[...files.keys(),boot,...(readInputs&&inputs.style?[css]:[])]);
    const liveStyle=liveStyles&&inputs.style?css:undefined;
    const mountedProps=liveStyle||contract?propsRevision(inputs.serializedProps):undefined;
    const reloadResult=hotContract?'<p id="project-dev-reload-result" role="status" hidden></p>':'';
    // Version 3 pages open with one import map declaring every module's integrity.
    const importMap=['elnor-project-build-v3','elnor-project-build-v4','elnor-project-build-v5'].includes(manifest.kind)?createImportMap([...manifestModules(manifest),[boot,sriOf(script)],
      ...(autoReload?[[reloadPath,sriOf(routes.get(reloadPath).bytes)]]:[])]):undefined;
    const unpinned=type=>(manifest.unpinned??[]).filter(item=>item.type===type);
    const integrityOf=url=>manifest.cdn.find(item=>item.url===url).integrity;
    // Development pages name each of the build's own stylesheets by its
    // place among them, so a later build can swap that one in place.
    const link=item=>item.url!==undefined
      ?'<link rel="stylesheet" href="'+escape(item.url)+'" integrity="'+integrityOf(item.url)+'" crossorigin="anonymous">'
      :'<link rel="stylesheet"'+(autoReload?' id="project-build-style-'+own.indexOf(item)+'"':'')+' href="/'+item.file+'"'+(item.integrity?' integrity="'+item.integrity+'"':'')+'>';
    const html=Buffer.from('<!doctype html><html lang="en"><head><meta charset="utf-8">'
      +(importMap?'<script type="importmap">'+importMap.text+'</script>':'')
      +'<meta name="viewport" content="width=device-width, initial-scale=1"><title>Elnor project preview</title>'
      +unpinned('style').map(item=>'<link rel="stylesheet" href="'+escape(item.url)+'">').join('')
      +stylesheets.map(link).join('')
      +(inputs.style?'<link rel="stylesheet"'+(liveStyle?' id="project-dev-style"':'')+' href="'+css+'">':'')+'</head><body>'+notice()+reloadResult+'<main id="app"></main><p id="preview-status" role="status">Build '+manifest.buildId+'. '+(contract?'Compatible presentation edits preserve component state. ':autoReload?'Source rebuilds reload this page. ':'Reload after a successful build. ')+(readInputs?'Props/CSS are validated on navigation.':'Props and CSS are loaded when the server starts.')+'</p>'+unpinned('script').map(item=>'<script src="'+escape(item.url)+'"></script>').join('')+'<script type="module" src="'+boot+'"></script>'+reloadTag(manifest.buildId,liveStyle?mountedProps:undefined,contract?mountedProps:undefined)+'</body></html>');
    policy=createContentSecurityPolicy({origins,connectSelf:Boolean(autoReload),scriptHashes:importMap?[importMap.sha256]:[]});
    // A swapped stylesheet carries the integrity of its verified bytes.
    const segments=own.map(item=>({href:'/'+item.file,integrity:sriOf(files.get('/'+item.file))}));
    return {html,entry,hotBuild,mountedProps,liveStyle,policy,segments};
  }
  // The dev controller can remain reachable before its first successful build.
  if(!allowUnbuilt)navigation();
  const server=http.createServer((req,res)=>{
    const send=(status,bytes,type='text/plain; charset=utf-8')=>{
      res.writeHead(status,{'Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Type':type});res.end(req.method==='HEAD'?undefined:bytes);
    };
    // The listening port, not the socket's: Bun 1.1 reported 80 for the latter.
    const port=server.address()?.port;
    if(!Number.isInteger(port)||req.headers.host!=='127.0.0.1:'+port){send(403,'Local preview host required');return;}
    if(req.method!=='GET'&&req.method!=='HEAD'){send(405,'Only GET and HEAD are supported');return;}
    let url;try{url=new URL(req.url,'http://127.0.0.1');}catch{send(400,'Invalid URL');return;}
    if(autoReload&&url.pathname==='/.elnor/dev/status'){
      const build=url.searchParams.get('build');
      if(build!==''&&!uuid.test(build??'')){send(400,'Expected the current build ID');return;}
      const propsId=url.searchParams.get('props');
      if(propsId!==null&&!digest.test(propsId)){send(400,'Expected a props revision');return;}
      const hotRevision=url.searchParams.get('hot');
      if(hotRevision!==null&&!digest.test(hotRevision)){send(400,'Expected hot preview props revision');return;}
      // The build whose modules the page runs: the one it opened with, or the
      // last that replaced its view. Moving stylesheets adopts a later build
      // but keeps those modules, and the URLs they compute.
      const opened=url.searchParams.get('opened');
      if(opened!==null&&!uuid.test(opened)){send(400,'Expected the build the page opened with');return;}
      // The poll renews the lease of the builds the page names, then lets
      // the others go once both their lease and the recent window are past.
      renew(build);if(opened!==null)renew(opened);collect();
      let reload=false, blocked, css, replacement, reloadNotice, stylesheets;
      const published=expectedBuildId();
      // A page that still references a build the preview forgot loads again.
      if(autoReload()&&published&&opened!==null&&opened!==published&&!signatures.has(opened)){
        reload=true;if(hotContract)reloadNotice=hotReloadNotice(published,'unknown-build');
      }else if(autoReload()&&published&&build!==published){
        try{
          const next=navigation(),open=signatures.get(build),current=signatures.get(published);
          // Same modules and the same places among the remote stylesheets:
          // every own stylesheet moves to the current build, changed or not,
          // so the page links no stylesheet of a build the preview may forget.
          if(open&&open.modules===current.modules&&open.page===current.page&&next.segments.length)
            stylesheets={build:published,segments:next.segments.map((segment,index)=>({index,...segment}))};
          // New CDN modules, unpinned files or origins need the page to load again.
          else if(next.hotBuild&&open&&open.page!==current.page){reload=true;reloadNotice=hotReloadNotice(published,'policy');}
          else if(next.hotBuild){
            const reason=hotReloadReason(hotEntries.get(build),next.hotBuild,hotRevision,next.mountedProps,build==='');
            if(reason){reload=true;reloadNotice=hotReloadNotice(published,reason);}
            else {replacement={build:published,entry:next.entry};css=next.liveStyle;}
          }else reload=true;
        }
        catch(error){blocked='Automatic reload is waiting. '+error.message;}
      }else if(liveStyles&&propsId!==null&&published&&build===published){
        try{
          const inputs=readInputs({validOnly:true});
          if(inputs?.style&&propsRevision(inputs.serializedProps)===propsId){
            css=stylePath(inputs.revision);
            if(!routes.has(css)&&!styleUpdates.has(css)){
              // Navigation keeps its own immutable styles. Bound the revisions published by polling.
              if(styleUpdates.size>=8)styleUpdates.delete(styleUpdates.keys().next().value);
              styleUpdates.set(css,{bytes:inputs.style,type:'text/css; charset=utf-8'});
            }
          }
        }catch(error){blocked='Live stylesheet update is waiting. '+error.message;}
      }
      const message=[statusText(),blocked].filter(Boolean).join('\n');
      send(200,JSON.stringify({reload,message,css,replacement,reloadNotice,stylesheets}),'application/json; charset=utf-8');
      return;
    }
    if(url.pathname==='/'){
      try{send(200,navigation().html,'text/html; charset=utf-8');}
      catch(error){
        if(statusText)send(503,'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Elnor project development</title></head><body>'+notice()+'<p>Preview unavailable: '+escape(error?.message??error)+'. Fix the reported errors and save.</p>'+reloadTag()+'</body></html>','text/html; charset=utf-8');
        else send(503,'Preview unavailable: the current build could not be verified. Fix the build and reload.');
      }
      return;
    }
    const route=routes.get(url.pathname)??styleUpdates.get(url.pathname);
    if(!route){send(404,'Not found');return;}
    send(200,route.bytes,route.type);
  });
  // A diagnostic: how many entries each per-build map holds.
  server.stats=()=>({signatures:signatures.size,routes:routes.size,entries:entries.size,hotEntries:hotEntries.size,leases:leases.size});
  return server;
}
