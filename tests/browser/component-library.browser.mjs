// The app from examples/library-app, consuming the Elnor library in
// examples/component-library the two ways a library reaches node_modules:
// copied, as from the registry or a tarball, and linked, as a workspace
// package, `npm link` or a `file:` dependency. Each layout is built and
// served on its own, and the same flows run on both.
import fs from 'node:fs';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createProjectPreview} from '../../src/project-preview.mjs';
import {removeLink} from '../file-system-fixture.mjs';
import {close, ensure, examples, expectRestrictiveCsp, listen, root, temporaryDirectory} from './harness.mjs';

export const libraryHome = path.join(examples, 'component-library');
export const appHome = path.join(examples, 'library-app');
export const libraryName = JSON.parse(fs.readFileSync(path.join(libraryHome, 'package.json'), 'utf8')).name;
export const layouts = ['copied', 'linked'];

const outsideNodeModules = source => !source.split(path.sep).includes('node_modules');

// Makes a temporary copy of the app and installs the library into its
// node_modules as a package manager would. Copied: the library's files and
// its one dependency, nanoid, taken from Elnor's own install. Linked: a
// junction on Windows, a symbolic link elsewhere, to the library's folder,
// whose dependency then resolves from the library's real path. Nothing is
// fetched. remove() takes the link away before deleting the copy, and
// deletes the copy only once no link is left in it, so the delete never goes
// through one; an install that fails part way is removed the same way.
export function installLibraryApp(layout) {
  if (!layouts.includes(layout)) throw Error('Unknown layout: ' + layout);
  const work = temporaryDirectory('library-app-' + layout);
  const app = path.join(work, 'library-app');
  const modules = path.join(app, 'node_modules');
  const installed = path.join(modules, ...libraryName.split('/'));
  const remove = () => {
    let failure;
    try {
      if (isLink(installed)) removeLink(installed);
    } catch (error) {
      failure = error;
    } finally {
      if (!isLink(installed)) fs.rmSync(work, {recursive: true, force: true});
    }
    if (failure) throw Error(`Could not remove the link ${installed}; ${work} was left in place: ${failure.message}`);
  };
  try {
    fs.cpSync(appHome, app, {recursive: true, filter: outsideNodeModules});
    fs.mkdirSync(path.dirname(installed), {recursive: true});
    if (layout === 'copied') {
      fs.cpSync(libraryHome, installed, {recursive: true, filter: outsideNodeModules});
      fs.cpSync(path.join(root, 'node_modules', 'nanoid'), path.join(modules, 'nanoid'), {recursive: true});
    } else {
      fs.symlinkSync(libraryHome, installed, process.platform === 'win32' ? 'junction' : 'dir');
    }
  } catch (error) {
    try {
      remove();
    } catch (cleanup) {
      error.message += '; ' + cleanup.message;
    }
    throw error;
  }
  return {app, entry: path.join(app, 'App.eln'), work, remove};
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// An application that imports from the forms subpath only, written beside
// App.eln in the temporary copy: the subpath must bring its component's
// styles without the package root.
const formsOnly = `import {Field} from "${libraryName}/forms";

component FormsOnly() {
  ui {
    main {
      Field label=("Email") hint="Imported from the subpath alone"
    }
  }
}
`;

// Runs every step, each whatever the others do, then throws the first
// failure.
async function settleAll(steps) {
  const failures = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}

// Builds and serves one entry of an installed layout with the project
// preview, which sends the restrictive CSP of every preview.
async function serveEntry(install, entry, name) {
  const outputDir = path.join(install.work, name);
  buildSurfaceProject(entry, {outputDir, checkOutputDir: path.join(install.work, name + '-check')});
  const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
  const server = createProjectPreview({outputDir, expectedEntry: entry});
  return {url: await listen(server), manifest, server};
}

// Serves one layout: the app, and the subpath-only application.
async function serveLayout(layout) {
  const install = installLibraryApp(layout);
  const servers = [];
  const stop = () => settleAll([...servers.map(server => () => close(server)), () => install.remove()]);
  try {
    const app = await serveEntry(install, install.entry, 'site');
    servers.push(app.server);
    const formsEntry = path.join(install.app, 'FormsOnly.eln');
    fs.writeFileSync(formsEntry, formsOnly);
    const forms = await serveEntry(install, formsEntry, 'forms-site');
    servers.push(forms.server);
    return {url: app.url, manifest: app.manifest, formsUrl: forms.url, requested: [], close: stop};
  } catch (error) {
    await stop();
    throw error;
  }
}

const style = (page, selector, name) => page.evaluate(([selector, name]) =>
  getComputedStyle(document.querySelector(selector)).getPropertyValue(name).trim(), [selector, name]);

function flowsFor(layout) {
  return [
    {name: `${layout}: components from the library render under the restrictive CSP`, async run({page, app}) {
      const served = app.layouts[layout];
      // One page serves both layouts in turn: its requests go to the layout
      // it is showing.
      if (!app.recordsRequests) {
        page.on('request', request => app.showing.requested.push(request.url()));
        app.recordsRequests = true;
      }
      app.showing = served;
      expectRestrictiveCsp(await page.goto(served.url));
      await page.getByRole('heading', {name: 'Component library', exact: true}).waitFor();
      await page.getByRole('button', {name: 'Press', exact: true}).waitFor();
      await page.getByText('Pressed 0 times', {exact: true}).waitFor();
      const sources = served.manifest.components.map(item => item.source).sort();
      ensure(JSON.stringify(sources) === JSON.stringify(['App.eln', `${libraryName}/src/Button.eln`, `${libraryName}/src/forms/Field.eln`]),
        'The build should compile the library\'s components under the package name: ' + sources.join(', '));
    }},
    {name: `${layout}: a typed prop and an event round-trip`, async run({page}) {
      const press = page.getByRole('button', {name: 'Press', exact: true});
      const classes = await press.getAttribute('class');
      ensure(classes === 'kit-button kit-button-primary', 'The tone prop should reach the button: ' + classes);
      await press.click();
      await page.getByText('Pressed 1 time', {exact: true}).waitFor();
      await press.click();
      await page.getByText('Pressed 2 times', {exact: true}).waitFor();
    }},
    {name: `${layout}: the subpath component renders`, async run({page}) {
      await page.getByRole('heading', {name: 'Name', exact: true}).waitFor();
      await page.getByText('Saved by the library\'s field', {exact: true}).waitFor();
      await page.getByText('Saved: nothing yet', {exact: true}).waitFor();
      await page.getByRole('button', {name: 'Save', exact: true}).click();
      // The receipt comes from nanoid, the library's own dependency.
      await page.waitForFunction(() => /^Saved: Name \([A-Za-z0-9_-]{8}\)$/.test(document.querySelector('p.note')?.textContent ?? ''));
    }},
    {name: `${layout}: the library's stylesheet applies`, async run({page}) {
      const background = await style(page, 'button.kit-button-primary', 'background-color');
      ensure(background === 'rgb(29, 78, 216)', 'The library stylesheet should colour the primary button: ' + background);
      const border = await style(page, 'section.kit-field', 'border-left-style');
      ensure(border === 'solid', 'The library stylesheet should frame the field: ' + border);
    }},
    {name: `${layout}: the subpath alone brings its component's styles`, async run({page, app}) {
      const served = app.layouts[layout];
      app.showing = served;
      expectRestrictiveCsp(await page.goto(served.formsUrl));
      await page.getByRole('heading', {name: 'Email', exact: true}).waitFor();
      const border = await style(page, 'section.kit-field', 'border-left-style');
      ensure(border === 'solid', 'The forms subpath should bring the field\'s stylesheet: ' + border);
    }},
    {name: `${layout}: nothing is served from node_modules`, async run({app}) {
      const {manifest, requested} = app.layouts[layout];
      const paths = requested.map(url => new URL(url).pathname);
      ensure(paths.length > 0, 'The page should have made requests');
      ensure(!paths.some(pathname => pathname.includes('node_modules')), 'Nothing is served from node_modules: ' + paths.join(', '));
      ensure(paths.some(pathname => pathname.includes('/.elnor-packages/')), 'nanoid should come from the build\'s packages: ' + paths.join(', '));
      const files = manifest.files.map(item => item.file);
      ensure(!files.some(file => file.includes('node_modules') || file.includes(libraryName)), 'No output file is named after node_modules or the library: ' + files.join(', '));
    }},
  ];
}

export const application = {
  name: 'component-library',
  async start() {
    const served = {};
    try {
      for (const layout of layouts) served[layout] = await serveLayout(layout);
    } catch (error) {
      await settleAll(Object.values(served).map(layout => () => layout.close())).catch(() => {});
      throw error;
    }
    const [first, ...others] = layouts.map(layout => served[layout]);
    return {
      url: first.url,
      allowedOrigins: [...others.map(other => new URL(other.url).origin), ...layouts.map(layout => new URL(served[layout].formsUrl).origin)],
      layouts: served,
      close: () => settleAll(layouts.map(layout => () => served[layout].close())),
    };
  },
  flows: layouts.flatMap(flowsFor),
};
