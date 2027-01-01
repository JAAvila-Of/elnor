import fs from 'node:fs';
import path from 'node:path';
import {compilePageRoutes} from './page-routes.mjs';
import {logicalKey, sourcePath} from './source-identity.mjs';
import {getTs} from './typescript.mjs';
import {pageStart} from './parser.mjs';
import {pageLoadEditor} from './page-load-editor.mjs';

function signature(text) {
  return text.slice(pageStart(text)).split('\n', 1)[0];
}

// A page tree is opt-in. Only descend through directories with an index.
function pageProject({directory, segments}, onDependency, capture) {
  const root = sourcePath(directory);
  const files = new Map();
  const sources = new Map();
  function visit(folder) {
    onDependency?.({file:folder, kind:'directory'});
    for (const entry of fs.readdirSync(folder, {withFileTypes:true})) {
      if (/^paths(?:\.d)?\.(?:ts|tsx|js|jsx)$/i.test(entry.name)) {
        throw Error('Page links conflict with an existing file: ' + path.join(folder, entry.name));
      }
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const child = path.join(folder, entry.name);
      const file = path.join(child, 'index.eln');
      onDependency?.({file, kind:'file'});
      const stat = fs.lstatSync(file, {throwIfNoEntry:false});
      if (!stat) continue;
      if (!stat.isFile()) throw Error('Expected a regular page file: ' + file);
      const name = path.relative(root, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      capture?.set(file, text);
      sources.set(name, signature(text));
      files.set(logicalKey(file), name);
      // Editors may keep the opened root (a junction or a Windows short name).
      // Only map pages discovered under the physical root, never child links.
      files.set(logicalKey(path.join(directory, name)), name);
      visit(child);
    }
  }
  visit(root);
  function generate() {
    const {modules, match, contracts} = compilePageRoutes(sources, segments);
    return {match, contracts, modules:new Map([...modules].map(([name, text]) => [path.join(root, name), text]))};
  }
  return {sources, files, generate};
}

// The checker and emitter share this exact snapshot. The host is private
// to the run and never mutates TypeScript's system host.
export function pageHost(pages, onDependency) {
  if (!pages) return;
  const pageSources = pages.buildAll === true ? new Map() : undefined;
  const {modules, match, contracts} = pageProject(pages, onDependency, pageSources).generate();
  const texts = new Map([...modules].map(([file, text]) => [logicalKey(file), text]));
  const system = getTs().sys;
  return {
    ...system,
    matchPage: match,
    pageSources,
    contracts,
    serverOnly: file => /\.server\.[cm]?[jt]sx?$/i.test(file),
    fileExists: file => texts.has(logicalKey(file)) || system.fileExists(file),
    readFile: (file, ...args) => texts.get(logicalKey(file)) ?? system.readFile(file, ...args),
    generated: file => texts.get(logicalKey(file))
  };
}

export function pageEditor(service, root, pages, loaderProps) {
  let project = pageProject(pages);
  let contracts = new Map();
  let active = new Map();
  let issue;
  const buffers = new Map();
  function refresh() {
    let next;
    try {
      const generated = project.generate();
      next = generated.modules;
      contracts = generated.contracts;
      issue = undefined;
    } catch (error) {
      if (error.code !== 'ELN-PAGE') throw error;
      // Other pages can still use the last complete set while typing.
      issue = error;
      return;
    }
    for (const file of active.keys()) if (!next.has(file)) service.close(file);
    for (const [file, text] of next) if (active.get(file) !== text) service.open(file, text);
    active = next;
  }
  refresh();
  const editor = {
    ...service,
    diagnostics(file) {
      const errors = service.diagnostics(file);
      if (!issue || issue.file !== project.files.get(logicalKey(path.resolve(root, file))) ||
          errors.some(error => error.code === 'ELN-PAGE')) return errors;
      const text = service.text(file);
      const start = pageStart(text);
      return [{code:issue.code, message:issue.message, file:path.resolve(root, file),
        start, length:signature(text).length, line:text.slice(0, start).split('\n').length, column:1}, ...errors];
    },
    open(file, text, options) {
      const key = logicalKey(path.resolve(root, file));
      const name = project.files.get(key);
      if (name) {
        const header = signature(text);
        buffers.set(key, header);
        if (project.sources.get(name) !== header) {
          project.sources.set(name, header);
          refresh();
        }
      }
      return service.open(file, text, options);
    },
    close(file) {
      const absolute = path.resolve(root, file);
      const key = logicalKey(absolute);
      if (buffers.delete(key)) {
        reload();
      }
      service.close(file);
    },
    invalidateDisk(file) {
      service.invalidateDisk(file);
      reload();
    }
  };

  const routeFor = file => contracts.get(project.files.get(logicalKey(file)));
  return pages.buildAll === true ? pageLoadEditor(editor, root, routeFor, loaderProps) : editor;

  function reload() {
    project = pageProject(pages);
    for (const [key, text] of buffers) {
      const name = project.files.get(key);
      if (name) project.sources.set(name, text);
    }
    refresh();
  }
}
