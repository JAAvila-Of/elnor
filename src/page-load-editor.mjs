import path from 'node:path';
import {logicalKey} from './source-identity.mjs';
import {getTs} from './typescript.mjs';
import {declaration, loaderOptions, resolveLoaderImports, loaderShapeError} from './page-contract.mjs';

// Server buffers belong to a separate program. No server script or
// generated declaration becomes an import candidate for a browser page.
export function pageLoadEditor(service, root, routeFor, propsFor) {
  const ts = getTs();
  const options = loaderOptions();
  const scripts = new Map();
  const loaders = new Map();
  const key = file => logicalKey(path.resolve(root, file));
  let revision = 0;
  let language;
  let disposed = false;
  const host = {
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => options,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => [...loaders.values()].filter(item => scripts.has(key(item.contract))).map(item => item.file),
    getScriptVersion: file => String(scripts.get(key(file))?.version ?? 0),
    getScriptSnapshot(file) {
      const source = scripts.get(key(file))?.text ?? ts.sys.readFile(file);
      return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
    },
    resolveModuleNames: resolveLoaderImports
  };
  function write(file, text) {
    const id = key(file);
    if (scripts.get(id)?.text !== text) scripts.set(id, {text, version:++revision});
    return scripts.get(id).version;
  }
  function prepare(item) {
    const route = routeFor(item.component);
    if (!route) return 'The page is no longer in the project';
    let props;
    try { props = propsFor(item.component); }
    catch (error) {
      if (!error.message.startsWith('Unsupported page')) throw error;
      return error.message;
    }
    if (props) write(item.contract, declaration(route, props));
    if (!scripts.has(key(item.contract))) return 'Complete the page component first';
    language ??= ts.createLanguageService(host);
  }
  return {
    ...service,
    open(file, text, settings) {
      if (disposed) throw Error('Language service is disposed');
      const absolute = path.resolve(root, file);
      const component = path.join(path.dirname(absolute), 'index.eln');
      if (path.basename(absolute) !== 'index.server.ts' || (!routeFor(component) && !loaders.has(key(file)))) {
        return service.open(file, text, settings);
      }
      const contract = path.join(path.dirname(absolute), 'page.d.ts');
      loaders.set(key(file), {file:absolute, component, contract});
      return write(absolute, text);
    },
    text(file) {
      return loaders.has(key(file)) ? scripts.get(key(file)).text : service.text(file);
    },
    diagnostics(file) {
      const item = loaders.get(key(file));
      if (!item) return service.diagnostics(file);
      const issue = prepare(item);
      const report = message => ({file:item.file, code:'ELN-PAGE-SERVER', start:0, length:1, line:1, column:1, message});
      if (issue) return [report(issue)];
      const errors = [...language.getSyntacticDiagnostics(item.file), ...language.getSemanticDiagnostics(item.file)];
      const source = language.getProgram().getSourceFile(item.file);
      const results = errors.map(error => {
        const start = error.start ?? 0;
        const {line, character} = source.getLineAndCharacterOfPosition(start);
        return {file:item.file, code:'TS' + error.code, start, length:error.length ?? 1,
          line:line + 1, column:character + 1, message:ts.flattenDiagnosticMessageText(error.messageText, ' ')};
      });
      const shape = loaderShapeError(source);
      if (shape) results.push(report(shape));
      return results;
    },
    completions(file, offset) {
      const item = loaders.get(key(file));
      if (!item) return service.completions(file, offset);
      if (prepare(item)) return [];
      const result = language.getCompletionsAtPosition(item.file, offset, {includeCompletionsForModuleExports:false});
      return (result?.entries ?? []).map(({name, kind, replacementSpan}) =>
        ({name, kind, ...(replacementSpan ? {replacementSpan:{file:item.file, ...replacementSpan}} : {})}));
    },
    hover(file, offset) {
      const item = loaders.get(key(file));
      if (!item) return service.hover(file, offset);
      if (prepare(item)) return null;
      const info = language.getQuickInfoAtPosition(item.file, offset);
      return info ? {file:item.file, ...info.textSpan, kind:info.kind, text:ts.displayPartsToString(info.displayParts),
        documentation:ts.displayPartsToString(info.documentation)} : null;
    },
    close(file) {
      const item = loaders.get(key(file));
      if (!item) return service.close(file);
      loaders.delete(key(file));
      scripts.delete(key(file));
      scripts.delete(key(item.contract));
      if (!loaders.size) {
        language?.dispose();
        language = undefined;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      language?.dispose();
      loaders.clear();
      scripts.clear();
      service.dispose();
    }
  };
}
