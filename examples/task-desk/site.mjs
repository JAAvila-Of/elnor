import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createContentSecurityPolicy} from '../../src/content-security-policy.mjs';
import {manifestModules, createImportMap} from '../../src/import-map.mjs';
import os from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';

const home = fileURLToPath(new URL('./', import.meta.url));

async function close(server) {
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

const activity = new Map([
  ['TASK-1', 'Parser examples attached'],
  ['TASK-2', 'Preview review requested'],
  ['TASK-3', 'Documentation updated'],
  ['TASK-4', 'Keyboard checks scheduled']
]);

export async function routedDesk() {
  const {initialTasks} = JSON.parse(fs.readFileSync(path.join(home, 'preview-props.json'), 'utf8'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'elnor-desk-'));
  let server;
  try {
    const directory = path.join(home, 'pages');
    const pages = {directory, segments:{TaskId:initialTasks.map(task => task.id)}, buildAll:true};
    const built = buildSurfaceProject(path.join(directory, 'tasks/index.eln'), {
      pages, outputDir:path.join(work, 'site'), checkOutputDir:path.join(work, 'check')
    });
    const manifest = JSON.parse(fs.readFileSync(built.manifest, 'utf8'));
    const modules = manifestModules(manifest);
    const scripts = new Map(modules.map(([url]) => [url, fs.readFileSync(path.join(built.output, url.slice(1)))]));
    const boot = fs.readFileSync(path.join(home, 'navigation.mjs'));
    scripts.set('/navigation.mjs', boot);
    modules.push(['/navigation.mjs', 'sha256-' + createHash('sha256').update(boot).digest('base64')]);
    const map = createImportMap(modules, {imports:{
      '/desk/entry.mjs':'/' + built.pageEntries.get('task'),
      '/page-navigation.mjs':'/' + built.navigationOutput
    }});
    const csp = createContentSecurityPolicy({connectSelf:true, scriptHashes:[map.sha256]});
    const style = fs.readFileSync(path.join(home, 'style.css'));
    server = http.createServer((req, res) => {
      function send(code, type, body) {
        res.writeHead(code, {'Content-Type':type + '; charset=utf-8', 'Content-Security-Policy':csp,
          'X-Content-Type-Options':'nosniff', 'Cache-Control':'no-store', Vary:'Accept'});
        res.end(body);
      }
      const authority = '127.0.0.1:' + req.socket.localPort;
      if (req.headers.host !== authority || !req.url.startsWith('/') || req.url.startsWith('//') ||
          req.url.includes('\\')) return send(400, 'text/plain');
      if (req.method !== 'GET') return send(405, 'text/plain');
      const {pathname, search} = new URL(req.url, 'http://' + authority);
      if (scripts.has(pathname)) return send(200, 'text/javascript', scripts.get(pathname));
      if (pathname === '/style.css') return send(200, 'text/css', style);
      const target = built.matchPage(pathname, search);
      if (!target && (pathname !== '/' || search)) {
        if (pathname.startsWith('/tasks/') && !pathname.includes('.') && req.headers.accept?.includes('text/html')) {
          return send(404, 'text/html', '<!doctype html><title>Task not found</title><main><h1>Task not found</h1><a href="/">Task desk</a></main>');
        }
        return send(404, 'text/plain', 'Not found');
      }
      const id = target?.params.id;
      const initial = id ? {id, activity:activity.get(id)} : null;
      if (req.headers.accept === 'application/json') return send(200, 'application/json', JSON.stringify(initial));
      const data = encodeURIComponent(JSON.stringify({initialTasks, initial}));
      send(200, 'text/html', `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Task desk</title><meta name="description" content="Choose a task">
        <link rel="stylesheet" href="/style.css">
        <script type="importmap">${map.text}</script><script type="module" src="/navigation.mjs"></script>
        </head><body><div class="desk-status" role="status"></div><main data-desk="${data}"></main></body></html>`);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    return {url, async close() {
      await close(server);
      fs.rmSync(work, {recursive:true, force:true});
    }};
  } catch (error) {
    if (server?.listening) await close(server);
    fs.rmSync(work, {recursive:true, force:true});
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const site = await routedDesk();
  console.log('Task desk at ' + site.url + '/tasks/TASK-1');
  process.once('SIGINT', site.close);
  process.once('SIGTERM', site.close);
}
