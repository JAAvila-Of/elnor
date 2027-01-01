const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');
const {persistentSession, runPersistentSuite, waitForWorkspaceTrust} = require('./tests/persistent-host.cjs');
const {bundleProblem} = require('./plugin-bundle.cjs');
const ignoredNames = require('./ignored-folders.cjs');

exports.activate = async function (context) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || folder.uri.scheme !== 'file') return;
  const nativeSession = persistentSession({mode: context.extensionMode, developmentMode: vscode.ExtensionMode.Development, workspace: folder.uri.fsPath});
  if (!vscode.workspace.isTrusted) {
    if (!nativeSession) return;
    await waitForWorkspaceTrust(vscode, context.subscriptions);
  }
  const {createAsyncLanguageService, isDiscardedResponse} = await import(pathToFileURL(path.join(__dirname, '../../src/async-language-service.mjs')).href);
  const {sourceKey} = await import(pathToFileURL(path.join(__dirname, '../../src/source-identity.mjs')).href);
  const {projectRoot} = await import(pathToFileURL(path.join(__dirname, '../../src/project-file.mjs')).href);
  const service = createAsyncLanguageService({root: folder.uri.fsPath});
  const collection = vscode.languages.createDiagnosticCollection('elnor-surface');
  // TypeScript's server does not check JavaScript without checkJs. The linking
  // errors check:project reports in the JavaScript modules Surface files reach
  // come from the Surface language service and are published here, for those
  // modules, replaced as a whole on every publication. So is what reading the
  // graph finds outside a Surface file it reads from (a Surface file missing or
  // unreadable, a local module that cannot be read, where they are named, and
  // a Surface file that does not parse, in that file), as check:project
  // reports it.
  const javascript = vscode.languages.createDiagnosticCollection('elnor-javascript');
  const output = vscode.window.createOutputChannel('Elnor Surface', {log: true});
  // VS Code's TypeScript loads Elnor's plugin from a bundle built in this
  // checkout. A missing or stale bundle would leave .eln imports unresolved or
  // checked by old code without a word, so say it once, visibly.
  if (context.extensionPath) {
    try {
      const problem = bundleProblem(context.extensionPath);
      if (problem) {
        const message = `Elnor's TypeScript plugin bundle ${problem}. VS Code's TypeScript will not follow .eln imports as check:project does until you run "npm run build:ts-plugin" in the Elnor checkout and restart the TypeScript server.`;
        output.warn(message);
        void vscode.window.showWarningMessage(message);
      }
    } catch (error) { output.error(error); }
  }
  let timer;
  let disposed = false;
  const observers = new Set(), diskReads = new Map(), tracked = new Map(), conflicts = new Map(), released = new Set();
  const report = event => { for (const listener of observers) { try { listener(event); } catch { /* Test observers do not control provider state. */ } } };
  const canonical = file => process.platform === 'win32' ? file.toLowerCase() : file;
  const inside = uri => uri.scheme === 'file' && (canonical(uri.fsPath).startsWith(canonical(folder.uri.fsPath) + path.sep));
  // A Surface file ends in .eln, and a local module in an extension TypeScript
  // loads, each spelled as Elnor and TypeScript spell it: a file whose name
  // ends in .ELN is neither, though a search or a watcher on a file system
  // that ignores case may report it. JavaScript local modules count too: an
  // index that re-exports components may be JavaScript.
  const surfacePath = file => file.endsWith('.eln');
  const supportedFile = uri => inside(uri) && (surfacePath(uri.fsPath) || /\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(uri.fsPath));
  const supported = doc => !doc.isClosed && !released.has(canonical(doc.uri.fsPath)) && supportedFile(doc.uri);
  const surface = doc => supported(doc) && surfacePath(doc.uri.fsPath);
  const openDocument = uri => vscode.workspace.textDocuments.find(d => !d.isClosed && !released.has(canonical(d.uri.fsPath)) && canonical(d.uri.fsPath) === canonical(uri.fsPath));
  function sync(doc) {
    if (!supported(doc)) return true;
    const key = canonical(doc.uri.fsPath);
    try {
      const physical = sourceKey(doc.uri.fsPath);
      // Saved aliases are index entries, not independent editor views. Retire
      // them before registering a real view of the same physical source.
      for (const [name, entry] of tracked) {
        if (name !== key && entry.physical === physical && entry.kind === 'disk') {
          service.close(entry.uri.fsPath); tracked.delete(name);
        }
      }
      const previous = service.text(doc.uri.fsPath);
      // Equal text still acknowledges/registers this logical view.
      service.open(doc.uri.fsPath, doc.getText());
      tracked.set(key, {uri: doc.uri, physical, kind: 'view'});
      if (previous !== doc.getText()) collection.clear();
      if (conflicts.delete(key)) collection.delete(doc.uri);
      return true;
    } catch (error) {
      const code = /^(ELN-(?:SOURCE-CONFLICT|ALIAS-RETARGET)):/.exec(error.message)?.[1];
      if (!code) throw error;
      conflicts.set(key, error);
      const diagnostic = new vscode.Diagnostic(new vscode.Range(doc.positionAt(0), doc.positionAt(0)),
        `${error.message}. Reconcile the open views before continuing; no editor text was replaced.`, vscode.DiagnosticSeverity.Error);
      diagnostic.code = code; diagnostic.source = 'Elnor';
      collection.set(doc.uri, [diagnostic]);
      report({type: 'conflict', file: doc.uri.fsPath, code});
      return false;
    }
  }
  function synchronize() {
    let valid = true;
    for (const doc of vscode.workspace.textDocuments) if (!sync(doc)) valid = false;
    // A later sync can clear markers after an earlier conflict in the batch.
    if (!valid) for (const doc of vscode.workspace.textDocuments) {
      if (supported(doc) && conflicts.has(canonical(doc.uri.fsPath))) sync(doc);
    }
    return valid;
  }
  async function reload(uri) {
    if (!inside(uri)) return;
    const current = openDocument(uri);
    if (current) { sync(current); return; }
    const key = canonical(uri.fsPath), revision = (diskReads.get(key) ?? 0) + 1;
    diskReads.set(key, revision);
    let source;
    try { source = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)); }
    catch {
      if (disposed || diskReads.get(key) !== revision) return;
      const stillOpen = openDocument(uri);
      if (stillOpen) { sync(stillOpen); return; }
      // Missing, or there and not readable: the service holds no text for it,
      // and reads the disk itself where a Surface file or module names it,
      // as check:project does, to say which.
      service.close(uri.fsPath); tracked.delete(key); conflicts.delete(key); collection.clear(); return;
    }
    if (disposed || diskReads.get(key) !== revision) return;
    const nowOpen = openDocument(uri);
    if (nowOpen) { sync(nowOpen); return; }
    const physical = sourceKey(uri.fsPath);
    const entries = [...tracked.values()].filter(entry => entry.physical === physical);
    // Disk notifications must not replace a dirty buffer owned through another
    // URI. One saved entry per physical source is enough to index closed files.
    if (entries.some(entry => entry.kind === 'view' || canonical(entry.uri.fsPath) !== key)) return;
    const previous = service.text(uri.fsPath);
    service.open(uri.fsPath, source);
    tracked.set(key, {uri, physical, kind: 'disk'});
    if (previous !== source) collection.clear();
  }
  // VS Code's TypeScript server reads Surface files from disk through Elnor's
  // TypeScript plugin; unsaved Surface buffers reach it through the plugin's
  // configuration, so an index's importers follow a component as it is typed.
  // The TypeScript extension keeps a plugin's configuration and gives it to
  // every server it starts, and its activation starts no server by itself, so
  // a TypeScript extension that is not active yet is activated to hold the
  // buffers. Sends are serialized and skipped when nothing changed; the plugin
  // starts with no buffers.
  // With the buffers goes the workspace root, under which the plugin names a
  // Surface file as the Surface language service names it, and the project
  // root of each module the workspace's Surface files reach (projectRoots),
  // from which the plugin names a library's files as check:project does.
  // So do the project roots that hold the workspace's Surface files
  // (surfaceRoots): the plugin answers for the modules of an Elnor project,
  // and walks no directory to learn which projects are. This extension
  // knows: the editor's index finds every Surface file, and its watchers
  // tell when to ask the index again (indexedSurfaces). A root is the
  // nearest directory above a Surface file with a package.json, as
  // check:project finds an entry's, so a package.json created or deleted
  // moves it too.
  const typescriptExtension = () => vscode.extensions?.getExtension('vscode.typescript-language-features');
  const empty = JSON.stringify({surfaceDocuments: []});
  let sharedBuffers = empty, sharing = Promise.resolve(), projectRoots = [], surfaceRuns = {roots: [], libraries: []};
  // surfaceFolders: each folder above a known Surface file, with how many it
  // holds at any depth, so that a path that is deleted is known at once to
  // hold one or none.
  const surfaceFiles = new Map(), surfaceFolders = new Map();
  let surfaceRoots = [], surfaceRootsStale = false;
  const knowSurface = (uri, known) => {
    const key = canonical(uri.fsPath);
    if (known === surfaceFiles.has(key)) return;
    if (known) surfaceFiles.set(key, uri.fsPath); else surfaceFiles.delete(key);
    for (let at = path.dirname(key);; at = path.dirname(at)) {
      const held = (surfaceFolders.get(at) ?? 0) + (known ? 1 : -1);
      if (held) surfaceFolders.set(at, held); else surfaceFolders.delete(at);
      if (path.dirname(at) === at) break;
    }
    surfaceRootsStale = true;
  };
  function currentSurfaceRoots() {
    if (surfaceRootsStale) {
      surfaceRootsStale = false;
      surfaceRoots = [...new Set([...surfaceFiles.values()].map(file => projectRoot(file) ?? path.dirname(file)))].sort();
    }
    return surfaceRoots;
  }
  function shareSurfaceBuffers() {
    sharing = sharing.then(async () => {
      const typescript = typescriptExtension();
      if (!typescript || disposed) return;
      const configuration = {
        surfaceDocuments: vscode.workspace.textDocuments.filter(doc => surface(doc) && doc.isDirty)
          .map(doc => ({file: doc.uri.fsPath, text: doc.getText()})),
        workspaceRoot: folder.uri.fsPath,
        projectRoots,
        runRoots: surfaceRuns.roots,
        libraries: surfaceRuns.libraries,
        surfaceRoots: currentSurfaceRoots(),
      };
      const payload = JSON.stringify(configuration);
      if (payload === sharedBuffers) return;
      const exports = typescript.isActive ? typescript.exports : await typescript.activate();
      if (disposed) return;
      exports?.getAPI?.(0)?.configurePlugin('elnor-typescript-plugin', configuration);
      sharedBuffers = payload;
    }).catch(error => output.error(error));
    return sharing;
  }
  // On disposal the TypeScript server returns to the files on disk.
  function releaseSurfaceBuffers() {
    const typescript = typescriptExtension();
    if (sharedBuffers === empty || !typescript?.isActive) return;
    sharedBuffers = empty;
    try { typescript.exports?.getAPI?.(0)?.configurePlugin('elnor-typescript-plugin', JSON.parse(empty)); }
    catch (error) { output.error(error); }
  }
  async function publish() {
    if (disposed) return;
    const shared = shareSurfaceBuffers();
    const docs = vscode.workspace.textDocuments.filter(surface);
    if (!synchronize()) return;
    // The worker answers in order: the Surface diagnostics are asked for
    // first, and the JavaScript linking check, which builds a program of its
    // own, after them. Neither waits for the buffers to reach VS Code's
    // TypeScript, whose extension may take long to activate.
    await Promise.all([...docs.map(async doc => {
      try {
        const version = doc.version;
        const response = await service.query('diagnostics', [doc.uri.fsPath]);
        if (disposed || conflicts.size || doc.isClosed || version !== doc.version || !service.isCurrent(response.snapshot)) return;
        const diagnostics = response.value.map(error => {
          const diagnostic = new vscode.Diagnostic(new vscode.Range(doc.positionAt(error.start), doc.positionAt(error.start + error.length)),
            error.approximate ? `${error.message} (generated-code error; approximate location)` : error.message,
            error.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
          diagnostic.code = error.code;
          diagnostic.source = error.approximate ? 'Elnor (approximate)' : 'Elnor';
          return diagnostic;
        });
        collection.set(doc.uri, diagnostics);
        report({type: 'published', file: doc.uri.fsPath, snapshot: response.snapshot, codes: diagnostics.map(d => d.code)});
      } catch (error) { if (!isDiscardedResponse(error) && !disposed) output.error(error); }
    }), publishJavaScript(docs), shared, shareProjectRoots(), watchClassificationInputs()]);
  }
  // A package.json decides how a bare import classifies (a library's entry
  // and version, an ordinary package's Surface files, the application's own
  // name), so an edit to one alone is a change the Surface language service
  // decides again (invalidateDisk); the workspace's manifests are watched
  // with its files. So is every other path the classification read or
  // looked for (the candidates of the package resolutions, the files a walk
  // for Surface files read, a runtime file a package's import runs at) and
  // every library file the service read: the language service publishes
  // them (classificationInputs). Each one the workspace's recursive
  // watchers do not reach (under node_modules, which files.watcherExclude
  // skips, or outside the workspace) gets a watcher of its own file, which
  // no exclusion skips; one no longer published loses it.
  const manifestPath = uri => uri.scheme === 'file' && path.basename(uri.fsPath) === 'package.json';
  const manifestChanged = uri => { if (!disposed && manifestPath(uri)) inputChanged(uri); };
  // A package.json that appears or goes may be a Surface file's project root.
  const manifestMoved = uri => { if (!disposed && manifestPath(uri)) { surfaceRootsStale = true; inputChanged(uri); } };
  const inputChanged = uri => {
    if (disposed) return;
    service.invalidateDisk(uri.fsPath); collection.clear(); schedule();
  };
  const inputWatchers = new Map();
  const watchedByWorkspace = file => {
    const uri = vscode.Uri.file(file);
    return inside(uri) && !ignored(file)
      && (supportedFile(uri) || manifestPath(uri));
  };
  async function watchClassificationInputs() {
    try {
      const response = await service.query('classificationInputs', []);
      if (disposed || !service.isCurrent(response.snapshot)) return;
      const published = new Set();
      for (const file of response.value) {
        if (watchedByWorkspace(file)) continue;
        const key = canonical(file);
        published.add(key);
        if (inputWatchers.has(key)) continue;
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
        inputWatchers.set(key, [watcher, watcher.onDidCreate(inputChanged), watcher.onDidChange(inputChanged), watcher.onDidDelete(inputChanged)]);
      }
      for (const [key, disposables] of inputWatchers) {
        if (published.has(key)) continue;
        for (const disposable of disposables) disposable.dispose();
        inputWatchers.delete(key);
      }
    } catch (error) { if (!isDiscardedResponse(error) && !disposed) output.error(error); }
  }
  // The project roots the Surface language service gives the modules, sent
  // with the buffers when they change.
  // So are the roots of its runs and the libraries its Surface headers
  // import (surfaceRuns): the plugin reads no Surface file that no module
  // imports, and the editor's index lists none under node_modules.
  async function shareProjectRoots() {
    try {
      const response = await service.query('projectRoots', []), runs = await service.query('surfaceRuns', []);
      if (disposed || !service.isCurrent(response.snapshot) || !service.isCurrent(runs.snapshot)) return;
      if (JSON.stringify([response.value, runs.value]) === JSON.stringify([projectRoots, surfaceRuns])) return;
      projectRoots = response.value; surfaceRuns = runs.value;
      await shareSurfaceBuffers();
    } catch (error) { if (!isDiscardedResponse(error) && !disposed) output.error(error); }
  }
  // The linking errors of the last publication, by file: every one found, and
  // which of them are shown.
  const linked = new Map();
  // With checkJs, VS Code's TypeScript reports the same errors in JavaScript
  // itself: linking errors with source 'ts' (or 'js' in a JavaScript file),
  // and with Elnor's plugin a missing Surface file as ELN-IMPORT with source
  // 'elnor'. The plugin also reports a local module that cannot be read as
  // ELN-MODULE-RESOLVE, in TypeScript as in JavaScript. One it already shows
  // with the same code at the same range is not shown twice; as its
  // diagnostics change, the rest are shown again or hidden. This collection's
  // own markers, which share the source 'elnor', are counted out.
  const typescriptSources = new Set(['ts', 'js', 'elnor']);
  const samePosition = (a, b) => a.line === b.line && a.character === b.character;
  const sameRange = (a, b) => samePosition(a.start, b.start) && samePosition(a.end, b.end);
  const codeOf = d => { const code = typeof d.code === 'object' ? d.code?.value : d.code; return typeof code === 'number' ? `TS${code}` : String(code); };
  function showJavaScript(entry) {
    const matching = (list, d) => list.filter(other => typescriptSources.has(other.source) && codeOf(other) === d.code && sameRange(other.range, d.range)).length;
    const all = vscode.languages.getDiagnostics(entry.uri), own = javascript.get(entry.uri) ?? [];
    const shown = entry.diagnostics.filter(d => matching(all, d) - matching(own, d) <= 0);
    // Publishing announces a change of this file's diagnostics too.
    const signature = shown.map(d => entry.diagnostics.indexOf(d)).join(',');
    if (signature === entry.shown) return;
    entry.shown = signature;
    if (shown.length) javascript.set(entry.uri, shown); else javascript.delete(entry.uri);
  }
  // shown: the Surface documents this publication asks the diagnostics of.
  async function publishJavaScript(shown) {
    try {
      const response = await service.query('javascriptDiagnostics', []);
      if (disposed || conflicts.size || !service.isCurrent(response.snapshot)) return;
      const found = new Map();
      // What reading the graph finds in a Surface file is reported in that
      // file; while the editor shows it, its own diagnostics say so. Those
      // are the documents this publication publishes, still shown: one the
      // editor opened since (a file the index already held changes nothing
      // the answer depends on) has no diagnostics of its own until the next
      // publication, which its opening asks for, and keeps this marker.
      const shownSurfaces = new Set(shown.filter(surface).map(doc => sourceKey(doc.uri.fsPath)));
      for (const error of response.value) {
        if (surfacePath(error.file) && shownSurfaces.has(sourceKey(error.file))) continue;
        const key = canonical(error.file);
        if (!found.has(key)) found.set(key, {uri: vscode.Uri.file(error.file), diagnostics: []});
        const diagnostic = new vscode.Diagnostic(new vscode.Range(new vscode.Position(error.line - 1, error.column - 1), new vscode.Position(error.endLine - 1, error.endColumn - 1)),
          error.message, vscode.DiagnosticSeverity.Error);
        diagnostic.code = error.code;
        diagnostic.source = 'elnor';
        found.get(key).diagnostics.push(diagnostic);
      }
      for (const [key, {uri}] of linked) if (!found.has(key)) javascript.delete(uri);
      linked.clear();
      for (const [key, entry] of found) { linked.set(key, entry); showJavaScript(entry); }
      report({type: 'published-javascript', snapshot: response.snapshot, files: [...found.values()].map(entry => entry.uri.fsPath)});
    } catch (error) { if (!isDiscardedResponse(error) && !disposed) output.error(error); }
  }
  async function request(method, args, token) {
    if (disposed || token.isCancellationRequested) return null;
    if (!synchronize()) throw conflicts.values().next().value;
    const controller = new AbortController();
    const subscription = token.onCancellationRequested(() => controller.abort());
    try {
      const response = await service.query(method, args, {signal: controller.signal});
      if (conflicts.size) throw conflicts.values().next().value;
      return token.isCancellationRequested || disposed || !service.isCurrent(response.snapshot) ? null : response;
    } catch (error) {
      if (isDiscardedResponse(error)) return null;
      throw error;
    } finally { subscription.dispose(); }
  }
  function schedule() {
    clearTimeout(timer);
    if (!disposed) timer = setTimeout(() => { void publish().catch(error => output.error(error)); }, 100);
  }
  // Folders of dependencies and generated output (ignored-folders.cjs), skipped by the first scan and by every watcher.
  const ignoredFolders = '{' + ignoredNames.join(',') + '}';
  const ignored = file => path.relative(folder.uri.fsPath, file).split(path.sep).some(part => ignoredNames.includes(part.toLowerCase()));
  // The workspace's Surface files that a pattern matches, from the editor's
  // index: findFiles with an exclude pattern still leaves out what
  // files.exclude hides. The one question decides whether a Surface file
  // counts, for the first scan, for a file a watcher reports and for a
  // folder that appears, so the answer is the disk's and the settings', not
  // the order events came in. The pattern is always the workspace folder's:
  // an exclusion is written from there.
  const indexedSurfaces = async pattern => (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), '**/' + ignoredFolders + '/**'))
    .filter(uri => surfacePath(uri.fsPath));
  // A path as a pattern that matches it alone, from the workspace folder.
  const patternOf = file => path.relative(folder.uri.fsPath, file).split(path.sep).map(part => part.replace(/[*?[\]{}]/g, '[$&]')).join('/');
  const below = (directory, file) => canonical(file).startsWith(canonical(directory) + path.sep);
  async function initialize() {
    for (const uri of await indexedSurfaces('**/*.eln')) { knowSurface(uri, true); await reload(uri); }
    for (const doc of vscode.workspace.textDocuments) sync(doc);
  }
  // The index answers later than it is asked, and the editor delivers the
  // next event meanwhile. An answer is of the moment of its question (asked),
  // and says nothing of a file that an event has reached since: an event of
  // the file itself or of a folder above it (touch), or a new reading of the
  // whole index (reindex). Events are numbered; those of each path are kept
  // only while a question is open.
  let events = 0, open = 0, rereadAt = 0;
  const touched = new Map();
  const asked = file => { open++; touched.set(canonical(file), ++events); return events; };
  const answered = () => { if (!--open) touched.clear(); };
  // What the index answers a question about the Surface files of a pattern,
  // asked for a path: the files found, and which paths no event has reached
  // since (current), told before the question is closed.
  async function ask(file, pattern, read) {
    const since = asked(file);
    try { return read(await indexedSurfaces(pattern), other => !overtaken(other, since)); } finally { answered(); }
  }
  const touch = file => { if (open) touched.set(canonical(file), ++events); };
  function overtaken(file, since) {
    if (rereadAt > since) return true;
    for (let at = canonical(file);;) {
      if ((touched.get(at) ?? 0) > since) return true;
      const above = path.dirname(at);
      if (above === at) return false;
      at = above;
    }
  }
  // Whether the index holds one Surface file, asked when a watcher reports it.
  async function indexSurface(uri) {
    await ask(uri.fsPath, patternOf(uri.fsPath), (found, current) => {
      if (!disposed && current(uri.fsPath)) knowSurface(uri, found.some(other => canonical(other.fsPath) === canonical(uri.fsPath)));
    });
  }
  // A Surface file that is gone: the service reads the workspace again, and
  // holds no text for it unless the editor still shows it.
  function forgetSurface(uri) {
    touch(uri.fsPath);
    knowSurface(uri, false);
    service.invalidateDisk(uri.fsPath);
    const key = canonical(uri.fsPath); diskReads.set(key, (diskReads.get(key) ?? 0) + 1);
    const current = openDocument(uri);
    if (current) sync(current); else { service.close(uri.fsPath); tracked.delete(key); conflicts.delete(key); collection.clear(); }
  }
  // A folder deleted, moved or renamed may come as one event of the folder
  // and none of what it held. Every Surface file known below a path that is
  // gone is forgotten, and a folder that appears is read from the index, so
  // no root outlives its folder and none is missed until a reload.
  async function pathDeleted(uri) {
    if (disposed) return;
    touch(uri.fsPath);
    // Most deleted paths hold no Surface file: one lookup tells.
    if (!surfaceFolders.has(canonical(uri.fsPath))) return;
    const gone = [...surfaceFiles.values()].filter(file => below(uri.fsPath, file));
    for (const file of gone) forgetSurface(vscode.Uri.file(file));
    surfaceRootsStale = true; schedule();
  }
  async function pathCreated(uri) {
    if (disposed || !inside(uri) || ignored(uri.fsPath)) return;
    let directory = false;
    try { directory = fs.statSync(uri.fsPath).isDirectory(); } catch { /* Gone again. */ }
    if (!directory) return;
    const found = await ask(uri.fsPath, patternOf(uri.fsPath) + '/**/*.eln', (found, current) => found.filter(other => current(other.fsPath)));
    if (disposed) return;
    // A package.json of the folder may be a root, with or without Surface files below.
    surfaceRootsStale = true;
    for (const other of found) knowSurface(other, true);
    for (const other of found) { service.invalidateDisk(other.fsPath); await reload(other); }
    schedule();
  }
  // files.exclude changed: the index holds other files, and is read again.
  async function reindex() {
    // The number this question takes: every earlier answer is overtaken.
    rereadAt = events + 1;
    const added = await ask(folder.uri.fsPath, '**/*.eln', (found, current) => {
      if (disposed) return [];
      const held = new Set(found.map(uri => canonical(uri.fsPath)));
      for (const [key, file] of [...surfaceFiles]) if (!held.has(key) && current(file)) knowSurface(vscode.Uri.file(file), false);
      const fresh = found.filter(uri => !surfaceFiles.has(canonical(uri.fsPath)) && current(uri.fsPath));
      for (const uri of fresh) knowSurface(uri, true);
      return fresh;
    });
    if (disposed) return;
    for (const uri of added) await reload(uri);
    schedule();
  }
  function closeDocument(doc) {
    if (!supportedFile(doc.uri)) return;
    const key = canonical(doc.uri.fsPath);
    released.add(key);
    diskReads.set(key, (diskReads.get(key) ?? 0) + 1);
    const physical = tracked.get(key)?.physical;
    service.close(doc.uri.fsPath); tracked.delete(key); conflicts.delete(key);
    collection.delete(doc.uri);
    if (physical) {
      const remaining = vscode.workspace.textDocuments.filter(current => supported(current) && sourceKey(current.uri.fsPath) === physical);
      // A revert before close can change the canonical buffer. Only unanimous
      // surviving editor text may establish ownership after releasing that view.
      if (remaining.length && remaining.every(current => current.getText() === remaining[0].getText())) {
        for (const [name, entry] of tracked) if (entry.physical === physical) {
          service.close(entry.uri.fsPath); tracked.delete(name);
        }
        for (const current of remaining) sync(current);
      }
    }
    // Closed TS files return to disk resolution, without acquiring buffer ownership.
    if (surfacePath(doc.uri.fsPath)) void reload(doc.uri).then(schedule, error => output.error(error));
    else { service.invalidateDisk(doc.uri.fsPath); collection.clear(); schedule(); }
  }
  // Read the whole small workspace, including consumers not open in an editor.
  // This is a bounded spike index, not a production project discovery strategy.
  await initialize();
  const selector = {language: 'surface', scheme: 'file'};
  function assertSingleFormatView(doc){
    const physical=sourceKey(doc.uri.fsPath);
    const views=new Set(vscode.workspace.textDocuments.filter(current=>supported(current)&&sourceKey(current.uri.fsPath)===physical)
      .map(current=>canonical(current.uri.fsPath)));
    if(views.size>1)throw Error('ELN-FORMAT-ALIASES: Close other URI views of this source before formatting');
  }
  const watch = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*.{eln,ts,tsx,mts,cts,js,jsx,mjs,cjs}'));
  const manifests = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/package.json'));
  // Every path of the workspace, for the folders: created and deleted only.
  const paths = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**'), false, true, false);
  const watched = uri => !disposed && supportedFile(uri) && !ignored(uri.fsPath);
  const invalidateTypeScript = uri => { service.invalidateDisk(uri.fsPath); collection.clear(); schedule(); };
  // The workspace's Surface files decide the run of check:project each
  // document belongs to: the service reads them again (invalidateDisk) when
  // one is created, shown in the editor or not (New File and Save As open it
  // before the watcher reports it), and when one the editor does not show
  // changes on disk. A change to a shown file is its buffer's.
  const updateFromDisk = async (uri, {created = false} = {}) => {
    if (!watched(uri)) return;
    if (!surfacePath(uri.fsPath)) { invalidateTypeScript(uri); return; }
    if (created || !openDocument(uri)) service.invalidateDisk(uri.fsPath);
    // Created or changed, the file is there (a rename may come as a change):
    // it counts if the index holds it, as in the first scan. One already
    // known is not asked about again, a save least of all: its place in the
    // index changes only with files.exclude, which reads the index anew.
    try { if (!surfaceFiles.has(canonical(uri.fsPath))) await indexSurface(uri); await reload(uri); schedule(); } catch (error) { output.error(error); }
  };
  const reported = work => work.catch(error => output.error(error));
  context.subscriptions.push(output, collection, javascript, watch, manifests, paths,
    paths.onDidCreate(uri => reported(pathCreated(uri))), paths.onDidDelete(uri => reported(pathDeleted(uri))),
    vscode.workspace.onDidChangeConfiguration(event => { if (!disposed && event.affectsConfiguration('files.exclude')) return reported(reindex()); }),
    manifests.onDidCreate(manifestMoved), manifests.onDidChange(manifestChanged), manifests.onDidDelete(manifestMoved),
    {dispose() {
      releaseSurfaceBuffers(); disposed = true; clearTimeout(timer); observers.clear();
      for (const disposables of inputWatchers.values()) for (const disposable of disposables) disposable.dispose();
      inputWatchers.clear(); void service.dispose();
    }},
    {dispose: service.onEvent(event => {
      report(event);
      if (event.type === 'failure' && !disposed) {
        collection.clear(); javascript.clear(); linked.clear();
        output.error(`Surface worker stopped: ${event.message}. A new edit or request will retry.`);
      }
    })},
    vscode.languages.onDidChangeDiagnostics(event => {
      if (disposed) return;
      for (const uri of event.uris) { const entry = linked.get(canonical(uri.fsPath)); if (entry) showJavaScript(entry); }
    }),
    watch.onDidCreate(uri => updateFromDisk(uri, {created: true})), watch.onDidChange(uri => updateFromDisk(uri)),
    watch.onDidDelete(uri => {
      if (!watched(uri)) return;
      if (!surfacePath(uri.fsPath)) { invalidateTypeScript(uri); return; }
      forgetSurface(uri);
      schedule();
    }),
    vscode.workspace.onDidOpenTextDocument(doc => {
      released.delete(canonical(doc.uri.fsPath));
      if (supported(doc)) { sync(doc); schedule(); }
    }),
    vscode.workspace.onDidChangeTextDocument(({document}) => {
      if (document.isDirty) released.delete(canonical(document.uri.fsPath));
      if (supported(document)) { sync(document); schedule(); }
    }),
    vscode.workspace.onDidCloseTextDocument(closeDocument),
    vscode.window.tabGroups.onDidChangeTabs(event => {
      for (const tab of event.closed) {
        const uri = tab.input?.uri;
        if (!uri || vscode.window.tabGroups.all.some(group => group.tabs.some(current => current.input?.uri?.toString() === uri.toString()))) continue;
        const doc = openDocument(uri);
        // Clean cached models may outlive their last tab. Dirty tabless rename
        // targets retain ownership until reverted, saved or actually closed.
        if (doc && !doc.isDirty) closeDocument(doc);
      }
      for (const tab of event.opened) {
        const uri = tab.input?.uri;
        if (!uri) continue;
        released.delete(canonical(uri.fsPath));
        const doc = openDocument(uri);
        if (doc) sync(doc);
      }
      schedule();
    }),
    vscode.languages.registerDocumentFormattingEditProvider(selector, {
      async provideDocumentFormattingEdits(doc,options,token){
        if(!surface(doc)||token.isCancellationRequested)return [];
        if(options?.insertSpaces===false)throw Error('ELN-FORMAT-OPTIONS: This formatter supports spaces, not tab indentation');
        assertSingleFormatView(doc);
        const version=doc.version,source=doc.getText();
        const response=await request('format',[doc.uri.fsPath,{indentSize:options?.tabSize??2}],token);
        if(!response||token.isCancellationRequested||!surface(doc)||doc.version!==version||doc.getText()!==source)return [];
        assertSingleFormatView(doc);
        if(!service.isCurrent(response.snapshot))return [];
        if(response.value.diagnostics.length){
          const error=response.value.diagnostics[0];
          throw Object.assign(Error(`${error.code}: ${error.message}`),{code:error.code});
        }
        // Return edits only. Application and saving remain the editor's choice;
        // real change events will update the service afterwards.
        return response.value.edits.map(edit=>vscode.TextEdit.replace(
          new vscode.Range(doc.positionAt(edit.start),doc.positionAt(edit.start+edit.length)),edit.newText));
      },
    }),
    vscode.languages.registerCompletionItemProvider(selector, {
      async provideCompletionItems(doc, position, token) {
        if (!surface(doc) || token.isCancellationRequested) return [];
        sync(doc);
        const response = await request('completions', [doc.uri.fsPath, doc.offsetAt(position)], token);
        if (!response) return [];
        return response.value.map(entry => {
          const item = new vscode.CompletionItem(entry.name, entry.kind === 'property' ? vscode.CompletionItemKind.Property : vscode.CompletionItemKind.Variable);
          item.detail = 'Elnor Surface';
          item.insertText = entry.isSnippet ? new vscode.SnippetString(entry.insertText) : entry.insertText ?? entry.name;
          if (entry.replacementSpan) item.range = new vscode.Range(doc.positionAt(entry.replacementSpan.start), doc.positionAt(entry.replacementSpan.start + entry.replacementSpan.length));
          return item;
        });
      },
    }, '.', ' '),
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(doc, position, token) {
        if (!surface(doc) || token.isCancellationRequested) return [];
        sync(doc);
        const version = doc.version;
        const response = await request('definitions', [doc.uri.fsPath, doc.offsetAt(position)], token);
        if (!response) return [];
        const result = [];
        for (const location of response.value) {
          const uri = vscode.Uri.file(location.file);
          const expected = service.text(location.file);
          const target = await vscode.workspace.openTextDocument(uri);
          if (token.isCancellationRequested || doc.version !== version || !service.isCurrent(response.snapshot)
            || (expected !== undefined && target.getText() !== expected)) return [];
          result.push(new vscode.Location(uri, new vscode.Range(target.positionAt(location.start), target.positionAt(location.start + location.length))));
        }
        return result;
      },
    }),
    vscode.languages.registerHoverProvider(selector, {
      async provideHover(doc, position, token) {
        if (!surface(doc) || token.isCancellationRequested) return null;
        sync(doc);
        const version = doc.version;
        const response = await request('hover', [doc.uri.fsPath, doc.offsetAt(position)], token);
        if (!response?.value || token.isCancellationRequested || doc.version !== version) return null;
        const {text, documentation, start, length} = response.value;
        const contents = new vscode.MarkdownString().appendCodeblock(text, 'typescript');
        if (documentation) contents.appendMarkdown('\n\n' + documentation);
        // The range is given only when it maps exactly to the source.
        return start === undefined ? new vscode.Hover(contents)
          : new vscode.Hover(contents, new vscode.Range(doc.positionAt(start), doc.positionAt(start + length)));
      },
    }),
    vscode.languages.registerRenameProvider(selector, {
      async provideRenameEdits(doc, position, newName, token) {
        if (!surface(doc) || token.isCancellationRequested) return null;
        const response = await request('rename', [doc.uri.fsPath, doc.offsetAt(position), newName], token);
        if (!response) return null;
        const plan = response.value;
        const targets = new Map();
        for (const edit of plan.edits) {
          const physical = sourceKey(edit.file);
          if (targets.has(physical)) continue;
          const views = vscode.workspace.textDocuments.filter(current => supported(current) && sourceKey(current.uri.fsPath) === physical);
          targets.set(physical, views.length ? views : [await vscode.workspace.openTextDocument(vscode.Uri.file(edit.file))]);
        }
        if (token.isCancellationRequested) return null;
        if (!service.isCurrent(response.snapshot)) return null;
        const result = new vscode.WorkspaceEdit();
        for (const edit of plan.edits) {
          const expected = service.text(edit.file);
          for (const target of targets.get(sourceKey(edit.file))) {
            if (target.isClosed || target.getText() !== expected) throw Error('ELN-SOURCE-CONFLICT: Rename target differs from its analyzed buffer');
            result.replace(target.uri, new vscode.Range(target.positionAt(edit.start), target.positionAt(edit.start + edit.length)), edit.newText);
          }
        }
        // VS Code applies this WorkspaceEdit. Do not mutate the service before
        // its real document-change events, and never save files automatically.
        return result;
      },
    }),
  );
  schedule();
  // Test-mode observability drives the same diagnostics path, never a mock.
  const api = {testing: {
    refreshDiagnostics: publish,
    restart: async () => { clearTimeout(timer); collection.clear(); javascript.clear(); linked.clear(); await service.restart(); },
    status: service.status,
    // The worker's client itself, whose queries a test may observe.
    service,
    onEvent(listener) { observers.add(listener); return () => observers.delete(listener); },
  }};
  if (nativeSession) setImmediate(() => {
    void runPersistentSuite({session: nativeSession, vscode, run: () => require('./tests/run.cjs').run()})
      .catch(error => output.error(error));
  });
  if (context.extensionMode === vscode.ExtensionMode.Test || nativeSession) return api;
};
