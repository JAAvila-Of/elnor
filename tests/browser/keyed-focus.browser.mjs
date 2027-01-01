import fs from 'node:fs';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {close, createSite, ensure, expectRestrictiveCsp, hostCsp, listen, temporaryDirectory} from './harness.mjs';

const fixture = `component App() {
  state rows = ["a", "b", "c", "d"];
  state draft = "initial";
  action first() { rows = ["c", "a", "b", "d"]; }
  action last() { rows = ["a", "b", "d", "c"]; }
  action remove() { rows = ["a", "b", "d"]; }

  ui {
    section {
      button "First" => first()
      button "Last" => last()
      button "Remove" => remove()
      each id in rows by id {
        div {
          span id
          input "Draft" <-> draft
        }
      }
    }
  }
}`;

async function start() {
  const work = temporaryDirectory('keyed-focus');
  let server;
  async function cleanup() {
    try { if (server) await close(server); }
    finally { fs.rmSync(work, {recursive: true, force: true}); }
  }
  try {
    const entry = path.join(work, 'App.eln');
    fs.writeFileSync(entry, fixture);
    const site = path.join(work, 'site');
    fs.mkdirSync(site);
    fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><main></main>');
    const modules = {};
    for (const name of ['general', 'region']) {
      const outputDir = path.join(site, name);
      const build = buildSurfaceProject(entry, {
        outputDir, checkOutputDir: path.join(work, 'check-' + name), regionBackend: name === 'region',
      });
      const source = fs.readFileSync(path.join(outputDir, build.entryOutput), 'utf8');
      ensure(source.includes('region-runtime') === (name === 'region'), 'Unexpected renderer for ' + name);
      modules[name] = '/' + name + '/' + build.entryOutput.replaceAll('\\', '/');
    }
    server = createSite(site, {csp: hostCsp()});
    return {url: await listen(server), modules, close: cleanup};
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function flow(renderer, fallback) {
  return {
    name: renderer + (fallback ? ' without moveBefore' : ' with browser defaults'),
    async run({page, app}) {
      expectRestrictiveCsp(await page.goto(app.url));
      await page.evaluate(async ({url, fallback}) => {
        if (fallback) Object.defineProperty(Element.prototype, 'moveBefore', {value: undefined});
        const {mount} = await import(url);
        const target = document.querySelector('main');
        const stop = mount(target, {});
        const inputs = () => [...target.querySelectorAll('input')];
        const original = inputs();
        const field = original[2];
        field.focus();
        field.value = 'a🍋 café';
        field.dispatchEvent(new InputEvent('input', {bubbles: true}));
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await settle();
        field.setSelectionRange(1, 6, 'backward');
        let blurs = 0;
        field.addEventListener('blur', () => blurs++);
        const buttons = target.querySelectorAll('button');
        for (const [index, order] of [[0, [2, 0, 1, 3]], [1, [0, 1, 3, 2]]]) {
          buttons[index].click();
          await settle();
          const current = inputs();
          if (current.length !== 4 || order.some((id, i) => current[i] !== original[id])) throw Error('Row identity');
          if (blurs || document.activeElement !== field) throw Error('Focus interrupted');
          if (field.selectionStart !== 1 || field.selectionEnd !== 6 || field.selectionDirection !== 'backward'
            || field.value !== 'a🍋 café') throw Error('Draft selection lost');
        }
        buttons[2].click();
        await settle();
        if (field.isConnected || inputs().length !== 3) throw Error('Focused row retained');
        field.value = 'detached';
        field.dispatchEvent(new InputEvent('input', {bubbles: true}));
        await settle();
        if (inputs().some(input => input.value !== 'a🍋 café')) throw Error('Detached binding wrote to draft');
        stop();
        if (target.firstChild) throw Error('Incomplete disposal');
      }, {url: app.modules[renderer], fallback});
    },
  };
}

export const application = {
  name: 'keyed-focus',
  start,
  flows: ['general', 'region'].flatMap(renderer => [flow(renderer, false), flow(renderer, true)]),
};
