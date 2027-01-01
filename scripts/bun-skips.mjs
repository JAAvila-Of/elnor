import {parseFragment} from 'parse5';

export function checkBunSkips(xml,log,platform=process.platform){
  const required=new Set([
    'authoring-session.test.mjs: the default authoring port is not rejected by fetch before network dispatch'
  ]);
  if(platform!=='win32')required.add('portable-output.test.mjs: on Windows a root spelled in another case still contains its files');
  const local=new Map();
  for(const line of log.split('\n').filter(Boolean)){
    const {file,name,reason}=JSON.parse(line);
    if(!reason)throw new Error('Missing environment skip reason for '+name);
    local.set(file+': '+name,reason);
  }

  // Read the pinned runner's JUnit format. Decode escaped attribute values
  // and check the total so a format change cannot silently hide skips.
  const total=xml.match(/<testsuites\b[^>]*\bskipped="(\d+)"/)?.[1];
  let count=0;
  for(const [,tag] of xml.matchAll(/(<testcase\b[^>]*>)\s*<skipped\s*\/>/g)){
    const attrs=parseFragment(tag).childNodes[0].attrs;
    const {file,name}=Object.fromEntries(attrs.map(a=>[a.name,a.value]));
    const key=file.split(/[\\/]/).at(-1)+': '+name;
    count++;
    if(required.delete(key))continue;
    if(!local.has(key))throw new Error('Unexpected Bun skip: '+key);
    console.log('Environment skip: '+key+' ('+local.get(key)+')');
    local.delete(key);
  }
  if(count!==Number(total))throw new Error('Incomplete Bun JUnit skip report');
  if(required.size)throw new Error('Missing expected Bun skips: '+[...required].join(', '));
}
