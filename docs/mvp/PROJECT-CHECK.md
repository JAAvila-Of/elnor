# Check a local Surface entry

From the `elnor` command directory:

```powershell
npm run check:project -- 'H:\path to\my project\App.eln'
```

Relative paths are resolved from the command's working directory. The entry may
be outside `examples/components`; its filename does not select an example or
preview fixture. No authoring setup marker is required.

The command loads the saved entry and recursively follows its Surface imports.
Physical-source identity deduplicates aliases and terminates repeated/cyclic
discovery. Unrelated `.eln` files are not scanned. Each Surface file is type
checked through its projection, a TypeScript module the checker holds in
memory beside the Surface file, at the file's real path with `.mts` added
(`App.eln.mts` for `App.eln`), or, where a file of that name exists or a
triple-slash reference (`/// <reference path="..." />`) in the program names
it, `App.eln.1.mts`, `App.eln.2.mts` and so on. A reference therefore names
the disk, as in VS Code's TypeScript: one to a file that does not exist is
`TS6053`. The editor names a projection the same way.
Ordinary TS dependencies resolve from the Surface file's directory, as in the
editor. Existing subset/import/runtime restrictions still apply.

What names `./App.eln` (another Surface file's header or a TypeScript or
JavaScript module) reaches the Surface file's module, which `check:project`
and the editor hold at the Surface file's own path, as Elnor's TypeScript
plugin does, and which re-exports the component of the projection. So a
TypeScript message that names that module says `typeof import(".../App.eln")`
in every tool, whatever name the projection has. A Surface file's module, and
a local module, under the root a tool was given (the workspace in the editor,
the project root as `check:project` was given its entry) is named by its path
under that root: in a workspace opened through a junction, a symbolic link, a
subst drive or a UNC path, a message names it by that path in every tool,
when `check:project` is run from the same path. A package file keeps its real
path, as TypeScript resolves a package through its links.

A local module that a triple-slash reference (`/// <reference path>`) names
is named, in every tool, by the path the reference writes: TypeScript names a
reference's file so and lets no tool choose, and an import of the module then
takes the same name. In VS Code's TypeScript, a local module that the server
already holds under another name keeps that name: a project file by the path
the project's listing reached it by (a link inside the workspace is followed
first), and otherwise a module open in the editor by the path it was opened
by. So each tool's program holds a local module once, whichever module,
Surface header or reference names it and through whichever link, with two
exceptions, both TypeScript's own, as it behaves without Elnor:

- where VS Code's TypeScript project lists a file by one path and a reference
  names it by another (through a link), VS Code's TypeScript holds both;
- where two references name one file by two paths (one through a link), every
  tool holds both, `check:project` included, since no tool can choose the
  name TypeScript gives a reference's file.

TypeScript then reports what the two copies declare twice.

A Surface header's paths resolve as the build loads them, as ESM, under
Elnor's fixed profile, in every tool: `check:project`, the editor, and
Elnor's TypeScript plugin, whose contract module for a Surface file resolves
its header with the same function and options as the projection, whatever
the workspace's `tsconfig.json` says. So a package that exports types only
for `import`, or other types for `import` and `require`, or for `node` and
`browser`, types a component's props alike in every tool.

A relative path that names a file by another case than the disk spells it
(`./foo.mjs` for `Foo.mts`, `./badge.eln` for `Badge.eln`, `./Kit/...` for a
directory `kit`) resolves on a file system that ignores case, but names no
file where case counts, so the build fails there. Each part the path writes is
compared with the name its directory holds, through links (a link's own name
is the part its directory lists); the parts before the path's directory are
not the path's doing. Every tool says so where the path is written, with the
path as the disk would have it written:

- a Surface file named so is taken as missing there, as such a file system
  takes it: `ELN-IMPORT`, "Component import './badge.eln' differs in case
  from the file on disk: './Badge.eln'", which stops the check (see below);
- a module named so is resolved by the names the disk spells, so every tool
  holds the file once, by its own name, and the path is reported with
  `ELN-MODULE-RESOLVE`, "Local module path './foo.mjs' differs in case from
  the file on disk: './Foo.mjs'", with no other effect on the check. Elnor's
  plugin resolves such a path the same way, so VS Code's TypeScript says
  nothing of two names for one file;
- a file a triple-slash reference (`/// <reference path="..." />`) names so
  is not resolved by any hook Elnor has. VS Code's TypeScript holds every
  project file by its own name and says so where the reference is written
  (`TS1149`); `check:project` and the editor hold such a file by the name the
  disk spells too, before anything else, so TypeScript says the same there.

Where the file system heeds case, such a path names another file, which is
missing, and every tool reports it as any missing file, where the path is
written: `ELN-IMPORT`, "missing component import", for a Surface file;
`TS2307` for a module (and `ELN-MODULE-RESOLVE` where a Surface file reaches
it); `TS6053` for a file a triple-slash reference names. No tool speaks of a
case there. Whether a directory heeds case is asked of the directory itself
(the name in another case is looked up in it), never assumed from the
platform: macOS ignores case by default, and Linux can mount a volume that
does too.

A projection is reached only by naming its Surface file (`./App.eln`). No
file name is reserved: a module or a Surface header that names
`./App.eln.mjs` names a file on disk, as in VS Code's TypeScript and as the
build imports it, so a missing one is reported as missing (`TS2307`, and
`ELN-MODULE-RESOLVE` where a Surface file reaches the module), and a real
`App.eln.mts` or `App.eln.mjs` is read as the module it is, in
`check:project`, the editor and Elnor's TypeScript plugin alike.

Success exits with code 0 and prints the entry and number of Surface components.
Parse/load/type failures exit with code 1 and report the original path, line,
message and checked source context where available. This remains the CLI's
line-oriented mapping; no precise editor range is invented.

Every invocation identifies the `elnor-browser-v2` TypeScript profile and states
that `tsconfig.json` is not loaded. It does not infer `include`, `files`, `paths`,
project references or plugins. See the [configuration contract](TYPESCRIPT-CONFIGURATION.md).
Checks read saved disk state, not unsaved editor buffers.

The check runs in phases. Reading the graph comes first. It follows every
module kind TypeScript loads (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`,
`.cjs`, `.jsx` and declaration files, by the extension as TypeScript spells
it), including a kind packaging refuses, which is refused where it is named
(`ELN-MODULE-PATH`) and keeps its own errors. Discovery follows TypeScript's
extension substitution for relative JavaScript imports and re-exports.
For example, `./more.mjs` selects `more.mts` even when both files exist.
It reads the application's
modules and the modules of the valid library imports, never an ordinary
package's (see below). Reading reports:

- a Surface file that does not parse, in that file;
- a Surface file that is missing (`ELN-IMPORT`, "missing component import"),
  or that exists and cannot be read (`ELN-IMPORT`, "Cannot read component
  import", with the read error), at every place that names it;
- a place that names a Surface file by a path in another case than the disk
  spells it (`ELN-IMPORT`, "differs in case from the file on disk"), where
  nothing is read from that place;
- a local module that exists but cannot be read (`ELN-MODULE-RESOLVE`,
  "Cannot read local module", with the read error), at every place that
  names it.

A read error is worded by one rule in every tool, on Node and on Bun alike:
the system error's code and description, the call that failed, and the
file's resolved path, as in `EPERM: operation not permitted, open
'C:\project\ui\Locked.eln'`. The runtime's own text is not used: Bun spells
some codes otherwise (`EUNKNOWN` for `UNKNOWN`) and echoes a path as it was
passed, where Node gives it with the platform's separators.

Any of these stops the check: type checking does not run, so nothing else is
reported until they are fixed.

The editor reports the same diagnostics, at the same places, by the same rule.
It takes each Surface file of the workspace as an entry, as `check:project`
takes one: a document that reading blocks shows only what reading found in
it, and nothing it reaches is type checked or linked from it. What reading
finds outside the document (in a module, or in another Surface file) is
published in that file by the extension. In a TypeScript or JavaScript module,
VS Code's TypeScript with Elnor's plugin reports it too, for the files open in
the editor; the editor shows it once. Seven differences remain, all by
design:

- workspace settings can affect how TypeScript or JavaScript modules
  resolve ordinary packages in the editor. For example, a workspace using
  `"moduleResolution": "bundler"` without `customConditions` can select
  `default` where `check:project` selects `browser`. For that resolver,
  use `"customConditions": ["elnor", "browser"]` to match the profile.
  Node16 and NodeNext get the browser lookup described below;
- VS Code's TypeScript reports TypeScript's own errors in a workspace module
  open in the editor whatever else fails, where `check:project` reports them
  once nothing stops it;
- a module open in the editor is read from its buffer, as for any unsaved
  text, while `check:project` reads the disk. VS Code's TypeScript reads a
  module by the name its project holds it by, so a module open only by
  another path of the same file (its real directory, where a link inside the
  workspace is listed first) is read from the disk there, as `check:project`
  reads it, while the Surface language service reads the buffer;
- a Surface document open in the editor that does not parse is recovered as
  it is typed, and the editor reports, besides its parse errors, what type
  checking and validation find in what it recovered (a tag that names no
  component, a name TypeScript cannot find), while `check:project` stops at
  the first parse error. The Surface files a document reaches are not
  recovered: one of them that does not parse blocks the document in the
  editor as it blocks `check:project`;
- for a triple-slash reference that names a file by another case, what VS
  Code's TypeScript says depends on its project's files, which
  `check:project` does not know: `TS1261` at the same place instead of
  `TS1149` when its project lists the module that writes the reference before
  the file it names, and the two files named by the paths its listing reached
  them by (a link inside the workspace, followed first), where `check:project`
  names them by the real path of the module that writes the reference. Where
  the file system heeds case, the reference names a missing file (`TS6053`),
  which VS Code's TypeScript names the same way, from the path its listing
  reached the module by; the file the disk spells is then one no entry
  reaches (see the next item);
- a global declared in a module no entry reaches is declared in VS Code's
  TypeScript where the workspace's `tsconfig.json` lists that module as a
  project file (as the default `include` lists every module), and not in
  `check:project`, which holds only what the entries reach and reports a
  use of it as a name it cannot find (`TS2304`). Without a `tsconfig.json`,
  tsserver holds only the open files and what they reach, so the module is
  declared there only while it is open. Each answers as TypeScript does for
  its own set of files. If the host provides a global at runtime and
  `globals.ts` declares its type with `declare global`, add
  `import type {} from "./globals.ts";` to the module that uses it.
  Both tools then check the declaration even when the workspace excludes
  that file from its roots. The import disappears at runtime. If the file
  initializes the global itself, use `import "./globals.ts";` instead;
- a module that both imports an Elnor library that is refused
  (`ELN-LIBRARY-*`) and requires it (`import x = require("my-kit")`) holds
  one resolution of the name for both in VS Code's TypeScript where the
  workspace's `tsconfig.json` gives its imports no resolution mode (`node10`),
  as TypeScript does without Elnor; the refused import's answer stands for
  both there, so the library's error is told and the `require()`'s binding is
  `any`, while `check:project`, under its own profile (NodeNext), resolves the
  `require()` apart and types it. Under a `tsconfig.json` with resolution
  modes, every tool resolves the two apart. Where the workspace's options
  target ES modules (`module: esnext`), VS Code's TypeScript also reports
  the `import … = require()` itself (`TS1202`), its own error under those
  options, with or without Elnor, which `check:project`'s profile does not
  give.

A file of an Elnor [library](COMPONENT-LIBRARIES-DESIGN.md) is named by its
package in what both tools report, from the project root: the copy a bare
import reaches from the root is `my-kit/src/Button.eln`, and any other copy
`my-kit@1.0.0+<hash of its place in the project>/src/Button.eln`. A Surface
file shared by two projects of a monorepo therefore names a library's files
per project in what it reports: each `check:project` run names them from its
own project root, and the editor follows the first of those projects by path.
"The first by path" is the least project root, compared by path (the
project roots of the entries that reach a file, in the Surface language
service; of the files that import a library, in Elnor's TypeScript plugin).
That root is the entry's: a module under a nested `package.json` (a marker
such as `{"type": "module"}` in `src/`) is named from the root of the entry
that reaches it, not from its own directory. The Surface language service
gives Elnor's TypeScript plugin the root of each module the workspace's
Surface files reach, by the same rule, once the workspace's Surface files
reach a library (where none does, a root names nothing). It does so with each
publication of the extension's diagnostics, and the extension starts only
when a Surface file is opened: until then, and for a module no Surface file
reaches, the plugin takes the module's nearest `package.json` as its root,
and for a library's file the first by path of the roots of the files that
import the library, so a nested marker's library copies may be named from
the marker's directory until a Surface file is opened.

An ordinary package's file is one whose real path is under `node_modules`
and that is no library's source: decided from the path alone, the same in
every tool. Nothing in such a file is reported, in `check:project` or in the
editor, open or not, a refused library's files included. No tool reads,
parses or projects an ordinary package's Surface file, even where a relative
path names it; that path stays unresolved, and what it names is `any`. A
linked ordinary package (outside `node_modules`) is the workspace's own
code, as any local module, and the build pre-bundles it. A bare import of an
ordinary package whose module leads to a Surface file (written there, or
through the relative imports it writes inside the package) is
`ELN-PACKAGE-SURFACE` at the import's specifier, in every tool and in the
build: "plain-kit contains Surface components (plain-kit/src/Badge.eln) but
is not an Elnor library; add an "elnor" condition to its exports and elnor
to its peerDependencies". The import resolves to no module, as a refused
library import does. That holds installed or linked, for an example app
nested in the package it imports by name, and for a package that names
itself through its exports. See
[ordinary packages and Surface files](COMPONENT-LIBRARIES-DESIGN.md).

A bare name is asked of the importer's own package scope first, before
`node_modules`, as Node and TypeScript ask it, and only where the scope's
`package.json` has that name and `exports`. Where those `exports` give the
subpath imported no target for the run's conditions (no key for it, a `null`
target, or conditions none of which match), or are invalid, Node refuses the
import and never looks in `node_modules`: every tool and the build refuse it
at its specifier with the planner's error for a package it cannot resolve,
`ELN-PACKAGE-RESOLVE` ("Cannot resolve package 'my-kit' from <directory>; is
it installed?"). It refuses every import of the name, one only types read
included, and the import resolves to no module. A library that holds the
project root is the application: its files keep the application's names, and
its imports of its own name are still classified, so its version is checked.
Every import of a package's own name is classified the same way, whether the
package holds the project root, is installed or is linked.

Where a bare import of an ordinary package runs is decided by Elnor's own
resolver ([`src/package-entry.mjs`](../../src/package-entry.mjs)), in each
build mode, and the build obeys it: the bundler hands esbuild the file Elnor
found, so `check:project`, the language service, the plugin and the build
agree by construction. The resolver follows esbuild's resolution with the
build's options: `exports` under the conditions `browser`, `import` and
`default` with `development` or `production`; without `exports`, the
`browser` (a path), `module` and `main` fields, a directory's index, a
subpath's file or directory (its own `package.json`, then its index), the
`browser` field's map of files, esbuild's extensions, and a package directory
with no `package.json`. It is strict: where a mode finds no file, the import
is `ELN-PACKAGE-RESOLVE` at its specifier, naming each failing mode and why
("Cannot resolve package 'modal' from <directory> in production: exports
target ./missing.js does not exist"), in every tool and in the build of
either mode, so a clean check means a build in every mode. That includes a
package TypeScript types from `@types` alone, which is not installed. Like a
library's error it is refused where the build bundles the import (a value
import); an import only types read needs no runtime target. A mode target
that exists but differs from what TypeScript types (separate development and
production builds) is normal npm practice and no error. A name with a
stylesheet or asset extension is left to the bundler. A differential test
([`tests/package-entry.test.mjs`](../../tests/package-entry.test.mjs)) runs
esbuild's own resolution over a matrix of layouts in both modes, and the
resolver must find the file esbuild finds and refuse exactly what esbuild
cannot resolve.

The differential parity harness (`tests/parity.test.mjs`) runs
`check:project`, the Surface language service, the plugin and the extension
over a matrix of projects. In each project the editor must show what
`check:project` reports, except for differences explicitly recorded in a
cell. Path shapes are
crossed in cells of their own: what a path names (a module, a Surface file, a
referenced file), what writes it (a module or a Surface header), its case, a
link on the way (the importer's directory, the target's, the workspace), a UNC
path, a climb with `..`, and a nested importer. The matrix holds the tools to
this rule for the projects it has, not for every project.

For Elnor modules under Node16 or NodeNext, the editor plugin resolves
ordinary package imports with `browser` and without the implicit `node`
condition. A package listing `node` before `browser` therefore supplies
browser types, as in `check:project`. The plugin keeps explicit workspace
conditions and checks for changes to the selected declaration file, even
when the importing module stays unchanged. A separate project without
Surface files keeps TypeScript's own resolution.

The check also reads `elnor.json` from the project root, the nearest directory
above the entry that contains `package.json`. It declares external origins per
kind (`script`, `style`, `font`, `image`, `media`, `connect`) and is validated
against [`schema/elnor.schema.json`](../../schema/elnor.schema.json). Unknown keys,
a version other than `1` and any origin broader than a named host fail with
`ELN-PROJECT-CONFIG`, naming the file, the location and the value, and type
checking is skipped until the file is fixed. See the
[project file design](PROJECT-FILE-DESIGN.md).

`elnor.json` is optional. If Elnor cannot inspect or read the file,
`ELN-PROJECT-CONFIG` reports the filesystem error. The check only reports
invalid JSON after it has read the file successfully.

If the selected `package.json` is four or more directories above the entry
directory, Elnor reports `ELN-PROJECT-ROOT`. A manifest in your home directory
or at the filesystem root triggers the same warning even one level up.
For example, if `demo/src/App.eln` picks up `~/package.json`, add
`demo/package.json` to make `demo` own its configuration, CDN lock and
published source paths. The warning leaves root selection unchanged.
Checks, builds, development and locking report it locally. It stays out
of the published build manifest.

`elnor.json` may also list `types`: declaration files added to type checking,
because the fixed profile loads no `@types` package automatically. An entry is
either an `@types/...` package, resolved from the project root (for globals
such as `@types/google.maps`), or a `./` path to a `.d.ts` file inside the root,
where the project can write `declare module "x" { ... }` for a package without
types. Listing `@types/node` directly in `types` fails with `ELN-PROJECT-CONFIG`
because Node globals such as `process` are unavailable in a browser.
Imported packages still take their types from their own declarations or
their `@types` package without being listed. A URL import takes its types the
same way, from a `declare module "https://…"` in a listed `.d.ts`.

Every program also loads Elnor's declarations for stylesheet and asset imports:
`import "./app.css"` has no bindings, and `import logo from "./logo.svg"` is a
`string`. A stylesheet imported with bindings, an asset imported by name, a
preprocessor file (`.scss`, `.sass`, `.less`, `.styl`) or `.wasm` fails with
`ELN-ASSET-IMPORT`; a missing file with `ELN-ASSET-RESOLVE`. So does any other
read of a member a stylesheet or an asset does not have (an import type such
as `typeof import("./app.css").default`, a dynamic import, a namespace's
member): it is `ELN-ASSET-IMPORT` where TypeScript would report it, in
`check:project` and in the editor alike. A declaration written for one such
file types nothing, in any form TypeScript can reach (`app.d.css.ts`,
`app.css.d.ts`, `logo.svg.d.ts`), and neither does a module beside it named
`app.css.ts`: Elnor's declarations type the import in every tool, whatever
`moduleResolution` or `allowArbitraryExtensions` an editor's `tsconfig.json`
sets. A URL import must use
an origin declared for its kind (`ELN-CDN-ORIGIN`) and be pinned in
`elnor.lock.json` (`ELN-CDN-LOCK`, which names `npm run lock:project`). The check
reads the lock without the network. `elnor.json` may list `unpinned` vendor
files with a reason; each run warns `ELN-UNPINNED` for each one. With bundling,
the check also reports `ELN-ASSET-DATA` when a stylesheet uses a `data:` URL
whose kind does not declare `data:`, and `ELN-ASSET-REMOTE` for a remote `@import`
or a remote `url()` whose origin is not declared. See
[stylesheets, assets and CDN modules](ASSETS-AND-CDN-DESIGN.md).

## Components imported by name

A component can be imported by name through a TypeScript or JavaScript index
module, as well as by default from its `.eln` file:

```ts
// ui/index.ts
import "./kit.css";
export {default as Button} from "./Button.eln";
export * from "./forms/index.ts";
export {formatCount} from "./format.ts";
```

```ts
import {Button as Primary, Field, formatCount} from "./ui/index.ts";
```

TypeScript's checker resolves each name to its component; the check follows no
`export ... from` of its own. The specifier follows the rules of local modules
(`.ts`, `.mts`, `.js`, `.mjs`, an explicit file; a directory is not searched for
an index). The same props, events and slots diagnostics apply as with a default
import, at the tag. Three codes are specific to this form:

- `ELN-COMPONENT-IMPORT`: a tag whose name resolves to something that is not a
  component (a value, a type, a namespace), naming what it resolved to, or to
  nothing, pointing at the error where the import or a re-export breaks. A
  type-only import of a component stays `ELN-IMPORT-TYPE`. A name that two
  `export *` declarations supply is TypeScript's `TS2308` in the index; as in
  TypeScript, the tag then renders the component of the first one.
- `ELN-COMPONENT-USE`: a component referenced in a `.ts` or `.js` module other
  than in a re-export, as a value or in a type position; an `import("./X.eln")`
  call or an `import("./X.eln")` type is such a reference, at its specifier,
  and so is reading the component from a module or namespace by name
  (`lib.Button`), by a literal key (`lib["Button"]`, `(typeof lib)["Button"]`)
  or by destructuring, in a declaration or an assignment (`const {Button} =
  lib`, `({Button} = lib)`), at the name or key. The check covers direct
  references, member reads, destructuring declarations and destructuring
  assignments. Any other use (one the checker cannot type, such as a
  destructuring of an array whose elements TypeScript types as a wide union)
  fails at runtime with the same code: an emitted index exports, in place of
  each component, a marker that throws `ELN-COMPONENT-USE` with the component's
  name and `.eln` path at any use (relative to the project root when the build
  has one, otherwise to the index, as in Studio's internal preview).
- `ELN-COMPONENT-UNRESOLVED`: the emitter was given a graph whose named imports
  were never resolved; check the graph first.

A component has no side effects of its own. Everything else in an index follows
ES evaluation order: an index that imports a stylesheet or has top-level code is
evaluated before the modules after it, and one that only re-exports components
is not part of the build. See [component imports](COMPONENT-IMPORTS-DESIGN.md).

## Elnor libraries

A package whose `exports` carry the `elnor` condition is an Elnor
[component library](COMPONENT-LIBRARIES-DESIGN.md): its components are
imported by name from the package or a subpath, as from a local index
(`import {Button} from "my-kit"`, `import {Field} from "my-kit/forms"`), and
its index, modules and Surface files are checked as the project's own code,
named by the package (see above). Its ordinary dependencies are package
imports. [`examples/library-app`](../../examples/library-app/README.md)
consumes the library in
[`examples/component-library`](../../examples/component-library/README.md).

Two codes refuse a library. Except for the one case only bundling finds
(the last item below), each is reported at the specifier that reaches what
is refused, in the `.eln` file or module that writes it: an import of the
library, or, inside a library, an import of one of its own modules.
`check:project`, the Surface language service and Elnor's TypeScript plugin
report them from the same classification, and the build and the development
server from the module planner. The import then resolves to no module.

- `ELN-LIBRARY-ENTRY`: the library's `exports` or index cannot be compiled
  as source.
  - The imported subpath has no `elnor` condition while another subpath has
    one (every subpath an Elnor project imports must carry it), or is not
    exported at all.
  - A condition listed before `elnor` (`types`, `import`, `default`,
    `browser`) is the one TypeScript reaches, or wins for Elnor's
    conditions; the message asks to list `elnor` first.
  - `elnor` is nested under a condition Elnor does not use, or leads to no
    file for Elnor's conditions; or the subpath's target is not a valid
    package target.
  - The `elnor` target is a `.eln` file (the message names the index form,
    `export {default as Button} from "./Button.eln"`), a declaration file, a
    JavaScript or CommonJS module, a directory or a missing file, or it
    differs in case from the file on disk (refused on every platform, since a
    file system that heeds case finds no file there).
  - The index is a `.ts` file outside a `"type": "module"` package, or Node
    refuses the library's `package.json`.
  - A `.js` or `.mjs` module reached inside a library is refused the same
    way, at the library's import of it: a library's modules are TypeScript
    (`.ts`, `.mts`) and Surface.
  - A library's source stays inside its package directory. An `elnor`
    target that a link inside the package leads out of it is refused at the
    library's import, and a reference that a file of the library makes and
    that resolves to a file outside the package (another package's, a
    package installed inside it, the application's) is refused where it is
    written: an import or export, an import type expression, a
    `/// <reference path>`, in a module, a declaration file or a Surface
    file, by a path, by a name of the package's own `imports` or by the
    library's own name. The file the reference resolves decides, by its real path, so a
    link inside the library that leads out is an escape whether the path
    is written `./x.ts` or `./x.js`. The message names the path and, for a
    link, where it leads. A library imports another package by its name.
  - An ordinary package that imports an Elnor library is refused too, because
    Elnor compiles a library as the application's source, so the application
    must import it. Only bundling finds this case, so `check:project`, the
    build and the development server report it, and the editor does not. It
    is reported at the application's import of the ordinary package, and the
    message names the library.
- `ELN-LIBRARY-VERSION`: the library does not list `elnor` in its
  `peerDependencies` (an optional peer counts), its range is not a valid
  semver range, or the running Elnor is outside it. Ranges are matched with
  the `semver` package npm uses, prereleases included. `check:project` checks
  with the Elnor it runs, and the editor with the Elnor its extension bundles.

## Writes and boundaries

The CLI does not save or format project sources, execute application imports or
initializers, generate an executable build, launch apps or create a preview.
Each run uses a unique directory under
`elnor/.elnor/mvp/project-check-runs/run-*`, outside the checked project, for
the scratch output of bundling packages, and removes it when the run ends.
Projections are not written to disk. Dependencies may resolve outside the
entry directory; this is a trusted local-source checker, not filesystem isolation.

The experimental API `checkSurfaceProject(entry, {outputDir})` requires an
explicit generated-output directory owned by its caller. `readSurfaceGraph`
returns strict parsed sources, original snapshots and load diagnostics without
typechecking or emitting. The authoring helper now shares that loader while
retaining its existing generated-directory ownership checks and recovery flow.

The old `npm run check/build/preview -- Component` commands keep their example
layout and behavior. `check:project` does not add general project build/preview,
configuration discovery, watch mode or a new grammar. A subsequent separate
[project-build command](PROJECT-BUILD.md) now emits checked local entries into
an explicit owned output with an entry manifest, without creating a preview.

## Evidence

Eight [project-check regressions](../../tests/project-check.test.mjs) cover an
external entry/path with spaces, untouched source and unrelated malformed files,
original type-error context, parse/missing files, cyclic discovery, physical
aliases, original-directory TS resolution and saved updates, non-execution,
fixed configuration and CLI/API failure handling. The initial CLI regression
failed before implementation. The existing 21 authoring regressions retain
coverage of the shared loader's previous caller.

The person's existing authoring `App.eln` also passed with two components using
this command without source edits. At that increment the headless suite had 402 Node
cases and fifteen native editor tasks; technical evidence does not establish
independent human discoverability or full configured-project support.
The headless gate passed on 2026-11-11 at
`elnor/.elnor/headless/runs/run-cGNheP`, with 402/402 Node cases, zero skips,
all fifteen native tasks and exit code 0. No Windows desktop gate was launched.
