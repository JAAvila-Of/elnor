import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {getTs} from './typescript.mjs';
import {logicalKey, openedPath, sourcePath} from './source-identity.mjs';
import {declaration, loaderOptions, resolveLoaderImports, loaderShapeError} from './page-contract.mjs';
import {pageView} from './page-view.mjs';

// The server program has its own resolver. This first version accepts
// one adjacent contract import and no external dependencies.
export function checkPageLoaders(modules, client, directory, onDependency, diagnostics) {
  const ts = getTs();
  const files = new Map();
  const loaders = new Map();
  const report = (file, message) => diagnostics.push({
    code:'ELN-PAGE-SERVER', file:openedPath(file, directory), line:1, message
  });
  for (const source of client.program.getSourceFiles()) {
    if (modules.serverOnly(source.fileName)) report(source.fileName, 'A browser module cannot import a server module');
  }
  const root = sourcePath(directory);
  for (const [relative, route] of modules.contracts) {
    const component = path.join(root, relative);
    const file = path.join(path.dirname(component), 'index.server.ts');
    onDependency?.({file, kind:'file'});
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) continue;
    if (!stat.isFile()) {
      report(file, 'Expected a regular server file');
      continue;
    }
    let view;
    try { view = pageView(client, component); }
    catch (error) { report(component, error.message); continue; }
    const source = fs.readFileSync(file, 'utf8');
    const contract = path.join(path.dirname(file), 'page.d.ts');
    files.set(logicalKey(file), source);
    files.set(logicalKey(contract), declaration(route, view.props));
    loaders.set(route.name, {file, source, project:view.project});
  }
  if (!loaders.size || diagnostics.length) return;
  const options = loaderOptions();
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (file, language, ...rest) => {
    const text = files.get(logicalKey(file));
    return text === undefined ? original(file, language, ...rest) : ts.createSourceFile(file, text, language, true);
  };
  host.resolveModuleNames = resolveLoaderImports;
  const program = ts.createProgram([...loaders.values()].map(item => item.file), options, host);
  for (const issue of ts.getPreEmitDiagnostics(program)) {
    diagnostics.push({code:'TS' + issue.code,
      file:issue.file ? openedPath(path.resolve(issue.file.fileName), directory) : path.resolve(directory),
      line:(issue.file?.getLineAndCharacterOfPosition(issue.start ?? 0).line ?? 0) + 1,
      start:issue.start, length:issue.length, message:ts.flattenDiagnosticMessageText(issue.messageText, ' ')});
  }
  for (const {file} of loaders.values()) {
    const source = program.getSourceFile(file);
    const error = loaderShapeError(source);
    if (error) report(file, error);
  }
  if (!diagnostics.length) modules.loadPage = createLoader(modules.matchPage, loaders);
}

// Only the server import executes application code. The temporary module
// tree is private to this import and never written under the public build.
async function openLoader(code) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'elnor-loader-'));
  try {
    const file = path.join(dir, 'index.mjs');
    await fs.promises.writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
    await fs.promises.writeFile(path.join(dir, 'page.js'),
      'export const page = Object.freeze({load: fn => fn, view: data => data});');
    await fs.promises.writeFile(file, code, {mode:0o600});
    return (await import(pathToFileURL(file).href)).load;
  } finally {
    await fs.promises.rm(dir, {recursive:true, force:true});
  }
}

function createLoader(match, loaders) {
  const ts = getTs();
  for (const item of loaders.values()) {
    item.code = ts.transpileModule(item.source, {compilerOptions:{
      module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022
    }}).outputText;
    delete item.source;
  }
  return async function loadPage(pathname, search, {authorize, signal = new AbortController().signal} = {}) {
    const target = match(pathname, search);
    const item = target && loaders.get(target.name);
    if (!item || signal.aborted || typeof authorize !== 'function') return;
    const params = Object.freeze(target.params);
    const query = Object.freeze(target.query);
    Object.freeze(target);
    try {
      if (await authorize(target, signal) !== true || signal.aborted) return;
      const load = await (item.ready ??= openLoader(item.code));
      if (signal.aborted) return;
      const view = await load({params, query, signal});
      if (signal.aborted || await authorize(target, signal) !== true || signal.aborted || view === null) return;
      return item.project(target.name, view);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  };
}
