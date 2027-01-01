// The feedback widget from examples/embedded-widget, mounted twice by a page
// written by hand, which keeps its own markup, styles and CSP. The page
// integrates the build the documented way: host.html pasted into its <head>,
// host.json's policy merged into its own, and /widget/entry.mjs imported.
import fs from 'node:fs';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {close, createSite, ensure, examples, hostCsp, listen, temporaryDirectory} from './harness.mjs';

const home = path.join(examples, 'embedded-widget');
const pageScript = '<script type="module" src="/page.mjs"></script>';
const nonce = 'elnor-host-nonce';

// The page's own policy plus what host.json says the widget needs.
function mergePolicy(policy, additions) {
  const directives = policy.split('; ').map(item => item.split(' '));
  for (const [name, sources] of Object.entries(additions)) {
    let directive = directives.find(([key]) => key === name);
    if (!directive) directives.splice(directives.length - 4, 0, directive = [name]);
    if (directive[1] === "'none'") directive.splice(1, 1);
    for (const source of sources) if (!directive.includes(source)) directive.push(source);
  }
  return directives.map(item => item.join(' ')).join('; ');
}

// Everything the page wrote itself, with the widget placeholders emptied.
const hostMarkup = page => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  for (const element of copy.querySelectorAll('.widget')) element.replaceChildren();
  copy.querySelector('#answers').textContent = '';
  return copy.innerHTML;
});
const widget = (page, index) => page.locator('.widget').nth(index);

export const application = {
  name: 'embedded-widget',
  async start() {
    const work = temporaryDirectory('embedded-widget');
    const site = path.join(work, 'site');
    const built = buildSurfaceProject(path.join(home, 'FeedbackWidget.eln'),
      {outputDir: path.join(site, 'widget'), checkOutputDir: path.join(work, 'check'), base: '/widget/'});
    const page = fs.readFileSync(path.join(home, 'page.html'), 'utf8');
    ensure(page.includes(pageScript), 'The example page should load page.mjs as a module');
    // What an author does: paste host.html before the page's own module script.
    fs.writeFileSync(path.join(site, 'index.html'), page.replace(pageScript, fs.readFileSync(built.host.html, 'utf8') + pageScript));
    fs.writeFileSync(path.join(site, 'bare.html'), page);
    for (const file of ['page.css', 'page.mjs']) fs.copyFileSync(path.join(home, file), path.join(site, file));
    const csp = mergePolicy(hostCsp(), JSON.parse(fs.readFileSync(built.host.json, 'utf8')).policy);
    const server = createSite(site, {csp});
    const url = await listen(server);
    // A page whose server sets a nonce puts it on the import map instead of
    // adding the map's hash, so its policy does not change between builds.
    const additions = JSON.parse(fs.readFileSync(built.host.json, 'utf8'));
    const withNonce = {...additions.policy, 'script-src': additions.policy['script-src'].filter(source => source !== additions.importMap.sha256).concat("'nonce-" + nonce + "'")};
    const nonceCsp = mergePolicy(hostCsp(), withNonce);
    const fragment = fs.readFileSync(built.host.html, 'utf8').replace('<script type="importmap">', '<script type="importmap" nonce="' + nonce + '">');
    fs.writeFileSync(path.join(site, 'nonce.html'), page.replace(pageScript, fragment + pageScript));
    const nonceServer = createSite(site, {csp: nonceCsp});
    const nonceUrl = await listen(nonceServer);
    return {url, csp, nonceUrl, nonceCsp, site, entryOutput: built.entryOutput, allowedOrigins: [nonceUrl],
      async close() { await Promise.all([close(server), close(nonceServer)]); fs.rmSync(work, {recursive: true, force: true}); }};
  },
  flows: [
    {name: 'two widgets mount through the stable entry without changing the page', async run({page, app, context}) {
      const blank = await context.newPage();
      await blank.route('**/page.mjs', route => route.fulfill({contentType: 'text/javascript', body: ''}));
      await blank.goto(app.url + '/bare.html');
      const before = await hostMarkup(blank);
      // Taken from a page that never loads the widget or its stylesheet.
      const heading = await blank.locator('h1').evaluate(element => getComputedStyle(element).color);
      await blank.close();
      const requested = [];
      page.on('request', request => requested.push(new URL(request.url()).pathname));
      const response = await page.goto(app.url);
      ensure(response.headers()['content-security-policy'] === app.csp, 'The page should send its own CSP plus host.json\'s additions');
      await widget(page, 1).getByText('Was this summary clear?', {exact: true}).waitFor();
      ensure(await widget(page, 0).getByText('Did the install steps work?', {exact: true}).count() === 1, 'Each widget gets its own props');
      ensure(await hostMarkup(page) === before, 'Mounting must not change the markup around the widgets');
      ensure(await page.locator('h1').evaluate(element => getComputedStyle(element).color) === heading, 'The page keeps its heading style');
      ensure(await page.locator('.feedback').count() === 2, 'Expected one widget per placeholder');
      ensure(!requested.includes('/widget/entry.mjs'), 'The import map should send the stable entry to the build: ' + requested.join(', '));
    }},
    {name: 'the widget stylesheet applies to the widgets', async run({page}) {
      const styles = await page.locator('.feedback').evaluateAll(elements => elements.map(element => getComputedStyle(element).outlineStyle));
      ensure(styles.length === 2 && styles.every(style => style === 'dashed'), 'widget.css should apply to each widget: ' + styles.join(', '));
    }},
    {name: 'each widget keeps its own state and reports to the page', async run({page}) {
      await widget(page, 0).getByRole('button', {name: 'Yes', exact: true}).click();
      await widget(page, 0).getByText('Thanks, glad it helped.', {exact: true}).waitFor();
      ensure(await widget(page, 1).getByText('No answer yet', {exact: true}).count() === 1, 'The other widget is untouched');
      await widget(page, 1).getByRole('button', {name: 'No', exact: true}).click();
      await widget(page, 1).getByText('Thanks, we will improve this page.', {exact: true}).waitFor();
      await page.getByRole('status').filter({hasText: 'Answers: yes, no'}).waitFor();
    }},
    {name: 'disposing removes only the widgets', async run({page}) {
      await page.getByRole('button', {name: 'Remove feedback', exact: true}).click();
      await page.getByRole('status').filter({hasText: 'Feedback removed'}).waitFor();
      ensure(await page.locator('.feedback').count() === 0, 'Disposing should remove the widgets');
      ensure(await page.locator('.widget').count() === 2, 'The placeholders belong to the page and stay');
      ensure(await page.locator('.widget').evaluateAll(elements => elements.every(element => element.childNodes.length === 0)),
        'Disposing should leave the placeholders empty');
      ensure(await page.getByRole('heading', {name: 'Changes', exact: true}).count() === 1, 'The page content stays');
    }},
    {name: 'a page with a nonce on the import map needs no hash in its policy', async run({page, app}) {
      const response = await page.goto(app.nonceUrl + '/nonce.html');
      ensure(response.headers()['content-security-policy'] === app.nonceCsp && !app.nonceCsp.includes("'sha256-"), 'The policy should carry the nonce, not the hash');
      await widget(page, 1).getByText('Was this summary clear?', {exact: true}).waitFor();
      ensure(await page.locator('.feedback').count() === 2, 'Both widgets should mount with the nonce');
    }},
    {name: 'a changed build module is refused', async run({page, app}) {
      const messages = [];
      page.on('console', message => messages.push(message.text()));
      const module = '**/widget/' + app.entryOutput;
      const original = fs.readFileSync(path.join(app.site, 'widget', ...app.entryOutput.split('/')), 'utf8');
      await page.route(module, route => route.fulfill({contentType: 'text/javascript', body: original + '\n// changed\n'}));
      await page.goto(app.url);
      await page.waitForTimeout(1500);
      await page.unroute(module);
      ensure(await page.locator('.feedback').count() === 0, 'The widget must not mount from a changed module');
      ensure(messages.some(text => /integrity/i.test(text)), 'The browser should report the integrity failure: ' + messages.join(' | '));
    }},
    {name: 'a page without the fragment fails loudly', async run({page, app, takePageErrors}) {
      const requested = [];
      page.on('request', request => requested.push(new URL(request.url()).pathname));
      await page.goto(app.url + '/bare.html');
      await page.waitForTimeout(1000);
      const errors = await takePageErrors();
      ensure(requested.includes('/widget/entry.mjs'), 'Without the import map the page loads the guard');
      ensure(errors.some(text => text.includes('ELN-HOST-ENTRY')), 'The guard should name the cause: ' + errors.join(' | '));
      ensure(await page.locator('.feedback').count() === 0, 'Nothing mounts without the fragment');
    }},
  ],
};
