import fs from 'node:fs';
import path from 'node:path';

// Compile-time constants of the bundled TypeScript server plugin. The bundle
// runs inside the extension, so it cannot read Elnor's package.json: the version
// it reports is the one it was built from.
export function pluginDefine(root){
  const {version}=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  return {__ELNOR_VERSION__:JSON.stringify(version)};
}
