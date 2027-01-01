// What a page Elnor did not generate needs to load a build: a stable entry
// URL, an HTML fragment for its <head> and the same content as JSON. Every
// value comes from the manifest, the import-map generator and the CSP
// generator, exactly as the preview uses them.
import {createImportMap,manifestModules} from './import-map.mjs';
import {createPolicyAdditions} from './content-security-policy.mjs';

const fail=message=>{throw Object.assign(Error('ELN-HOST-BASE: '+message),{code:'ELN-HOST-BASE'});};
const segment=/^[A-Za-z0-9._~-]+$/;
// The path where the host serves the output directory, on its own origin.
export function validateBase(base){
  if(typeof base!=='string'||!base.startsWith('/')||!base.endsWith('/'))
    fail('--base must be a path that starts and ends with "/", such as /widget/');
  if(base.includes('//'))fail('--base must not contain an empty segment ("//" would name another origin): '+JSON.stringify(base));
  const parts=base.slice(1,-1);
  if(parts!==''&&!parts.split('/').every(part=>segment.test(part)&&part!=='.'&&part!=='..'))
    fail('--base segments may use only letters, digits and . _ ~ -, and never . or .. alone: '+JSON.stringify(base));
  return base;
}

const escape=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const fontFile=/\.(?:woff2?|ttf|otf|eot)$/i,imageFile=/\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|cur)$/i;

export function guardText(base,buildId){
  const message=`ELN-HOST-ENTRY: ${base}entry.mjs was loaded directly, so the build's import map is not applied. Paste host.html inside <head> before any module script; in browsers that do not merge import maps it must be the page's only import map.`;
  return `// Elnor host entry for build ${buildId}. A page that includes host.html never loads
// this file: its import map sends ${base}entry.mjs to the build's entry module.
const message = ${JSON.stringify(message)};
export function mount() { throw new Error(message); }
throw new Error(message);
`;
}

// manifest: a verified version 5 manifest. Returns the three files' contents.
export function createHostFiles(manifest,{base}){
  validateBase(base);
  const entry=base+'entry.mjs';
  const importMap=createImportMap(manifestModules(manifest,{prefix:base}),{imports:{[entry]:base+manifest.entryOutput}});
  const unpinned=type=>(manifest.unpinned??[]).filter(item=>item.type===type);
  // Unpinned stylesheets first, then every stylesheet in evaluation order.
  const stylesheets=[
    ...unpinned('style').map(item=>({href:item.url})),
    ...manifest.stylesheets.map(item=>item.url!==undefined?{href:item.url,integrity:manifest.cdn.find(module=>module.url===item.url).integrity}
      :{href:base+item.file,integrity:item.integrity}),
  ];
  const scripts=unpinned('script').map(item=>({src:item.url}));
  const assets=manifest.files.map(record=>record.file).filter(file=>file.includes('/.elnor-assets/'));
  const self=['script',...(manifest.stylesheets.some(item=>item.file!==undefined)?['style']:[]),...(assets.some(file=>fontFile.test(file))?['font']:[]),...(assets.some(file=>imageFile.test(file))?['image']:[])];
  const policy=createPolicyAdditions({origins:manifest.origins,scriptHashes:[importMap.sha256],self});
  const link=item=>'<link rel="stylesheet" href="'+escape(item.href)+'"'+(item.integrity?' integrity="'+escape(item.integrity)+'"'+(/^https?:/i.test(item.href)?' crossorigin="anonymous"':''):'')+'>';
  const html=['<!-- Elnor build '+manifest.buildId+'. Place this inside <head>, before any module script of the page.\n'
      +'     A page whose server sets a CSP nonce may put it on the import map script instead of adding the map\'s hash. -->',
    '<script type="importmap">'+importMap.text+'</script>',
    ...stylesheets.map(link),
    ...scripts.map(item=>'<script src="'+escape(item.src)+'"></script>'),''].join('\n');
  const json={kind:'elnor-host-v2',buildId:manifest.buildId,base,entry,importMap,stylesheets,scripts,policy};
  return {entry:guardText(base,manifest.buildId),html,json};
}
