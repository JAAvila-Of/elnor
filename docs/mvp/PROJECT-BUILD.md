# Build a local Surface entry

The separate [project preview](PROJECT-PREVIEW.md) can consume this build's
manifest with explicit JSON props and optional CSS. Building alone starts no server.

From `elnor`, run:

```powershell
npm run build:project -- 'H:\my app\App.eln' --out 'H:\my app\generated'
```

The destination is mandatory. It must be a new/empty directory or an output
already owned by this same physical entry. Sources are read from the saved
Surface import graph using the existing checker and fixed TypeScript profile.
`tsconfig.json` is not loaded. Runtime imports retain the bounded local ESM
packaging contract; no grammar or module-system expansion is implied.

Success prints JSON with the output root, manifest path, build ID, relative
`entryOutput`, component count and profile. Consumers read `manifest.json` and
import the module at `entryOutput`; they do not guess a filename from the
component declaration. The emitted module exposes the existing `mount` API.
This command does not create a page, provide entry props/fixtures, copy files the
application does not import, start a server or open a browser/editor. With
`--base` it writes what a page Elnor did not generate needs (see Host pages).

## Output contract

An owned root contains:

```text
generated/
  .elnor-project-output.json
  manifest.json
  entry.mjs, host.html, host.json   (only with --base)
  builds/<build-id>/
    manifest.json
    runtime.mjs
    .elnor-components/...
    .elnor-modules/...        (when required)
    .elnor-packages/...       (when the application imports npm packages)
    .elnor-assets/...         (when it imports stylesheets or assets)
```

The root marker binds ownership to the physical entry through a hash salted
with the output's id (`elnor-project-output-v2`); a marker from an older build,
which held the entry's path, is recognized and rewritten. Each successful build
gets a fresh UUID generation; generated files are copied exclusively into it,
with SHA-256 values recorded in the manifest. Component metadata retains its
source, declaration name, generated module and any compatibility alias.
Imports remain relative within that generation.

No file in the output names a path from the building machine. `entrySource`
and each component's `source` are relative to the project root (the directory
of the nearest `package.json`, or the entry's directory without one), with `/`
separators. Generated file names hash those relative paths, so two checkouts
of one project produce the same names, and a file outside the root, such as a
package in a hoisted `node_modules`, is named `<package>/<path>` or
`external/<hash>/<file>`. esbuild runs from the project root for the same
reason.

The manifest kind is `elnor-project-build-v5`. Next to `profile` it records
`origins`, the external origins declared in the project's
[`elnor.json`](PROJECT-FILE-DESIGN.md), normalized, and
`contentSecurityPolicy`, the policy generated from them. A project without
`elnor.json` records `{}` and the default policy. Whoever serves the output
applies that policy; a page that Elnor did not generate adds the listed origins
to its own. A build replaces an output whose active manifest is still version 1.

The recorded policy has no page-specific hashes. A page that serves the build
adds the SHA-256 of its own import map to `script-src`; the preview does. Every
`.mjs` record in `files` also carries `integrity` (SHA-384), the value that
import map declares for it; each stylesheet's record carries one for its
link. `cdn` lists the pinned CDN modules the application reaches, with their
type and integrity; `stylesheets` lists every stylesheet the page links, in
evaluation order: `{file, integrity}` for the build's own and `{url}` for a
pinned CDN stylesheet; `unpinned` repeats the vendor files that `elnor.json`
loads without integrity, and `warnings` names each of them with
`ELN-UNPINNED`.

npm packages that the application imports, from `.eln` files or local modules,
are bundled with esbuild into `.elnor-packages/`: one run over every package
import, with shared chunks, so each module has one instance. CommonJS packages
get Node's named exports. The files are listed in `files` with their SHA-256
like any other module. `warnings` lists non-fatal findings such as
`ELN-PACKAGE-DUAL`, a package loaded from two files. The build bundles in
`production` mode; the development server uses `development`. See
[npm packages](NPM-PACKAGES-DESIGN.md) for resolution and the error codes.

A component imported by name through an index builds to the same component
modules as the default import of its file. An index is a local module, so ES
side effects apply to it: one with a stylesheet import or top-level code is
emitted, without its `.eln` re-exports, and evaluated in ES order; an index (or
an `export *` target) that only re-exports components is never emitted or
requested. A component that is re-exported but never rendered contributes no
module and no stylesheet. See [component imports](COMPONENT-IMPORTS-DESIGN.md).

Stylesheets the application imports (`import "./app.css"`, or a package whose
entry resolves to CSS) are bundled into `.elnor-assets/` in the order the
importing modules evaluate, recorded in `stylesheets`. A pinned CDN
stylesheet keeps its place in that order: the local stylesheets before it and
after it become two files, and the page links the CDN one between them.
Files that `url()` references are copied next to it with content-hashed
names. An asset import (`import logo from "./logo.svg"`) gives the file's
URL, computed from the module's own URL, so a generation can be served under
any path. A `data:` URL
in a stylesheet needs `data:` declared for its kind (`ELN-ASSET-DATA`). A remote
`url()` in a stylesheet needs its origin declared in `origins.font` or
`origins.image`, and a remote `@import` is refused because nothing pins it
(`ELN-ASSET-REMOTE`): import a pinned stylesheet from code, or list the file in
`unpinned`. Copied files whose names the preview cannot serve (spaces, `@`,
non-ASCII) are renamed, and the stylesheet follows. URL imports load from
their CDN and must be pinned in `elnor.lock.json` by
`npm run lock:project`; the build itself never uses the network. See
[stylesheets, assets and CDN modules](ASSETS-AND-CDN-DESIGN.md).

## Host pages

```powershell
npm run build:project -- examples/embedded-widget/FeedbackWidget.eln --out site/widget --base /widget/
```

`--base` is the path where a page Elnor did not generate serves the output
directory, on that page's own origin. It starts and ends with `/`; its segments
use letters, digits and `. _ ~ -`, never `.` or `..` alone. Anything else fails
with `ELN-HOST-BASE` before a file is written. There is no default: a fragment
written for the wrong path would load modules without integrity.

With `--base` the build writes, next to `manifest.json`:

- `host.html`: the fragment the page pastes inside `<head>`, before any module
  script of its own. It holds the import map, then the stylesheet links in the
  preview's order (unpinned, then the manifest's `stylesheets` in evaluation
  order, each with `integrity`), then the unpinned scripts.
- `host.json` (`elnor-host-v2`): the same content as data, for server
  templates and for pages that merge import maps, plus `policy`: per
  directive, what the page's Content Security Policy must contain (`'self'`
  for the kinds the build serves, the declared origins, and the import map's
  hash in `script-src`). The hash changes with every build; a page whose
  server sets a CSP nonce can put it on the import map script instead, and
  its policy then stays the same across builds.
- `entry.mjs`: the stable URL the page imports `mount` from. The import map
  sends `<base>entry.mjs` to the current build's entry module, so the browser
  never fetches this file while the fragment is applied. If it is fetched, the
  map was not applied (the fragment is missing, comes after a module script,
  or the browser ignored a second import map): the file imports nothing and
  throws `ELN-HOST-ENTRY` naming those causes, so the widget never mounts
  unverified.

Each host file is replaced by a rename after the manifest, once everything it
references is in place. A build without `--base` removes them. Generations
stay, so a page still open on an older import map keeps loading its files.
The build's stylesheet applies to the whole page; scope its selectors. See
[host pages](HOST-PAGES-DESIGN.md) and `examples/embedded-widget`.

Checking and emission finish in a unique internal scratch directory before the
destination is adopted. The active root manifest is replaced last, by a rename
of a temporary file, after the generation is complete and root ownership/state
are checked again. A rejected checked build does not replace the previous
manifest or files. Old generations and unrelated files in an owned root remain.
The builder never removes old generations from the output. It creates a
private subdirectory in the check cache for each build and removes it after
copying the generated files, before publishing the manifest. A failed build
also cleans up its own staging files. Other cache contents are left alone.

The builder refuses nonempty foreign directories, file destinations, invalid or
mismatched ownership metadata, non-regular metadata, links inside the output or
check cache (the directory itself included), overlap with entry/imported Surface
sources and overlapping output/check cache. A link above the output or the cache
is where the user keeps them and is written through: macOS links `/var` and
`/tmp`, so a project in the temporary directory sits below one
([`src/link-policy.mjs`](../../src/link-policy.mjs)).
It never adds a force-overwrite mode. Use a new destination rather than copying
or editing ownership markers manually.

This is an experimental local output format, not a published SDK/ABI. Run writers
serially. Publication is not a whole-filesystem transaction, a durability promise
or protection against hostile concurrent filesystem mutation. I/O failures or
interruption can leave unreferenced generations/temp files; they are not made
active by an earlier failed publication. Recorded checksums are not signed
attestation and are not a general output-integrity verifier.
Ordinary TS dependencies are read during checking/planning; this is not a frozen
multi-file source snapshot. Save the intended source state before invoking build.

## Implementation and evidence

`buildSurfaceProject(entry, {outputDir, checkOutputDir})` reuses the project
checker and existing graph emitter. Low-level API callers explicitly own their
scratch directory. The CLI allocates it under
`elnor/.elnor/mvp/project-build-runs/run-*`, outside the checked project.
Compilation reads application code without executing imports or initializers;
the generated application runs normally when a consumer later imports/mounts it.

Ten [project-build regressions](../../tests/project-build.test.mjs) cover CLI paths,
renamed declarations, manifests/checksums, executed updates/events/disposal with
the fake DOM, previous generations and unrelated files, failed checks, foreign
destinations, source overlap, generation/metadata links and a linked ancestor
written through, corrupt owners,
local ESM non-execution and argument failures. The initial CLI case failed before
implementation. The person's authoring App was built into the separate internal
`mvp/local-app-build` destination without source edits or starting its preview.
At completion of the build increment, the headless baseline had 412 Node cases and fifteen native
editor tasks. These tests do not establish a new real-browser preview workflow,
independent human DX or configured-project support.
That increment's final headless gate passed on 2026-11-11 at
`elnor/.elnor/headless/runs/run-wChsM7`: 412/412 Node cases, zero skips and
all fifteen native editor tasks, with exit code 0. No Windows desktop gate ran.
