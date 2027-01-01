import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createImportMap, manifestModules} from '../../src/import-map.mjs';
import {createContentSecurityPolicy} from '../../src/content-security-policy.mjs';
import {close, ensure, examples, listen, temporaryDirectory} from './harness.mjs';

const directory = path.join(examples, 'page-navigation');
const pages = {directory, segments: {Branch: ['central', 'park'], Isbn: 'digits'}};
const catalog = '/catalog/park';
const book = catalog + '/books/00123?format=compact';

function build(work) {
  const assets = new Map();
  const built = buildSurfaceProject(path.join(directory, 'catalog/index.eln'), {
    pages: {...pages, buildAll: true}, outputDir: path.join(work, 'site'), checkOutputDir: path.join(work, 'check')
  });
  const manifest = JSON.parse(fs.readFileSync(built.manifest, 'utf8'));
  const modules = manifestModules(manifest);
  const entries = new Map([...built.pageEntries].map(([name, file]) => [name, '/' + file]));
  for (const [url] of modules) {
    assets.set(url, fs.readFileSync(path.join(built.output, url.slice(1))));
  }
  for (const file of ['boot.mjs', 'spa.mjs']) {
    const bytes = fs.readFileSync(path.join(directory, file));
    assets.set('/' + file, bytes);
    modules.push(['/' + file, 'sha256-' + createHash('sha256').update(bytes).digest('base64')]);
  }
  const imports = {'/page-navigation.mjs':'/' + built.navigationOutput};
  return {assets, loadPage: built.loadPage, entries, map: createImportMap(modules, {imports})};
}

function host({assets, loadPage, map, entries}, spa) {
  const registry = encodeURIComponent(JSON.stringify([...entries]));
  const csp = createContentSecurityPolicy({scriptHashes: [map.sha256], connectSelf: spa});
  return http.createServer(async (request, response) => {
    const send = (status, type, body) => {
      response.writeHead(status, {
        'Content-Type': type + '; charset=utf-8', 'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', Vary: 'Accept'
      });
      response.end(body);
    };
    const authority = '127.0.0.1:' + request.socket.localPort;
    if (request.headers.host !== authority || !request.url.startsWith('/') || request.url.startsWith('//') ||
        request.url.includes('\\')) return send(400, 'text/plain');
    if (request.method !== 'GET') return send(405, 'text/plain');
    const url = new URL(request.url, 'http://' + authority);
    if (assets.has(url.pathname)) return send(200, 'text/javascript', assets.get(url.pathname));
    function failure(code, message) {
      if (url.pathname.startsWith('/catalog/') && !url.pathname.includes('.') &&
          request.headers.accept?.includes('text/html')) {
        return send(code, 'text/html', `<!doctype html><html lang="en"><title>${message}</title>
          <main><h1>${message}</h1><a href="/catalog/central">Return to catalog</a></main></html>`);
      }
      return send(code, 'text/plain', message);
    }
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    let view;
    try {
      // Both branches in this fixture are public.
      view = await loadPage(url.pathname, url.search, {authorize: () => true, signal: controller.signal});
    } catch {
      if (!response.destroyed) failure(500, 'Page unavailable');
      return;
    }
    if (response.destroyed) return;
    if (!view) return failure(404, 'Not found');
    const data = JSON.stringify(view);
    if (spa && request.headers.accept === 'application/json') return send(200, 'application/json', data);
    return send(200, 'text/html', `<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="description"><title>Library</title>
      <script type="importmap">${map.text}</script>
      <script type="module" src="/${spa ? 'spa' : 'boot'}.mjs"></script>
      </head><body><div role="status"></div>
      <main tabindex="-1" data-entries="${registry}" data-initial="${encodeURIComponent(data)}"></main></body></html>`);
  });
}

async function visible(page, path, title, branch = 'park') {
  await page.waitForURL(url => url.pathname + url.search === path);
  await page.waitForFunction(expected => document.title === expected &&
    document.activeElement === document.querySelector('main'), title);
  ensure(await page.locator('h1').textContent() === title.split(' ')[0], 'Expected one mounted page');
  ensure(await page.locator('p').first().textContent() === branch, 'Inherited branch');
  ensure(await page.getByRole('status').textContent() === title, 'Current announcement');
  const description = title === 'Catalog' ? branch + ' catalog' : path.split('=')[1] + ' edition';
  ensure(await page.locator('meta[name="description"]').getAttribute('content') === description, 'Current description');
}

async function holdClick(page, pattern, text) {
  let capture;
  const pending = new Promise(resolve => { capture = resolve; });
  await page.route(pattern, capture, {times: 1});
  await page.getByText(text).click();
  return pending;
}

function journey(mode) {
  return {name: mode + ' links, history, reload and direct entry', async run({page, app}) {
    const base = app[mode];
    const requests = [];
    const record = request => requests.push(request);
    page.on('request', record);
    await page.goto(base + catalog);
    await visible(page, catalog, 'Catalog');
    const link = page.getByText('Compact edition');
    const initial = requests.length;
    ensure(await link.getAttribute('href') === book, 'Expected a native URL with leading zeros');
    ensure(!requests.some(r => r.url() === base + app.bookModule || r.resourceType() === 'fetch'),
      'Opening the catalog should neither load Book nor refetch initial props');
    await link.click();
    await visible(page, book, 'Book 00123');
    page.off('request', record);
    ensure(requests.filter(r => r.isNavigationRequest()).length === (mode === 'spa' ? 1 : 2), 'Document count');
    ensure(requests.filter(r => r.resourceType() === 'fetch').length === (mode === 'spa' ? 1 : 0), 'Data count');
    ensure(requests.filter(r => r.url().endsWith('/page-navigation.mjs')).length === (mode === 'spa' ? 1 : 0),
      'Only the SPA needs the navigation runtime');
    if (mode === 'spa') {
      ensure(requests.filter(r => r.url().endsWith('/runtime.mjs')).length === 1, 'Expected a single shared runtime');
      ensure(requests.filter(r => r.url() === base + app.bookModule).length === 1, 'Expected one lazy book import');
    }
    ensure(await page.locator('p').last().textContent() === 'compact', 'Query reaches the component');
    await page.goBack();
    await visible(page, catalog, 'Catalog');
    await page.goForward();
    await visible(page, book, 'Book 00123');
    await page.reload();
    await visible(page, book, 'Book 00123');
    await page.getByText('Catalog').click();
    await visible(page, catalog, 'Catalog');
    await page.goto(base + book);
    await visible(page, book, 'Book 00123');
    const measure = list => ({
      requests:list.length,
      moduleBytes:list.reduce((sum, r) => sum + (app.moduleBytes.get(new URL(r.url()).pathname) ?? 0), 0)
    });
    return {initial:measure(requests.slice(0, initial)), link:measure(requests.slice(initial))};
  }};
}

export const application = {
  name: 'page-navigation',
  async start() {
    const work = temporaryDirectory('pages');
    const servers = [];
    const cleanup = async () => {
      await Promise.all(servers.map(close));
      fs.rmSync(work, {recursive: true, force: true});
    };
    try {
      const built = build(work);
      servers.push(host(built, false), host(built, true));
      const [mpa, spa] = await Promise.all(servers.map(listen));
      const moduleBytes = new Map([...built.assets].map(([file, bytes]) => [file, bytes.length]));
      return {url: mpa, mpa, spa, moduleBytes, bookModule: built.entries.get('book'), allowedOrigins: [spa], close: cleanup};
    } catch (error) {
      await cleanup();
      throw error;
    }
  },
  flows: [
    journey('mpa'), journey('spa'),
    {name: 'HTML and JSON publish the same declared fields', async run({page, app}) {
      const json = await page.request.get(app.spa + book, {headers: {Accept: 'application/json'}});
      ensure(json.ok() && json.headers()['cache-control'] === 'no-store', 'Private response caching');
      const data = await json.text();
      ensure(!data.includes('inventoryNote') && !data.includes('staff-only'), 'Unexpected server data');
      ensure(JSON.parse(data).props.isbn === '00123', 'Expected book data');
      for (const base of [app.mpa, app.spa]) {
        const html = await (await page.request.get(base + book)).text();
        ensure(html.includes('data-initial="' + encodeURIComponent(data) + '"'), 'Initial data should match JSON');
        ensure(!html.includes('staff-only') && !html.includes('inventoryNote'), 'Unexpected HTML data');
        ensure((await page.request.get(base + '/catalog/books/index.server.ts')).status() === 404, 'Private loader');
      }
    }},
    {name: 'invalid destinations never boot a page', async run({page, app}) {
      for (const base of [app.mpa, app.spa]) {
        const missing = await page.goto(base + catalog + '/books/9');
        ensure(missing.status() === 404 && await page.title() === 'Not found', 'Missing document');
        await page.getByText('Return to catalog').click();
        await visible(page, '/catalog/central', 'Catalog', 'central');
        for (const path of [book + '&%66ormat=full', book + '&debug=yes', catalog + '/books/9',
          '/catalog/west', '/catalog/index.eln', '/manifest.json']) {
          const response = await page.request.get(base + path);
          ensure(response.status() === 404 && await response.text() === 'Not found', path);
        }
        ensure((await page.request.post(base + book)).status() === 405, 'Read-only host');
      }
    }},
    {name: 'a superseded SPA request cannot publish or add history', async run({page, app}) {
      await page.goto(app.spa + catalog);
      await visible(page, catalog, 'Catalog');
      const length = await page.evaluate(() => history.length);
      const aborted = page.waitForEvent('requestfailed', request => request.url() === app.spa + book);
      const route = await holdClick(page, app.spa + book, 'Compact edition');
      await page.getByText('Full edition').click();
      await visible(page, book.replace('compact', 'full'), 'Book 00123');
      await route.continue();
      await aborted;
      ensure(await page.locator('p').last().textContent() === 'full', 'Only the latest result should mount');
      ensure(await page.evaluate(() => history.length) === length + 1, 'Only one history entry');
    }},
    {name: 'a late module cannot overwrite a newer page', async run({page, app}) {
      await page.goto(app.spa + catalog);
      await visible(page, catalog, 'Catalog');
      const module = await holdClick(page, app.spa + app.bookModule, 'Compact edition');
      await page.getByText('Central branch').click();
      await visible(page, '/catalog/central', 'Catalog', 'central');
      await module.continue();
      await page.evaluate(async url => { await import(url); }, app.bookModule);
      await visible(page, '/catalog/central', 'Catalog', 'central');
      await page.goBack();
      await visible(page, catalog, 'Catalog');
    }},
    {name: 'opening a new tab leaves the SPA in place', async run({page, app}) {
      await page.goto(app.spa + catalog);
      await visible(page, catalog, 'Catalog');
      const popup = page.context().waitForEvent('page');
      await page.getByText('Compact edition').click({modifiers: ['ControlOrMeta']});
      const tab = await popup;
      await visible(tab, book, 'Book 00123');
      await tab.close();
      ensure(page.url() === app.spa + catalog && await page.title() === 'Catalog', 'Original tab unchanged');
    }},
    {name: 'disposing the controller stops pending work and removes click interception', async run({page, app}) {
      await page.goto(app.mpa + catalog);
      await visible(page, catalog, 'Catalog');
      const result = await page.evaluate(async () => {
        const {startPageNavigation} = await import('/page-navigation.mjs');
        const root = document.querySelector('main');
        const link = root.querySelector('a');
        let release, active, published = false;
        const router = startPageNavigation({root, prepare({signal}) {
          active = signal;
          return new Promise(resolve => { release = () => resolve(() => { published = true; }); });
        }});
        const before = history.length;
        link.click();
        router.dispose();
        release();
        await Promise.resolve();
        let intercepted;
        root.addEventListener('click', event => {
          intercepted = event.defaultPrevented;
          event.preventDefault();
        }, {once:true});
        link.click();
        return active.aborted && !published && history.length === before && !intercepted;
      });
      ensure(result, 'Disposed navigation must leave the page and its links alone');
    }},
    {name: 'a failed data request falls back to the destination document', async run({page, app}) {
      await page.goto(app.spa + catalog);
      await visible(page, catalog, 'Catalog');
      await page.route(app.spa + book, route => route.fulfill({status: 503}), {times: 1});
      const response = page.waitForResponse(r => r.url() === app.spa + book && r.request().isNavigationRequest());
      await page.getByText('Compact edition').click();
      ensure((await response).ok(), 'Expected a new document');
      await visible(page, book, 'Book 00123');
    }}
  ]
};
