// Bundles an application's npm package imports, stylesheets and assets. Input
// arrives as JSON on stdin and the result leaves as JSON on stdout. Only
// esbuild runs here: package sources are read and transformed, never evaluated.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import * as esbuild from 'esbuild';
import {init,parse} from 'cjs-module-lexer';
import {originAllowed,remoteUrl} from './cdn-lock.mjs';
import {projectPath} from './source-identity.mjs';
import {libraryCache,libraryPackageOf} from './component-library.mjs';
import {bareSpecifier} from './specifiers.mjs';

// Imported by code: stylesheets and assets are supported; the rest is refused.
const stylesheetFile=/\.css$/i;
const assetFile=/\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;
const refusedFile=/\.(?:scss|sass|less|styl|wasm|bmp|eot)$/i;
// Referenced from CSS by url(): copied as files, older formats included.
const cssFileLoaders=Object.fromEntries(['.svg','.png','.jpg','.jpeg','.gif','.webp','.avif','.ico','.woff','.woff2','.ttf','.otf','.eot','.bmp','.cur'].map(ext=>[ext,'file']));
const builtIn=error=>(error.notes??[]).some(note=>/built into node/i.test(note.text));

const {imports,outdir,mode,order=[],origins={},root,libraries:reached=[]}=JSON.parse(fs.readFileSync(0,'utf8'));
// The run's libraries (component-library.mjs), whose files projectPath names
// by package, as the rest of the build does.
const libraries=libraryCache(reached);
// How a bare import inside a package is told to be an Elnor library's: its
// manifest, read once, through the file system.
const manifests=new Map(),fileHost={
  fileExists:file=>{try{return fs.statSync(file).isFile();}catch{return false;}},
  readFile:file=>{try{return fs.readFileSync(file,'utf8');}catch{return undefined;}},
  realpath:file=>fs.realpathSync.native(file)};
// esbuild names inputs relative to its working directory, in comments and in
// the hashes of file names. The project root keeps both independent of where
// the project lives; neutralComments renames the inputs outside it.
// By its real path: esbuild names its inputs and outputs from the real path
// of its working directory, so a project opened through a link (a junction,
// a linked parent such as macOS's /var) would otherwise read those names
// from another directory than esbuild wrote them from.
fs.mkdirSync(outdir,{recursive:true});
const work=fs.realpathSync.native(root??outdir);
// esbuild heads each input's code with a comment naming it. An input outside
// the project root (a hoisted node_modules) would name its relative way out;
// it is renamed to the neutral name the rest of the build uses.
const jsComment=/^(\s*)\/\/ (.+)$/gm,cssComment=/^(\s*)\/\* (.+) \*\/$/gm;
function neutralComments(text,inputs,pattern){
  if(!root)return text;
  text=text.replace(pattern,(line,indent,name)=>{
    const file=path.resolve(work,name);
    if(!inputs.has(file))return line;
    const neutral=projectPath(file,root,{libraries});
    return pattern===jsComment?indent+'// '+neutral:indent+'/* '+neutral+' */';
  });
  if(pattern!==jsComment)return text;
  // CommonJS and lazily evaluated ESM wrappers are keyed by the same path:
  // __commonJS({"../node_modules/x/index.js"(exports, module) {...}}).
  return text.replace(/"((?:[^"\\\n]|\\.)+)"(?=\()/g,(literal,name)=>{
    let key;try{key=JSON.parse(literal);}catch{return literal;}
    const file=path.resolve(work,key);
    return inputs.has(file)&&key===path.relative(work,file).split(path.sep).join('/')&&(key.startsWith('../')||path.isAbsolute(key))
      ?JSON.stringify(projectPath(file,root,{libraries})):literal;
  });
}
function neutralizeFile(file,inputs,pattern){
  const text=fs.readFileSync(file,'utf8'),next=neutralComments(text,inputs,pattern);
  if(next!==text)fs.writeFileSync(file,next);
}
const assetDir=path.join(outdir,'.elnor-assets'),written=new Set(),assetSources=new Set();
// Assets are named by content, so a file reached twice is written once.
function copyAsset(file){
  const bytes=fs.readFileSync(file),ext=path.extname(file).toLowerCase(),stem=path.basename(file,path.extname(file)).replace(/[^A-Za-z0-9_-]+/g,'_')||'asset';
  const name=stem+'-'+createHash('sha256').update(bytes).digest('hex').slice(0,12)+ext;
  fs.mkdirSync(assetDir,{recursive:true});
  if(!written.has(name)){fs.writeFileSync(path.join(assetDir,name),bytes);written.add(name);}
  assetSources.add(file);
  return name;
}
// An application asset import loads this module, which gives the asset's URL
// relative to itself, so the build works under any path.
function urlModule(file){
  const name=copyAsset(file),module=name+'.mjs';
  fs.writeFileSync(path.join(assetDir,module),'export default new URL('+JSON.stringify('./'+name)+', import.meta.url).href;\n');written.add(module);
  return '.elnor-assets/'+module;
}
const base={bundle:true,platform:'browser',format:'esm',conditions:[mode],mainFields:['browser','module','main'],
  define:{'process.env.NODE_ENV':JSON.stringify(mode)},logLevel:'silent',absWorkingDir:work};

const packages=new Map();
function packageOf(file){
  for(let current=path.dirname(file);;current=path.dirname(current)){
    if(packages.has(current))return packages.get(current);
    const manifest=path.join(current,'package.json');
    if(fs.existsSync(manifest)){
      let name;try{name=JSON.parse(fs.readFileSync(manifest,'utf8')).name;}catch{}
      if(name){const found={name,dir:current};packages.set(current,found);return found;}
    }
    if(path.dirname(current)===current)return {name:path.basename(path.dirname(file)),dir:path.dirname(file)};
  }
}
const located=(record,code,message)=>({code,message,file:record.importer,line:record.line,start:record.start,length:record.length});
const shown=record=>record.local?path.basename(record.specifier):record.specifier;

// 1. Resolve every application import from its own directory.
async function resolveImports(){
  const resolved=new Map();
  await esbuild.build({...base,write:false,stdin:{contents:'import "elnor-resolve";',resolveDir:outdir},plugins:[{name:'elnor-resolve',setup(build){
    build.onResolve({filter:/^elnor-resolve$/},async()=>{
      // An import whose file Elnor's resolver found (package-entry.mjs), a
      // stylesheet's or an asset's included, runs there, as check:project
      // and the editor decided it; one it left to esbuild (a file the
      // browser field disables, a local asset) is resolved here.
      for(const record of imports)resolved.set(record.id,record.entries?.[mode]
        ?{path:record.entries[mode],namespace:'file',errors:[]}
        :await build.resolve(record.specifier,{resolveDir:record.resolveDir,kind:'import-statement'}));
      return {path:'resolved',namespace:'elnor-empty'};
    });
    build.onLoad({filter:/.*/,namespace:'elnor-empty'},()=>({contents:''}));
  }}]});
  return resolved;
}

// 2. Walk the package graph: formats for interop, edges for attribution and
// CommonJS reexports, Node built-ins, assets and dual packages.
async function analyze(entries){
  const parents=new Map(),edges=new Map(),failures=[],specFiles=new Map(),candidates=[];
  const tracker={name:'elnor-track',setup(build){
    build.onResolve({filter:/.*/},async args=>{
      if(args.kind==='entry-point'||args.pluginData?.elnorInner)return undefined;
      // Elnor compiles a library as the application's source, so a package
      // bundled here never reaches one: neither its elnor index, which esbuild
      // cannot compile, nor another target, which would be a second instance.
      const library=bareSpecifier(args.path)&&libraryPackageOf(args.path,args.importer,{host:fileHost,cache:manifests});
      if(library){failures.push({kind:'library',importer:args.importer,specifier:args.path,library:library.packageName});return {errors:[{text:'library'}]};}
      const result=await build.resolve(args.path,{kind:args.kind,resolveDir:args.resolveDir,importer:args.importer,pluginData:{elnorInner:true}});
      // esbuild decides whether a failed resolution is an error: a require
      // inside try/catch is tolerated. The candidate explains it if it is.
      if(result.errors.length){
        candidates.push({kind:builtIn(result.errors[0])?'node':'resolve',importer:args.importer,specifier:args.path});
        return undefined;
      }
      // Disabled modules (browser: {"fs": false}) and other namespaces stay with esbuild.
      if(!result.path||result.namespace!=='file')return undefined;
      if(!parents.has(result.path))parents.set(result.path,args.importer);
      edges.set(args.importer+'\0'+args.path,result.path);
      if(bareSpecifier(args.path)){
        if(!specFiles.has(args.path))specFiles.set(args.path,new Set());
        specFiles.get(args.path).add(result.path);
      }
      return result;
    });
    build.onLoad({filter:refusedFile},args=>{failures.push({kind:'asset',importer:args.path});return {errors:[{text:'asset'}]};});
    // Stylesheets and assets join the bundle later; here they only take part in the graph.
    build.onLoad({filter:stylesheetFile},()=>({contents:'',loader:'empty'}));
    build.onLoad({filter:assetFile},()=>({contents:'',loader:'empty'}));
  }};
  let metafile;
  try{metafile=(await esbuild.build({...base,entryPoints:[...entries],write:false,metafile:true,outdir,plugins:[tracker]})).metafile;}
  catch(error){
    for(const item of error.errors??[]){
      if(item.text==='asset'||item.text==='library')continue;
      const file=item.location?.file?path.resolve(work,item.location.file):undefined;
      const missing=/^Could not resolve "(.+)"$/.exec(item.text)?.[1];
      const candidate=missing&&candidates.find(entry=>entry.specifier===missing&&(!file||path.resolve(entry.importer)===file));
      failures.push(candidate||{kind:'bundle',text:item.text,importer:file});
    }
    if(!failures.length)failures.push({kind:'bundle',text:error.message});
  }
  // Files read so far, also on failure, so the caller can watch the sources.
  const read=[...new Set([...entries,...parents.keys()])];
  return {metafile,parents,edges,failures,specFiles,read};
}

function cjsNames(file,edges,seen=new Set()){
  if(seen.has(file))return new Set();seen.add(file);
  const names=new Set();let parsed;
  try{parsed=parse(fs.readFileSync(file,'utf8'));}catch{return names;}
  for(const name of parsed.exports)names.add(name);
  for(const specifier of parsed.reexports){
    const target=edges.get(file+'\0'+specifier);
    if(target)for(const name of cjsNames(target,edges,seen))names.add(name);
  }
  return names;
}
// How Node reads a file: by extension, else by the nearest package.json type.
function nodeFormat(file){
  if(file.endsWith('.mjs'))return 'esm';
  if(file.endsWith('.cjs'))return 'cjs';
  for(let current=path.dirname(file);;current=path.dirname(current)){
    const manifest=path.join(current,'package.json');
    if(fs.existsSync(manifest)){try{return JSON.parse(fs.readFileSync(manifest,'utf8')).type==='module'?'esm':'cjs';}catch{return 'cjs';}}
    if(path.dirname(current)===current)return 'cjs';
  }
}
const safeName=specifier=>specifier.replace(/^@/,'').replace(/[^A-Za-z0-9_.-]+/g,'_');

// 3. Bundle the JavaScript packages once, with shared chunks, so each module
// has one instance. Stylesheets they import are collected, not bundled here.
async function bundleScripts(records,pathOf,recordFor,warnings){
  const errors=[];
  const entries=new Set(pathOf.values()),{metafile,parents,edges,failures,specFiles,read}=await analyze(entries);
  const reaching=file=>{let current=file;while(current&&!entries.has(current))current=parents.get(current);return recordFor.get(current)??records[0];};
  for(const failure of failures){
    if(failure.kind==='bundle'){
      const record=failure.importer?reaching(failure.importer):records[0],where=failure.importer?` in package '${packageOf(failure.importer).name}' (reached from '${record.specifier}')`:'';
      errors.push(located(record,'ELN-PACKAGE-BUNDLE','Package bundling failed'+where+': '+failure.text));continue;
    }
    const record=reaching(failure.importer),owner=packageOf(failure.importer).name;
    if(failure.kind==='node')errors.push(located(record,'ELN-PACKAGE-NODE',`Package '${owner}' imports Node built-in "${failure.specifier}", which does not run in the browser (reached from '${record.specifier}')`));
    else if(failure.kind==='library')errors.push(located(record,'ELN-LIBRARY-ENTRY',`Package '${owner}' imports '${failure.specifier}', the Elnor library '${failure.library}': an ordinary package cannot import an Elnor library, which Elnor compiles as the application's own source, so the application must import it (reached from '${record.specifier}')`));
    else if(failure.kind==='asset')errors.push(located(record,'ELN-PACKAGE-ASSET',`Package '${owner}' imports '${path.basename(failure.importer)}'; preprocessor stylesheets, WebAssembly and other unsupported files inside packages are not supported (reached from '${record.specifier}')`));
    else errors.push(located(record,'ELN-PACKAGE-RESOLVE',`Package '${owner}' imports '${failure.specifier}', which cannot be resolved (reached from '${record.specifier}')`));
  }
  if(errors.length)return {entries:new Map(),files:[],inputs:read,errors,stylesheetsOf:()=>[]};

  // The application's own imports count as import-statement edges too.
  for(const record of records){
    if(!specFiles.has(record.specifier))specFiles.set(record.specifier,new Set());
    specFiles.get(record.specifier).add(pathOf.get(record.id));
  }
  const warned=new Set();
  for(const [specifier,files] of specFiles){
    const byPackage=new Map();
    for(const file of files){const owner=packageOf(file);if(!byPackage.has(owner.dir))byPackage.set(owner.dir,{owner,files:new Set()});byPackage.get(owner.dir).files.add(file);}
    for(const {owner,files:reached} of byPackage.values())if(reached.size>1&&!warned.has(owner.dir)){
      warned.add(owner.dir);
      const record=records.find(item=>packageOf(pathOf.get(item.id)).dir===owner.dir)??records[0];
      warnings.push({
        importId: record.id, code: 'ELN-PACKAGE-DUAL',
        message: `Package '${owner.name}' is loaded from two files for '${specifier}' (import and require); its module state exists twice`
      });
    }
  }

  const key=file=>path.relative(work,file).split(path.sep).join('/');
  const format=file=>metafile.inputs[key(file)]?.format;
  const entryPoints={},nameOf=new Map(),wrappers=new Map();
  [...entries].forEach((file,index)=>{
    const name='e'+index+'-'+safeName(recordFor.get(file).specifier);nameOf.set(file,name);
    // CommonJS gets Node's named exports. An ESM file that Node would treat as
    // CommonJS (chosen through the module or browser field) keeps the shape the
    // checker types for it: the default export is the module object.
    if(format(file)==='cjs'){wrappers.set(String(index),{file,kind:'cjs'});entryPoints[name]='elnor-wrapper:'+index;}
    else if(nodeFormat(file)==='cjs'){wrappers.set(String(index),{file,kind:'namespace'});entryPoints[name]='elnor-wrapper:'+index;}
    else entryPoints[name]=file;
  });
  const wrapper={name:'elnor-wrapper',setup(build){
    build.onResolve({filter:/^elnor-wrapper:/},args=>({path:args.path.slice('elnor-wrapper:'.length),namespace:'elnor-wrapper'}));
    build.onLoad({filter:/.*/,namespace:'elnor-wrapper'},args=>{
      const {file,kind}=wrappers.get(args.path);
      if(kind==='namespace')return {contents:`import * as ns from ${JSON.stringify(file)};
export default ns;
export * from ${JSON.stringify(file)};`,resolveDir:path.dirname(file),loader:'js'};
      const names=[...cjsNames(file,edges)].filter(name=>name!=='default');
      // Node semantics: the default export is module.exports; names are a snapshot.
      const lines=[`const m = require(${JSON.stringify(file)});`,'export default m;'];
      names.forEach((name, index) => {
        const key = JSON.stringify(name);
        lines.push(`const __e${index} = m[${key}];`, `export {__e${index} as ${key}};`);
      });
      return {contents:lines.join('\n'),resolveDir:path.dirname(file),loader:'js'};
    });
  }};
  // Package code that imports a stylesheet leaves it to the stylesheet pass;
  // an imported asset becomes its URL, relative to the chunk in .elnor-packages.
  const packageAssets={name:'elnor-package-assets',setup(build){
    build.onLoad({filter:stylesheetFile},()=>({contents:'',loader:'empty'}));
    build.onLoad({filter:assetFile},args=>({contents:'export default new URL('+JSON.stringify('../.elnor-assets/'+copyAsset(args.path))+', import.meta.url).href;\n',loader:'js'}));
  }};
  const target=path.join(outdir,'.elnor-packages');
  const built=await esbuild.build({...base,entryPoints,splitting:true,outdir:target,outExtension:{'.js':'.mjs'},
    entryNames:'[name]-[hash]',chunkNames:'chunk-[hash]',metafile:true,write:true,plugins:[wrapper,packageAssets]});
  const outputs=Object.keys(built.metafile.outputs).map(file=>path.resolve(work,file));
  const scriptInputs=new Set(Object.keys(built.metafile.inputs).map(item=>path.resolve(work,item)));
  for(const file of outputs)if(file.endsWith('.mjs'))neutralizeFile(file,scriptInputs,jsComment);
  const relative=file=>path.relative(outdir,file).split(path.sep).join('/');
  const fileFor=new Map();
  for(const [file,name] of nameOf){
    const output=outputs.find(candidate=>path.basename(candidate).startsWith(name+'-')&&candidate.endsWith('.mjs'));
    fileFor.set(file,relative(output));
  }
  // The stylesheets a package entry reaches, in the order its modules evaluate.
  function stylesheetsOf(file,seen=new Set(),found=[]){
    if(seen.has(file))return found;seen.add(file);
    if(stylesheetFile.test(file)){found.push(file);return found;}
    for(const item of metafile.inputs[key(file)]?.imports??[])if(!item.external)stylesheetsOf(path.resolve(work,item.path),seen,found);
    return found;
  }
  return {
    entries:new Map(records.map(record=>[record.id,fileFor.get(pathOf.get(record.id))])),
    files:outputs.filter(file=>file.endsWith('.mjs')).map(relative),
    inputs:Object.keys(built.metafile.inputs).filter(item=>!item.startsWith('elnor-wrapper:')).map(item=>path.resolve(work,item)),
    errors,stylesheetsOf,
  };
}

// The kinds a stylesheet's data: URLs need: a font inside @font-face, an image elsewhere.
const fontFace=/@font-face\s*\{[^}]*\}/gi,dataUrl=/url\(\s*["']?\s*data:/i;
function dataKinds(text){
  const kinds=new Set();
  if((text.match(fontFace)??[]).some(block=>dataUrl.test(block)))kinds.add('font');
  if(dataUrl.test(text.replace(fontFace,'')))kinds.add('image');
  return kinds;
}

// 4. One stylesheet for a run of local stylesheets, in evaluation order.
// esbuild inlines @import: a file imported twice keeps its last position.
// Files that url() references are copied next to it with content-hashed
// names.
const stylesheetEntry='elnor-stylesheet.css';
// esbuild picks a loader by a file's extension as it is written, in lower
// case. A stylesheet, or a file one references, whose extension is spelled
// in another case (Style.CSS, Font.WOFF) is loaded as the same kind.
const extensionCase={name:'elnor-extension-case',setup(build){
  build.onLoad({filter:/\.[A-Za-z0-9]*[A-Z][A-Za-z0-9]*$/},args=>{
    const loader=stylesheetFile.test(args.path)?'css':cssFileLoaders[path.extname(args.path).toLowerCase()];
    return loader&&{contents:fs.readFileSync(args.path),loader};
  });
}};
async function bundleStylesheets(ordered){
  if(!ordered.length)return {files:[],inputs:[],errors:[]};
  const topLevel=new Map(ordered.map(item=>[item.file,item.record]));
  const contents=ordered.map(item=>'@import '+JSON.stringify(item.file.split(path.sep).join('/'))+';').join('\n');
  let built;
  try{
    built=await esbuild.build({absWorkingDir:work,logLevel:'silent',bundle:true,write:true,metafile:true,
      // Named from the working directory, so the scratch directory never
      // reaches the stylesheet's content hash.
      stdin:{contents,loader:'css',resolveDir:work,sourcefile:stylesheetEntry},
      // A package's exports may point @import at its CSS through "style".
      conditions:['style',mode],
      // utf8 keeps file names readable in url(), so they can be renamed below.
      charset:'utf8',outdir:assetDir,entryNames:'app-[hash]',assetNames:'[name]-[hash]',loader:cssFileLoaders,plugins:[extensionCase]});
  }catch(error){
    const failures=error.errors?.length?error.errors:[{text:error.message}];
    return {files:[],inputs:[...topLevel.keys()],errors:failures.map(item=>{
      const file=item.location?.file?path.resolve(work,item.location.file):undefined;
      const record=topLevel.get(file)??ordered[0].record;
      return located(record,'ELN-ASSET-RESOLVE',`Stylesheet bundling failed${file?' in '+path.basename(file):''}: ${item.text}`);
    })};
  }
  const inputs=Object.keys(built.metafile.inputs).filter(item=>item!==stylesheetEntry&&!item.startsWith('<')).map(item=>path.resolve(work,item));
  // Which application import reaches a nested @import, for error locations.
  const parents=new Map();
  for(const [item,input] of Object.entries(built.metafile.inputs))for(const child of input.imports??[])if(!parents.has(path.resolve(work,child.path)))parents.set(path.resolve(work,child.path),path.resolve(work,item));
  const reaching=file=>{let current=file;while(current&&!topLevel.has(current))current=parents.get(current);return topLevel.get(current)??ordered[0].record;};
  const errors=[],allowed={image:(origins.image??[]).includes('data:'),font:(origins.font??[]).includes('data:')};
  for(const file of inputs.filter(item=>stylesheetFile.test(item))){
    for(const kind of dataKinds(fs.readFileSync(file,'utf8')))if(!allowed[kind])
      errors.push(located(reaching(file),'ELN-ASSET-DATA',`The stylesheet ${path.basename(file)} uses a data: URL for ${kind==='font'?'a font':'an image'}; add "data:" to origins.${kind} in elnor.json`));
  }
  let outputs=Object.keys(built.metafile.outputs).map(item=>path.resolve(work,item));
  const stylesheet=outputs.find(file=>file.endsWith('.css'));
  let text=fs.readFileSync(stylesheet,'utf8');
  const neutral=neutralComments(text,new Set(inputs),cssComment);
  if(neutral!==text){text=neutral;fs.writeFileSync(stylesheet,text);}
  // Remote URLs that esbuild keeps as they are: a remote @import is a
  // stylesheet nothing pins, and a remote url() must use a declared origin.
  const inputTexts=inputs.filter(item=>stylesheetFile.test(item)).map(file=>[file,fs.readFileSync(file,'utf8')]);
  const sourceOf=url=>reaching(inputTexts.find(([,source])=>source.includes(url))?.[0]);
  const remoteRef=/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
  for(const match of text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi))if(remoteRef.test(match[1]))
    errors.push(located(sourceOf(match[1]),'ELN-ASSET-REMOTE',`A stylesheet @imports ${match[1]}, which nothing pins; import a pinned stylesheet from code, or list it in elnor.json "unpinned" with a reason and remove the @import`));
  const blocks=[...text.matchAll(fontFace)].map(match=>[match.index,match.index+match[0].length]);
  for(const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)){
    const reference=match[1].trim();
    if(!remoteRef.test(reference)||/^data:/i.test(reference)||text.slice(Math.max(0,match.index-40),match.index).match(/@import\s*$/i))continue;
    const kind=blocks.some(([start,end])=>match.index>=start&&match.index<end)?'font':'image';
    const absolute=reference.startsWith('//')?'https:'+reference:reference,url=remoteUrl(absolute);
    if(!url||!originAllowed(absolute,origins[kind]))
      errors.push(located(sourceOf(reference),'ELN-ASSET-REMOTE',`A stylesheet loads ${reference}${url?`; add ${url.origin} to origins.${kind} in elnor.json`:'; use https:// (http:// only on loopback)'}`));
  }
  // esbuild keeps the original file name in front of the hash, and its
  // extension as written; names the preview cannot serve (spaces, "@",
  // non-ASCII, an extension not in lower case) are rewritten.
  const renamed=new Map();
  outputs=outputs.map(file=>{
    const name=path.basename(file),extension=path.extname(name);
    if(file===stylesheet||/^[A-Za-z0-9_.-]+$/.test(name)&&extension===extension.toLowerCase())return file;
    let safe=name.slice(0,name.length-extension.length).replace(/[^A-Za-z0-9_.-]+/g,'_')+extension.toLowerCase().replace(/[^a-z0-9.]+/g,'_'),index=1;
    // Another segment may have renamed the same file already.
    const same=candidate=>fs.readFileSync(candidate).equals(fs.readFileSync(file));
    while(fs.existsSync(path.join(path.dirname(file),safe))&&!same(path.join(path.dirname(file),safe)))safe=(index++)+'_'+safe;
    fs.renameSync(file,path.join(path.dirname(file),safe));renamed.set(name,safe);
    return path.join(path.dirname(file),safe);
  });
  for(const [name,safe] of renamed)text=text.split('./'+name).join('./'+safe);
  if(renamed.size)fs.writeFileSync(stylesheet,text);
  const relative=file=>path.relative(outdir,file).split(path.sep).join('/');
  return {files:outputs.map(relative),stylesheet:relative(stylesheet),inputs,errors};
}

async function main(){
  await init();
  const resolutions=await resolveImports(),errors=[],warnings=[];
  const pathOf=new Map(),recordFor=new Map(),scripts=[],stylesheets=new Map(),assetFiles=new Map();
  // Classified by the file each import resolves to, not by how it is spelled.
  for(const record of imports){
    const result=resolutions.get(record.id);
    if(result.errors.length){
      errors.push(builtIn(result.errors[0])
        ?located(record,'ELN-PACKAGE-NODE',`Node built-in module "${record.specifier}" does not run in the browser`)
        :located(record,record.local?'ELN-ASSET-RESOLVE':'ELN-PACKAGE-RESOLVE',record.local?`Cannot find '${shown(record)}'`:`Cannot resolve package '${record.specifier}' from ${record.resolveDir}; is it installed?`));
      continue;
    }
    const file=result.namespace==='file'?result.path:'';
    if(refusedFile.test(file)){errors.push(located(record,'ELN-ASSET-IMPORT',`'${shown(record)}' resolves to ${path.basename(file)}; preprocessor stylesheets and WebAssembly are not supported`));continue;}
    if(stylesheetFile.test(file)){
      if(record.binding!=='none')errors.push(located(record,'ELN-ASSET-IMPORT',`'${shown(record)}' resolves to the stylesheet ${path.basename(file)}; a stylesheet import has no bindings`));
      else stylesheets.set(record.id,file);
      continue;
    }
    if(assetFile.test(file)){
      if(record.binding==='named'||record.binding==='namespace')errors.push(located(record,'ELN-ASSET-IMPORT',`'${shown(record)}' is an asset; it gives its URL as the default export only`));
      else assetFiles.set(record.id,file);
      continue;
    }
    scripts.push(record);pathOf.set(record.id,result.path);
    if(!recordFor.has(result.path))recordFor.set(result.path,record);
  }
  if(errors.length)return {entries:[],files:[],inputs:[],warnings,errors};
  const scripted=scripts.length?await bundleScripts(scripts,pathOf,recordFor,warnings):{entries:new Map(),files:[],inputs:[],errors:[],stylesheetsOf:()=>[]};
  if(scripted.errors.length)return {entries:[],files:[],inputs:scripted.inputs,warnings,errors:scripted.errors};
  const entries=new Map(scripted.entries);
  for(const [id,file] of assetFiles)entries.set(id,urlModule(file));
  // Stylesheets in the evaluation order the caller computed, remote ones
  // included; each local file once, at its first evaluation.
  const byId=new Map(imports.map(record=>[record.id,record])),sequence=[],seen=new Set(),reached=new Set();
  const stylesheetFiles=id=>stylesheets.has(id)?[stylesheets.get(id)]:pathOf.has(id)?scripted.stylesheetsOf(pathOf.get(id)):[];
  for(const item of order){
    if(item.url!==undefined){sequence.push({url:item.url});continue;}
    const record=byId.get(item.id);if(!record)continue;reached.add(item.id);
    for(const file of stylesheetFiles(item.id))if(!seen.has(file)){seen.add(file);sequence.push({file,record});}
  }
  // A stylesheet the walk did not order has no place in the cascade: the
  // walk is wrong, and appending it anywhere would hide that.
  const unordered=imports.filter(record=>!reached.has(record.id)&&stylesheetFiles(record.id).length)
    .map(record=>located(record,'ELN-STYLESHEET-ORDER',`Internal error: '${shown(record)}' brings a stylesheet that the evaluation order does not place`));
  if(unordered.length)return {entries:[],files:[],inputs:scripted.inputs,warnings,errors:unordered};
  // Each run of local stylesheets between remote ones is bundled as its own
  // segment, so the page can link the remote ones between them. A file that
  // two segments reach by @import has its rules in the file of each segment.
  const ordered=[],styledFiles=[],styledInputs=[],styleErrors=[];let run=[];
  const flush=async()=>{
    if(!run.length)return;
    const styled=await bundleStylesheets(run);run=[];
    styledFiles.push(...styled.files);styledInputs.push(...styled.inputs);styleErrors.push(...styled.errors);
    if(styled.stylesheet)ordered.push({file:styled.stylesheet});
  };
  for(const item of sequence){
    if(item.url===undefined){run.push(item);continue;}
    await flush();ordered.push({url:item.url});
  }
  await flush();
  const inputs=[...scripted.inputs,...styledInputs,...assetSources];
  if(styleErrors.length)return {entries:[],files:[],inputs,warnings,errors:styleErrors};
  return {
    entries:imports.map(record=>[record.id,entries.get(record.id)??null]),
    files:[...new Set([...scripted.files,...[...written].map(name=>'.elnor-assets/'+name),...styledFiles])],
    stylesheets:ordered,
    inputs:[...new Set(inputs)],warnings,errors,
  };
}

main().then(result=>process.stdout.write(JSON.stringify(result)),error=>{process.stderr.write(String(error?.stack??error));process.exitCode=1;});
