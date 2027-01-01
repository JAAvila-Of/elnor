import {createHash} from 'node:crypto';

// The ownership marker names its entry by a hash salted with the owner id, so
// a served output holds no path from the building machine. Version 1 markers
// held the entry's key and are still recognized.
export const ownerEntryHash=(id,entryKey)=>createHash('sha256').update(id+':'+entryKey).digest('hex');
export function ownsEntry(owner,entryKey){
  if(owner?.kind==='elnor-project-output-v2')return typeof owner.entryHash==='string'&&owner.entryHash===ownerEntryHash(owner.id,entryKey);
  return owner?.kind==='elnor-project-output-v1'&&owner.entryKey===entryKey;
}
export const ownerKinds=['elnor-project-output-v1','elnor-project-output-v2'];

// Version 4 manifests name sources relative to the project root.
export function portableSource(source){
  return typeof source==='string'&&source!==''&&!source.includes('\\')&&!source.startsWith('/')
    &&!/^[A-Za-z]:/.test(source)&&!source.split('/').some(part=>part==='..'||part==='.'||part==='');
}
