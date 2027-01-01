import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {elnorVersion,ELNOR_PACKAGE_NAME} from '../src/elnor-version.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const read=file=>fs.readFileSync(root+file,'utf8');

test('elnorVersion is the version in package.json',()=>{
  assert.equal(elnorVersion(),JSON.parse(read('package.json')).version);
});

test('the package is named elnor',()=>{
  assert.equal(JSON.parse(read('package.json')).name,'elnor');
  assert.equal(ELNOR_PACKAGE_NAME,'elnor');
});

test('the bundled plugin carries the same version',async()=>{
  // Bundled like the plugin, with the plugin's own constants, from a different
  // directory than the repository: the version must not come from a package.json.
  const {build}=await import('esbuild');
  const {pluginDefine}=await import('../scripts/plugin-define.mjs');
  const bundle=async entry=>(await build({
    absWorkingDir:root,write:false,bundle:true,platform:'node',format:'cjs',target:'node20',external:['typescript'],
    entryPoints:[entry],define:{'import.meta.url':JSON.stringify(new URL('file:/extension/index.cjs').href),...pluginDefine(root)},logLevel:'silent',
  })).outputFiles[0].text;
  const text=await bundle('src/elnor-version.mjs'),version=JSON.parse(read('package.json')).version;
  assert.doesNotMatch(text,/__ELNOR_VERSION__/);
  const module={exports:{}};
  new Function('require','module','exports',text)(()=>{throw new Error('the bundle must not read package.json');},module,module.exports);
  assert.equal(module.exports.elnorVersion(),version);
  // The plugin's own bundle reaches the module, with the version in place.
  const plugin=await bundle('src/typescript-plugin.mjs');
  assert.match(plugin,/function elnorVersion\(/);
  assert.doesNotMatch(plugin,/__ELNOR_VERSION__/);
  assert.ok(plugin.includes(JSON.stringify(version)),'the plugin bundle carries the version');
});
