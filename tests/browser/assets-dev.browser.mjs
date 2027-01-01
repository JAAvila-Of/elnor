// The development server in hot mode, with a local module and two stylesheets
// of the project's own around a pinned CDN theme. Editing only the CSS swaps
// the stylesheet that changed in the open page, which keeps its state.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createProjectDev} from '../../src/project-dev.mjs';
import {lockProject} from '../../src/lock-project.mjs';
import {close, ensure, expectRestrictiveCsp, listen, temporaryDirectory} from './harness.mjs';

const component = origin => `import "./app.css";
import "${origin}/theme@1/theme.css";
import "./after.css";
import {title} from "./title.ts";

component Counter() {
  state count: number = 0;

  action add() {
    count = count + 1;
  }

  ui {
    main class=("styled") {
      h1 title
      p class=("count") count
      button "Add" => add()
    }
  }
}
`;

// A CDN that serves the theme, as assets.browser.mjs does.
async function cdn() {
  const theme = '.styled h1 { color: rgb(0, 200, 0); }\n';
  const server = http.createServer((request, response) => {
    if (request.url !== '/theme@1/theme.css') { response.writeHead(404); response.end(); return; }
    response.writeHead(200, {'Content-Type': 'text/css; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'});
    response.end(theme);
  });
  return {server, origin: await listen(server)};
}

const styleOf = page => page.evaluate(() => {
  const style = getComputedStyle(document.querySelector('h1'));
  return {color: style.color, background: style.backgroundColor};
});
const ownLinks = page => page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')]
  .map(link => ({id: link.id, href: link.getAttribute('href'), integrity: link.getAttribute('integrity'), media: link.getAttribute('media')})));

// A build stylesheet's URL is /builds/<build>/.elnor-assets/<content-hashed file>.
const ownHref = /^\/builds\/([^/]+)\/\.elnor-assets\/(app-[A-Za-z0-9]+\.css)$/;
const buildOf = link => ownHref.exec(link.href)?.[1];
const fileOf = link => ownHref.exec(link.href)?.[2];
// Every own segment moved to one new build, in its place, with its integrity;
// the theme between them stayed.
function expectMoved(before, after) {
  const detail = JSON.stringify(after);
  ensure(after.length === 3, 'The previous stylesheets should be removed: ' + detail);
  ensure(after[1].href === before[1].href, 'The theme should stay in its place: ' + detail);
  const build = buildOf(after[0]);
  ensure(build && build !== buildOf(before[0]) && buildOf(after[2]) === build, 'Every segment should point at the new build: ' + detail);
  for (const [link, index] of [[after[0], 0], [after[2], 1]]) {
    ensure(link.id === 'project-build-style-' + index && link.media === null && /^sha384-[A-Za-z0-9+/]{64}$/.test(link.integrity ?? ''),
      'Each moved segment should carry its integrity: ' + detail);
  }
}

export const application = {
  name: 'assets-dev',
  async start() {
    const work = temporaryDirectory('assets-dev');
    const host = await cdn();
    const project = path.join(work, 'project');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'package.json'), '{"private":true,"type":"module"}');
    fs.writeFileSync(path.join(project, 'elnor.json'), JSON.stringify({version: 1, origins: {style: [host.origin]}}));
    // app.css comes before the theme, which overrides its color; after.css
    // comes after it.
    fs.writeFileSync(path.join(project, 'app.css'), '.styled h1 { color: rgb(200, 0, 0); background-color: rgb(1, 1, 1); }\n');
    fs.writeFileSync(path.join(project, 'after.css'), '.styled h1 { background-color: rgb(10, 10, 10); }\n');
    fs.writeFileSync(path.join(project, 'title.ts'), 'export const title: string = "Styles";\n');
    const entry = path.join(project, 'Counter.eln');
    fs.writeFileSync(entry, component(host.origin));
    const locked = await lockProject([entry]);
    ensure(locked.errors.length === 0, 'lock:project failed: ' + JSON.stringify(locked.errors));
    const dev = createProjectDev({entry, outputDir: path.join(work, 'out'), checkOutputDir: path.join(work, 'check'), watchDir: project, intervalMs: 100, hot: true});
    ensure(dev.status().state === 'ready', 'The first development build should succeed: ' + JSON.stringify(dev.status().error));
    dev.start();
    const url = await listen(dev.server);
    return {
      url, project, allowedOrigins: [host.origin],
      async close() {
        dev.stop();
        await Promise.all([close(dev.server), close(host.server)]);
        fs.rmSync(work, {recursive: true, force: true});
      },
    };
  },
  flows: [
    {name: 'a stylesheet edit moves every segment to the new build and keeps state', async run({page, app}) {
      // The page tells each status check which build's modules it runs.
      const polled = page.waitForRequest(request => request.url().includes('/.elnor/dev/status?'));
      expectRestrictiveCsp(await page.goto(app.url));
      await page.getByRole('heading', {name: 'Styles', exact: true}).waitFor();
      const opened = await page.locator('#project-dev-reload').getAttribute('data-build');
      ensure(new URL((await polled).url()).searchParams.get('opened') === opened, 'The status check should name the build the page opened with');
      const first = await styleOf(page);
      ensure(first.color === 'rgb(0, 200, 0)' && first.background === 'rgb(10, 10, 10)', 'The theme and the later stylesheet should apply: ' + JSON.stringify(first));
      await page.getByRole('button', {name: 'Add', exact: true}).click();
      await page.getByRole('button', {name: 'Add', exact: true}).click();
      await page.waitForFunction(() => document.querySelector('p.count').textContent === '2');
      // A page that reloads loses this marker.
      await page.evaluate(() => { window.__elnorSamePage = true; });
      const before = await ownLinks(page);
      ensure(before.length === 3 && before[0].id === 'project-build-style-0' && before[2].id === 'project-build-style-1',
        'The page should link both segments around the theme: ' + JSON.stringify(before));

      // The segment after the theme.
      fs.writeFileSync(path.join(app.project, 'after.css'), '.styled h1 { background-color: rgb(20, 20, 20); }\n');
      await page.waitForFunction(() => getComputedStyle(document.querySelector('h1')).backgroundColor === 'rgb(20, 20, 20)', undefined, {timeout: 15000});
      ensure(await page.evaluate(() => window.__elnorSamePage === true), 'The page must not reload');
      ensure(await page.locator('p.count').textContent() === '2', 'The counter should keep its state');
      const after = await ownLinks(page);
      expectMoved(before, after);
      ensure(fileOf(after[0]) === fileOf(before[0]) && fileOf(after[2]) !== fileOf(before[2]),
        'Only the edited segment should have new bytes: ' + JSON.stringify(after));
      ensure((await styleOf(page)).color === 'rgb(0, 200, 0)', 'The theme should still apply');

      // The segment before the theme: its color stays under the theme.
      fs.writeFileSync(path.join(app.project, 'app.css'), '.styled h1 { color: rgb(0, 0, 200); background-color: rgb(1, 1, 1); }\n.count { color: rgb(0, 0, 210); }\n');
      await page.waitForFunction(() => getComputedStyle(document.querySelector('p.count')).color === 'rgb(0, 0, 210)', undefined, {timeout: 15000});
      ensure(await page.evaluate(() => window.__elnorSamePage === true), 'The page must not reload');
      ensure(await page.locator('p.count').textContent() === '2', 'The counter should keep its state');
      const last = await ownLinks(page);
      expectMoved(after, last);
      ensure(fileOf(last[0]) !== fileOf(after[0]) && fileOf(last[2]) === fileOf(after[2]),
        'Only the edited segment should have new bytes: ' + JSON.stringify(last));
      const final = await styleOf(page);
      ensure(final.color === 'rgb(0, 200, 0)' && final.background === 'rgb(20, 20, 20)', 'The cascade should keep its order: ' + JSON.stringify(final));
    }},
    {name: 'a moved stylesheet that fails its integrity or fails to load reloads the page', async run({page, app}) {
      // Serves the first new build stylesheet the swap requests through
      // tamper; every other request, the reloaded page's included, goes
      // through unchanged.
      async function expectReload(tamper, background) {
        await page.goto(app.url);
        await page.getByRole('heading', {name: 'Styles', exact: true}).waitFor();
        await page.evaluate(() => { window.__elnorSamePage = true; });
        const served = new Set((await ownLinks(page)).map(link => link.href));
        let tampered;
        const own = url => ownHref.test(url.pathname);
        const handler = async route => {
          const href = new URL(route.request().url()).pathname;
          if (served.has(href) || tampered) { await route.continue(); return; }
          tampered = href;
          await tamper(route);
        };
        await page.route(own, handler);
        const reloaded = page.waitForEvent('load', {timeout: 15000});
        fs.writeFileSync(path.join(app.project, 'after.css'), `.styled h1 { background-color: ${background}; }\n`);
        try {
          await reloaded;
        } catch {
          throw Error('The page should reload when a moved stylesheet fails (' + (tampered ?? 'no stylesheet was requested') + ')');
        } finally {
          await page.unroute(own, handler);
        }
        ensure(tampered, 'The swap should have requested a new build stylesheet');
        ensure(await page.evaluate(() => window.__elnorSamePage) === undefined, 'The page should have reloaded');
        await page.getByRole('heading', {name: 'Styles', exact: true}).waitFor();
      }
      // Bytes that differ from the ones the integrity names.
      await expectReload(async route => {
        const response = await route.fetch();
        await route.fulfill({response, body: (await response.text()) + '\n.styled h1 { color: rgb(1, 2, 3); }\n'});
      }, 'rgb(30, 30, 30)');
      // A stylesheet that does not load.
      await expectReload(route => route.fulfill({status: 404, contentType: 'text/plain', body: 'Not found'}), 'rgb(40, 40, 40)');
    }},
  ],
};
