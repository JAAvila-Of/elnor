import fs from 'node:fs';
import {pageEditor} from './page-project.mjs';
import {projectedPageView} from './page-view.mjs';
import path from 'node:path';
import {getTs, surfaceDiagnosticMessage} from './typescript.mjs';
import {parseSurface} from './parser.mjs';
import {resolveModule,resolutionMode} from './module-resolution.mjs';
import {projectSurface} from './language-projection.mjs';
import {domPropertyCompletions} from './dom-editor.mjs';
import {validateGraph} from './semantic-validation.mjs';
import {validateComponent} from './component-validation.mjs';
import {classifyImport,createModulePlanner,isDeclarationFileName,libraryError,libraryRefusals,literalRefusal} from './module-plan.mjs';
import {librariesOf,classifySpecifier,libraryOf,libraryEscape,escapableSpecifier,shareSurfaceWalks,inputsChanged,classificationInputs as classificationInputsOf} from './component-library.mjs';
import {projectRoot, workspaceTypes} from './project-file.mjs';
import {bareSpecifier} from './specifiers.mjs';
import ignoredFolders from './ignored-folders.cjs';
import {refusedModules,runtimeModulePaths} from './import-validation.mjs';
import {createFingerprintCache,sameFingerprints} from './validation-cache.mjs';
import {surfaceSpecifiersThrough,surfaceFilesReachedBy,resolveComponentImports,withComponentImports,javascriptLinkingDiagnostics,pathCaseSites,miscasedModuleDiagnostic,declarationsAt,heldModule,reachedFiles,refusedImport,stylesheetBinding,assetModuleError,lineSite,untypedTagHandler} from './component-imports.mjs';
import {readSurfaceGraph} from './surface-graph.mjs';
import {sourceKey,sourcePath,sourceImport,sameRealPaths,queryReader,openedPath,logicalKey,projectionName,fileOnDisk,facadeName,facadeText,surfaceResolution,programKey,referencedPaths,caseRoots,addReferenceNames,packageFile,nearestProject,libraryNames} from './source-identity.mjs';
import {createDocumentStore,diskPath} from './document-store.mjs';
import {formatSurface} from './formatter.mjs';
import {guardCallConflicts} from './action-guards.mjs';
import {actionGroupPolicies, managedActionMessage, ownerIdentityWarnings, staleWriteWarnings} from './action-groups.mjs';
import {unownedWorkWarnings} from './unowned-work.mjs';
import {durableTypeErrors} from './durable-checks.mjs';
import {createTypeScriptOptions,describeTypeScriptConfiguration,assetResolution} from './typescript-configuration.mjs';

const ts = getTs();

function position(source, offset) {
  const prefix = source.slice(0, offset);
  return {line: prefix.split('\n').length, column: offset - prefix.lastIndexOf('\n')};
}

// The Surface files of a workspace, by walking it without following links
// and skipping the folders of dependencies and generated output, the list
// the extension skips too (ignored-folders.cjs), sorted.
function workspaceSurfaces(root) {
  const found = [];
  const walk = directory => {
    let entries;
    try { entries = fs.readdirSync(directory, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (!ignoredFolders.includes(entry.name)) walk(file); }
      else if (entry.name.endsWith('.eln')) found.push(file);
    }
  };
  walk(root);
  return found.sort();
}

// No generated modules, fixtures, TS plugins from the user's project or user
// code are executed. (Elnor's own TypeScript server plugin is part of Elnor and
// runs only in VS Code's TypeScript server, never here.)
// All edits stay in the document store; the caller owns persistence to disk.
// types: fixed declaration roots for a standalone service. The worker uses
// projectTypes to select the declarations of each entry's run instead.
export function createSurfaceLanguageService({root = process.cwd(), types = [], projectTypes = false, pages} = {}) {
  root = path.resolve(root);
  types = types.map(file => path.resolve(file));
  const options=createTypeScriptOptions();
  const store=createDocumentStore(root),documents=store.documents;
  let revision = 0, diskRevision = 0;
  let disposed = false;
  // Real paths are looked up once per revision, as buffers and disk
  // invalidations change what they are asked about.
  let keysRevision = -1, keys = new Map();
  const key = file => {
    if (keysRevision !== revision) { keysRevision = revision; keys = new Map(); }
    file = path.resolve(root, file);
    if (!keys.has(file)) keys.set(file, sourceKey(file));
    return keys.get(file);
  };
  const document = file => store.get(file);
  // The library cache of a revision (component-library.mjs): every query of a
  // revision classifies each library import once (classifying), as one run
  // of check:project does. libraries() is that cache once it holds every library a
  // Surface file reaches, so that what a file is (a library's or an ordinary
  // package's for the program's resolution) does not depend on which query of
  // the revision came first: the open documents' and those of every Surface
  // file of the workspace (workspaceSurfaces), open or not. Each of those
  // files' own reach is kept (reach), so that a document is checked and named
  // as in the run of check:project it belongs to (runOf: the entry that
  // reaches it, its project root and what it reaches). A change in the libraries, or in a library's
  // manifest, resolves every module again (librariesVersion, resolvedWith): a
  // resolution says whether its file is a library's, and which index a
  // library has.
  let classifyingRevision = -1, revisionLibraries = new Map();
  // What a bare import classifies as is a fact of the disk, not of a
  // buffer: every cache of every revision shares one view of the disk
  // (shareSurfaceWalks, component-library.mjs), which holds each package's
  // manifest, where each name is installed, how each import classified and
  // the walks for Surface files (ELN-PACKAGE-SURFACE), so typing classifies
  // and walks nothing again. The view lasts while the disk is as it read
  // it. A new one starts where a revision finds a path the view read or
  // looked for in another state (inputsChanged, a stat of each, once a
  // revision), as nothing tells a caller without watchers of a manifest
  // that changed; and where the caller says that such a path, or any
  // package.json, changed (invalidateDisk), whatever its state looks like.
  // A change to any other file leaves the view as it is.
  // viewVersion counts the views: what is kept across queries by what it
  // read (include) is kept by the view it classified with too.
  // The view answers which project a file is asked from too (projectFor),
  // from which a package's file is told (packageFile, runProject).
  let surfaceWalks, walksChecked = -1, viewVersion = 0;
  function diskView() {
    if (!surfaceWalks || walksChecked !== revision && inputsChanged(surfaceWalks)) { surfaceWalks = {store: new Map(), checked: true, project: projectFor}; viewVersion++; }
    walksChecked = revision;
    return surfaceWalks;
  }
  // Whether a path is one the view's classifications read or looked for:
  // itself, or below a directory that was missing when they did.
  function viewInput(file) {
    const at = path.resolve(file);
    return !!surfaceWalks && (!!surfaceWalks.inputs?.has(at) || !!surfaceWalks.covered?.has(at) || path.basename(at) === 'package.json');
  }
  const walking = cache => shareSurfaceWalks(cache, diskView());
  const classifying = () => { if (classifyingRevision !== revision) { classifyingRevision = revision; revisionLibraries = walking(new Map()); } return revisionLibraries; };
  let librariesRevision = -1, reach = new Map(), librariesKey = '[]', librariesVersion = 0;
  // What a Surface file reaches directly, each classified with a cache of its
  // own, so that the libraries are its own: the Surface files its imports
  // name (directly, through local modules or a library's index), the local
  // and library modules its imports walk (by key), and the libraries.
  // The source keys the workspace walk names files by, kept for the disk
  // revision: a real path changes with the disk alone.
  let walkKeys = new Map(), walkKeysRevision = -1;
  const walkKey = file => {
    if (walkKeysRevision !== diskRevision) { walkKeysRevision = diskRevision; walkKeys = new Map(); }
    file = path.resolve(root, file);
    if (!walkKeys.has(file)) walkKeys.set(file, sourceKey(file));
    return walkKeys.get(file);
  };
  // The document a file the walk names is, by walkKey, found once a
  // revision.
  let walkDocuments = new Map(), walkDocumentsRevision = -1;
  function walkDocument(file) {
    if (walkDocumentsRevision !== revision) { walkDocumentsRevision = revision; walkDocuments = new Map([...documents.values()].map(doc => [walkKey(doc.origin), doc])); }
    return walkDocuments.get(walkKey(file));
  }
  // The files the workspace walk reads that are not documents, kept for the
  // disk revision: Surface files, local modules, and the modules of packages
  // the walk follows, a library's index under node_modules included. A
  // change on disk comes with invalidateDisk for what the extension watches:
  // Surface files and modules of the workspace folder, not node_modules or a
  // linked package outside the folder. Those are read again at the next disk
  // revision, as the TypeScript program reads them again (getScriptVersion).
  // Opening or closing a file forgets it. Only the walk keeps them; reading
  // the graph of a document reads the disk again on every query, as
  // check:project does.
  let diskTexts = new Map(), diskTextsRevision = -1;
  const keptTexts = () => { if (diskTextsRevision !== diskRevision) { diskTextsRevision = diskRevision; diskTexts = new Map(); } return diskTexts; };
  function keptRead(file) {
    const doc = walkDocument(file);
    if (doc) return doc.source;
    keptTexts();
    const at = walkKey(file);
    if (!diskTexts.has(at)) { try { diskTexts.set(at, {text: fs.readFileSync(file, 'utf8')}); } catch (error) { diskTexts.set(at, {error}); } }
    const kept = diskTexts.get(at);
    if (kept.error) throw kept.error;
    return kept.text;
  }
  const forgetKept = file => diskTexts.delete(walkKey(file));
  // A Surface file the walk reads, parsed once for the disk revision.
  function keptParse(file) {
    const doc = walkDocument(file);
    if (doc) return doc.projection?.ir ?? strictParse(doc.source, file);
    const text = keptRead(file), kept = diskTexts.get(walkKey(file));
    if (!('ir' in kept)) { try { kept.ir = strictParse(text, file); } catch (error) { kept.ir = undefined; kept.parseError = error; } }
    if (kept.parseError) throw kept.parseError;
    return kept.ir;
  }
  // What a Surface file reaches follows from its own text, the texts of
  // the modules its imports walk, and how the view of the disk classifies
  // the package specifiers on the way (walking). It is walked once for a
  // state of those and kept (reaches): a document by its version, any
  // other file by the disk revision its text is kept for (keptRead), the
  // view by its number. An edit to one document walks again only what
  // reads that document. Each walk has a cache of its own, which records
  // the file's own libraries.
  let reaches = new Map(), reachesRevision = -1;
  const stampOf = file => { const doc = walkDocument(file); return doc ? `document:${doc.version}` : `disk:${diskRevision}`; };
  // The project root a file has by its path alone, as check:project gives
  // an entry's (projectRoot): the nearest directory above it that holds a
  // package.json, or its own. Asked once a directory for the disk revision.
  let pathRoots = new Map(), pathRootsRevision = -1;
  function pathRoot(file) {
    if (pathRootsRevision !== diskRevision) { pathRootsRevision = diskRevision; pathRoots = new Map(); }
    const directory = path.dirname(path.resolve(root, file));
    if (!pathRoots.has(directory)) pathRoots.set(directory, projectRoot(path.resolve(root, file)) ?? directory);
    return pathRoots.get(directory);
  }
  // The project a file is asked from (packageFile), the one answer of this
  // service: the root of the run the file belongs to (runOf: the first
  // entry by path that reaches it, or its own where none does and it is a
  // document or a Surface file of the workspace), and for a file no run
  // names (a module only types reach, a package's file) the nearest of
  // those projects that it is no package's file of, or the workspace root
  // (nearestProject). The folder the editor opened decides nothing: an
  // application under some node_modules path is its own project whether
  // that folder or one above it was opened.
  // What a file reaches is walked before the runs are known, and decides
  // them: a walk asks from the project the walked file has by its path
  // (walkProject), which is its run's wherever an entry and what it
  // reaches share a project.
  // Kept for the revision. A workspace where no project lies under a
  // node_modules path gives every file one answer, with nothing looked up.
  let walkProject, projectsKept;
  function walkingFrom(file, walk) {
    const outer = walkProject;
    walkProject = sourcePath(pathRoot(file));
    try { return walk(); } finally { walkProject = outer; }
  }
  function projectIndex() {
    libraries();
    if (projectsKept?.revision !== revision) {
      const {entries, closure, rootOf} = entriesOf(), byFile = new Map();
      const take = (at, found) => { const known = byFile.get(at); byFile.set(at, known === undefined ? found : firstRoot([known, found])); };
      for (const entry of entries) {
        const found = rootOf(entry);
        for (const member of closure(entry)) { take(member, found); for (const at of reach.get(member).modules?.keys() ?? []) take(at, found); }
      }
      for (const at of reach.keys()) if (!byFile.has(at)) byFile.set(at, rootOf(at));
      const reals = new Map(), realOf = found => { if (!reals.has(found)) reals.set(found, sourcePath(found)); return reals.get(found); };
      for (const [at, found] of byFile) byFile.set(at, realOf(found));
      const base = sourcePath(root), roots = [...new Set(reals.values())];
      projectsKept = {revision, byFile, roots, given: [...reals.keys()], base, plain: ![base, ...roots].some(found => found.includes('node_modules')), answers: new Map()};
    }
    return projectsKept;
  }
  function projectFor(real) {
    if (walkProject !== undefined) return walkProject;
    const kept = projectIndex();
    if (kept.plain) return kept.base;
    if (!kept.answers.has(real)) kept.answers.set(real, kept.byFile.get(walkKey(real)) ?? nearestProject(real, kept.roots, kept.base));
    return kept.answers.get(real);
  }
  function reachOf(file) {
    if (reachesRevision !== diskRevision) { reachesRevision = diskRevision; reaches = new Map(); }
    diskView();
    const at = walkKey(file), kept = reaches.get(at);
    if (kept && kept.view === viewVersion && kept.stamp === stampOf(file) && kept.modules.every(([module, stamp]) => stampOf(module) === stamp)) return kept.reached;
    const own = walking(new Map()), targets = [], modules = new Map();
    const keep = reached => { reaches.set(at, {view: viewVersion, stamp: stampOf(file), modules: [...modules.values()].map(module => [module, stampOf(module)]), reached}); return reached; };
    let ir;
    try { ir = keptParse(file); } catch { return keep({file, targets, modules, libraries: [], own}); }
    const onDependency = ({file: module}) => { modules.set(walkKey(module), module); };
    // The libraries it reaches, each with the name written and the file
    // that writes it (headers): those its header imports, and those the
    // modules its imports walk import, a library's modules included, so a
    // library reached only through another library is among them. What
    // Elnor's TypeScript plugin learns a library from where its program
    // holds no module that imports it (surfaceRuns).
    const headers = [];
    const onLibrary = ({specifier, importer, library}) => { if (!library.own) headers.push([specifier, library.packageDir, importer]); };
    walkingFrom(file, () => {
      for (const {target} of surfaceFilesReachedBy(ir, {importer: file, surfacesOf: specifiersThrough, readFile: keptRead, onUnreadable: () => {}, onDependency, onLibrary, libraries: own})) targets.push(target);
      const from = sourcePath(file);
      for (const imp of ir.imports) {
        if (!bareSpecifier(imp.path)) continue;
        const found = classifySpecifier(imp.path, from, {ts, cache: own});
        if (found?.kind === 'library' && !found.own) headers.push([imp.path, found.packageDir, from]);
      }
    });
    return keep({file, targets, modules, libraries: librariesOf(own), own, headers});
  }
  let scanned = {revision: -1, files: []};
  const projectSurfaces = () => { if (scanned.revision !== diskRevision) scanned = {revision: diskRevision, files: workspaceSurfaces(root)}; return scanned.files; };
  function libraries() {
    const cache = classifying();
    if (librariesRevision === revision) return cache;
    librariesRevision = revision; reach = new Map();
    const visit = start => {
      for (const queue = [start]; queue.length;) {
        const file = queue.pop();
        if (reach.has(walkKey(file))) continue;
        const found = reachOf(file);
        reach.set(walkKey(file), found);
        queue.push(...found.targets);
      }
    };
    // A Surface file that discovery read to follow an import, and that no
    // editor view owns, is no document of the editor's: it is walked where
    // an entry still reaches it, and is no entry by itself once none does
    // (the import that led to it was removed, in a buffer or on disk), so
    // it gives no run and no project of its own.
    const followed = new Set(store.unowned());
    for (const doc of [...documents.values()]) {
      if (doc.origin.endsWith('.eln')) { if (!followed.has(doc)) visit(doc.origin); continue; }
      const own = walking(new Map());
      walkingFrom(doc.origin, () => specifiersThrough(doc.origin, {onUnreadable: () => {}, libraries: own}));
      reach.set(walkKey(doc.origin), {file: doc.origin, targets: [], libraries: librariesOf(own), own, module: true});
    }
    // Every Surface file of the workspace, open or not: which entry reaches a
    // document decides the run it belongs to (runOf).
    for (const file of projectSurfaces()) visit(file);
    // And one that nothing reaches any more is closed: it leaves the
    // TypeScript program with the import that led to it, and with it
    // whatever it and the modules it imports declared for the whole
    // program (a global, a module augmentation), as a service started
    // now never read it.
    let closed = false;
    for (const doc of followed) if (doc.origin.endsWith('.eln') && !reach.has(walkKey(doc.origin))) { store.close(doc.file); forgetKept(doc.origin); closed = true; }
    if (closed) adjustment++;
    for (const {own} of reach.values()) for (const [directory, entry] of own) if (!cache.get(directory)?.library) cache.set(directory, entry);
    const reachedKey = JSON.stringify(librariesOf(cache).map(({packageDir}) => [packageDir, cache.get(packageDir).manifest ?? null]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (reachedKey !== librariesKey) { librariesKey = reachedKey; librariesVersion++; }
    return cache;
  }
  // The run of check:project a file of the editor's belongs to: the entries
  // that reach it (Surface files of the workspace that no other one names,
  // open or not, whose graph holds the file, or the local or library modules
  // their imports walk), or the file itself when none does and it is a
  // Surface file or an open module, as check:project run from it. Its project
  // root is the first entry's by path (projectRoot), and its library cache
  // what the entries reach: a library they do not import is not the
  // application's source there, as in that run of check:project. Kept for the
  // revision.
  let runs = new Map(), runsRevision = -1;
  // The entries of the revision (Surface files no other one names), each
  // closure walked once, and each entry's project root.
  let runIndex;
  function entriesOf() {
    if (runIndex?.revision === revision) return runIndex;
    const closures = new Map(), roots = new Map();
    const closure = start => {
      if (closures.has(start)) return closures.get(start);
      const seen = new Set();
      for (const queue = [start]; queue.length;) { const at = queue.pop(); if (seen.has(at) || !reach.has(at)) continue; seen.add(at); queue.push(...reach.get(at).targets.map(key)); }
      closures.set(start, seen);
      return seen;
    };
    const rootOf = at => { if (!roots.has(at)) roots.set(at, pathRoot(reach.get(at)?.file ?? at)); return roots.get(at); };
    const named = new Set();
    for (const [at, found] of reach) for (const reached of found.targets) if (walkKey(reached) !== at) named.add(walkKey(reached));
    const entries = [...reach.keys()].filter(at => !reach.get(at).module && !named.has(at)).sort();
    runIndex = {revision, entries, closure, rootOf};
    return runIndex;
  }
  // Of several projects, the first by path: the least project root by
  // logicalKey, the key Elnor's TypeScript plugin sorts roots by too.
  const firstRoot = list => list.reduce((first, root) => first === undefined || logicalKey(root) < logicalKey(first) ? root : first, undefined);
  function runOf(file) {
    libraries();
    if (runsRevision !== revision) { runsRevision = revision; runs = new Map(); }
    const target = walkKey(file);
    if (runs.has(target)) return runs.get(target);
    const {entries: all, closure, rootOf} = entriesOf();
    const holds = (at, members) => members.has(target) || [...members].some(member => reach.get(member).modules?.has(target));
    let entries = all.filter(at => holds(at, closure(at)));
    if (!entries.length) entries = reach.has(target) ? [target] : [];
    const cache = walking(new Map());
    for (const entry of entries) for (const at of closure(entry)) for (const [directory, found] of reach.get(at).own) if (!cache.get(directory)?.library) cache.set(directory, found);
    const root = entries.length ? firstRoot(entries.map(rootOf)) : pathRoot(file);
    const run = {libraries: cache, root};
    runs.set(target, run);
    return run;
  }
  // Configurations are disk inputs. Keep even an absent elnor.json in the
  // watcher list so creating it takes effect in an already open editor.
  const declarations = new Map();
  function declarationsAtRoot(directory) {
    if (!declarations.has(directory)) {
      const inputs = new Set();
      const files = workspaceTypes(directory, {onDependency: ({file}) => inputs.add(file)});
      declarations.set(directory, {files, inputs});
    }
    return declarations.get(directory);
  }
  const typesFor = doc => projectTypes ? declarationsAtRoot(runOf(doc.origin).root).files : types;
  // The project root of each module the workspace's Surface files walk
  // (local modules and libraries' modules), as check:project names a
  // library's files in the run the module belongs to (runOf): the root of
  // the first entry by path that reaches it. Each as [real path, root], for
  // Elnor's TypeScript plugin, which knows no entry: a module a Surface
  // file reaches is Elnor's to answer for there too, as check:project
  // checks it, wherever in the tree its Surface files are, and its root
  // names a library's files. Each entry's closure is walked once, and the
  // answer is kept for the revision.
  let rootsKept;
  // What the revision's classification read or looked for (manifests, the
  // candidates of TypeScript's and Elnor's resolution, the files the walks
  // for Surface files read, present or not, by classificationInputs), and
  // the files of libraries the revision read: what decides the answers of a
  // disk revision beyond the workspace's own files. The editor watches
  // them, as a recursive watcher of the workspace skips node_modules and
  // what lies outside the workspace.
  function classificationInputs() {
    ensureActive();
    const cache = libraries(), found = new Set();
    if (projectTypes) for (const directory of projectIndex().given) {
      for (const file of declarationsAtRoot(directory).inputs) found.add(file);
    }
    for (const {file} of classificationInputsOf(cache)) found.add(file);
    for (const {targets, modules} of reach.values()) {
      for (const file of [...(targets ?? []), ...(modules?.values() ?? [])]) if (libraryOf(sourcePath(file), {cache})) found.add(path.resolve(file));
    }
    return [...found].sort();
  }
  function projectRoots() {
    ensureActive();
    libraries();
    if (rootsKept?.revision === revision) return rootsKept.value;
    const {entries, closure, rootOf} = entriesOf(), found = new Map();
    for (const entry of entries) for (const member of closure(entry)) for (const [at, file] of reach.get(member).modules ?? []) {
      const known = found.get(at), root = rootOf(entry);
      if (!known) found.set(at, {file, root}); else known.root = firstRoot([known.root, root]);
    }
    const value = [...found.values()].map(({file, root}) => [sourcePath(file), root]);
    rootsKept = {revision, value};
    return value;
  }
  // What Elnor's TypeScript plugin cannot find out by itself, as it reads
  // no Surface file a module does not import:
  // - roots: the project root of every run (each entry's, and each
  //   document's that no entry reaches), from which the plugin tells a
  //   package's file as this service does (projectFor), wherever the
  //   project lies and whatever its Surface files reach;
  // - libraries: each library the Surface files reach, once, as [the name
  //   written, the real path of the file that writes it (a Surface file,
  //   or a module its imports walk, a library's included), the run's
  //   root]: the plugin classifies that import as check:project does, so
  //   a library that only Surface files import, or only another such
  //   library's module, is a library there too, with every rule of a
  //   library's module.
  // Kept for the revision.
  let runsKept;
  function surfaceRuns() {
    ensureActive();
    const {given} = projectIndex();
    if (runsKept?.revision === revision) return runsKept.value;
    const found = new Map();
    for (const at of [...reach.keys()].sort()) {
      const reached = reach.get(at);
      for (const [specifier, packageDir, from] of reached.headers ?? []) if (!found.has(packageDir)) found.set(packageDir, [specifier, from, runOf(reached.file).root]);
    }
    runsKept = {revision, value: {roots: [...given].sort(), libraries: [...found.values()]}};
    return runsKept.value;
  }
  // How a file's messages name a library's files: as check:project names
  // them in the run the file belongs to (runOf, libraryNames).
  function namesFor(file) {
    const run = runOf(file);
    return libraryNames(run.libraries, run.root);
  }
  // Each Surface document's projection has the name check:project gives it
  // (projectionName): beside the Surface file, at a name that no file on disk
  // and no open document holds. Named once per revision, as the program is
  // built once per revision. A projection is a script of the program, reached
  // by naming its Surface file; the host's file system answers (fileExists,
  // readFile, directoryExists) never include it, so resolving a module path
  // finds what the disk and the buffers hold, as check:project and VS Code's
  // TypeScript find it.
  // Whatever names a Surface file by its .eln path reaches its module
  // (facadeName), at the Surface file's own path under the workspace root as
  // Elnor's plugin has it, which re-exports the projection's component.
  // A projection never has a name a triple-slash reference in the program
  // names (referencedPaths), and a file a reference names by a path in
  // another case is a root by the name the disk spells first (caseRoots), as
  // in check:project: within a revision, the names such a reference takes
  // and such roots are added (settle) and the program is built again. Each
  // revision starts afresh, as check:project does. So is the name a
  // triple-slash reference holds a local module by, where an import of it
  // would get another (references, moduleFileName), but it carries over:
  // each revision's first program says again which names its references
  // give, from scratch, so a reference taken out names nothing, and later
  // programs of the revision only add. The modules that resolved with other
  // names resolve again (resolvedWith), once for each change.
  let namesKey = '', names = new Map(), projected = new Map(), facades = new Map();
  let settledRevision = -1, referenced = new Set(), cased = new Set(), adjustment = 0;
  let references = new Map(), referencesVersion = 0, referencesRevision = -1;
  // Kept by the path TypeScript holds a file by (toPath), which it asks
  // hasInvalidatedResolutions with: in lower case where the file system
  // ignores case, on macOS as on Windows.
  const resolvedWith = new Map(), canonicalName = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames);
  const resolutionKey = file => ts.toPath(file, root, canonicalName);
  function sameRevision() { if (settledRevision !== revision) { settledRevision = revision; referenced = new Set(); cased = new Set(); } }
  // Whether the names the program's references give changed.
  function settleReferences(program, reached) {
    if (referencesRevision === revision) return addReferenceNames(ts, program, references, root, libraries(), reached);
    referencesRevision = revision;
    const next = new Map();
    addReferenceNames(ts, program, next, root, libraries(), reached);
    if (next.size === references.size && [...next].every(([key, name]) => references.get(key) === name)) return false;
    references = next;
    return true;
  }
  function projections() {
    sameRevision();
    if (namesKey === `${revision}:${adjustment}`) return;
    namesKey = `${revision}:${adjustment}`; names = new Map(); projected = new Map(); facades = new Map();
    const taken = file => fileOnDisk(file) || !!document(file) || referenced.has(programKey(ts, file));
    for (const doc of documents.values()) if (doc.origin.endsWith('.eln')) {
      const name = projectionName(doc.origin, taken);
      names.set(doc, name); projected.set(logicalKey(name), doc); facades.set(logicalKey(facadeName(doc.origin, root)), doc);
    }
  }
  const virtualName = doc => { if (!doc.origin.endsWith('.eln')) return doc.origin; projections(); return names.get(doc); };
  // The Surface document whose projection a file name is, if it is one.
  const projectionDocument = file => { projections(); return projected.get(logicalKey(path.resolve(root, file))); };
  // The Surface document whose module a file name is, if it is one.
  const facadeDocument = file => { projections(); return facades.get(logicalKey(path.resolve(root, file))); };
  // A script of the program, and its text: a projection, a Surface file's
  // module, or a document (an open module).
  function script(file) {
    const projection = projectionDocument(file);
    if (projection) return {doc: projection, text: projection.projection?.map.source ?? projection.source};
    const facade = facadeDocument(file);
    if (facade) return {doc: facade, text: facadeText(facade.origin)};
    const doc = document(file);
    return doc && !doc.origin.endsWith('.eln') ? {doc, text: doc.source} : undefined;
  }
  function ensureActive() { if (disposed) throw Error('Language service is disposed'); }
  // Each document is its own query, so what validation computes is kept
  // across queries, by the inputs it read (see validation-cache.mjs): the
  // plans of local modules and each document's validation. Parses, kept by
  // the text parsed, have a cache of their own (parses): every text typed in
  // a module or a Surface file adds one, and they must not push out the
  // results that cost a program.
  const cache = createFingerprintCache(), parses = createFingerprintCache();
  // Local modules are read from the store first, so an edited index is
  // followed as typed; a missing one is skipped as by the checker.
  const readModule=file=>{const doc=document(file);return doc?doc.source:fs.readFileSync(file,'utf8');};
  // The .eln files a module reaches, each module parsed once for each text.
  const discoveryHost = {
    fileExists: file => !!document(file) || ts.sys.fileExists(file),
    readFile: file => document(file)?.source ?? ts.sys.readFile(file)
  };
  const specifiersThrough=(module,options)=>surfaceSpecifiersThrough(module,{readFile:readModule,host:discoveryHost,cache:parses,libraries:classifying(),...options});
  function discover(doc){
    // Discovery owns no editor view and must preserve existing dirty buffers.
    // A Surface file that is missing or cannot be read is not loaded: reading
    // the graph reports it where it is named (graphOf).
    const load=imported=>{
      const existing=document(imported);
      if(existing){store.open(imported,existing.source,{explicit:false});return;}
      let text;
      try{text=fs.readFileSync(imported,'utf8');}catch{return;}
      open(imported,text,{dependency:true});
    };
    // The .eln files reached through local modules, as the checker's graph
    // reads them; TypeScript decides later which names are components. A
    // module that cannot be read is reported by graphOf. Imported files load
    // first, then those the modules reach.
    const ir=doc.projection?.ir;
    const reached=ir?[...surfaceFilesReachedBy(ir,{importer:doc.origin,surfacesOf:specifiersThrough,onUnreadable:()=>{},libraries:classifying()})]:[];
    for(const {target,direct} of reached)if(direct)load(target);
    if(!doc.origin.endsWith('.eln'))for(const surface of specifiersThrough(doc.origin,{onUnreadable:()=>{}}))load(surface);
    for(const {target,direct} of reached)if(!direct)load(target);
  }
  // Modules resolve to where they are; an editor publishes markers under the
  // path it opened, which may reach the workspace through a junction or a link.
  // Elnor's TypeScript plugin names a Surface file by the same rule, from the
  // root the extension gives it.
  const opened = file => openedPath(file, root);
  // What check:project finds reading the graph with a Surface document as
  // its entry, over the editor's buffers (surface-graph.mjs): a document's
  // text, or else the disk. Any of it blocks that document, as it blocks
  // check:project: nothing is type checked from it. The Surface files it
  // reaches are parsed by check:project's parser, which recovers from
  // nothing, each text once; the document itself is read as the editor
  // recovers it while it is typed (its projection), whose own parse errors
  // it reports. Read again for every query, as check:project reads again on
  // every run: a buffer, a saved file, a permission or a link may have
  // changed with no event.
  const readSurface = file => document(file)?.source ?? fs.readFileSync(file, 'utf8');
  function strictParse(source, file) {
    const {ir, error} = parses.get(JSON.stringify(['surface', sourceKey(file), source]), () => {
      try { return {ir: parseSurface(source, file)}; } catch (caught) { return {error: caught}; }
    });
    if (error) throw error;
    return ir;
  }
  const graphOf = doc => readSurfaceGraph(doc.origin, {readSurface, surfacesOf: specifiersThrough, libraries: classifying(),
    parse: (source, file) => key(file) === key(doc.file) && doc.projection?.ir ? doc.projection.ir : strictParse(source, file)});
  function open(file, source, {dependency=false}={}) {
    ensureActive();
    file = path.resolve(root, file);
    // JavaScript local modules are documents too: an index may be .js or .mjs.
    if (!file.endsWith('.eln') && !/\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(file)) throw Error('Only Surface, TypeScript and JavaScript documents are supported');
    forgetKept(file);
    const doc=store.open(file,source,{explicit:!dependency});
    const projection=doc.file.endsWith('.eln')?projectSurface(doc.source,doc.file):null;
    Object.assign(doc,{version:++revision,projection,projectionFile:doc.file});
    discover(doc);
    return doc.version;
  }
  const readDisk = queryReader(file => ts.sys.readFile(file));
  const host = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => {
      // Opening a declaration makes its buffer available to the host. It
      // must not introduce its globals into every project in the workspace.
      const scripts = [...documents.values()]
        .filter(doc => !projectTypes || !isDeclarationFileName(doc.origin)).map(virtualName);
      return [...new Set([...[...cased].sort(), ...scripts, ...types])];
    },
    getScriptVersion: file => `${script(file)?.doc.version ?? 0}:${diskRevision}`,
    getProjectVersion: () => `${revision}:${adjustment}`,
    getScriptSnapshot: file => {
      const source = script(file)?.text ?? ts.sys.readFile(file);
      return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
    fileExists: file => !!document(file) || ts.sys.fileExists(file),
    readFile: file => {
      const doc = document(file);
      return doc ? doc.projection?.map.source ?? doc.source : readDisk(file);
    },
    readDirectory: ts.sys.readDirectory,
    directoryExists: directory => holdsDocuments(directory) || ts.sys.directoryExists(directory),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    hasInvalidatedResolutions: file => { const version = resolvedWith.get(resolutionKey(file)); return version !== undefined && version !== resolutionVersion(); },
    resolveModuleNameLiterals: (literals, containingFile, redirected, compilerOptions, sourceFile) => literals.map(literal => {
      const name = literal.text;
      // A Surface file's module re-exports its projection, which nothing
      // else reaches. It goes first: its literal is not a specifier of the
      // Surface file, whatever refusal sits at its place in the file's text.
      const facade = facadeDocument(containingFile);
      if (facade) return {resolvedModule: {resolvedFileName: virtualName(facade), extension: ts.Extension.Mts}};
      // A specifier a library's error is reported at resolves to no module,
      // as in check:project: its bindings are typed any.
      if (sourceFile && refusedLiteral(sourceFile, literal, refused())) return {resolvedModule: undefined};
      // A projection's header or a local module that names a Surface file by
      // its .eln path reaches the Surface file's module. Any other path,
      // X.eln.mjs included, names a file on disk, in a header as in a module.
      // A package's module is not the application's: Elnor reads no Surface
      // file it names, even one open in the editor, and the path stays
      // unresolved, as in check:project (packageFile).
      const surface = /^\.\.?\/.*\.eln$/.test(name) ? name : undefined;
      if (surface) {
        if (!projectionDocument(containingFile) && packageFile(containingFile, libraries())) return {resolvedModule: undefined};
        const doc = document(sourceImport(containingFile, surface));
        return {resolvedModule: doc?.projection ? surfaceResolution(ts, facadeName(doc.origin, root)) : undefined};
      }
      // The name a program holds the module by (moduleFileName), and a
      // relative path in another case than the disk's (pathCase), as
      // check:project resolves them.
      const from = sourcePath(containingFile);
      const resolved=resolveModule(name,from,options,host,resolutionMode(sourceFile,literal,compilerOptions));
      if (!resolved) return {resolvedModule: undefined};
      return heldModule(resolved, name, from, {root, references, libraries: libraries()});
    }),
  };
  // A module resolved with the references' names of another settling, or
  // with another set of libraries, resolves again.
  // And with another view of the disk: what a reference resolves, through
  // the links on its way, decides whether it leaves a library's package.
  const resolutionVersion = () => `${referencesVersion}:${libraries() && librariesVersion}:${refused() && refusedVersion}:${viewVersion}`;
  // A stylesheet or an asset that resolves to no module, refused or not, is
  // typed by Elnor's module for it, as in check:project (assetResolution).
  const resolveLiterals = host.resolveModuleNameLiterals;
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions, sourceFile, ...rest) => {
    resolvedWith.set(resolutionKey(containingFile), resolutionVersion());
    return resolveLiterals(literals, containingFile, redirected, compilerOptions, sourceFile, ...rest).map((result, index) => {
      const asset = assetResolution(literals[index].text, resolutionMode(sourceFile, literals[index], compilerOptions), ts, result.resolvedModule);
      return asset ? {...result, resolvedModule: asset} : result;
    });
  };
  const ls = ts.createLanguageService(host, ts.createDocumentRegistry());
  // The program, once no projection has a name a triple-slash reference in
  // it names. Every query that reads the program or a projection's name
  // settles it first.
  function settle(selected) {
    libraries();
    if (selected !== types && (selected.length !== types.length || selected.some((file, i) => file !== types[i]))) {
      types = selected;
      adjustment++;
      settledRevision = referencesRevision = -1;
    }
    for (;;) {
      projections();
      const program = ls.getProgram();
      const taken = new Set([...names.values()].map(name => programKey(ts, name)));
      const clashes = [...referencedPaths(ts, program)].filter(key => taken.has(key));
      // A file only a refused import reaches adds no root (reachedThrough).
      const reached = reachedThrough(program, refused());
      const roots = [...caseRoots(ts, program, libraries(), reached)].filter(file => !cased.has(file));
      const named = settleReferences(program, reached);
      if (!clashes.length && !roots.length && !named) return program;
      for (const key of clashes) referenced.add(key);
      for (const file of roots) cased.add(file);
      if (named) referencesVersion++;
      adjustment++;
    }
  }
  // Index the same physical prefixes once per revision. Only buffers and
  // the workspace root are covered here. The host still asks the disk for
  // every other directory.
  let directoryRevision = -1, bufferDirectories;
  function holdsDocuments(directory) {
    const name = key(directory);
    if (name === key(root)) return true;
    if (directoryRevision !== revision) {
      bufferDirectories = new Set();
      for (const doc of documents.values()) {
        const file = key(doc.origin);
        for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
          bufferDirectories.add(file.slice(0, i));
        }
      }
      directoryRevision = revision;
    }
    return bufferDirectories.has(name);
  }
  // What the editor's buffers say about a path the module host is asked
  // about: a document's text, or whether a directory holds one. The disk says
  // the rest, and is fingerprinted.
  function bufferAnswer([kind, file]) {
    if (kind === 'view') { diskView(); return viewVersion; }
    if (kind === 'directory') return holdsDocuments(file);
    const doc = document(file);
    return doc ? doc.projection?.map.source ?? doc.source : null;
  }
  // The host modules are planned with: the program's, which a library's
  // classification asks for real paths too, as check:project's planner does
  // (a linked library's files are known by their real paths).
  const planHost = {...host, realpath: file => ts.sys.realpath(file)};
  // The module host, asking about each path it is asked about, before it reads.
  function observedHost(ask, onDependency) {
    const observe = (kind, method) => file => { ask([kind, path.resolve(file)]); onDependency({file, kind}); return planHost[method](file); };
    return {...planHost, readFile: observe('file', 'readFile'), fileExists: observe('file', 'fileExists'), directoryExists: observe('directory', 'directoryExists')};
  }
  // The planner's include, where the errors of a local module, and of the
  // local modules it reaches, are planned once for every importer and kept
  // while the texts and the files planning read are the same. The rest needs
  // no program and is resolved again each time, with the revision's library
  // cache. A library is planned from its import, so that the kept plan knows
  // the library (its .js modules are errors): its own cache is the plan's.
  // What its bare imports classify as is the view's (walking), read once
  // for every plan and not through the host that records what a plan
  // read: a plan is kept for the view it classified with (keptPlanner).
  const keptPlanner = (ask, onDependency) => { ask(['view']); return createModulePlanner(observedHost(ask, onDependency), {libraries: walking(new Map()), classifyHost: planHost}); };
  function include(specifier, importer, location, binding) {
    const planner = createModulePlanner(planHost, {libraries: classifying()}), resolved = planner.resolve(specifier, importer, binding);
    if (!resolved.file || resolved.asset) return planner.include(specifier, importer, location, binding);
    const library = !/^\.\.?\//.test(specifier);
    return {errors: cache.answered(JSON.stringify(['plan', resolved.file, library]), bufferAnswer, (ask, onDependency) => {
      const kept = keptPlanner(ask, onDependency);
      return library ? kept.include(specifier, importer, location, binding).errors : kept.errors(resolved.file);
    })};
  }
  // The modules packaging refuses by their path through the value imports of
  // the Surface documents (refusedModules), asked again each time: include
  // keeps what it planned by the texts and files it read, and the runtime
  // paths of a document are kept by its projection, made from its text.
  const runtimePaths = new WeakMap();
  // Kept for the revision; a change in it resolves every module again
  // (refusedVersion, resolvedWith), as a refused specifier resolves to no
  // module.
  let refusedRevision = -1, refusedKept = new Set(), refusedKey = '[]', refusedVersion = 0;
  function refused() {
    if (refusedRevision === revision) return refusedKept;
    refusedRevision = revision;
    const paths = ir => {
      const projection = document(ir.filename).projection;
      if (!runtimePaths.has(projection)) runtimePaths.set(projection, runtimeModulePaths(projection));
      return runtimePaths.get(projection);
    };
    refusedKept = refusedModules([...documents.values()].filter(doc => doc.projection?.ir).map(doc => doc.projection.ir), {include, runtimePaths: paths, libraries: classifying()});
    const kept = JSON.stringify([...refusedKept].sort());
    if (kept !== refusedKey) { refusedKey = kept; refusedVersion++; }
    return refusedKept;
  }
  // A Surface document's own validation, kept by its file, its text, the
  // component records it was resolved with, and what include answers for
  // each of its imports.
  // And by how the revision classifies each bare name of its header (an
  // import only types read is classified too), code and message: a package
  // that comes to lead to a Surface file on disk, stops, or leads to another
  // one validates the header again with no edit to it, so that the message
  // names the file on disk.
  function validated(ir, source) {
    const from = sourcePath(ir.filename);
    const classified = ir.imports.filter(imp => bareSpecifier(imp.path))
      .map(imp => classifySpecifier(imp.path, from, {ts, cache: probing()}) ?? null);
    const base = JSON.stringify(['component', ir.filename, source, ir.imports.filter(imp => imp.component), classified]);
    return cache.answered(base, call => include(...call).errors, ask => validateComponent(ir, {include: (...call) => ({errors: ask(call)}), libraries: classifying()}));
  }
  // A package.json decides how bare imports classify (a library's entry and
  // version, an ordinary package's Surface files, the application's own
  // name): an edit to one alone starts a disk revision too, so every
  // refusal it decides is decided again.
  function invalidateDisk(file) {
    ensureActive();
    if (!diskPath(file)) throw Error('Expected a Surface, TypeScript or JavaScript disk path, a package.json or an absolute path');
    // Conservatively refresh all disk snapshots and failed module resolutions.
    // Owned editor buffers remain authoritative; no disk source is adopted.
    // A Surface file created, renamed or removed on disk changes the
    // workspace's Surface files (workspaceSurfaces), read again from here.
    if (viewInput(file)) surfaceWalks = undefined;
    declarations.clear();
    revision++; diskRevision++; ls.cleanupSemanticCache();
    // A Surface file discovery read from disk and no editor view owns (a
    // library's, under node_modules, which the editor does not open) is read
    // again: what it holds is the disk's.
    for(const doc of store.unowned())store.close(doc.file);
    // A saved index may now re-export another Surface file.
    for(const doc of [...documents.values()])discover(doc);
  }
  function requireSurface(file) {
    ensureActive();
    store.assertCurrent();
    const doc = document(file);
    if (!doc?.projection) throw Error(`Surface document is not open: ${file}`);
    return doc;
  }
  // A location in the user's terms: a Surface source rather than its virtual
  // module, under the path the editor opened.
  function originalLocation(file, span) {
    const projection = projectionDocument(file);
    if (projection?.projection) {
      const mapped = projection.projection.map.toOriginal(span.start, span.length);
      return mapped ? {file: opened(projection.file), ...mapped} : null;
    }
    // A Surface file's module is Elnor's text: a place in it is the
    // component's name, as the plugin maps it.
    const facade = facadeDocument(file);
    if (facade) {
      const name = facade.projection?.ir?.nameSpan;
      return name ? {file: opened(facade.file), start: name.start, length: name.length} : null;
    }
    return {file: opened(path.resolve(file)), ...span};
  }
  function format(file,formatOptions={}){
    const doc=requireSurface(file);
    store.assertCurrent({synchronized:true,operation:'formatting'});
    if(!store.isAcknowledged(file))throw Error('Formatting requires an explicitly opened Surface document');
    // Analyze the original owned snapshot, never a recovered/generated projection.
    return formatSurface(doc.source,{...formatOptions,filename:doc.file});
  }
  // The files of a program that valid imports reach (reachedFiles), as
  // check:project finds them: a refused specifier in a Surface document's
  // header is known by its place in the document.
  // Kept by program for the revision: settle and every query of the revision
  // share one walk.
  let reachedKept = new WeakMap();
  // A file's real path, looked up once for the disk revision: every
  // literal of a file asks from it.
  let realNames = new Map(), realNamesRevision = -1;
  const realName = file => {
    if (realNamesRevision !== diskRevision) { realNamesRevision = diskRevision; realNames = new Map(); }
    if (!realNames.has(file)) realNames.set(file, sourcePath(file));
    return realNames.get(file);
  };
  function reachedThrough(program, refusing) {
    const kept = reachedKept.get(program);
    if (kept?.revision === revision && kept.refusing === refusing) return kept.reached;
    const reached = reachedFiles(ts, program, {refusedAt: (source, literal) => refusedLiteral(source, literal, refusing)});
    reachedKept.set(program, {revision, refusing, reached});
    return reached;
  }
  // Whether a specifier of a program's source file is one a library's error
  // is reported at: in a Surface document's header, known by its place in the
  // document. A Surface file's module has no specifier of the Surface file.
  // In a module, a name the module refuses, as check:project refuses it in
  // any module it checks (moduleRefusals): every import of the name in one
  // resolution mode.
  function refusedLiteral(source, literal, refusing) {
    if (facadeDocument(source.fileName)) return false;
    const start = literal.getStart(source) + 1, doc = projectionDocument(source.fileName);
    // A reference by which a library's file leaves its package resolves to
    // no module, wherever it is written (a Surface file's header or body,
    // a module, a declaration file) and whatever its form, as in
    // check:project (libraryEscape, the one test).
    if (escapableSpecifier(literal.text) && libraries().size && libraryEscape(literal.text, realName(doc ? doc.origin : source.fileName), {cache: libraries()})) return true;
    if (doc) {
      const original = refusing.size && doc.projection?.map.toOriginal(start, literal.text.length);
      return !!original && refusedImport(refusing, doc.file, original.start);
    }
    if (packageFile(source.fileName, libraries())) return false;
    // The classifier is asked with a cache of its own: what it finds here
    // records no library of the revision.
    const name = literal.text, from = sourcePath(source.fileName), relative = /^\.\.?\//.test(name);
    const found = relative ? undefined : classifyImport(name, from, {ts, cache: probing()});
    // What refuses it is check:project's rule (literalRefusal). A name
    // nothing provides (absent) holds no literal, as there: an import of it
    // the planner does not refuse keeps TS2307.
    const refusal = literalRefusal(name, found, {declaration: source.isDeclarationFile, commonjs: () => ts.getModeForUsageLocation(source, literal, options) === ts.ModuleKind.CommonJS,
      inLibrary: () => !!libraryOf(from, {cache: libraries()}), refusals: () => moduleRefusals(source.fileName)});
    return !!refusal && (refusal.every || !found?.absent);
  }
  // A module's refused library imports, by name (libraryRefusals), as
  // check:project finds them in any module its program checks, whether a
  // Surface file reaches it through a value or only through types: the
  // planner's errors for the module, kept by what planning read, as include
  // keeps them. Each is also a refusal of the revision (refused), where its
  // specifier is.
  let refusalsRevision = -1, refusalsKept = new Map(), probingRevision = -1, probingKept = new Map();
  const probing = () => { if (probingRevision !== revision) { probingRevision = revision; probingKept = walking(new Map()); } return probingKept; };
  function moduleRefusals(file) {
    if (refusalsRevision !== revision) { refusalsRevision = revision; refusalsKept = new Map(); }
    const real = sourcePath(file), at = sourceKey(real);
    if (!refusalsKept.has(at)) {
      const errors = cache.answered(JSON.stringify(['plan', real, false]), bufferAnswer, (ask, onDependency) => keptPlanner(ask, onDependency).errors(real));
      const found = libraryRefusals(errors, real);
      if (refusedRevision === revision) for (const list of found.values()) for (const error of list) refusedKept.add(`${sourceKey(error.file)}#${error.start}`);
      refusalsKept.set(at, found);
    }
    return refusalsKept.get(at);
  }
  // A Surface file reached through an import is known by its real path until
  // the editor opens it; its diagnostics are under the opened path all the same.
  // A message names a library's file by its package, as check:project does
  // (libraryNames), the workspace root standing for the project's.
  function diagnostics(file) {
    const found = surfaceDiagnostics(file), names = namesFor(requireSurface(file).origin);
    // The mark a refusal carries (libraryError) is the tools' own.
    return found.map(({refusal, ...error}) => ({...error, file: opened(error.file), message: names.text(error.message)}));
  }
  function surfaceDiagnostics(file) {
    const doc = requireSurface(file);
    const located = error => {
      const start = Math.max(0, Math.min(error.start ?? 0, doc.source.length));
      return {...error, file: doc.file, start, length: Math.min(error.length ?? 1, doc.source.length - start), code: error.code ?? 'ELN-PARSE', message: error.message, ...position(doc.source, start)};
    };
    const errors = doc.projection.errors.map(located);
    if (!doc.projection.ir) return errors;
    // What blocks the document, where it is in the document: check:project
    // reports that and nothing else.
    const blocked = graphOf(doc).diagnostics;
    if (blocked.length) return [...errors, ...blocked.filter(error => key(error.file) === key(doc.file)).map(located)];
    settle(typesFor(doc));
    const graph = new Map([...documents.values()]
      .filter(d => d.projection?.ir).map(d => [d.file, d.projection.ir]));
    // TypeScript decides which imported names are components, as in the
    // checker; validation then sees them as component records.
    const virtualOf = file => projectionDocument(file)?.projection?.ir?.filename;
    // A Surface document that does not parse reports its own error.
    const unparsed = file => { const doc = document(file); return Boolean(doc && !doc.projection?.ir); };
    const refusing = refused();
    const {components, diagnostics: importErrors} = resolveComponentImports(ts, ls.getProgram(), [...graph.values()], {virtualOf, unparsed, refused: refusing, libraries: runOf(doc.origin).libraries, reached: reachedThrough(ls.getProgram(), refusing)});
    // Validating a component reports errors in its own file only, and only
    // this document's errors are kept here, so no other one is validated.
    const validate = ir => key(ir.filename) === key(doc.file) ? validated(ir, doc.source) : [];
    for (const error of [...validateGraph(withComponentImports(graph, components), {knownFiles: [...documents.values()].map(d => d.file), validate, libraries: runOf(doc.origin).libraries}), ...importErrors]) {
      if (key(error.file) === key(doc.file)) errors.push({...error, ...position(doc.source, error.start)});
    }
    if(doc.projection.guardChecks?.length){
      for(const error of guardCallConflicts(ts,ls.getProgram(),virtualName(doc),doc.projection.guardChecks)){
        errors.push({...error,file:doc.file,...position(doc.source,error.start)});
      }
    }
    for(const error of durableTypeErrors(ts,ls.getProgram(),virtualName(doc),doc.projection)){
      const span=error.generated===undefined?{start:error.start,length:error.length}:doc.projection.ir.nameSpan;
      errors.push({code:error.code,message:error.message,file:doc.file,...span,...position(doc.source,span.start),...(error.generated===undefined?{}:{approximate:true})});
    }
    for(const warning of ownerIdentityWarnings(ts,ls.getProgram(),virtualName(doc),doc.projection.ownerChecks)){
      errors.push({...warning,file:doc.file,...position(doc.source,warning.start)});
    }
    for(const warning of [...staleWriteWarnings(ts,ls.getProgram(),virtualName(doc),doc.projection),...unownedWorkWarnings(ts,ls.getProgram(),virtualName(doc),doc.projection)]){
      const original=doc.projection.map.toOriginal(warning.start,warning.length);
      if(original)errors.push({...warning,...original,file:doc.file,...position(doc.source,original.start)});
    }
    // A relative module path in another case than the disk's, where the
    // header writes it, as check:project reports it.
    const projected = ls.getProgram().getSourceFile(virtualName(doc));
    for (const {stored, ...site} of projected ? pathCaseSites(ts, ls.getProgram(), projected) : []) {
      const original = doc.projection.map.toOriginal(site.start, site.length);
      if (original) errors.push({...miscasedModuleDiagnostic({...site, importer: doc.file, ...original}, stored), ...position(doc.source, original.start)});
    }
    // A reference by which a library's Surface file leaves its package,
    // outside its header (an import type expression in a parameter or in
    // the body), is told where it is, as check:project tells it: on the
    // line the projection maps it to, where the line has its text
    // (lineSite). The header's are told by validation, at the same place.
    const escapes = [], surfaceReal = projected?.imports?.length ? sourcePath(doc.origin) : undefined;
    for (const literal of projected?.imports ?? []) {
      if (!ts.isStringLiteralLike(literal) || !escapableSpecifier(literal.text)) continue;
      const escape = libraryEscape(literal.text, surfaceReal, {cache: libraries()});
      if (!escape) continue;
      const at = literal.getStart(projected) + 1;
      const exact = originalLocation(virtualName(doc), {start: at, length: literal.text.length}) ?? {file: doc.file, ...doc.projection.ir.nameSpan};
      const site = lineSite(doc.source, position(doc.source, exact.start).line, literal.text);
      escapes.push({start: literal.getStart(projected), end: literal.end});
      if (!errors.some(error => error.code === escape.code && error.start === site.start))
        errors.push({file: doc.file, ...site, code: escape.code, message: escape.message, ...position(doc.source, site.start)});
    }
    // What TypeScript reports in an import a library's error is reported at
    // follows from it, as in check:project: only the library's error is told.
    // So does what it reports at a refused import (an ordinary package's
    // Surface file, ELN-IMPORT), and at a literal such an escape leaves
    // unresolved.
    const refusedAt = new Set(errors.filter(error => libraryError(error) || refusedImport(refusing, doc.file, error.start)).flatMap(error => doc.projection.map.toGenerated(error.start)));
    const followers = projected ? [...declarationsAt(ts, projected, refusedAt), ...escapes] : [];
    for (const d of [...ls.getSyntacticDiagnostics(virtualName(doc)), ...ls.getSemanticDiagnostics(virtualName(doc))]) {
      if(doc.projection.recoveryTails?.some(tail=>d.start>=tail.start&&d.start<tail.end))continue;
      if(followers.some(range=>d.start>=range.start&&d.start<range.end))continue;
      // The planner tells a stylesheet import that binds names.
      if(projected&&stylesheetBinding(ts,projected,d.start))continue;
      if(doc.projection.generatedTypeRanges?.some(range=>d.start>=range.start&&d.start<range.end))continue;
      // An untyped handler parameter of a tag whose name has no type only
      // follows from the error at the tag's import, as in check:project.
      if(projected&&untypedTagHandler(ts,ls.getProgram().getTypeChecker(),projected,d,doc.projection.handlerParams))continue;
      const exact = originalLocation(virtualName(doc), {start: d.start ?? 0, length: d.length ?? 0});
      // What names the module Elnor types a stylesheet or an asset with is
      // ELN-ASSET-IMPORT, once, placed as check:project places it (lineSite).
      const asset = projected && assetModuleError(ts, projected, d);
      if (asset) {
        const at = exact ?? {file: doc.file, ...doc.projection.ir.nameSpan};
        const site = lineSite(doc.source, position(doc.source, at.start).line, projected.text.slice(d.start, d.start + d.length));
        if (!errors.some(error => error.code === asset.code && error.start === site.start && error.length === site.length && error.message === asset.message))
          errors.push({file: doc.file, ...site, ...asset, ...position(doc.source, site.start)});
        continue;
      }
      // Never report a virtual offset as a source offset. Unmapped errors are
      // explicitly anchored to the managed action whose generated text they
      // fall in, or else to the component, with their provenance retained.
      const action = exact ? undefined : doc.projection.managedRanges.find(range => d.start >= range.start && d.start < range.end);
      const mapped = exact ?? {file: doc.file, ...(action?.nameSpan ?? doc.projection.ir.nameSpan)};
      // A message names a managed action, not its generated implementation.
      const message = managedActionMessage(surfaceDiagnosticMessage(ts, d, () => ls.getProgram()?.getTypeChecker()), doc.projection.managed);
      errors.push({...mapped, code: `TS${d.code}`, message, ...position(doc.source, mapped.start), approximate: !exact});
    }
    return errors;
  }
  // TypeScript checks no JavaScript without checkJs, in this program or in an
  // editor's TypeScript server. The linking errors check:project reports in
  // JavaScript local modules (a missing module or member, an ambiguous star
  // export) come from the checker's own function, over a program rooted where
  // check:project roots its own: the Surface documents that nothing blocks,
  // and the declarations the project lists. A module that only an ordinary
  // open document, or a blocked one, reaches is not checked. Positions are
  // those of the text analyzed, buffer or disk.
  // What reading the graph finds from each Surface document the editor opened
  // (graphOf) is reported here too where it is outside that document, once
  // however many documents reach it: in a module (a Surface file missing or
  // unreadable where it names it, a local module that cannot be read), or in
  // another Surface file (its own parse error, a Surface file it names). No
  // TypeScript tool reports in a Surface file, and a Surface file's own
  // diagnostics are the editor's only while it shows the file. As in
  // check:project, a document that reading blocks has nothing else checked.
  // The contract: what is found in another Surface file is returned even
  // when that file is open here, explicitly as an editor opens it or not.
  // This service does not know which files the editor shows, so the caller
  // drops the errors of a Surface file it shows, whose own diagnostics()
  // report what is wrong in it (the VS Code extension does), and publishes
  // the rest.
  // Messages name a library's file by its package, as diagnostics() does.
  function javascriptDiagnostics() {
    const found = moduleDiagnostics();
    return found.map(error => ({...error, message: namesFor(error.file).text(error.message)}));
  }
  function moduleDiagnostics() {
    ensureActive();
    store.assertCurrent();
    const entries = [...new Map(store.snapshots().map(view => document(view.file)).filter(doc => doc?.projection).map(doc => [key(doc.file), doc])).values()];
    const found = new Map(), unblocked = [];
    for (const doc of entries) {
      const blocked = graphOf(doc).diagnostics;
      if (!blocked.length) { unblocked.push(doc); continue; }
      for (const error of blocked) if (key(error.file) !== key(doc.file)) found.set(`${key(error.file)}:${error.start}`, error);
    }
    const located = [...found.values()].map(error => {
      const text = readModule(error.file), start = Math.max(0, Math.min(error.start ?? 0, text.length));
      const length = Math.min(error.length ?? 1, text.length - start), at = position(text, start), end = position(text, start + length);
      return {file: opened(path.resolve(error.file)), start, length, code: error.code ?? 'ELN-PARSE', message: error.message, line: at.line, column: at.column, endLine: end.line, endColumn: end.column};
    });
    // Nothing unblocked, nothing to check: no program is built.
    if (!unblocked.length) return located;
    const groups = new Map();
    for (const doc of unblocked) {
      const selected = typesFor(doc), id = JSON.stringify(selected);
      if (!groups.has(id)) groups.set(id, {selected, docs: []});
      groups.get(id).docs.push(doc);
    }
    // Several roots can reach the same JS module. Publish each distinct
    // diagnostic once, even if more than one declaration set exposes it.
    const linking = new Map();
    for (const {selected, docs} of groups.values()) {
      for (const error of linkingFor(docs, selected)) {
        const {file, start, length, code, message} = error;
        linking.set(JSON.stringify([key(file), start, length, code, message]), error);
      }
    }
    return [...linking.values(), ...located];
  }
  function linkingFor(unblocked, selected) {
    const program = settle(selected);
    const reached = reachedThrough(program, refused());
    const scripts = program.getSourceFiles().filter(source => /\.[cm]?jsx?$/i.test(source.fileName) && !source.isDeclarationFile && !packageFile(source.fileName, libraries(), reached));
    const rootNames = [...new Set([...[...cased].sort(), ...unblocked.map(virtualName), ...types])];
    // A compiler host that answers from this program: the files it parsed and
    // the resolutions it recorded, so nothing is read or resolved twice. Its
    // roots include every Surface document, so it holds what they reach.
    // File system answers are kept for this one program: the package scopes
    // of every file are looked up again in a new program.
    const once = (answer, kept = new Map()) => file => { if (!kept.has(file)) kept.set(file, answer(file)); return kept.get(file); };
    const compiler = Object.assign(Object.create(ts.createCompilerHost(options, true)), {
      fileExists: once(host.fileExists), readFile: once(host.readFile), directoryExists: once(host.directoryExists), getCurrentDirectory: () => root,
      getSourceFile: (file, language) => {
        const loaded = program.getSourceFile(file);
        if (loaded) return loaded;
        const text = host.readFile(file);
        return text === undefined ? undefined : ts.createSourceFile(file, text, language, true);
      },
      resolveModuleNameLiterals: (literals, containingFile, redirected, compilerOptions, sourceFile, ...rest) => {
        const loaded = program.getSourceFile(containingFile);
        return loaded ? literals.map(literal => program.getResolvedModule(loaded, literal.text, ts.getModeForUsageLocation(sourceFile, literal, compilerOptions)) ?? {resolvedModule: undefined})
          : resolveLiterals(literals, containingFile, redirected, compilerOptions, sourceFile, ...rest);
      },
    });
    return javascriptLinkingDiagnostics(ts, program, scripts, compiler, {rootNames}).map(d => {
      const start = d.file.getLineAndCharacterOfPosition(d.start), end = d.file.getLineAndCharacterOfPosition(d.start + d.length);
      return {file: opened(path.resolve(d.file.fileName)), start: d.start, length: d.length, code: typeof d.code === 'number' ? `TS${d.code}` : d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '), line: start.line + 1, column: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1};
    });
  }
  function definitions(file, offset) {
    const doc = requireSurface(file);
    settle(typesFor(doc));
    const found = new Map();
    for (const generated of doc.projection.map.toGenerated(offset)) {
      for (const definition of ls.getDefinitionAtPosition(virtualName(doc), generated) ?? []) {
        const mapped = originalLocation(definition.fileName, definition.textSpan);
        if (mapped) found.set(`${key(mapped.file)}:${mapped.start}:${mapped.length}`, mapped);
      }
    }
    return [...found.values()];
  }
  // TypeScript's quick info at a Surface offset, with its range when it maps
  // to the source exactly.
  function hover(file, offset) {
    const doc = requireSurface(file);
    settle(typesFor(doc));
    for (const generated of doc.projection.map.toGenerated(offset)) {
      const info = ls.getQuickInfoAtPosition(virtualName(doc), generated);
      if (!info) continue;
      const span = originalLocation(virtualName(doc), info.textSpan);
      return {...(span ?? {}), kind: info.kind, text: ts.displayPartsToString(info.displayParts), documentation: ts.displayPartsToString(info.documentation)};
    }
    return null;
  }
  function containsCursor(span, offset) {
    return span.start <= offset && offset <= span.start + span.length;
  }
  function completions(file, offset) {
    const doc = requireSurface(file);
    const dom=domPropertyCompletions(doc.source,offset,doc.file,doc.projection.ir);if(dom!==null)return dom;
    if (!doc.projection.ir) return [];
    const {actionGroups,actions}=doc.projection.ir;
    const policy=actionGroups.find(group=>containsCursor(group.policySpan,offset));
    const member=actions.find(action=>action.groupSpan&&containsCursor(action.groupSpan,offset));
    if(policy||member){
      const span=policy?.policySpan??member.groupSpan;
      const names=policy?actionGroupPolicies:[...new Set(actionGroups.map(group=>group.name))];
      return names.map(name=>({name,kind:policy?'keyword':'const',replacementSpan:{file:doc.file,...span}}));
    }
    const context = doc.projection.propContexts.find(({node}) => {
      const span = node.attributesSpan;
      return offset >= span.start && offset <= span.start + span.length
        && !node.props.some(p => p.exprSpan && offset > p.exprSpan.start && offset <= p.exprSpan.start + p.exprSpan.length);
    });
    const positions = context ? [context.generatedPosition] : doc.projection.map.toGenerated(offset);
    settle(typesFor(doc));
    const found = new Map();
    for (const generated of positions) {
      const result = ls.getCompletionsAtPosition(virtualName(doc), generated, {includeCompletionsForModuleExports: false});
      for (const entry of result?.entries ?? []) {
        const partial = context?.node.props.find(p => offset >= p.nameSpan.start && offset <= p.nameSpan.start + p.nameSpan.length);
        const span = context
          ? {file: doc.file, start: partial?.nameSpan.start ?? offset, length: partial?.nameSpan.length ?? 0}
          : entry.replacementSpan && originalLocation(virtualName(doc), entry.replacementSpan);
        found.set(entry.name, {name: entry.name, kind: entry.kind, ...(span ? {replacementSpan: span} : {})});
      }
    }
    return [...found.values()];
  }
  function rename(file, offset, newName) {
    const doc = requireSurface(file);
    store.assertCurrent({synchronized:true});
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, newName);
    if (scanner.scan() !== ts.SyntaxKind.Identifier || scanner.getTokenText() !== newName || scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
      throw Error('Rename requires a valid TypeScript identifier');
    }
    // A partial workspace is useful for reading/completion, never for a
    // destructive edit whose full set of references cannot be trusted.
    // The workspace is the documents of the revision: one the service read
    // to follow an import that nothing reaches any more is closed first
    // (libraries), as a service started now never read it.
    libraries();
    if ([...documents.values()].some(d => d.projection?.errors.length)) throw Error('Cannot rename an incomplete or invalid workspace');
    settle(typesFor(doc));
    const queue = doc.projection.map.toGenerated(offset).map(start => ({file: virtualName(doc), start}));
    const initial = queue.map(q => ls.getRenameInfo(q.file, q.start, {allowRenameOfImportPath: false})).find(info => info.canRename);
    const trigger = initial?.canRename && doc.projection.map.toOriginal(initial.triggerSpan.start, initial.triggerSpan.length);
    const oldName = trigger && doc.source.slice(trigger.start, trigger.start + trigger.length);
    const visited = new Set(), edits = new Map();
    while (queue.length) {
      const request = queue.shift();
      const id = `${key(request.file)}:${request.start}`;
      if (visited.has(id)) continue;
      visited.add(id);
      const info = ls.getRenameInfo(request.file, request.start, {allowRenameOfImportPath: false});
      if (!info.canRename) continue;
      for (const location of ls.findRenameLocations(request.file, request.start, false, false, true) ?? []) {
        const mapped = originalLocation(location.fileName, location.textSpan);
        if (!mapped) throw Error('Rename touches generated code without an exact source range');
        const target = document(mapped.file);
        if (!target) throw Error('Rename touches a document outside the versioned workspace');
        if (!target.projection) throw Error('Cross-language rename into TypeScript is not proven by this spike');
        const editId = `${key(mapped.file)}:${mapped.start}:${mapped.length}`;
        const newText = `${location.prefixText ?? ''}${newName}${location.suffixText ?? ''}`;
        if (edits.has(editId) && edits.get(editId).newText !== newText) throw Error('Ambiguous rename mapping');
        edits.set(editId, {...mapped, newText, version: target.version});
        // One Surface declaration can have multiple TS projections (contract
        // property and local parameter). Follow those mirrors as symbol links.
        for (const start of target.projection?.map.toGenerated(mapped.start) ?? []) {
          queue.push({file: virtualName(target), start});
        }
      }
    }
    if (!edits.size) throw Error('No safely renamable symbol at this position');
    const result = [...edits.values()].sort((a, b) => a.file.localeCompare(b.file) || b.start - a.start);
    for (let i = 1; i < result.length; i++) {
      const a = result[i - 1], b = result[i];
      if (a.file === b.file && b.start + b.length > a.start) throw Error('Overlapping rename edits');
    }
    // TS rename finds references, but does not reject a name that collides with
    // an existing binding. Validate the proposed workspace before exposing edits.
    const candidate = createSurfaceLanguageService({root, types, projectTypes});
    try {
      const before = new Map();
      for (const target of documents.values()) {
        if (target.projection) for (const d of diagnostics(target.file)) {
          const message = oldName ? d.message.replaceAll(oldName, newName) : d.message;
          const id = `${key(d.file)}:${d.code}:${message}`;
          before.set(id, (before.get(id) ?? 0) + 1);
        }
        let source = target.source;
        for (const edit of result.filter(e => key(e.file) === key(target.file))) {
          source = source.slice(0, edit.start) + edit.newText + source.slice(edit.start + edit.length);
        }
        candidate.open(target.file, source);
      }
      for (const target of documents.values()) {
        if (!target.projection) continue;
        for (const d of candidate.diagnostics(target.file)) {
          const id = `${key(d.file)}:${d.code}:${d.message}`;
          const count = before.get(id) ?? 0;
          if (!count) throw Error(`Rename introduces an invalid program: ${d.message}`);
          before.set(id, count - 1);
        }
      }
    } finally { candidate.dispose(); }
    return {edits: result, revision, versions: [...documents.values()].map(d => ({file: d.file, version: d.version}))};
  }
  function isCurrent(plan) {
    ensureActive();
    try{store.assertCurrent();return plan.revision === revision && plan.versions.every(v => document(v.file)?.version === v.version);}
    catch{return false;}
  }
  function applyRename(plan) {
    ensureActive();
    if (!isCurrent(plan)) throw Error('Stale rename plan');
    const changed = new Map();
    for (const edit of plan.edits) {
      const target = document(edit.file);
      if (!target || target.version !== edit.version) throw Error('Stale rename edit');
      const text = changed.get(edit.file) ?? target.source;
      changed.set(edit.file, text.slice(0, edit.start) + edit.newText + text.slice(edit.start + edit.length));
    }
    for (const [file, source] of changed) open(file, source);
  }
  // Each call sees one state of the disk: a real path is looked up, and a
  // kept result's dependency fingerprinted, once in it.
  const service = {
    open, diagnostics, javascriptDiagnostics, projectRoots, surfaceRuns, classificationInputs, definitions, hover, completions, rename, applyRename, isCurrent, format, invalidateDisk,
    text: file => document(file)?.source,
    close(file) {
      ensureActive();store.close(file);forgetKept(path.resolve(root,file));revision++;
      for(const doc of documents.values())if(doc.projectionFile!==doc.file){
        doc.projection=doc.file.endsWith('.eln')?projectSurface(doc.source,doc.file):null;
        doc.projectionFile=doc.file;doc.version=revision;
      }
      // Closed editor text is released, but remaining consumers still need the
      // saved contract. Rehydrate only source dependencies, never user execution.
      for(const doc of [...documents.values()])discover(doc);
    },
  };
  const api = {
    ...Object.fromEntries(Object.entries(service).map(([name, method]) => [name, (...args) => sameRealPaths(() => sameFingerprints(() => method(...args)))])),
    configuration:describeTypeScriptConfiguration,
    dispose() { if (!disposed) { ls.dispose(); store.clear(); cache.clear(); parses.clear(); disposed = true; } },
  };
  const pageShapes = new WeakMap();
  function loaderProps(file) {
    return sameRealPaths(() => sameFingerprints(() => {
      if (!document(file)) open(file, fs.readFileSync(file, 'utf8'), {dependency:true});
      const doc = requireSurface(file);
      if (!doc.projection.ir) return;
      const program = settle(typesFor(doc));
      let shapes = pageShapes.get(program);
      if (!shapes) pageShapes.set(program, shapes = new Map());
      const name = virtualName(doc);
      if (!shapes.has(name)) shapes.set(name, projectedPageView(program, name).props);
      return shapes.get(name);
    }));
  }
  return pages ? pageEditor(api, root, pages, loaderProps) : api;
}
