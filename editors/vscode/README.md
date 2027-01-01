# Surface editor experiment

This is an unpackaged development extension for the Elnor Spike 004. It uses
native VS Code diagnostic, completion, definition, hover, rename and formatting providers, backed
by the existing Surface engine in a persistent worker. It is not an LSP implementation or
a distributable extension. Keep it inside this repository: it imports
`../../src/language-service.mjs` and uses the project's local TypeScript dependency.

Surface analysis uses the [fixed TypeScript profile](../../docs/mvp/TYPESCRIPT-CONFIGURATION.md),
shared with the checker. It does not load `tsconfig.json`; VS Code's ordinary TS
extension may use different options for `.ts` diagnostics. Run `npm run config`
from `elnor` to inspect the profile. This does not change editor settings.

Within the first local workspace folder, Surface files can belong to separate
projects. Each entry uses the `types` list in the `elnor.json` next to its
nearest `package.json`. A nested package without its own list gets no extra
declarations from the parent. When several projects reach the same component,
the first project root in path order determines its editor context.
Save changes to `elnor.json` to refresh the declarations. An open declaration
file contributes its current buffer wherever that file is used.

## TypeScript and JavaScript index modules

Surface components can be imported by name through index modules
(`export {default as Button} from "./Button.eln"`). VS Code's own TypeScript
server does not know `.eln` files, so the extension contributes a TypeScript
server plugin, `elnor-typescript-plugin` (source: `src/typescript-plugin.mjs`).
In a trusted workspace it makes VS Code's TypeScript, for TypeScript and
JavaScript modules:

- resolve a relative `.eln` specifier to the component's contract module,
  produced by the same contract function `check:project` uses;
- report what `check:project` finds reading the graph, at every place that
  names it, in place of TypeScript's "Cannot find module" (`TS2307`, or
  `TS2792` where the workspace's tsconfig resolves modules the classic way,
  such as `module: esnext` with no `moduleResolution`). This holds in every
  module kind TypeScript loads (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`,
  `.cjs`, `.jsx` and declaration files), JavaScript modules included:
  `ELN-IMPORT` where a `.eln` file is named that is missing ("missing
  component import") or cannot be read ("Cannot read component import"), and
  `ELN-MODULE-RESOLVE` where a local module is named that exists but cannot be
  read. There is no `ELN-PARSE` at an import of a `.eln` file that does not
  parse: that file reports its own error (see below);
- resolve a bare specifier whose package is an Elnor
  [component library](../../docs/mvp/COMPONENT-LIBRARIES-DESIGN.md) (its
  `exports` carry the `elnor` condition) to the library's TypeScript index,
  classified by the same code as `check:project`, whatever the workspace's
  `tsconfig.json` says, so nothing is added to it; and report
  `ELN-LIBRARY-ENTRY`, `ELN-LIBRARY-VERSION` and `ELN-PACKAGE-SURFACE` at the
  specifier, as `check:project` does (see
  [Elnor libraries](../../docs/mvp/PROJECT-CHECK.md#elnor-libraries)). Every
  other specifier keeps the workspace's resolution, except a bare one that
  Elnor's own profile resolves to no module: it stays unresolved (`TS2307`)
  whatever the workspace's `tsconfig.json` would make of it (`paths`,
  `baseUrl`), as `check:project` and the build refuse it;
- go from a re-exported or imported component to its `.eln` file;
- report `ELN-COMPONENT-USE` (a component used as a value or a type).

A file `check:project` cannot load stays unresolved, as it does there: a
local module or a package file that exists but cannot be read, and a `.eln`
file that is missing, cannot be read or does not parse. What the import binds
is then `any`, so no other error follows from it, and quick info shows
nothing for those names. A `.eln` file that does not parse is reported in that
file, as `check:project` reports it (see below), not at the import. Whether a
file can be read is asked again on every request for diagnostics, so a
permission that changes with no event is followed. A module open in the
editor is read from its buffer.

The plugin does not look for Surface files: it walks no folder and watches no
directory. It knows the `.eln` files that the server's modules name.

### Which modules the plugin answers for

VS Code loads the plugin in every TypeScript workspace. It answers only for
the modules of a project that holds a Surface file, and for what those
modules import; any other module keeps TypeScript's own resolution and
diagnostics, untouched. A project is the nearest directory above a file with a
`package.json`, as `check:project` finds an entry's.

In VS Code this extension tells the plugin which projects those are. It
activates with a workspace that holds a `.eln` file (and with the first
Surface document), finds the workspace's `.eln` files in the editor's index
(what `files.exclude` hides is left out, as are `node_modules`, `dist`, `.git`
and `.elnor`), and sends the plugin their project roots and the modules they
reach. It asks the index again for each `.eln` file its watcher reports, for
a folder that is created, moved or deleted, and when the `files.exclude`
setting changes, and follows each `package.json` created or deleted, so the
roots are those a reload would find. No mark is needed: a module in `src/model/` that a component in
`src/components/` imports is checked in the editor as `check:project` checks
it.

Outside VS Code (the plugin loaded by another editor's TypeScript server)
nothing sends those roots, and the plugin alone knows a project as Elnor's
only by what a few reads show:

- an `elnor.json` in the project root;
- `elnor` among the dependencies of the root's `package.json`
  (`dependencies`, `devDependencies`, `peerDependencies` or
  `optionalDependencies`);
- a `.eln` file in the module's own directory or one above it, up to the root;
- a `.eln` file the module itself imports, or one the server's program already
  holds from that project.

A project whose `.eln` files are all in another branch of the tree than a
module needs one of the first two there: declare an `elnor.json` or the
`elnor` dependency. Without it that module is plain TypeScript in such an
editor, which reports `TS2307` for an asset import and none of Elnor's
errors, while `check:project` checks it by Elnor's rules.

The plugin reads files through Node's `fs`, not through the TypeScript
server's host. It opens a file to learn whether it can be read and, if not,
why, and puts that read error in its message, as `check:project` does; the
server host's `readFile` returns nothing for a file it cannot read, with no
reason. Real paths are looked up through `fs` too. So the plugin needs a
local Node file system: the workspace's files must be readable through `fs`
in the process that runs the TypeScript server. A server host that serves
files from elsewhere, such as a TypeScript server running in a browser, is
not supported; the extension has no web entry point. The plugin watches
`.eln` files through the server host.

A `.eln` file enters the server's program the way a package file does: it is
typed and navigable, but never listed in a composite project, emitted, or
offered as a Move to file target. TypeScript edits reach it only in its
import header: renaming a module the header imports updates the specifier,
and renaming a symbol it imports updates the import (as `{New as Old}` when
the rest of the file keeps using the old name). References stop at the
header. A quick fix or refactoring that would write past the header is not
offered, and formatting never writes into a `.eln` file.

A local module that the server reaches only through a `.eln` header is a
library file too, unless the project lists it (its `include` or `files`) or a
TypeScript or JavaScript module of the project imports it: the server offers
no quick fixes
that edit it, leaves it out of project-wide diagnostics and does not emit it
on save (compileOnSave). Its JavaScript linking errors are reported by this
extension, as above.

The plugin needs TypeScript 5.0 or later. With an older workspace TypeScript
it leaves resolution alone, reports one `ELN-PLUGIN` diagnostic per module
that names a `.eln` file, and does not report an existing `.eln` file as
"Cannot find module" (a misspelled path still is).

The plugin follows saved `.eln` files and unsaved `.eln` buffers, which this
extension hands to VS Code's TypeScript extension (activating it if needed; it
keeps them for every server it starts) and withdraws when it is disposed. With
them goes the workspace root, under which the plugin names a `.eln` file (for
go-to-definition) as the Surface language service does, also when the project
folder is reached through a link inside the workspace. Other
TypeScript behavior is unchanged; the server uses the workspace's own
`tsconfig.json`, not Elnor's fixed profile. Elnor's Surface language service
still serves `.eln` documents.

The plugin is bundled to CommonJS for the server. Build it once in this
checkout, and again after changing its sources, before starting the
development host:

```sh
npm run build:ts-plugin
```

This writes `editors/vscode/typescript-plugin/index.cjs`, whose first line records
the sources it was built from and their hash, and links that folder
as `editors/vscode/node_modules/elnor-typescript-plugin`, where VS Code looks
for the extension's `file:` dependency. When the extension activates with a
bundle that is missing, unlinked or older than those sources, it shows one
warning naming this command. The bundle loads the repository's
TypeScript to parse Surface headers. `node --test tests/typescript-plugin.test.mjs`
loads it in a real `tsserver` process; `ELNOR_TSSERVER` and `ELNOR_TSSERVER_NODE`
point that test at another server, such as VS Code's bundled `tsserver.js` run by
VS Code's executable with `ELECTRON_RUN_AS_NODE=1` (no window opens).

### JavaScript linking errors

TypeScript does not check JavaScript without `checkJs`, so VS Code's
TypeScript reports no linking errors in `.js` and `.mjs` modules: a missing
module or `.eln` file, a missing member in `export {name} from`, an ambiguous
`export *`. `check:project` reports them for the JavaScript local modules its
Surface files reach. In the editor they come from Elnor's Surface language
service, which builds the same program from the workspace's Surface files
(those this extension indexes, plus the `.eln` files their headers and modules
reach) and runs the checker's own function over it. This extension publishes
them on those `.js`/`.mjs` files in its own diagnostic collection, with source
`elnor` and codes such as `TS2307`, whether or not the file is open. They follow
unsaved and saved edits to the modules and to the Surface files, and go away
when no Surface file reaches the module any more. A JavaScript module that only
TypeScript or JavaScript files reach is not checked, as in `check:project`.
In a project that enables `checkJs`, VS Code's TypeScript reports these errors
itself; an Elnor marker is not shown while TypeScript shows the same code at
the same range.

What `check:project` finds reading the graph from a Surface file is published
the same way, in the file where it is, open or not, with `check:project`'s
code and message: a `.eln` file missing or unreadable (`ELN-IMPORT`) and a
local module that cannot be read (`ELN-MODULE-RESOLVE`) in the module or
Surface file that names it, and a `.eln` file that does not parse in that file
(while the editor shows a `.eln` file, its own diagnostics say so instead).
In a module, Elnor's plugin reports the same diagnostic for an open file; it
is shown once. As in `check:project`, a Surface file that any of these
reaches has nothing else checked: its own diagnostics show only what reading
found in it, and the JavaScript modules only it reaches are not linked. A file
whose name ends in `.ELN` is not a Surface file, and the extension leaves it
alone.

## Reproduce the editor experiment

To edit a Surface file with live diagnostics on Windows, start a VS Code
Extension Development Host with this extension loaded. From the project folder
that contains `elnor`:

```powershell
code --new-window --extensionDevelopmentPath="$PWD\elnor\editors\vscode" .
```

Open the `.eln` file in that window. The language indicator should show
**Surface**. Hover over an underline or open **Problems** with
`Ctrl+Shift+M` to read the diagnostic. The extension needs a workspace folder
and the repository's installed dependencies. An ordinary window without the
development extension loaded cannot show Surface diagnostics.

For an isolated exercise, open its own folder so the extension indexes that
folder's Surface files. Use the full extension path from the checkout and
open the specific file in the development window:

```powershell
$extension = Join-Path $PWD 'elnor\editors\vscode'
$workspace = 'H:\path\to\participant'
$file = Join-Path $workspace 'SubscribedRemoteTitles.eln'
code --new-window "--extensionDevelopmentPath=$extension" $workspace --goto "${file}:10"
```

Keep the edited file under the opened folder. If VS Code opens the folder in
Restricted Mode, diagnostics become available after you trust that exercise
folder and reload the window.

Install the root dependencies with `npm ci`, then run from the `elnor` folder:

```sh
npm run verify:mvp
```

The default command (alias `verify:headless`) runs the full gate in Linux
Docker/Xvfb with no host-monitor window. Its native evidence is separate from Windows; see the
[headless setup and retained results](../../docs/mvp/HEADLESS-VERIFICATION.md).
Only the explicit `npm run verify:windows` or focused `npm run test:editor`
opens the desktop editor on Windows; neither is an automatic fallback.

The direct desktop launcher uses an existing local VS Code executable. On Windows it checks
the normal per-user installation path; set `VSCODE_EXECUTABLE` to an absolute
executable path for a different installation. It downloads no editor, installs
no global extension and does not change the user's normal VS Code settings.
It now starts a persistent development host without `--extensionTestsPath`.
An isolated, guarded activation runs the same fifteen tasks and closes that
application after discarding dirty fixture buffers. Two consecutive autonomous
runs passed; see the [native validation record](../../docs/mvp/NATIVE-VALIDATION.md).

Fixtures, the separate editor profile, extension directory and per-run results
are stored under the local `.elnor/spikes/004` directory. The fixture
workspace is `editor-workspace`, containing generated `Badge.eln`, `Screen.eln`,
`Other.eln`, `AliasOrigin.eln`, `AliasConsumer.eln`, `TypeConsumer.eln` and
`Model.mts`, `DiskConsumer.eln`, `DiskModel.mts` and `DiskLeaf.mts` files. A temporary
`AliasView.eln` file symlink is created and unlinked during the alias tasks.
The ten source fixtures are reset on each run;
do not use that directory for other work. No project examples are edited.

When the test host opens in Restricted Mode, review its Workspace Trust panel
and trust **only `editor-workspace`** if you approve those fixtures. The suite
starts only after trust is granted. The
launcher never changes trust or adds trusted paths programmatically. VS Code's
former extension-test mode used temporary trust storage. The current persistent
launcher omits that mode; the approved isolated profile retains its trust
decision. New/revoked profiles may still need the normal human trust decision.

## What the test actually does

The test runner executes inside VS Code, through its real provider commands:

1. Complete `Badge la`, verify an Elnor-produced replacement span and apply it.
2. Introduce an unknown prop and verify its exact diagnostic range, then fix it
   without saving and wait for diagnostics to clear.
3. Navigate from a component use to the original `.eln` declaration.
4. Apply a three-file prop rename, including a consumer initially closed in the
   editor. Verify local references and both consumers.
5. Remove a closing brace, navigate during recovery, repair it, then break and
   repair a single-line UI string. Verify the component contract and an intact
   sibling reference without restarting the service.
6. Restart the worker, dispatch real diagnostics, service a host timer and edit
   before the old batch completes. Verify stale results are discarded and the
   unsaved renamed contract is replayed instead of disk contents.
7. Open distinct URI tabs through a file symlink, preserve divergent text, show
   a conflict diagnostic, block rename and reconcile the views explicitly.
8. Apply rename to both open alias URI documents and their consumer without saving.
9. Revert and close an alias tab, retain the surviving dirty view through restart,
   then reopen and reconcile the alias. Tab closure is observed separately from
   disposal of its potentially cached `TextDocument`.
10. Edit an imported TypeScript interface without saving, verify the exact Surface
    type diagnostic and recovery, and retain the dependency's disk source.
11. Navigate into unsaved TS text after a Unicode prefix and explicitly reject
    a rename that would edit its TypeScript declaration.
12. Change TS text during worker analysis, discard stale results, replay the dirty
    dependency after restart and restore saved types when its buffer is discarded.
13. Request formatting on an unsaved Surface buffer, verify the request itself
    changes nothing, then apply returned edits and check source/diagnostics.
    Passed in the 2026-11-11 fifteen-task native run.
14. Change a saved transitive TS interface that was never opened, observe a real
    watcher event and automatically published exact Surface error, then recover.
15. Delete/recreate the unopened direct TS module and verify missing-module,
    changed-type and restored diagnostics through the real watcher.
    Tasks 14 and 15 passed in that same native run.

It checks that all ten source fixtures retain their original disk contents after
restoring deliberate dependency mutations. A successful process exit alone is
insufficient: the launcher requires a current-suite/current-run `result.json`,
all fifteen task records, trust and fixture preservation as well as `passed: true`.
See the [manual validation guide](../../docs/mvp/NATIVE-VALIDATION.md).
Per-request and whole-task timings are recorded separately;
these are small-workspace observations, not a benchmark or cold-start metric.

## Scope and limits

The adapter now also registers a Surface document-formatting provider backed by
the [versioned formatter](../../docs/mvp/VERSIONED-FORMATTING.md). It returns
edits against the current unsaved buffer, refuses distinct open URI aliases and
does not save or change formatting settings. This provider has Node tests with
an API double/real worker; the twelve native tasks below predate it and do not
validate native formatting. The subsequent
[fifteen-task run](../../docs/mvp/NATIVE-VALIDATION.md) validates formatting and
watcher behavior in the bounded fixture. The operator launched it and the test harness
reviewed files without screen observation/control.

- Twelve tasks passed on Windows with VS Code 1.145.3 and its Node 24.22.1
  extension host, including the [alias follow-up](../../docs/spikes/004/EDITOR-ALIASES.md).
  The three additional TS-buffer tasks are documented in the
  [TypeScript buffer follow-up](../../docs/spikes/004/TYPE-BUFFERS.md).
- Only the first local workspace folder is handled. Restricted, virtual and
  remote workspace support has not been demonstrated.
- The adapter indexes `.eln` files, including initially closed consumers, and
  syncs open Surface, TypeScript and JavaScript (`.js`, `.mjs`) buffers. Saved changes to never-opened TS
  dependencies now have [Node/API-double coverage](../../docs/mvp/DISK-INVALIDATION.md);
  native watcher validation passed on 2026-11-11 in the bounded fixture. Full project discovery
  remains unimplemented. This is a small-workspace strategy.
- Diagnostics use a 100 ms debounce and refresh open Surface documents. TS and
  Surface analysis run in a persistent worker. Version tokens guard all responses;
  source edits clear markers pending fresh analysis. Cancellation drops work or
  responses but cannot interrupt a running synchronous TS call.
- A failed worker rejects its pending requests. A new request replays current
  sources, including unsaved changes; old requests are not retried automatically.
  See the [asynchronous experiment](../../docs/spikes/004/ASYNC.md).
- A rename snapshot is checked again after asynchronously opening its targets.
  The editor applies edits; the adapter does not mutate the service or save
  files before real document-change events.
- Rename targets must belong to the caller's versioned document store. An import
  discovered only from disk in the worker is not sufficient authority to edit it.
- Saved aliases are indexed once per physical source. Distinct open URI views
  retain their text; divergence is diagnosed and requires reconciliation before
  semantic requests. Rename expands to the reconciled open views. Clean cached
  models are released when their last tab closes; dirty tabless targets remain.
- The editor bundles no package. What only bundling finds is reported by
  `npm run check:project` and by every build, at the project's import that
  pulls the package in, and not in the editor: a package's own dependency
  that cannot be resolved (`ELN-PACKAGE-RESOLVE`), a Node built-in a package
  imports (`ELN-PACKAGE-NODE`), an Elnor library an ordinary package imports
  (`ELN-LIBRARY-ENTRY`), and what a package's stylesheets and assets need
  (`ELN-PACKAGE-ASSET`, `ELN-ASSET-DATA`, `ELN-ASSET-REMOTE`).
- Generic word completion is not accepted as evidence: Elnor suggestions carry
  `detail: "Elnor Surface"`, which the test explicitly checks.
- Arbitrary malformed input, complete symbol capture safety, syntax highlighting,
  formatting, auto-imports and exceptional human DX are not established.

See [the experiment results](../../docs/spikes/004/RESULTS.md) for evidence and
the remaining technical uncertainty.
