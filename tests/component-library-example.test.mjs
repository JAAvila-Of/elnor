// The example library in examples/component-library and the app in
// examples/library-app that consumes it. The browser matrix runs the app's
// flows (tests/browser/component-library.browser.mjs); these tests pin what
// must hold before a browser is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {elnorVersion} from '../src/elnor-version.mjs';
import {buildSurfaceProject} from '../src/project-build.mjs';
import {installLibraryApp, layouts, libraryHome, libraryName} from './browser/component-library.browser.mjs';

const manifestOf = directory => JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));

test('the example library\'s peer range contains the current Elnor version', () => {
  const manifest = manifestOf(libraryHome);
  const range = manifest.peerDependencies?.elnor;
  assert.equal(typeof range, 'string', 'The example library must declare elnor as a peer dependency');
  assert.ok(semver.satisfies(elnorVersion(), range, {includePrerelease: true}),
    `Elnor ${elnorVersion()} is outside the example library's peer range ${range}; update examples/component-library/package.json`);
});

test('the example app builds against the library copied and linked', t => {
  const built = {};
  for (const layout of layouts) {
    const install = installLibraryApp(layout);
    t.after(() => install.remove());
    const outputDir = path.join(install.work, 'site');
    buildSurfaceProject(install.entry, {outputDir, checkOutputDir: path.join(install.work, 'check')});
    const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
    const prefix = `builds/${manifest.buildId}/`;
    built[layout] = {
      components: manifest.components.map(item => item.source).filter(source => source !== 'App.eln').sort(),
      packages: manifest.files.map(item => item.file.slice(prefix.length)).filter(file => file.startsWith('.elnor-packages/') && file.endsWith('.mjs')),
      files: manifest.files.map(item => item.file),
    };
  }
  // The same component modules, named by the package in both layouts.
  assert.deepEqual(built.copied.components, [`${libraryName}/src/Button.eln`, `${libraryName}/src/forms/Field.eln`]);
  assert.deepEqual(built.linked.components, built.copied.components);
  for (const layout of layouts) {
    // The library is compiled as source; only its dependency, nanoid, is
    // pre-bundled, and no output file is named after node_modules.
    assert.equal(built[layout].packages.length, 1, `${layout}: ${built[layout].packages.join(', ')}`);
    assert.equal(built[layout].files.some(file => file.includes('node_modules')), false, `${layout}: ${built[layout].files.join(', ')}`);
  }
});
