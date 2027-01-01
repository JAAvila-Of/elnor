import {AsyncLocalStorage} from 'node:async_hooks';
import {Worker} from 'node:worker_threads';
import {logicalKey} from './source-identity.mjs';
import {contentType} from './project-preview.mjs';

// A single build runs at a time. When another save arrives during a build,
// discard the obsolete result before it can replace the page or its policy.
function compiler(options) {
  const worker = new Worker(new URL('./vite-worker.mjs', import.meta.url), {workerData: options, execArgv: []});
  let pending, failed;
  worker.on('message', result => {
    pending?.resolve(result);
    pending = undefined;
  });
  function fail(error) {
    failed = error;
    pending?.reject(error);
    pending = undefined;
  }
  worker.on('error', fail);
  worker.on('exit', code => fail(Error('ELN-VITE: compiler worker exited (' + code + ')')));
  return {
    build() {
      if (failed) throw failed;
      return new Promise((resolve, reject) => {
        pending = {resolve, reject};
        worker.postMessage('build');
      });
    },
    close: () => worker.terminate()
  };
}

export function development(server, options) {
  const {entry, base} = options;
  const session = compiler(options);
  const requests = new AsyncLocalStorage();
  const inputs = new Set([logicalKey(entry)]);
  const root = logicalKey(server.config.root) + '/';
  const edits = new Set();
  let current, previous, code, running, dirty, closed = false;
  const watches = file => inputs.has(logicalKey(file));

  function publish(result) {
    if (!result.error) inputs.clear();
    for (const file of result.inputs) {
      const key = logicalKey(file);
      inputs.add(key);
      if (!key.startsWith(root)) server.watcher.add(file);
    }
    if (result.error) {
      const raw = String(result.code);
      code = /^[A-Z0-9-]+$/.test(raw) ? raw : 'ELN-BUILD';
      server.config.logger.error(result.error);
      server.ws.send({type: 'custom', event: 'elnor:diagnostic', data: {code}});
      return;
    }
    code = undefined;
    for (const warning of result.warnings) server.config.logger.warn(warning.message);
    previous = current;
    current = result;
    if (previous) server.ws.send({type: 'full-reload', path: '*'});
  }

  async function drain() {
    do {
      dirty = false;
      edits.clear();
      const result = await session.build();
      // A new import may have changed before it was in the watch set.
      if (result.inputs.some(file => edits.has(logicalKey(file)))) dirty = true;
      if (!dirty && !closed) publish(result);
    } while (dirty && !closed);
  }
  function rebuild() {
    dirty = true;
    running ??= drain().finally(() => { running = undefined; });
    return running;
  }
  function changed(event, file) {
    if (closed || !['add', 'change', 'unlink'].includes(event)) return;
    if (running) edits.add(logicalKey(file));
    if (watches(file)) rebuild().catch(error => publish({error: error.message, inputs: []}));
  }
  server.watcher.on('all', changed);
  // Vite has already applied host validation. Only serve exact paths from
  // successful manifests. Do not delegate unknown asset URLs to SPA fallback.
  server.middlewares.use((req, res, next) => {
    const url = req.url.split('?')[0];
    if (url.startsWith(base)) {
      const file = url.slice(base.length);
      const bytes = current?.files.get(file) ?? previous?.files.get(file);
      const type = contentType(file);
      if (!bytes || !type || !['GET', 'HEAD'].includes(req.method)) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
      return res.end(bytes);
    }
    if (!current) {
      res.writeHead(503, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'"});
      return res.end((code ?? 'ELN-BUILD') + ': Fix the build error in the terminal and reload.');
    }
    // A concurrent compile must not change the import map between sending
    // the CSP and Vite finishing its asynchronous HTML transformation.
    res.setHeader('Content-Security-Policy', current.host.contentSecurityPolicy);
    requests.run({current, code}, next);
  });
  return {
    start: rebuild, watches,
    snapshot: () => requests.getStore() ?? {current, code},
    async close() {
      closed = true;
      server.watcher.off('all', changed);
      try { await running; } finally { await session.close(); }
    }
  };
}

// An absolute same-origin URL keeps Vite from appending ?import, which
// would no longer match the stable entry in the browser's import map.
export function devModule(url) {
  return `
    if (import.meta.hot) import.meta.hot.on('elnor:diagnostic', ({code}) => {
      const banner = document.querySelector('[data-elnor-diagnostic]') ?? document.createElement('aside');
      banner.dataset.elnorDiagnostic = '';
      banner.setAttribute('role', 'alert');
      banner.textContent = code + ' — Showing the last successful build. See the terminal for details.';
      document.body.prepend(banner);
    });
    const entry = location.origin + ${JSON.stringify(url)};
    export const {mount} = await import(/* @vite-ignore */ entry);
  `;
}
