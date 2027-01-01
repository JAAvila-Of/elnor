// The in-memory task desk from examples/task-desk, served by the project
// preview with its seed tasks.
import fs from 'node:fs';
import path from 'node:path';
import {routedDesk} from '../../examples/task-desk/site.mjs';
import {ensure, examples, expectRestrictiveCsp, serveProject} from './harness.mjs';

const home = path.join(examples, 'task-desk');
const button = (page, name) => page.getByRole('button', {name, exact: true});
const label = (page, name) => page.getByLabel(name, {exact: true});
const task = (page, id) => page.getByRole('button', {name: new RegExp('^' + id + ' · ')});
const rows = page => page.locator('.task-row').count();
const link = (page, id) => page.locator('.task-row a[href="/tasks/' + id + '"]');
async function selected(page, id) {
  await page.waitForURL(url => url.pathname === '/tasks/' + id);
  await page.locator('.task-details small').filter({hasText:id}).first().waitFor();
  ensure(await page.title() === id + ' · Task desk', 'Title follows selection');
  ensure(await page.getByRole('status').textContent() === id, 'Announcement follows selection');
  const description = await page.locator('meta[name="description"]').getAttribute('content');
  ensure(description.startsWith(id + ' · '), 'Description follows selection');
}

export const application = {
  name: 'task-desk',
  async start() {
    const props = JSON.parse(fs.readFileSync(path.join(home, 'preview-props.json'), 'utf8'));
    const preview = await serveProject(path.join(home, 'App.eln'), {props, cssFile:path.join(home, 'style.css')});
    try {
      const routed = await routedDesk();
      return {url:preview.url, routed:routed.url, allowedOrigins:[routed.url],
        async close() { await Promise.all([preview.close(), routed.close()]); }};
    } catch (error) {
      await preview.close();
      throw error;
    }
  },
  flows: [
    {name: 'load the seed tasks', async run({page, app}) {
      expectRestrictiveCsp(await page.goto(app.url));
      await page.getByRole('heading', {name: 'Task desk', exact: true}).waitFor();
      ensure(await rows(page) === 4, 'Expected four seed tasks');
      ensure(await page.getByRole('main').count() === 1, 'Expected one main landmark');
    }},
    {name: 'search and filter', async run({page}) {
      await label(page, 'Search tasks').fill('PARSER');
      ensure(await rows(page) === 1, 'Search should narrow the list to one task');
      await button(page, 'Clear filters').click();
      await button(page, 'Completed').click();
      ensure(await rows(page) === 1, 'The status filter should leave one task');
      await button(page, 'Clear filters').click();
    }},
    {name: 'protect an unsaved draft when switching tasks', async run({page}) {
      await task(page, 'TASK-1').click();
      await button(page, 'Edit task').click();
      await label(page, 'Edit title').fill('An unsaved parser draft');
      await task(page, 'TASK-2').click();
      await button(page, 'Keep editing').click();
      ensure(await label(page, 'Edit title').inputValue() === 'An unsaved parser draft', 'Keeping must preserve the draft');
      await task(page, 'TASK-2').click();
      await button(page, 'Discard draft and switch').click();
      ensure(await label(page, 'Edit title').count() === 0, 'A new selection starts outside edit mode');
      await task(page, 'TASK-1').click();
      await button(page, 'Edit task').click();
      ensure(await label(page, 'Edit title').inputValue() === 'Improve parser recovery', 'Discarding must not save');
    }},
    {name: 'validate and save an edit', async run({page}) {
      await label(page, 'Edit title').fill(' ');
      await button(page, 'Save changes').click();
      await page.getByText('Use at least 3 characters for the title.', {exact: true}).waitFor();
      await label(page, 'Edit title').fill('Improve scoped parser recovery');
      await label(page, 'Edit assignee').fill('Taylor');
      // The wrapping label also names the select with its current option.
      await page.getByRole('combobox', {name: /^Edit priority/}).selectOption('high');
      await button(page, 'Save changes').click();
      ensure((await task(page, 'TASK-1').textContent()).includes('Improve scoped parser recovery'), 'The title should be saved');
      await button(page, 'Complete task').click();
      await button(page, 'Completed').click();
      ensure(await rows(page) === 2, 'Completing should update the filter');
      await button(page, 'Clear filters').click();
    }},
    {name: 'create and delete tasks', async run({page}) {
      await button(page, 'Create task').click();
      await page.getByText('Use at least 3 characters for the title.', {exact: true}).waitFor();
      await label(page, 'New task title').fill('Triage import resolution');
      await label(page, 'New task assignee').fill('Alex');
      await label(page, 'New task description').fill('Follow the local module resolution path.');
      await button(page, 'Create task').click();
      ensure(await rows(page) === 5, 'The new task should be listed');
      ensure(await task(page, 'TASK-5').count() === 1, 'Expected the next local ID');
      ensure(await label(page, 'New task title').inputValue() === '', 'The composer should reset');
      await button(page, 'Delete task').click();
      await button(page, 'Keep task').click();
      ensure(await task(page, 'TASK-5').count() === 1, 'Keeping must not delete');
      await button(page, 'Delete task').click();
      await button(page, 'Delete permanently').click();
      ensure(await task(page, 'TASK-5').count() === 0, 'Confirming must delete');
      await label(page, 'New task title').fill('Keep local task numbers monotonic');
      await button(page, 'Create task').click();
      ensure(await task(page, 'TASK-6').count() === 1, 'A deleted ID must not be reused');
    }},
    {name: 'reload restores the seed and the layout fits a phone', async run({page}) {
      await page.reload();
      await page.getByRole('heading', {name: 'Task desk', exact: true}).waitFor();
      ensure(await rows(page) === 4, 'Reload should restore the seed tasks');
      await page.setViewportSize({width: 390, height: 844});
      ensure(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'No horizontal overflow on a phone');
      await task(page, 'TASK-1').click();
      await button(page, 'Edit task').click();
      await label(page, 'Edit title').press('Tab');
      ensure(await page.evaluate(() => document.activeElement?.tagName) === 'INPUT', 'Tab should reach the next field');
    }},
    {name: 'a direct task URL and reload select the linked task', async run({page, app}) {
      await page.setViewportSize({width:1280, height:900});
      expectRestrictiveCsp(await page.goto(app.routed + '/tasks/TASK-1'));
      await selected(page, 'TASK-1');
      await page.reload();
      await selected(page, 'TASK-1');
      await page.locator('.task-details h2:focus').waitFor();
      await link(page, 'TASK-2').click();
      await selected(page, 'TASK-2');
      await page.locator('.task-details h2:focus').waitFor();
    }},
    {name: 'links and both history directions preserve or discard a draft once', async run({page}) {
      const draft = label(page, 'Edit title');
      const edit = async () => {
        await button(page, 'Edit task').click();
        await draft.fill('Unsaved title');
      };
      async function keep(id) {
        await button(page, 'Keep editing').click();
        await selected(page, id);
        ensure(await draft.inputValue() === 'Unsaved title', 'Draft must survive cancellation');
      }
      const discard = () => button(page, 'Discard draft and switch').click();
      await edit();
      await link(page, 'TASK-3').click();
      await keep('TASK-2');
      const length = await page.evaluate(() => history.length);
      await page.goBack();
      await keep('TASK-2');
      await page.goBack();
      await discard();
      await selected(page, 'TASK-1');
      await edit();
      await page.goForward();
      await keep('TASK-1');
      await page.goForward();
      await discard();
      await selected(page, 'TASK-2');
      ensure(await page.evaluate(() => history.length) === length, 'Traversal must reuse history');
      await button(page, 'Edit task').click();
      ensure(await draft.inputValue() === 'Review preview messages', 'Discard must not save');
      await link(page, 'TASK-3').click();
      await discard();
      await selected(page, 'TASK-3');
      ensure(await page.evaluate(() => history.length) === length + 1, 'One new entry per accepted click');
    }},
    {name: 'late activity cannot replace the current task or its draft', async run({page}) {
      // Hold the decoded response. Aborting the transport alone cannot
      // stop a handler that already received its data.
      await page.evaluate(() => {
        const fetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const response = await fetch(...args);
          if (response.url.endsWith('/tasks/TASK-1')) {
            const data = await response.json();
            response.json = () => new Promise(resolve => {
              window.releaseTask = () => resolve(data);
              window.heldSignal = args[1].signal;
            });
          }
          return response;
        };
      });
      await link(page, 'TASK-1').click();
      await page.waitForFunction(() => !!window.releaseTask);
      await link(page, 'TASK-4').click();
      await selected(page, 'TASK-4');
      await button(page, 'Edit task').click();
      await label(page, 'Edit title').fill('Current draft');
      ensure(await page.evaluate(async () => {
        window.releaseTask();
        await new Promise(resolve => requestAnimationFrame(resolve));
        return window.heldSignal.aborted;
      }), 'Replaced load must be cancelled');
      await selected(page, 'TASK-4');
      ensure(await label(page, 'Edit title').inputValue() === 'Current draft', 'Late result disturbed draft');
      await page.getByText('Keyboard checks scheduled', {exact:true}).waitFor();
    }},
    {name: 'restoring a suspended document resumes only its unfinished task', async run({page, app}) {
      await page.goto(app.routed + '/tasks/TASK-1');
      await selected(page, 'TASK-1');
      const target = app.routed + '/tasks/TASK-2';
      let hold;
      const held = new Promise(resolve => { hold = resolve; });
      await page.route(target, hold, {times:1});
      const aborted = page.waitForEvent('requestfailed', request => request.url() === target);
      await link(page, 'TASK-2').click();
      const request = await held;
      const length = await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true}));
        return history.length;
      });
      await request.continue();
      await aborted;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true})));
      await selected(page, 'TASK-2');
      ensure(await page.evaluate(() => history.length) === length, 'Resume must reuse the same entry');
    }},
    {name: 'failures clear old data and retry the same URL without a duplicate entry', async run({page, app}) {
      await page.goto(app.routed + '/tasks/TASK-1');
      await selected(page, 'TASK-1');
      await page.route(app.routed + '/tasks/TASK-2', route => route.fulfill({status:503}), {times:1});
      await link(page, 'TASK-2').click();
      await page.getByText('Unable to load task', {exact:true}).first().waitFor();
      ensure(await page.locator('.task-details').count() === 0, 'Old details must be removed');
      const length = await page.evaluate(() => history.length);
      await link(page, 'TASK-2').click();
      await selected(page, 'TASK-2');
      ensure(await page.evaluate(() => history.length) === length, 'Retry must reuse the entry');
      const response = await page.goto(app.routed + '/tasks/TASK-999');
      ensure(response.status() === 404, 'Missing task must return 404');
      await page.getByRole('heading', {name:'Task not found'}).waitFor();
      for (const path of ['/tasks/TASK-1?unknown=1', '/tasks/TASK-1.mjs', '/tasks/index.eln']) {
        const result = await page.request.get(app.routed + path);
        ensure(result.status() === 404 && (await result.text()) === 'Not found', 'No shell fallback for ' + path);
      }
    }},
  ],
};
