# npm packages

Phase 2 of the [roadmap](../ROADMAP.md) is split into three pieces. The first,
the [project file](PROJECT-FILE-DESIGN.md), declares the external origins a
project trusts. This piece, 2a, lets application code import npm packages. A
later piece, 2b, covers stylesheets, fonts and icons, and scripts from a CDN.

## Why

Today any import that is not a relative path fails with `ELN-MODULE-PATH`, and
CommonJS is refused. Real applications need packages: a schema library, date
handling, an ID generator, a client SDK. TypeScript resolves their types from
`node_modules`, but every resolver in Elnor (checker, editor, language service
and module planner) calls `resolveModuleName` without a resolution mode, so
`NodeNext` applies `require` conditions: a package that exports only for
`import` does not resolve today. Packaging is missing entirely.

The approach was chosen earlier: Elnor's CLI pre-bundles packages with esbuild,
which accepts CommonJS packages and keeps the number of files small. Copying a
package's ESM files and rewriting their imports was rejected because many real
packages ship CommonJS, and delegating npm entirely to Vite was rejected
because the CLI must stand on its own.

## Goals

- A bare import (`zod`, `date-fns/format`, `@scope/pkg/sub`) in a `.eln` file or
  in a local `.ts`/`.mts`/`.js`/`.mjs` module is packaged and runs in the
  browser.
- Named imports from CommonJS packages work as they do in Node.
- Each resolved package module has one instance per page, however many
  importers and subpaths reach it.
- Failures point at the import in the application's source.
- Builds stay verifiable: every package file is in the manifest with its
  SHA-256, and the preview serves only those.
- Development stays fast: packages are bundled again only when what is
  installed, or the set of package imports, changes.

## Non-goals

- Stylesheets, fonts, icons and CDN scripts (piece 2b). A package whose code
  imports a stylesheet, an image, a font or wasm failed with
  `ELN-PACKAGE-ASSET` until [piece 2b](ASSETS-AND-CDN-DESIGN.md) gave assets
  an output contract; now only preprocessor files and wasm do.
- Surface component libraries published to npm. They are
  [component libraries](COMPONENT-LIBRARIES-DESIGN.md) (3b-2), which the
  consuming project compiles as its own source with its own runtime; they are
  never pre-bundled (see [what counts as a package
  import](#what-counts-as-a-package-import)).
- Linking an ordinary package that imports Elnor's runtime to the
  application's runtime. A library reaches the application's runtime by being
  compiled with it.
- Subresource integrity on module requests. Package files are same-origin
  build files, verified by the manifest's SHA-256 exactly like application
  modules. Piece 2b introduces the import map that CDN scripts need; integrity
  for every module, application and packages alike, belongs there.
- Source maps.
- Running Elnor's CLI under Bun. Bun works as a package manager here; Bun as
  the CLI's runtime is separate work with its own minimum version and
  verification, because the preview's host check fails under Bun today.
- Polyfills for Node built-ins or Node globals other than
  `process.env.NODE_ENV`.
- Dynamic `import()` and `import.meta` in application code; they remain refused.
- Making packages that need `eval` or `new Function` work under the restrictive
  policy. They fail in the browser with a CSP violation, which the docs name.

## Anti-goals

- Executing package code during a check or a build.
- Two copies of one package's state on a page.
- Runtime semantics that differ from what the type checker assumes.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| One esbuild run with every package import as an entry and shared chunks | Single instance per module; one bundling step to cache | Chosen |
| One esbuild run per package | Simple keys, but a dependency shared by two packages, or two subpaths of one package, is duplicated with its state | Rejected |
| Copy each package's ESM and rewrite imports | No bundler, but refuses CommonJS and produces many requests | Rejected earlier |

For CommonJS interop:

| Approach | Trade-off | Outcome |
|---|---|---|
| Node semantics: `cjs-module-lexer` finds named exports, the default import is `module.exports` | Matches how the checker types the import under `NodeNext` | Chosen |
| esbuild's output as is | Only a default export; `import {x} from "cjs-pkg"` type-checks but fails in the browser | Rejected |
| Bundler interop (`__esModule` makes `default` mean `exports.default`) | What webpack does, but it disagrees with the checker's types | Rejected |

## Design

### What counts as a package import

A specifier that is a valid npm package name, optionally followed by a subpath.
A package whose `exports` carry the `elnor` condition is an Elnor
[component library](COMPONENT-LIBRARIES-DESIGN.md), not a package import: its
TypeScript index, modules and Surface files are compiled with the application,
as local modules, and are never pre-bundled. Only the library's own ordinary
dependencies are package imports, pre-bundled from the library's directory.
An ordinary package that leads to Surface files is `ELN-PACKAGE-SURFACE`.
Runtime imports with a `node:` prefix fail with `ELN-PACKAGE-NODE`. A bare
built-in name such as `buffer` needs an installed package whose runtime
entry resolves under the browser profile in both modes. Elnor supplies no
polyfill. Type declarations alone do not provide a runtime entry. URLs are
CDN imports since [piece 2b](ASSETS-AND-CDN-DESIGN.md).
Relative paths keep today's local module rules. The module planner records each
package import with its importer and source span instead of refusing it.

### Resolution

Types and runtime use the same conditions. Every resolver in Elnor resolves
imports from ESM files in ESM mode, and the fixed TypeScript profile adds the
custom condition `browser`; the profile is renamed `elnor-browser-v1` because
its resolution changes. Bundling resolves each package import from its
importer's directory with esbuild's browser platform: conditions `browser`,
`import`, `default` and the mode, and main fields `browser`, `module`, `main`.
The mode condition (`development` or `production`) is the one deliberate
difference: a check has no mode, and packages use it for diagnostics, not for
a different API. The docs state this.

`NodeNext` always adds the `node` condition, so a package that lists `node`
before `browser` in its `exports` would get types from a file the browser never
loads. Package specifiers are therefore resolved for types like the bundler
resolves them (TypeScript's `Bundler` resolution with the `browser` condition,
in the import's mode), while typing keeps following `NodeNext`. Relative
imports keep `NodeNext` resolution.

When esbuild picks an ESM file through the `module` or `browser` field for a
package that Node would read as CommonJS, the checker types that package as
CommonJS. The entry then keeps that shape: its default export is the module
object, and its named exports are re-exported, so `default` means the same
thing at runtime and in the types.
Resolution is keyed by the resolved file, not the specifier, so two importers
that reach different installed versions get different modules and two
specifiers that reach the same file share one. A specifier that does not
resolve fails with `ELN-PACKAGE-RESOLVE`, naming the specifier and the importer
line.

Where each failure appears: an unresolvable specifier and a Node built-in name
are reported by the check and the editor, from the same resolution the types
use. Failures that only bundling can find (a Node built-in deep inside a
package, an asset import) are reported by `check:project`, the build and the
development server, which all run the bundling step; the editor does not.

npm, pnpm, Yarn and Bun layouts, including symbolic links inside `node_modules`, are
read as installed; the existing link refusals apply to output, cache and watch
paths, not to installed packages. The lockfile is looked for from the project
root upwards, so a workspace root's lockfile counts. A package that resolves to
a real path outside every `node_modules` directory, such as a workspace
package, is treated as source: its files are observed for changes and enter
the cache key by content.

A package reached through two different files for the same package subpath
(for example the ESM file by `import` and the CommonJS file by another
package's `require`) gets two instances, as it would in Node. The build and the
development server report it as warning `ELN-PACKAGE-DUAL`, naming the package;
it is not an error, because most dual packages keep no module state.

### Bundling

The package worker has a two-minute limit per invocation. A timeout reports
`ELN-PACKAGE-BUNDLE` at the first import in the batch. That location identifies
the batch and does not establish which dependency caused the delay.

One esbuild run takes every resolved package file as an entry, with
`bundle`, `splitting`, `format: 'esm'`, `platform: 'browser'` and
`process.env.NODE_ENV` defined as the mode. esbuild only reads and transforms
files; no package code runs in Node. A package that imports a Node built-in
without a browser replacement fails with `ELN-PACKAGE-NODE`, naming the package
and the application import that reached it. A module that a `browser` field
disables (`"browser": {"fs": false}`) bundles as an empty module, and a
`require` inside `try`/`catch` that cannot be resolved is left for the package
to handle at runtime, as esbuild does.

For an entry that esbuild classifies as CommonJS, Elnor bundles a generated
wrapper instead: it imports the module's `module.exports` as the default export
and re-exports each name that `cjs-module-lexer` finds, following `reexports`
the way Node does. Export names are quoted so Unicode names and keys such
as `"x-y"` survive the wrapper. The default export is always `module.exports`.

### Output

Package files are written to `.elnor-packages/` inside the build generation,
with content-hashed names and the `.mjs` extension. They are listed in the
manifest's `files` with their SHA-256 like every other module, so the preview's
allowlist covers them. Imports in emitted application modules are rewritten to
the package entry's relative path.

In the experimental hot mode, package files take part in the module graph
revision, so a change in packages reloads the page with the `dependency`
reason, and a replaced module imports the same package instance as the page it
joins.

### Development

The development server reuses the last package bundle while the set of
resolved package entries, the installed package versions and the mode are
unchanged. Saving application source then costs no esbuild run. The cache
keeps warnings by import identity. Each build attaches the current file and
source span before reporting a warning or writing it to the manifest.
The project's
lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`,
`pnpm-lock.yaml`, `bun.lock` or the binary `bun.lockb`) is watched by content like `package.json`, so installing or updating a
package rebuilds. `node_modules` itself stays unwatched.

### Types for packages

The profile stays strict. An imported package takes its types from its own
declarations or, when it has none, from its `@types` package, as TypeScript
does. The profile loads no `@types` package automatically (`types: []`), so
global declarations such as `@types/google.maps` and packages with no types at
all need a declaration. `elnor.json` gains an optional `types` list:

```json
{
  "version": 1,
  "types": ["@types/google.maps", "./types/packages.d.ts"]
}
```

An entry that is an `@types/...` package name loads that package's
declarations, resolved from the project root. The browser profile rejects
an explicit `@types/node` entry because it declares Node globals. An entry that starts with `./`
is a `.d.ts` file inside the project root, where the project writes
`declare module "x" { ... }`. Nothing else is accepted: no other package names,
no paths outside the root, no files that are not `.d.ts`. Local declaration
paths cannot pass through symbolic links or junctions below the project root.
The workspace itself may be opened through a link. Each entry is added
to the checker, the editor and the language service, and is observed by the
development server. A missing entry fails with `ELN-PROJECT-CONFIG`. A package
with neither types nor a declaration still fails with TypeScript's `TS7016`,
and the message points at the `types` list. The schema gains the field.

### Dependencies

Elnor adds `esbuild` and `cjs-module-lexer` as dependencies, pinned to exact
versions.

## Evidence

- Resolver tests: an `import`-only package resolves in the checker, editor,
  language service and planner; a `browser` condition is chosen in types and
  runtime alike.
- Planner tests: bare specifiers recorded with spans; `node:` and built-in
  names refused; URLs still refused.
- Packaging tests with fixture packages under `tests/fixtures/packages`: an
  ESM package with subpath exports sharing state, a CommonJS package with named
  exports and with `reexports`, a `browser` condition chosen over the default,
  nested versions resolving to different modules, a package importing `fs`, and
  an unresolvable import, a package importing a stylesheet, a dual package
reached by `import` and `require`, a pnpm-style linked layout and a workspace
package outside `node_modules`. Each failure names the application import.
- Project-file tests for `types`: an `@types` global package and a local
  `.d.ts` are loaded; other package names, paths outside the root, non-`.d.ts`
  files and missing entries are refused.
- A test that the build does not execute package code.
- Build and preview tests: package files in the manifest with checksums and
  served by the preview.
- A development test: a source save reuses the package bundle, and a change to
  each supported lockfile, the binary `bun.lockb` included, rebuilds it.
- A browser-matrix application using two real packages pinned in Elnor's
  development dependencies: one ESM package with a `browser` condition and one
  CommonJS package with named exports.

## Left to the builder

The names of internal modules and functions, the wrapper's exact shape, the
cache key's format, how fixture packages are laid out, which two real packages
the browser application uses, and how the hot mode serves package files at
stable URLs.
