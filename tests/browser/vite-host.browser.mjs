import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {lockProject} from '../../src/lock-project.mjs';
import {cdn} from './assets.browser.mjs';
import {close as closeServer, ensure, examples, expectRestrictiveCsp, root} from './harness.mjs';

const read = file => fs.readFileSync(file, 'utf8');
const button = (page, name) => page.getByRole('button', {name, exact: true});
const listenUrl = server => 'http://127.0.0.1:' + server.httpServer.address().port + '/guide/';

async function exercise(page, url) {
  const policy = expectRestrictiveCsp(await page.goto(url));
  const map = await page.locator('script[type="importmap"]').textContent();
  ensure(policy.includes('sha256-' + createHash('sha256').update(map).digest('base64')), 'Missing map hash');
  await page.getByText('Was this helpful?', {exact: true}).waitFor();
  await button(page, 'Yes').click();
  await page.getByText('Marked helpful', {exact: true}).waitFor();
  ensure(await page.textContent('output') === 'Thanks for the feedback.', 'The host should receive the event');
  const loaded = await page.evaluate(async () => {
    const [inter, icons] = await Promise.all(['Inter', 'lucide'].map(font => document.fonts.load('16px ' + font)));
    return inter.length && icons.length && getComputedStyle(document.querySelector('.icon-compass'), '::before').content !== 'none';
  });
  ensure(loaded, 'Inter and the compass icon must load');
}

export const application = {
  name: 'vite-host',
  async start() {
    const {build, createServer, preview} = await import('vite');
    const scratch = path.join(root, '.elnor');
    fs.mkdirSync(scratch, {recursive: true});
    // Keep the same relative config imports and package lookup as the example.
    const work = fs.mkdtempSync(path.join(scratch, 'vite-matrix-'));
    const config = {root: work, logLevel: 'silent'};
    const network = {host: '127.0.0.1', port: 0};
    let dev, site, host;
    async function close() {
      await Promise.all([dev?.close(), site?.close(), host && closeServer(host.server)]);
      fs.rmSync(work, {recursive: true, force: true});
    }
    try {
      const example = path.join(examples, 'vite-host');
      for (const file of fs.readdirSync(example, {withFileTypes: true})) {
        if (file.isFile()) fs.copyFileSync(path.join(example, file.name), path.join(work, file.name));
      }
      const entry = path.join(work, 'App.eln');
      const cli = buildSurfaceProject(entry, {outputDir: path.join(work, 'cli'), checkOutputDir: path.join(work, 'check')});
      await build(config);
      const manifest = JSON.parse(read(cli.manifest));
      const publication = JSON.parse(read(path.join(work, 'dist/elnor/host.json')));
      for (const {file, sha256} of manifest.files) {
        const output = path.join(work, 'dist/elnor', file.replace(manifest.buildId, publication.buildId));
        ensure(createHash('sha256').update(fs.readFileSync(output)).digest('hex') === sha256, 'CLI/Vite mismatch: ' + file);
      }
      site = await preview({...config, preview: network});
      dev = await createServer({...config, server: network});
      await dev.listen();
      const url = listenUrl(site), development = listenUrl(dev);
      host = await cdn();
      return {url, development, allowedOrigins: [new URL(development).origin, host.origin], work, entry, host, close};
    } catch (error) {
      await close();
      throw error;
    }
  },
  flows: [
    {name: 'production preserves the CLI output, event, fonts and CSP', async run({app, page}) {
      await exercise(page, app.url);
    }},
    {name: 'development uses the same host contract and rejects a modified module', async run({app, page, context, takePageErrors}) {
      await exercise(page, app.development);
      const map = JSON.parse(await page.locator('script[type="importmap"]').textContent());
      const target = new URL(map.imports['/guide/elnor/entry.mjs'], app.development).href;
      const altered = await context.newPage();
      const refused = altered.waitForEvent('console', {
        predicate: msg => /integrity/i.test(msg.text()) && msg.text().includes(target)
      });
      await altered.route(target, route => route.fulfill({
        contentType: 'text/javascript', body: 'export function mount(){document.body.textContent="modified"}'
      }));
      await Promise.all([altered.goto(app.development), refused]);
      ensure(await altered.locator('.feedback').count() === 0, 'The modified module must not mount');
      await altered.close();
      for (const message of await takePageErrors()) {
        ensure(message.includes(target), 'Unexpected error: ' + message);
      }
    }},
    {name: 'a broken edit leaves a working page with a diagnostic until corrected', async run({app, page}) {
      const original = read(app.entry);
      const alert = page.getByRole('alert').filter({hasText: 'TS2304'});
      fs.writeFileSync(app.entry, original.replace('p question', 'p missingQuestion'));
      await alert.waitFor();
      await button(page, 'No').click();
      ensure(await page.textContent('output') === 'We will review this section.', 'The page must stay usable');
      await page.reload();
      await alert.waitFor();
      fs.writeFileSync(app.entry, original.replace('"Yes"', '"Absolutely"'));
      await button(page, 'Absolutely').waitFor();
      ensure(await alert.count() === 0, 'The error must disappear');
    }},
    {name: 'TypeScript and stylesheet edits rebuild the imported component', async run({app, page}) {
      const label = path.join(app.work, 'label.ts');
      const loaded = page.waitForEvent('load');
      fs.writeFileSync(label, read(label).replace('Marked helpful', 'Saved'));
      await loaded;
      await button(page, 'Absolutely').click();
      await page.getByText('Saved', {exact: true}).waitFor();
      fs.appendFileSync(path.join(app.work, 'guide.css'), '\n.feedback { outline: 2px dotted black; }');
      await page.waitForFunction(() => {
        const node = document.querySelector('.feedback');
        return node && getComputedStyle(node).outlineStyle === 'dotted';
      });
    }},
    {name: 'pinned CDN scripts and styles remain protected after a live edit', async run({app, page, takePageErrors}) {
      const {origin, routes} = app.host;
      const script = origin + '/greet@1/greet.js';
      const style = origin + '/theme@1/theme.css';
      routes['/theme@1/theme.css'] = '.feedback { --cdn-theme: ready; }';
      fs.writeFileSync(path.join(app.work, 'cdn.d.ts'),
        'declare module "' + script + '" { export default function greet(value: string): string; }');
      fs.writeFileSync(path.join(app.work, 'elnor.json'), JSON.stringify({
        version: 1, types: ['./cdn.d.ts'], origins: {script: [origin], style: [origin]}
      }));
      const source = read(app.entry).replace('p question', 'p greet(question)');
      fs.writeFileSync(app.entry, 'import greet from "' + script + '";\nimport "' + style + '";\n' + source);
      const lock = await lockProject([app.entry]);
      ensure(lock.errors.length === 0, JSON.stringify(lock.errors));
      await page.getByText('Hello, WAS THIS HELPFUL?', {exact: true}).waitFor({timeout: 30000});
      const themed = () => page.locator('.feedback').evaluate(el => getComputedStyle(el).getPropertyValue('--cdn-theme').trim());
      ensure(await themed() === 'ready', 'The pinned stylesheet must apply');
      routes['/theme@1/theme.css'] = '.feedback { --cdn-theme: changed; }';
      const blocked = url => page.waitForEvent('console', {
        predicate: msg => /integrity/i.test(msg.text()) && msg.text().includes(url)
      });
      await Promise.all([blocked(style), page.reload()]);
      ensure(await themed() === '', 'The changed stylesheet must not apply');
      routes['/greet@1/upper.js'] = 'export const upper = () => "changed";';
      await Promise.all([blocked(origin + '/greet@1/upper.js'), page.reload()]);
      ensure(await page.locator('.feedback').count() === 0, 'The changed dependency must block mounting');
      for (const message of await takePageErrors()) {
        ensure(/imported module/.test(message), 'Unexpected error: ' + message);
      }
    }}
  ]
};
