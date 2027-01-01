// The app from examples/assets: a stylesheet package, the Inter web font, the
// lucide icon font and an SVG imported as a URL, all from the build, plus a
// module pinned from a local CDN and an unpinned vendor script from it. The
// test adds a local stylesheet after the CDN theme, so the theme applies
// between the application's own rules.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createProjectPreview} from '../../src/project-preview.mjs';
import {lockProject} from '../../src/lock-project.mjs';
import {close, ensure, examples, expectRestrictiveCsp, listen, temporaryDirectory} from './harness.mjs';

const home = path.join(examples, 'assets');
const placeholder = 'http://127.0.0.1:4393';

// A CDN that serves whatever its routes hold at the moment of the request.
export async function cdn() {
  const host = {routes: {
    '/greet@1/greet.js': 'import {upper} from "./upper.js";\nexport default name => "Hello, " + upper(name);\n',
    '/greet@1/upper.js': 'export const upper = text => text.toUpperCase();\n',
    '/vendor/sdk.js': 'window.vendorSdk = {ready: true};\n',
    '/theme@1/theme.css': '.assets { --cdn-theme: loaded; --cascade-early: theme; --cascade-late: theme; }\n',
  }};
  host.server = http.createServer((request, response) => {
    const body = host.routes[request.url];
    if (body === undefined) { response.writeHead(404); response.end(); return; }
    // Module scripts from another origin need CORS.
    const type = request.url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    response.writeHead(200, {'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'});
    response.end(body);
  });
  host.origin = await listen(host.server);
  return host;
}

export const application = {
  name: 'assets',
  async start() {
    const work = temporaryDirectory('assets');
    const host = await cdn();
    const project = path.join(work, 'project');
    fs.mkdirSync(project);
    for (const file of ['App.eln', 'app.css', 'logo.svg', 'cdn.d.ts', 'package.json'])
      fs.writeFileSync(path.join(project, file), fs.readFileSync(path.join(home, file), 'utf8').replaceAll(placeholder, host.origin));
    // app.css is imported before the CDN theme and after.css after it; all
    // three set the same properties with the same specificity.
    fs.appendFileSync(path.join(project, 'app.css'), '\n.assets { --cascade-early: local; --cascade-late: local; }\n');
    fs.writeFileSync(path.join(project, 'after.css'), '.assets { --cascade-late: after; }\n');
    const theme = 'import "' + host.origin + '/theme@1/theme.css";';
    const source = fs.readFileSync(path.join(project, 'App.eln'), 'utf8');
    ensure(source.includes(theme), 'The example should import the CDN theme');
    fs.writeFileSync(path.join(project, 'App.eln'), source.replace(theme, theme + '\nimport "./after.css";'));
    // Packages resolve from Elnor's own node_modules, as for the other examples.
    fs.symlinkSync(path.join(examples, '..', 'node_modules'), path.join(project, 'node_modules'), 'junction');
    fs.writeFileSync(path.join(project, 'elnor.json'), JSON.stringify({version: 1, types: ['./cdn.d.ts'], origins: {script: [host.origin], style: [host.origin]},
      unpinned: [{url: host.origin + '/vendor/sdk.js', type: 'script', reason: 'The vendor publishes no versioned files'}]}));
    const entry = path.join(project, 'App.eln');
    const locked = await lockProject([entry]);
    ensure(locked.errors.length === 0, 'lock:project failed: ' + JSON.stringify(locked.errors));
    const outputDir = path.join(work, 'site');
    buildSurfaceProject(entry, {outputDir, checkOutputDir: path.join(work, 'check')});
    const server = createProjectPreview({outputDir, expectedEntry: entry});
    const url = await listen(server);
    return {
      url, host, allowedOrigins: [host.origin],
      async close() {
        await Promise.all([close(server), close(host.server)]);
        fs.rmSync(work, {recursive: true, force: true});
      },
    };
  },
  flows: [
    {name: 'the font, the icons and the stylesheets render under the policy', async run({page, app}) {
      const requested = [];
      page.on('request', request => requested.push(request.url()));
      expectRestrictiveCsp(await page.goto(app.url));
      await page.getByRole('heading', {name: 'Assets', exact: true}).waitFor();
      const fonts = await page.evaluate(async () => {
        await document.fonts.load('16px Inter');await document.fonts.load('16px lucide', '');await document.fonts.ready;
        const icon = getComputedStyle(document.querySelector('.icon-star'), '::before');
        return {inter: document.fonts.check('16px Inter'), lucide: [...document.fonts].some(face => face.family.replace(/"/g, '') === 'lucide' && face.status === 'loaded'),
          family: getComputedStyle(document.querySelector('h1')).fontFamily, icon: icon.content, iconFamily: icon.fontFamily,
          boxSizing: getComputedStyle(document.body).boxSizing};
      });
      ensure(fonts.inter && /Inter/.test(fonts.family), 'Inter should load from the build: ' + JSON.stringify(fonts));
      ensure(fonts.lucide && /lucide/.test(fonts.iconFamily) && fonts.icon !== 'none', 'The lucide icon should render: ' + JSON.stringify(fonts));
      ensure(fonts.boxSizing === 'border-box', 'modern-normalize should apply: ' + JSON.stringify(fonts));
      const fontRequests = requested.filter(url => /\.(?:woff2?|ttf)(?:\?|$)/.test(url));
      ensure(fontRequests.length > 0 && fontRequests.every(url => url.startsWith(app.url + '/builds/')), 'Fonts should come from the build: ' + fontRequests.join(', '));
    }},
    {name: 'an imported SVG gives a URL that loads under the policy', async run({page}) {
      const logo = await page.locator('p.logo').textContent();
      const width = await page.evaluate(async url => {
        const image = new Image();image.src = url;await image.decode();return image.naturalWidth;
      }, logo);
      ensure(width === 32, 'The logo should load from its URL: ' + logo);
    }},
    {name: 'a pinned CDN module runs and an unpinned vendor script runs', async run({page, app}) {
      ensure(await page.locator('p.greeting').textContent() === 'Hello, ELNOR', 'The CDN module should greet');
      const html = await (await page.request.get(app.url + '/')).text();
      ensure(html.includes('"' + app.host.origin + '/greet@1/upper.js":"sha384-'), 'The import map should pin the CDN module the greeting imports');
      ensure(await page.evaluate(() => window.vendorSdk?.ready === true), 'The unpinned vendor script should run');
      const theme = await page.evaluate(() => getComputedStyle(document.querySelector('main.assets')).getPropertyValue('--cdn-theme').trim());
      ensure(theme === 'loaded', 'The pinned CDN stylesheet should apply: ' + theme);
      ensure(html.includes('href="' + app.host.origin + '/theme@1/theme.css" integrity="sha384-'), 'The CDN stylesheet should be linked with integrity');
    }},
    {name: 'the CDN theme applies between the local stylesheets imported around it', async run({page, app}) {
      const cascade = await page.evaluate(() => {
        const style = getComputedStyle(document.querySelector('main.assets'));
        return {early: style.getPropertyValue('--cascade-early').trim(), late: style.getPropertyValue('--cascade-late').trim()};
      });
      ensure(cascade.early === 'theme', 'The theme should override the rule imported before it: ' + JSON.stringify(cascade));
      ensure(cascade.late === 'after', 'The rule imported after the theme should override it: ' + JSON.stringify(cascade));
      const html = await (await page.request.get(app.url + '/')).text();
      const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(match => match[1]);
      const theme = links.indexOf(app.host.origin + '/theme@1/theme.css');
      ensure(theme > 0 && theme < links.length - 1 && links.every((href, index) => index === theme || href.startsWith('/builds/')),
        'The page should link a build stylesheet on each side of the theme: ' + links.join(', '));
    }},
    {name: 'a CDN module whose bytes changed after locking is refused', async run({page, app}) {
      const messages = [];
      page.on('console', message => messages.push(message.text()));
      app.host.routes['/greet@1/upper.js'] = 'export const upper = text => "tampered";\n';
      await page.reload();
      await page.waitForTimeout(1500);
      ensure(await page.locator('p.greeting').count() === 0, 'The application must not run with a changed CDN module');
      ensure(messages.some(text => /integrity/i.test(text)), 'The browser should report the integrity failure: ' + messages.join(' | '));
    }},
  ],
};
