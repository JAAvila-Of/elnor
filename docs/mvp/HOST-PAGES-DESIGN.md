# Host pages

Phase 2 of the [roadmap](../ROADMAP.md) is split into pieces. The
[project file](PROJECT-FILE-DESIGN.md) declares the origins a project trusts,
[npm packages](NPM-PACKAGES-DESIGN.md) (2a) and
[stylesheets, assets and CDN modules](ASSETS-AND-CDN-DESIGN.md) (2b) fill the
build with packages, styles and pinned CDN modules. Piece 3 gives that build a
stable output for pages Elnor did not generate (3a, this document) and for
component libraries consumed by other Elnor projects (3b, a later document).

## Why

The roadmap's row "Component mounted in a page that is not Elnor's" passes
its browser flows, but only because the test writes the glue by hand. Today:

- The entry module lives under `builds/<buildId>/`, a path that changes with
  every build. The `embedded-widget` example asks the page author to write a
  `widget.mjs` that re-exports `mount` from the path in `manifest.json`.
- `manifest.json` carries absolute source paths (`entrySource`,
  `components[].source`), and so does `.elnor-project-output.json`
  (`entryKey`). The README tells authors not to serve the manifest.
- The emitted component modules carry them too: a binding read before it is
  initialized reports its file, and the production build writes the absolute
  path of the source into the module (`uninitializedBinding({..., "file":
  "H:\\...\\FeedbackWidget.eln"})`). Every build served today publishes the
  author's local paths.
- Since 2b, module integrity lives in an import map that the preview writes
  into its own page. A host page has none, so the build's modules and its
  pinned CDN modules load there unverified. The host also has no way to learn
  the import map's hash for its policy, nor which stylesheets to link.

## Goals

- A host page integrates a build by pasting one generated HTML fragment
  before its own module scripts, or, for server templates, by reading the same
  content as JSON.
- The host's code imports a stable URL (`<base>entry.mjs`) and gets `mount`
  from the current build. That URL never needs to change between builds.
- Every module the widget loads, build and pinned CDN alike, is verified by
  the browser on the host page, exactly as in the preview.
- The host learns exactly what to add to its Content Security Policy, per
  directive, already computed.
- Nothing in the output (manifest, ownership marker, emitted modules,
  stylesheet) contains an absolute path from the machine that built it, so
  the whole output directory can be served.

## Non-goals

- Component libraries consumed by other Elnor projects (3b).
- A host page that loads the build from another origin. `base` is a path on
  the page's own origin; an absolute URL base, with its CORS and policy
  consequences, is later work.
- Host pages against the development server. Hot reload and the stylesheet
  swap stay in Elnor's own preview.
- Merging the build's import map with an import map the host page already
  has. The JSON gives the host the data; the merge is the host's.
- Isolating the build's stylesheet from the host page. The stylesheet is
  global; the widget's author scopes its own selectors, as `embedded-widget`
  does.
- Pruning old generations under `builds/`. They stay, so pages still open on
  an older import map keep loading their files.
- Generating the host files for another `base` without building again.

## Anti-goals

- A host fragment that silently stops verifying: a fragment written for a
  `base` other than where the files are served would load modules without
  integrity. Host files are only written when the author states `--base`
  explicitly; there is no default.
- Loosening the host's policy beyond what the build needs: the policy
  additions name `'self'`, the import map's hash and the origins the project
  declares, never `'unsafe-inline'`, a bare `*` or a bare network scheme
  such as `https:`. What `elnor.json` already accepts (`data:` for images
  and fonts, `https://*.example.com`) passes through as declared, because the
  widget needs it on the host page exactly as in the preview.
- A fallback that hides a missing fragment: if the import map is not applied,
  the widget must not mount unverified.

## Constraints

- One CSP generator (`src/content-security-policy.mjs`) produces every policy
  value, including the host additions.
- One import-map generator (`src/import-map.mjs`); the preview and the host
  files use the same function, so their maps cannot drift.
- Builds stay offline and relocatable, as in 2b.
- Node 24 and Bun 1.4.5 both run every command; `test:bun` keeps passing.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| The build writes `entry.mjs`, `host.html` and `host.json` for a declared `base` | The host pastes or reads exactly what it needs, computed and tested by Elnor; the files must be regenerated with each build, and `base` is fixed per build | Chosen |
| A stable loader script that inserts the import map and styles at runtime | One tag for the host, but inserting an import map after a module has loaded needs recent browsers, the loader cannot verify itself, and the host still needs the hash in its policy | Rejected |
| A portable manifest and a stable entry only | Least work for Elnor; the host computes the import map, hashes and policy itself, where mistakes weaken security silently | Rejected |

## Design

### Building for a host

```sh
npm run build:project -- examples/embedded-widget/FeedbackWidget.eln \
  --out site/widget --base /widget/
```

`--base` is the path where the host serves the output directory. It must start
and end with `/`, contain no `.` or `..` segment, no query, no fragment, no
backslash and no characters that need escaping in HTML or JSON beyond what the
writer escapes. An invalid base fails the build with `ELN-HOST-BASE` before
anything is written. `--base` belongs to the command line, not to
`elnor.json`: the same project can be deployed under different paths, and the
project file holds no per-environment settings.

Without `--base` the build writes no host files, and the output is what it is
today minus the absolute paths.

### What the build writes

Next to `manifest.json`, for every build with `--base`:

- `entry.mjs`: a guard. Browsers that follow the fragment never fetch it
  (see the import map below); a browser fetches it only when the import map
  was not applied: the fragment is missing, it comes after a module script,
  or the browser ignored a second import map. The file imports nothing, so no
  build code runs unverified, and it throws an error naming `host.html` and
  those causes. It still exports a `mount` that throws the same error, because
  a host that imports `{mount}` from a module without that export fails at
  link time with a message that hides the real cause. (Design call, after the
  review.)
- `host.html`: the fragment the host pastes inside `<head>`, before any module
  script of its own.
- `host.json`: the same content as data, for server templates and for hosts
  that merge import maps.

The host files are published after `manifest.json`. Each one is written to a
temporary name and renamed into place, after every file it references is
present, so a reader of any one of them never sees a partial file or a
reference to a missing file. A host reads only the host files, never the
manifest, so the moment between two renames mixes nothing it uses. A later
build without `--base` removes them, so stale host files never describe a
build that is no longer current.

### The import map on a host page

The fragment's import map is the preview's import map at `prefix = base`,
plus one remapping:

```json
{"imports": {"/widget/entry.mjs": "/widget/builds/<buildId>/FeedbackWidget.mjs"},
 "integrity": {"/widget/builds/<buildId>/FeedbackWidget.mjs": "sha384-...", "...": "..."}}
```

The host's code keeps `import {mount} from "/widget/entry.mjs"`. The browser
resolves it to the versioned file, which never changes and carries integrity.
A cached old `entry.mjs` can therefore never meet a new integrity value, and
the stable URL needs no cache rules. The map is generated by
`createImportMap` with the same escaping as the preview, and its hash is
computed over the exact text written into `host.html`.

### `host.html`

In order:

1. The import map, inline.
2. `<link rel="stylesheet">` for unpinned stylesheets, in declared order,
   then every stylesheet of the manifest's `stylesheets` list in its order,
   which is the order the imports evaluate: the build's segments with
   `integrity`, and pinned CDN stylesheets between them with `integrity` and
   `crossorigin="anonymous"`. The same order as the preview. (Before
   manifest version 5, CDN stylesheets came first and the build had one
   stylesheet; see
   [stylesheets, assets and CDN modules](ASSETS-AND-CDN-DESIGN.md).)
3. `<script src>` for unpinned scripts, in declaration order, as the preview
   writes them.

Each of the build's stylesheets gets a `sha384` integrity value in the
manifest, like `.mjs` files. The fragment carries a comment naming the build
id and saying that it must come before the page's own module scripts.

### `host.json`

```json
{
  "kind": "elnor-host-v2",
  "buildId": "…",
  "base": "/widget/",
  "entry": "/widget/entry.mjs",
  "importMap": {"text": "{\"imports\":…}", "sha256": "'sha256-…'"},
  "stylesheets": [{"href": "…", "integrity": "sha384-…"}],
  "scripts": [{"src": "…"}],
  "policy": {"script-src": ["'self'", "'sha256-…'", "https://cdn.example"], "style-src": ["'self'"], "font-src": ["'self'"]}
}
```

`stylesheets` and `scripts` keep the fragment's order; an entry without
`integrity` is unpinned. The kind is `elnor-host-v2` since `stylesheets`
follows evaluation order, CDN stylesheets between the build's own; in
`elnor-host-v1` CDN stylesheets came first. `policy` lists, per directive,
the sources the host's own policy must contain for the widget to work:
`'self'` where the build serves files of that kind, the import map's hash in
`script-src`, and the declared origins of each kind. The values come from the
CSP generator, from the same origins the manifest records.

### Portable output

- `manifest.json` becomes `elnor-project-build-v4`. `entrySource` and
  `components[].source` are paths relative to the project root (the directory
  of the nearest `package.json`, as `elnor.json` already uses, or the entry's
  directory without one), with `/` separators.
- The ownership marker stores a hash of the entry's key instead of the key.
  An existing marker in the old form is still recognized for that entry and
  rewritten in the new form, so outputs from before this change keep building
  in place.
- Emitted modules name source files by the same project-relative path, so the
  diagnostics a developer sees still point at the file.
- No path outside the project root reaches the output, absolute or relative.
  A source outside the root (a sibling directory, a hoisted `node_modules` in
  a monorepo) is named neutrally: a package file by `<package>/<path inside
  the package>`, any other file by a hash of its key. This covers the
  comments esbuild writes into package bundles and stylesheets, which today
  name paths relative to a scratch directory inside Elnor's own repository;
  they are removed or rewritten to the neutral names. It also settles the 2b
  minor that made the stylesheet differ between machines. (Design call.)
- File names derived from source identity (`.elnor-modules/`,
  `.elnor-components/`) hash the project-relative key instead of the absolute
  one, so an unsalted hash of a guessable path never appears in served
  files, and two machines produce the same names. The ownership marker's hash
  is salted with the owner id. (Design call.)
- The preview and the development server accept v4 and keep accepting v3 (v1
  and v2 stay rejected as today). The preview's ownership check uses the hash.

### The example and the roadmap

`embedded-widget` drops the hand-written `widget.mjs`. Its page imports
`/widget/entry.mjs`, its README shows the build command with `--base`, where
to paste `host.html`, and how to apply `host.json`'s `policy`. The widget
gains a small imported stylesheet scoped to `.widget`, so the example shows the
stylesheet link. The roadmap row loses "no stable entry for the host page
yet".

## Evidence

- Build tests: `--base` validation (`ELN-HOST-BASE` for each refused form,
  nothing written); host files present only with `--base` and removed by a
  later build without it; `host.json` and `host.html` describe the same map,
  stylesheets and scripts; the map's hash matches the text in `host.html`; the
  remapping of `<base>entry.mjs`; the CDN and unpinned entries of a project
  that has them; the build stylesheet's integrity.
- Portability test: build a project with a local module, a package, a
  stylesheet and a sibling `.eln` outside its root, placed under temporary
  directories whose names are unique markers, with Elnor's scratch directory
  elsewhere. Assert that no file in the output, read as text, contains any
  marker, any absolute path, or the hash of an absolute key, in any spelling
  (native separators, `/` separators, lower case, JSON-escaped backslashes).
  Build the same project from two locations and compare the outputs' file
  names.
- Manifest tests: v4 relative sources; v3 still served by the preview; an old
  ownership marker recognized and rewritten.
- Policy test: `host.json`'s `policy` comes from the CSP generator, contains
  no `'unsafe-inline'`, bare `*` or bare network scheme, and carries declared
  `data:` and wildcard host origins unchanged.
- Browser matrix: `embedded-widget` builds with `--base /widget/`, the test
  places `host.html` before the page's own script as an author would, and the
  page's policy is its own plus `host.json`'s additions. It proves: the
  widgets mount through `/widget/entry.mjs`; the scoped stylesheet applies to
  the widget and leaves the page heading unchanged; a build module whose bytes
  change after the build is refused by the browser and the widget does not
  mount; the page never requests `entry.mjs` itself; the same page without
  the fragment requests `entry.mjs`, reports the error naming `host.html`,
  and mounts nothing.

## Left to the builder

- How the build lays out the publication of the host files next to the
  manifest, as long as a reader never sees a mixed state.
- The fragment's exact whitespace and comment text.
- The ownership hash's encoding and the marker's new kind name.
- How emitted modules receive the project-relative path (passed to the
  compiler or rewritten from the key).
- Which directive names appear in `policy` for a build that uses no fonts or
  images (omitting empty directives is fine).
