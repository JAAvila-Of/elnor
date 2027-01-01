// The app from examples/npm-packages: it imports a real ESM package with a
// browser condition (nanoid) from Surface and a real CommonJS package with
// named exports (cookie) from a local module.
import path from 'node:path';
import {ensure, examples, expectRestrictiveCsp, serveProject} from './harness.mjs';

const home = path.join(examples, 'npm-packages');
const generated = page => page.locator('section.packages p').first().textContent();

export const application = {
  name: 'npm-packages',
  start: () => serveProject(path.join(home, 'App.eln')),
  flows: [
    {name: 'both packages run under the restrictive policy', async run({page, app}) {
      const requested = [];
      page.on('request', request => requested.push(new URL(request.url()).pathname));
      expectRestrictiveCsp(await page.goto(app.url));
      await page.getByRole('heading', {name: 'npm packages', exact: true}).waitFor();
      ensure(/^[A-Za-z0-9_-]{8}$/.test(await generated(page)), 'nanoid should render an 8-character ID');
      await page.getByText('dark', {exact: true}).waitFor();
      ensure(requested.some(pathname => pathname.includes('/.elnor-packages/')), 'Package code should come from the build');
      ensure(!requested.some(pathname => pathname.includes('node_modules')), 'Nothing is served from node_modules');
    }},
    {name: 'an action calls the package again', async run({page}) {
      const before = await generated(page);
      await page.getByRole('button', {name: 'New ID', exact: true}).click();
      await page.waitForFunction(previous => document.querySelector('section.packages p').textContent !== previous, before);
      ensure(/^[A-Za-z0-9_-]{8}$/.test(await generated(page)), 'The new ID keeps the format');
    }},
  ],
};
