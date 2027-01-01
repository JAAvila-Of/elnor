// The TypeScript server plugin is a bundle built from Elnor's sources. Its first
// line records which sources it was built from and their hash, so the extension
// can tell a developer when the bundle is missing or older than the code it
// claims to run. A stale bundle would otherwise fail silently in the editor.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

const marker = '// elnor-plugin-sources: ';

// Paths relative to the repository root, with forward slashes.
function sourcesHash(root, sources) {
  const hash = createHash('sha256');
  for (const source of [...sources].sort()) {
    hash.update(source + '\0');
    hash.update(fs.readFileSync(path.join(root, source)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function sourceStamp(root, sources) {
  const sorted = [...sources].sort();
  return marker + JSON.stringify({sources: sorted, hash: sourcesHash(root, sorted)});
}

// Why the plugin bundle of the extension at extensionPath is not usable as
// built from the current sources, or undefined when it is.
function bundleProblem(extensionPath) {
  const root = path.resolve(extensionPath, '../..');
  const folder = path.join(extensionPath, 'typescript-plugin');
  let first;
  try { first = fs.readFileSync(path.join(folder, 'index.cjs'), 'utf8').split('\n', 1)[0]; }
  catch (error) { if (error.code === 'ENOENT') return 'is not built'; throw error; }
  if (!first.startsWith(marker)) return 'has no source stamp';
  let stamp;
  try { stamp = JSON.parse(first.slice(marker.length)); } catch { return 'has an unreadable source stamp'; }
  if (!Array.isArray(stamp?.sources) || typeof stamp.hash !== 'string') return 'has an unreadable source stamp';
  let hash;
  try { hash = sourcesHash(root, stamp.sources); }
  catch (error) { if (error.code === 'ENOENT') return 'was built from sources that no longer exist'; throw error; }
  if (hash !== stamp.hash) return 'is older than its sources';
  // VS Code loads it from the extension's node_modules.
  try {
    if (fs.realpathSync.native(path.join(extensionPath, 'node_modules/elnor-typescript-plugin')) !== fs.realpathSync.native(folder)) return 'is not linked into node_modules';
  } catch (error) { if (error.code === 'ENOENT') return 'is not linked into node_modules'; throw error; }
  return undefined;
}

module.exports = {sourceStamp, bundleProblem};
