# Component libraries

Phase 2 of the [roadmap](../ROADMAP.md) ends when another project consumes a
packaged component library. Libraries are published as Surface sources and
compiled by the consuming project with its own runtime (decision recorded with
piece 3). [Named component imports](COMPONENT-IMPORTS-DESIGN.md) (3b-1) lets a
`.eln` file import components by name through a TypeScript index module inside
one project. This document is 3b-2: the same mechanism for a package installed
in `node_modules`.

## Why

A library's users expect to write what React and Svelte users write:

```ts
import {Button, Dialog, formatDate} from "my-kit";
```

Today every bare specifier is a [package import](NPM-PACKAGES-DESIGN.md):
Elnor pre-bundles it with esbuild into `.elnor-packages/`. esbuild cannot
compile `.eln` files, and a component compiled by anything but the consuming
project's Elnor would carry a second runtime. A library therefore needs its
own path: the consumer's Elnor reads its index and its `.eln` files as source,
exactly as it reads the application's own modules. The library also has to say
which Elnor it was written for, because the Elnor that compiles it is the
consumer's, not the one its author used.

## Goals

- A package declares itself an Elnor library with an `elnor` condition in
  `exports`, pointing at its TypeScript index (owner's decision,
  the convention Svelte libraries follow with `svelte`):

  ```json
  {
    "name": "my-kit",
    "type": "module",
    "exports": {
      ".": {"elnor": "./src/index.ts"},
      "./forms": {"elnor": "./src/forms/index.ts"}
    },
    "peerDependencies": {"elnor": "^0.0.4"}
  }
  ```

- It declares the Elnor it supports as a peer dependency on the `elnor`
  package (owner's decision). Elnor's own package is renamed from
  `elnor-feasibility` to `elnor`; nothing is published by this piece.
- A `.eln` file or a local module imports from the library by name, from the
  package or from a subpath: `import {Button, formatDate} from "my-kit";`,
  `import {Field} from "my-kit/forms";`. Everything 3b-1 defines for a local
  index holds unchanged: TypeScript decides what each name is; aliases,
  `export *`, mixed component/value imports, side-effect rules, the marker in
  emitted indexes, the editor, hot replacement.
- The library's index, its other modules and its `.eln` files are compiled
  by the consumer's Elnor with the local-module rules. The library's own
  ordinary dependencies (`zod`, `date-fns`) stay package imports, pre-bundled
  from the library's directory, so a library and its application share one
  instance of a dependency when npm installs one.
- Types and runtime agree by construction: the `elnor` condition is added to
  the one resolution profile every resolver shares (checker, language service,
  editor, TypeScript server plugin, module planner).
- Version mismatches are errors with clear messages, not compile failures deep
  inside the library.
- Both ways a library reaches `node_modules` work: installed (a copy, as from
  the registry or a tarball) and linked (a workspace package, `npm link`,
  `file:`), on npm, pnpm, Yarn and Bun layouts, as 2a reads packages. In both,
  the library's files are source: a change to them rebuilds in development.
- An example library and an application that consumes it run in the browser
  matrix.

## Non-goals

- Publishing Elnor or the example library to npm. The rename only fixes the
  name a library's peer dependency must use.
- Libraries for non-Elnor applications (compiled components, `.d.ts`
  generation). Non-Elnor pages use a component through the stable host entry of
  piece 3a.
- An `exports` entry that points straight at a `.eln` file
  (`import Button from "my-kit/Button.eln"`). Components from a library are
  imported by name through its index (decision recorded with 3b-1); such an
  entry is refused with an error that names the index form.
- Precompiled libraries, or caching a library's compiled output across
  projects. The consumer compiles the library like its own code; the existing
  build cache applies.
- Libraries written in JavaScript. A library's modules are TypeScript (`.ts`,
  `.mts`) and Surface (design call): TypeScript does not load `.js` files
  from `node_modules` into a program (`maxNodeModuleJsDepth` is 0), so a
  JavaScript library would compile untyped in one tool and typed in another.
  A `.js` or `.mjs` file reached inside a library is `ELN-LIBRARY-ENTRY`.
- A library that also exports ordinary (non-`elnor`) subpaths. In a package
  that has the `elnor` condition on any subpath, every subpath an Elnor
  project imports must carry it (design call): otherwise the same module could
  be pre-bundled through one subpath and compiled as source through another,
  two instances of one module.

## Anti-goals

- A package that silently changes meaning. A package with an `elnor` condition
  is a library everywhere (types, check, build, editor) or it is an error; it
  is never pre-bundled by esbuild in one place and compiled as source in
  another.
- A second notion of "the library's entry" that can disagree silently.
  TypeScript's module resolution, run with the shared profile, gives the file.
  TypeScript does not say which condition won, so Elnor also reads the
  package's `exports` (Node's documented algorithm: subpaths, patterns,
  nested conditions) to find the `elnor` target, and the two must name the
  same file; when they differ, the import is `ELN-LIBRARY-ENTRY`, never a
  silent choice of one (design call).
- A version check that can disagree with npm. Ranges are matched by the
  `semver` package npm itself uses (design call), not by a hand-written subset.
- Hiding a library's errors. The consumer's Elnor compiles the library, so an
  error there is real for this consumer, and usually the very version mismatch
  the peer range exists to catch.

## Constraints

- Every resolver keeps going through one function (`lookUpModule`) and one
  profile (`typescript-configuration.mjs`); the condition is added there, once.
- The resolution profile's name changes (to `elnor-browser-v2`) because its
  resolution changes. The preview accepts builds made with `v1` and `v2`: a
  `v1` build cannot contain a library, and its resolution of every other
  package is unchanged (design call).
- 3b-1's constraints hold: TypeScript's checker is the only resolver of names
  to components; components are re-exported only with
  `export {default as X} from "./X.eln"` or import-then-export; ES
  evaluation order for everything else.
- The library's modules follow the local-module rules, restricted to
  TypeScript: `.ts` (in a `"type": "module"` package) or `.mts`, explicit
  file extensions, no `.d.ts` as a source, no directory lookups.
- One new runtime dependency, `semver`. Builds stay offline; Node 24 and Bun
  1.4.5 run every command.
- Correctness over cost, a principle of this project: an unresolved case
  is an error, never a guess.

## Approaches

How a package says it is an Elnor library, and which Elnor it supports:

| Approach | Trade-off | Outcome |
|---|---|---|
| An `elnor` condition in `exports`, and a peer dependency on `elnor` | Only standard npm mechanisms; what Svelte libraries do; the condition and the version are separate facts | Chosen by the owner |
| An `"elnor"` key in `package.json` carrying both the entry and the version | Explicit, but a format of our own that npm and TypeScript do not know | Rejected |
| No declaration: a package is a library when its index reaches `.eln` files | Nothing to write, but implicit; an unprepared package fails with obscure errors | Rejected |

Elnor's name on npm:

| Approach | Trade-off | Outcome |
|---|---|---|
| `elnor` (free on npm when checked) | Short; the peer dependency reads naturally | Chosen by the owner |
| A scoped name such as `@elnor/core` | Reserves the organization; longer | Rejected |
| Decide later and read Elnor's own name at run time | No decision now, but the public example would show `elnor-feasibility` | Rejected |

How the planner learns a bare specifier is a library (design calls):

| Approach | Trade-off | Outcome |
|---|---|---|
| TypeScript resolves with the shared profile; Elnor reads `exports` to find the `elnor` target and requires both to name the same file | TypeScript stays the resolver; the reader only classifies, and any disagreement is an error | Chosen |
| Trust TypeScript's result alone | TypeScript does not report which condition won, nor anything for a `.eln`, missing or directory target, so malformed libraries could not be diagnosed | Rejected |
| Elnor's reader alone picks the file | A second resolver that could disagree with the types | Rejected |

## Design

### What makes a specifier a library import

A bare specifier is resolved as today (`lookUpModule`, `Bundler` resolution
for package specifiers), with `elnor` added to the custom conditions next to
`browser`. It is a **library import** when its package's `exports` entry for
that subpath has an `elnor` condition. Elnor finds that target by reading
`exports` (Node's algorithm) and TypeScript resolves the specifier with the
shared profile. Then:

- The file TypeScript resolved must be the `elnor` target. If a condition
  listed before `elnor` (`types`, `import`, `default`, `browser`) won, the
  library is malformed: `ELN-LIBRARY-ENTRY`, telling the author to list
  `elnor` first. Types and runtime never split across two files.
- The target must be a TypeScript source module: `.ts` in a `"type":
  "module"` package or `.mts`, not a declaration file. A `.eln` target, a
  CommonJS index, a missing file or a directory is `ELN-LIBRARY-ENTRY`, with a
  message for each case (the `.eln` case names the index form).
- The package's peer dependency is checked (below). A failure is
  `ELN-LIBRARY-VERSION`.
- Otherwise the specifier is planned as a local module whose file is the
  target: it is rewritten to the emitted module's relative path, its own
  imports are planned with the local rules (relative imports stay inside the
  same rules; bare imports are package or library imports resolved from the
  library's directory), and its `.eln` re-exports become component records as
  in 3b-1.

A library's source stays inside its package directory, as an ordinary
package's path does. The build compiles a library as the application's own
source and `check:project` reviews only that, so a module of another package
reached by a path would be compiled unreviewed. Two cases are refused with
`ELN-LIBRARY-ENTRY`, naming the escape, in every tool and in the build:

- an `elnor` target that a link inside the package leads out of it, at the
  import of the library;
- a reference that a file of the library makes and that resolves outside
  the package, a file of a package installed inside it included, where the
  reference is written.

One test decides the second case, for every tool and the build, and for
every module reference a library's file makes: a Surface file's header
import and an import type expression anywhere in its text, an import or
export declaration of a module (one only types read as well as one the
build would compile), an import type expression or a `typeof import(...)`,
an import in one of the library's declaration files, and a
`/// <reference path>`. It holds every reference the library's own package
answers for: a path, relative or absolute; a name its `package.json`
`imports` map to a path (`"#in": "./src/in.ts"`); and the library's own
name, for a subpath of itself. A name `imports` map to another package's
name (`"#dep": "other"`) is that package's to answer, as `other` itself
is, wherever the package is installed. What it tests is the file the reference actually
resolves, by its real path: the module TypeScript loads for the specifier
(the source `x.ts` where the library writes `./x.js`) and the file the
path names, each through every link on its way. So a link inside the
package that leads out of it is an escape however the path is written,
and a path that only reads as leaving the directory and leads back into
it is not. Nothing is read, typed or compiled through an escape. A
referenced file is the one exception to "typed": TypeScript loads it with
no question to any tool, so the refusal is told and what the file declares
stays declared, in every tool alike, and no build goes on.

The library's own files (by a path, by a name of its `imports`, by its own
name), another package named by its name, types that come through `@types`
and a linked workspace library's own directory are inside.

The editor's TypeScript plugin reads a Surface file only where a module
imports one, so the Surface language service tells it each library the
Surface files reach, at any depth: one a header imports, one a local
module on the way imports, and one that only a module or a Surface file of
such a library imports. The plugin classifies that import as
`check:project` does, so a library that only Surface files import, the
usual way to consume one, is a library there too: its modules, linked in
the workspace or installed and open in the editor, get every rule above
and their own TypeScript errors, as in `check:project`. What the plugin
holds as a library is what its projects reach now: a library that no
Surface header and no module imports any more, or that is no longer
installed, is none from the next request. A library's module resolves the
names it writes from its real path there too, so a library kept in a
package manager's store finds its own dependencies whether the editor
opened the module by the store's path or by the link to it.

A library names another package, a sibling in a workspace included, by its
package name.

A package without an `elnor` condition anywhere in `exports` is an ordinary
package and keeps 2a's path. A package that has the condition on some
subpaths but not on the imported one is `ELN-LIBRARY-ENTRY` at that import,
naming the subpath (see Non-goals).

### Ordinary packages and Surface files

This section was added during implementation. Before it, whether a file belonged to a package depended on which bare imports reached it across the whole program. Under that rule the checker, the language service, the TypeScript server plugin and the module planner kept giving different answers. The editor holds one TypeScript program for the whole workspace, so a file reached by two projects cannot get both projects' answers there. The rule below is local, so the four places agree by construction.

- **What counts as an ordinary package's file.**
  - It is a file whose real path has a `node_modules` segment and that is not library source. This is 2a's path test, decided from the file's path alone.
  - The path is read from the file's own project: a project root is never inside a package. An application whose own directory lies under some `node_modules` path (an example kept inside a package) is the application, checked, built and watched as anywhere else; the `node_modules` directories that hold it do not count for the package it is in, while the packages it installs, and those Node finds above it, are packages.
  - Every tool gives a file the same project. `check:project`, the build, the development server's watcher and the bundle cache run for one entry, and the project is that entry's root. The editor holds many runs in one program, and gives each file the root of the run it belongs to: the Surface language service from the entries that reach the file, and the TypeScript plugin from the roots the service sends it (each reached module's, and the root of every run, so a project the editor's index does not list is known too). A file no run names belongs to the nearest of those projects that it is no package's file of. The folder the editor opened decides nothing, so opening a folder above the `node_modules` segment changes no answer; with no root sent, the plugin falls back to the TypeScript project's own directory.
  - No tool reads, parses or projects a Surface file of an ordinary package. That holds even for a relative path that leads into `node_modules`.
  - No tool checks a module of an ordinary package, so the build compiles none as the application's own: a relative path from the application to one, written into `node_modules` or through a link that leads there, is `ELN-MODULE-PATH` in every tool and in the build. A package's modules are imported by the package's name.
  - Anywhere else, a Surface file that the workspace names by a relative path is the workspace's own.
- **Linked ordinary packages.** A workspace package, `npm link` or `file:` package whose real path lies outside `node_modules` keeps 2a's behaviour:
  - the module planner pre-bundles it;
  - its TypeScript modules are checked as the workspace's own code.
- **An ordinary package that leads to Surface files is an error, the same in every tool.**
  - When it applies: a bare import classifies as an ordinary package, and the module it resolves to writes a `.eln` specifier. That module may write it itself, or through the relative imports it writes inside the same package directory.
  - The error is `ELN-PACKAGE-SURFACE` at the import's specifier: "plain-kit contains Surface components (plain-kit/src/Badge.eln) but is not an Elnor library; add an "elnor" condition to its exports and elnor to its peerDependencies".
  - The import then resolves to no module, as a refused library import does.
  - It holds for installed and linked packages alike. An example application inside a package that it imports by name, or a package that imports itself through its own name, meets the same rule: a package whose components are imported by name is a library and says so.
- **A package's own name.**
  - Node and TypeScript ask the importer's package scope for a bare name before `node_modules`, and only where the scope's `package.json` has that name and `exports`. Elnor asks it the same way. An application named like an installed package, with no `exports`, imports the installed one.
  - Where the scope's `exports` give the subpath imported no target for the run's conditions (no key for it, a `null` target, or conditions none of which match), or are invalid, Node refuses the import (`ERR_PACKAGE_PATH_NOT_EXPORTED`, `ERR_INVALID_PACKAGE_CONFIG`) and never looks in `node_modules`. Every tool and the build refuse it at its specifier with the planner's error for a package it cannot resolve: `ELN-PACKAGE-RESOLVE`, "Cannot resolve package 'my-kit' from <directory>; is it installed?". Like `ELN-PACKAGE-SURFACE`, it refuses every import of the name, one only types read included, and the import resolves to no module.
  - A library that holds the project root is the application. Its files keep the application's names and none becomes library source. Its imports of its own name are still classified, so its entry is read and its version checked (`ELN-LIBRARY-VERSION`) as for any library.
  - Every self-import is classified the same way, whether the package holds the project root, is installed or is linked. An installed or linked library that imports itself is already recorded as a library by the application's import of it.
- **How the classifier detects it.**
  - Detection is the classifier's, beside `ELN-LIBRARY-ENTRY` and `ELN-LIBRARY-VERSION`.
  - The walk starts at the resolved module and follows only relative imports inside that package directory, with the run's resolution. It never enters a `node_modules` directory inside the package, which holds other packages.
  - The answer is cached per package directory for the life of the tool's view of the disk: a run for `check:project` and the build, a disk revision for the editor.
  - It needs nothing from the rest of the program.
  - Only bare imports that the workspace or a library writes are classified; files of installed packages are not checked.

Nothing follows from an import that resolves to no module. A refused
library import, an ordinary package that leads to Surface files, a package
that is not installed: each is told once, at its specifier. A tag that names
one of its bindings has no `ELN-COMPONENT-IMPORT`, and the parameters of the
tag's event handlers, which the component's events would have typed, are not
reported as implicitly `any`. `check:project` and the editor apply the one
rule.

Each place reports the same codes from the same classification: the checker,
the language service and the plugin report `ELN-LIBRARY-ENTRY` and
`ELN-LIBRARY-VERSION` at the import's specifier, in `.eln` headers and in
local modules; the build and the development server report them from the
planner. The parity harness gains library cells.

### The version check

The library's `package.json` must list `elnor` in `peerDependencies` (an
optional peer in `peerDependenciesMeta` counts the same). Elnor checks that its
own version satisfies the range with `semver.satisfies(version, range,
{includePrerelease: true})` (design call: a prerelease Elnor is still the
Elnor that compiles the library).

- No `elnor` peer: `ELN-LIBRARY-VERSION`, "my-kit is an Elnor library but does
  not declare which Elnor it supports; add `elnor` to its peerDependencies".
- A range Elnor does not satisfy: `ELN-LIBRARY-VERSION`, naming the package,
  its range and the running Elnor version.
- An invalid range: `ELN-LIBRARY-VERSION`, quoting it.

The check runs once per package directory and is cached with the resolution.
Elnor's version comes from its own `package.json`: the CLI reads it, and the
TypeScript server plugin and the VS Code extension have it embedded when they
are bundled (their `package.json` is the extension's, not Elnor's). The
editor therefore checks with the Elnor it ships, and `check:project` with the
Elnor the project runs; when the two differ, so can their answers, as for any
diagnostic (the existing contract of an editor extension that bundles the
compiler).

### Checking a library's code

A library's files are compiled by the consumer, so they are checked as the
consumer's own code: every Elnor diagnostic and every TypeScript error in the
library's index, modules and `.eln` files is reported, with a path that names
the package (`my-kit/src/Button.eln:3:5`). Today several checks skip anything
under `node_modules` by a path test (`checker.mjs` `locals`, the path-case
sites, the language service and the plugin). They change to skip ordinary
package files only: a file is library source when it was reached through a
library import, wherever it lives.

Library files get portable names of the form `<package name>/<path inside
the package>`, the package name read from the library's `package.json`, for
installed and linked libraries alike (today a linked package's files are named
`external/<hash>/<file>`, which does not name the package). Two copies of a
package at different depths get distinct names (two versions of one library in
one application are two libraries, as npm makes them). Only library files get
the new form; names of every other file are unchanged, so the manifest format
does not change.

### Development and links

- A library's files are source in development, installed or linked: the
  development server observes them as it observes the application's files, so
  a reinstall, a copy over the old files or an edit through a link rebuilds,
  whether or not a lockfile changed. Today the server ignores every path under
  `node_modules`; that rule becomes "ignore files no library import reached".
- A linked library's files keep their real paths, as all sources do.

The output and watch rules that refuse paths through links change to accept
links above the project and the links a package manager creates inside
`node_modules`, and to keep refusing links inside the project's own output,
cache and watched directories. The same rule closes a defect found while
testing on macOS: `/var` and `/tmp` are system links there, so a project
inside the temporary directory is refused today with
`ELN-PROJECT-OUTPUT` (design call to fold it in: it is the rule this piece
changes).

### The editor

Elnor's Surface language service uses the shared profile, so `.eln`
documents resolve libraries as check does. VS Code's TypeScript resolves the
project's `.ts` modules with the workspace's own `tsconfig.json`, which knows
nothing of the `elnor` condition (and with `node10` resolution cannot be
given one). Elnor's TypeScript server plugin therefore adds library
resolution the way it already adds `.eln` resolution (design call): for a
bare specifier whose package has the `elnor` condition, it answers with the
library's index, classified by the same code as the planner; every other
specifier keeps the workspace's resolution, as 3b-1 requires. The user adds
nothing to `tsconfig.json`. The plugin and the language service report
`ELN-LIBRARY-ENTRY` and `ELN-LIBRARY-VERSION` where check reports them.

One more answer is Elnor's, so that the editor never types what the build
refuses: in a module of an Elnor project, a bare specifier that Elnor's
profile resolves to no module stays unresolved, whatever the workspace's
`tsconfig.json` would make of it (`paths`, `baseUrl`). Elnor's resolution is
its profile in every tool; `check:project` and the build report such an
import, and the editor reports it the same way (`TS2307`).

### The example and the matrix

- `examples/component-library/` is a library: a `package.json` as above, an
  index with an alias and an `export *` chain, two components with typed props
  and an event, a stylesheet, a value export and one ordinary dependency
  already used by `examples/npm-packages`.
- `examples/library-app/` depends on it and renders its components through
  a named import, a subpath import and a mixed component/value import.
- The browser test installs the library into a temporary copy of the app in
  both layouts, copied and linked, and runs the same flows on each. No
  `node_modules` is committed.
- A test pins that the example library's peer range contains Elnor's
  current version, so a version bump that forgets the example fails loudly.

## Evidence

- Classification tests: condition present, absent, on another subpath only,
  listed after `types` (`ELN-LIBRARY-ENTRY`), `.eln` target, `.d.ts` target,
  CommonJS index, missing target, pattern exports (`"./*": {"elnor": …}`).
- Version tests: missing peer, optional peer, satisfied, unsatisfied, invalid
  range, prerelease Elnor.
- Compilation tests: a library's components render through the package and a
  subpath; its dependency is pre-bundled once and shared with the application;
  two versions of one library in one application are compiled separately; a
  library's error is reported in the library's file with its package path.
- Layouts: copied, npm link, pnpm and Bun layouts, a workspace package.
- Development: an edit through a linked library rebuilds; replacing an
  installed library's files rebuilds without a lockfile change.
- Parity cells for library imports in the three diagnostic producers.
- Every suite on Windows, Linux (`verify:headless`) and macOS (over SSH to a
  Mac): `npm test`, `test:bun`, `test:browser`.

## Left to the builder

- The exact wording of each `ELN-LIBRARY-*` message, within the cases above.
- How portable names are made unique for nested copies.
- Where Elnor's `exports` reader lives, as long as the planner, the checker,
  the language service and the plugin share it.
- How the browser test lays out the copied and linked installs.
