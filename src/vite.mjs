import fs from 'node:fs';
import path from 'node:path';
import {parse} from 'parse5';
import {validateBase} from './host-files.mjs';
import {sourceKey} from './source-identity.mjs';
import {compileEntry} from './vite-build.mjs';
import {development, devModule} from './vite-dev.mjs';

const directory = 'elnor/';
const fail = message => { throw Error('ELN-VITE: ' + message); };

function checkBase(base) {
  try { validateBase(base); }
  catch { fail('Use a same-origin base path such as / or /shop/.'); }
}

function inject(html, {current, code}) {
  const document = parse(html, {sourceCodeLocationInfo: true});
  const nodes = [document];
  let head, body;
  for (const node of nodes) {
    if (node.tagName === 'head') head = node.sourceCodeLocation?.startTag;
    if (node.tagName === 'body') body = node.sourceCodeLocation?.startTag;
    if (node.tagName === 'script' && node.attrs.some(attr =>
      attr.name === 'type' && attr.value.trim().toLowerCase() === 'importmap')) {
      fail('The host page already contains an import map. Elnor needs one map for module integrity.');
    }
    if (node.childNodes) nodes.push(...node.childNodes);
  }
  if (!head) fail('Add an explicit <head> to the Vite page for the Elnor import map.');
  if (code && body) {
    const banner = '<aside role="alert" data-elnor-diagnostic>' + code +
      ' — Showing the last successful build. See the terminal for details.</aside>';
    html = html.slice(0, body.endOffset) + banner + html.slice(body.endOffset);
  }
  return html.slice(0, head.endOffset) + current.fragment + html.slice(head.endOffset);
}

// One Surface root per Vite application. All imports below that root go
// through the CLI compiler, including packages, libraries and pinned CDNs.
export function elnor({entry = 'App.eln'} = {}) {
  if (typeof entry !== 'string' || !entry.endsWith('.eln')) fail('Specify a .eln entry relative to the Vite root.');
  let options, built, dev;
  const published = new Map();
  return {
    name: 'elnor',
    enforce: 'pre',
    config(config) {
      // Dev normalizes an external base to a pathname before configResolved.
      if (config.base !== undefined) checkBase(config.base);
    },
    configResolved(config) {
      if (config.build.ssr || config.build.lib) fail('Use a client application with an HTML page.');
      checkBase(config.base);
      const source = path.resolve(config.root, entry);
      if (config.command === 'build' && !fs.existsSync(source)) {
        fail('Missing ' + source + '. Create the component or set elnor({entry: "YourComponent.eln"}).');
      }
      if (config.publicDir && fs.existsSync(path.join(config.publicDir, directory))) {
        fail('The public path elnor/ is reserved for the generated build.');
      }
      const headers = config.isPreview ? config.preview.headers : config.server.headers;
      if (Object.keys(headers ?? {}).some(key => key.toLowerCase() === 'content-security-policy')) {
        fail('A custom Content-Security-Policy would conflict with the generated import map hash.');
      }
      options = {entry: source, base: config.base + directory,
        mode: config.command === 'build' ? 'production' : 'development'};
    },
    async configureServer(server) {
      dev = development(server, options);
      try { await dev.start(); } catch (error) { await dev.close(); throw error; }
    },
    configurePreviewServer(server) {
      const {root, build} = server.config;
      const file = path.resolve(root, build.outDir, directory, 'host.json');
      const host = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (host.base !== options.base || !host.contentSecurityPolicy?.includes(host.importMap.sha256)) {
        fail('Preview base or policy does not match the Elnor build. Rebuild the page.');
      }
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', host.contentSecurityPolicy);
        next();
      });
    },
    buildStart() {
      if (options.mode !== 'production') return;
      built = compileEntry(options);
      for (const file of built.inputs) this.addWatchFile(file);
      if (built.error) fail(built.error);
      for (const warning of built.warnings) this.warn(warning.message);
      published.clear();
      const emit = (file, source) => {
        const fileName = directory + file;
        published.set(fileName, Buffer.from(source));
        this.emitFile({type: 'asset', fileName, source});
      };
      for (const [file, bytes] of built.files) emit(file, bytes);
      emit('entry.mjs', built.guard);
      emit('host.json', JSON.stringify(built.host, null, 2) + '\n');
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        if (!built) return;
        for (const [file, bytes] of published) {
          const asset = bundle[file];
          if (asset?.type !== 'asset' || !bytes.equals(Buffer.from(asset.source))) {
            fail('A plugin removed or changed ' + file + ' after the integrity map was generated.');
          }
        }
        const pages = Object.values(bundle).filter(item => item.type === 'asset' && item.fileName.endsWith('.html'));
        if (!pages.length || pages.some(page => !Buffer.from(page.source).includes(built.host.importMap.text))) {
          fail('Expected an HTML page with the unchanged Elnor import map.');
        }
      }
    },
    resolveId(id) {
      if (id === 'virtual:elnor-entry' && built) return {id: built.host.entry, external: 'absolute'};
    },
    load(id) {
      const file = id.split('?')[0];
      if (!file.endsWith('.eln')) return;
      if (sourceKey(file) !== sourceKey(options.entry)) {
        fail('Cannot import ' + file + ' directly. Import the configured entry ' + entry + ' and compose other components inside it.');
      }
      return built ? 'export {mount} from "virtual:elnor-entry";' : devModule(options.base + 'entry.mjs');
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) { return inject(html, dev ? dev.snapshot() : {current: built}); }
    },
    handleHotUpdate({file}) {
      if (dev?.watches(file)) return [];
    },
    async closeBundle() { await dev?.close(); }
  };
}
