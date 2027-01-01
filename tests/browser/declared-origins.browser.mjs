// The gallery from examples/declared-origins: one image host declared in
// elnor.json loads, and a host the project did not declare is blocked by the
// policy the build recorded.
import fs from 'node:fs';
import http from 'node:http';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {buildSurfaceProject} from '../../src/project-build.mjs';
import {createProjectPreview} from '../../src/project-preview.mjs';
import {close, ensure, examples, listen, temporaryDirectory} from './harness.mjs';

const home = path.join(examples, 'declared-origins');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// An image host that only counts what reaches it.
async function imageHost() {
  const host = {requests: 0};
  host.server = http.createServer((request, response) => {
    host.requests += 1;
    response.writeHead(200, {'Content-Type': 'image/png', 'Cache-Control': 'no-store'});
    response.end(pixel);
  });
  host.origin = await listen(host.server);
  return host;
}

export const application = {
  name: 'declared-origins',
  async start() {
    const work = temporaryDirectory('declared-origins');
    const declared = await imageHost(), undeclared = await imageHost();
    const project = path.join(work, 'project');
    fs.mkdirSync(project);
    for (const file of ['Gallery.eln', 'package.json']) fs.copyFileSync(path.join(home, file), path.join(project, file));
    fs.writeFileSync(path.join(project, 'elnor.json'), JSON.stringify({version: 1, origins: {image: [declared.origin]}}));
    const css = fs.readFileSync(path.join(home, 'style.css'), 'utf8')
      .replace('http://127.0.0.1:4391', declared.origin).replace('http://127.0.0.1:4392', undeclared.origin);
    const cssFile = path.join(work, 'style.css');
    fs.writeFileSync(cssFile, css);
    const entry = path.join(project, 'Gallery.eln'), outputDir = path.join(work, 'site');
    buildSurfaceProject(entry, {outputDir, checkOutputDir: path.join(work, 'check')});
    const {contentSecurityPolicy} = JSON.parse(fs.readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'));
    const server = createProjectPreview({outputDir, cssFile, expectedEntry: entry});
    const url = await listen(server);
    return {
      url, declared, undeclared, policy: contentSecurityPolicy, allowedOrigins: [declared.origin],
      async close() {
        await Promise.all([close(server), close(declared.server), close(undeclared.server)]);
        fs.rmSync(work, {recursive: true, force: true});
      },
    };
  },
  flows: [
    {name: 'the header carries the declared origin', async run({page, app}) {
      const response = await page.goto(app.url);
      const policy = response.headers()['content-security-policy'];
      // The recorded policy, plus the hash of the page's inline import map.
      const map = /<script type="importmap">([^<]*)<\/script>/.exec(await response.text())[1];
      const hash = "'sha256-" + createHash('sha256').update(map).digest('base64') + "'";
      const expected = app.policy.replace(/script-src ([^;]*)/, (_, sources) => 'script-src ' + sources + ' ' + hash);
      ensure(policy === expected, 'The page should carry the policy recorded by the build and its import map hash, got: ' + policy);
      ensure(policy.includes(`img-src 'self' ${app.declared.origin};`), 'The policy should allow the declared host: ' + policy);
      ensure(!policy.includes(app.undeclared.origin), 'The policy must not name the undeclared host');
      await page.getByRole('heading', {name: 'Declared origins', exact: true}).waitFor();
    }},
    {name: 'a declared origin loads and an undeclared one is blocked', async run({page, app, takeViolations}) {
      for (let waited = 0; app.declared.requests === 0 && waited < 5000; waited += 50) await page.waitForTimeout(50);
      ensure(app.declared.requests > 0, 'The declared image host should be reached');
      const violations = await takeViolations();
      ensure(violations.length === 1 && violations[0].directive === 'img-src'
        && violations[0].blocked.startsWith(app.undeclared.origin),
        'Expected one img-src violation for the undeclared host, got: ' + JSON.stringify(violations));
      ensure(app.undeclared.requests === 0, 'The undeclared image host must never be reached');
    }},
  ],
};
