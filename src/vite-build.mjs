import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildSurfaceProject} from './project-build.mjs';
import {createContentSecurityPolicy} from './content-security-policy.mjs';
import {sourcePath} from './source-identity.mjs';
import {formatSourceDiagnostics} from '../scripts/authoring-diagnostics.mjs';

// Each attempt owns a fresh directory outside Vite's document root. Nothing
// from the checker or an abandoned generation becomes a public Vite asset.
export function compileEntry({entry, base, mode}, packageCache) {
  const work = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'elnor-vite-build-'));
  const outputDir = path.join(work, 'output');
  const inputs = new Set([entry]);
  try {
    const result = buildSurfaceProject(entry, {
      outputDir, checkOutputDir: path.join(work, 'check'), base, mode, packageCache,
      onDependency({file, kind}) {
        if (kind === 'file') inputs.add(path.resolve(file));
      }
    });
    const manifest = JSON.parse(fs.readFileSync(result.manifest, 'utf8'));
    const host = JSON.parse(fs.readFileSync(result.host.json, 'utf8'));
    host.contentSecurityPolicy = createContentSecurityPolicy({
      origins: manifest.origins, scriptHashes: [host.importMap.sha256], connectSelf: mode === 'development'
    });
    const files = new Map(manifest.files.map(({file}) => [file, fs.readFileSync(path.join(outputDir, file))]));
    return {
      files, host, fragment: fs.readFileSync(result.host.html, 'utf8'),
      guard: fs.readFileSync(result.host.entry, 'utf8'),
      inputs: watchFiles(inputs, work), warnings: result.warnings
    };
  } catch (error) {
    const message = error.diagnostics?.length
      ? formatSourceDiagnostics(error.diagnostics, error.sources)
      : error.message;
    return {error: message, code: error.diagnostics?.[0]?.code ?? error.code, inputs: watchFiles(inputs, work)};
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
}

function watchFiles(inputs, work) {
  const files = new Set();
  for (const input of inputs) {
    if (input.startsWith(work + path.sep)) continue;
    // Vite ignores installed packages. Follow linked sources by physical name.
    if (input.split(path.sep).includes('node_modules')) {
      const real = sourcePath(input);
      if (!real.split(path.sep).includes('node_modules')) files.add(real);
    } else files.add(input);
  }
  return [...files];
}
