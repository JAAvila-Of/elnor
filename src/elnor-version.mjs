import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

export const ELNOR_PACKAGE_NAME='elnor';

// The TypeScript server plugin is bundled into the VS Code extension, where
// import.meta.url points at the extension, not at Elnor's checkout. The bundle
// step replaces __ELNOR_VERSION__ with the version it was built from.
let version;
export function elnorVersion(){
  if(version!==undefined)return version;
  version=typeof __ELNOR_VERSION__==='string'?__ELNOR_VERSION__
    :JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json',import.meta.url)),'utf8')).version;
  return version;
}
