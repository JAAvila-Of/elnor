// The app from examples/component-imports: components imported by name
// through ui/index.ts with an alias, an `export *` chain, a function from the
// same index and an index stylesheet.
import fs from 'node:fs';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createProjectPreview} from '../../src/project-preview.mjs';
import {close, ensure, examples, expectRestrictiveCsp, listen, temporaryDirectory} from './harness.mjs';

const entry = path.join(examples, 'component-imports', 'App.eln');
const marker = (page, selector, name) => page.evaluate(([selector, name]) =>
  getComputedStyle(document.querySelector(selector)).getPropertyValue(name).trim(), [selector, name]);

export const application = {
  name: 'component-imports',
  async start() {
    const work = temporaryDirectory('component-imports');
    const outputDir = path.join(work, 'site');
    buildSurfaceProject(entry, {outputDir, checkOutputDir: path.join(work, 'check')});
    const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
    const server = createProjectPreview({outputDir, expectedEntry: entry});
    const url = await listen(server);
    return {
      url, manifest, outputDir,
      async close() {
        await close(server);
        fs.rmSync(work, {recursive: true, force: true});
      },
    };
  },
  flows: [
    {name: 'components imported by name render with typed props', async run({page, app}) {
      const requested = [];
      page.on('request', request => requested.push(request.url()));
      expectRestrictiveCsp(await page.goto(app.url));
      await page.getByRole('heading', {name: 'Component imports', exact: true}).waitFor();
      await page.getByRole('button', {name: 'Press', exact: true}).waitFor();
      await page.getByRole('heading', {name: 'Name', exact: true}).waitFor();
      await page.getByText('Saved by the field', {exact: true}).waitFor();
      await page.getByText('Pressed 0 times', {exact: true}).waitFor();
      app.requested = requested;
    }},
    {name: 'the tone prop reaches the rendered button', async run({page}) {
      const classes = await page.getByRole('button', {name: 'Press', exact: true}).getAttribute('class');
      ensure(classes === 'kit-button kit-button-primary', 'The primary tone should be a class of the button: ' + classes);
    }},
    {name: 'events from the children reach the parent and the index function formats', async run({page}) {
      const press = page.getByRole('button', {name: 'Press', exact: true});
      await press.click();
      await page.getByText('Pressed 1 time', {exact: true}).waitFor();
      await press.click();
      await page.getByText('Pressed 2 times', {exact: true}).waitFor();
      await page.getByText('Saved: nothing yet', {exact: true}).waitFor();
      await page.getByRole('button', {name: 'Save field', exact: true}).click();
      await page.getByText('Saved: Name', {exact: true}).waitFor();
    }},
    {name: 'the index stylesheet and each rendered component stylesheet apply', async run({page}) {
      ensure(await marker(page, 'main.imports', '--kit-marker') === 'loaded', 'The index stylesheet should apply');
      ensure(await marker(page, 'button.kit-button', '--button-marker') === 'loaded', 'The Button stylesheet should apply');
      ensure(await marker(page, 'section.kit-field', '--field-marker') === 'loaded', 'The Field stylesheet should apply');
    }},
    {name: 'a component that is re-exported but never rendered contributes no stylesheet', async run({page, app}) {
      ensure(await marker(page, 'html', '--unused-marker') === '', 'The stylesheet of the unused component must be absent');
      const sheets = app.manifest.stylesheets;
      ensure(sheets.length === 1 && sheets[0].file, 'The build should have one stylesheet: ' + JSON.stringify(sheets));
      const sheet = sheets[0].file;
      const css = fs.readFileSync(path.join(app.outputDir, ...sheet.split('/')), 'utf8');
      ensure(!css.includes('unused-marker') && css.includes('kit-marker'), 'The stylesheet should hold the index and rendered components only');
      ensure(app.manifest.components.length === 3, 'Only App, Button and Field should be components: ' + app.manifest.components.map(item => item.source));
    }},
    {name: 'the page requests no module for the components-only sub-index', async run({page, app}) {
      const modules = app.manifest.files.map(item => item.file).filter(file => file.includes('/.elnor-modules/'));
      ensure(modules.length === 2, 'Only the index and its function module should be emitted: ' + modules.join(', '));
      for (const file of modules) {
        const code = fs.readFileSync(path.join(app.outputDir, ...file.split('/')), 'utf8');
        ensure(!/^\s*export \{\};?\s*$/.test(code), 'No emitted module should be empty: ' + file);
      }
      const served = app.requested.filter(url => url.includes('/.elnor-modules/')).map(url => new URL(url).pathname.slice(1));
      ensure(served.length === 2 && served.every(file => modules.includes(file)), 'The page should request the two emitted modules: ' + served.join(', '));
    }},
  ],
};
