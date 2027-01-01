# Stylesheets, assets and CDN modules

Phase 2 of the [roadmap](../ROADMAP.md) is split into pieces. The
[project file](PROJECT-FILE-DESIGN.md) declares the external origins a project
trusts, and [npm packages](NPM-PACKAGES-DESIGN.md) (2a) lets application code
import packages. This piece, 2b, lets an application use stylesheets, fonts,
icons and images, from npm or its own sources, and modules from a CDN, without
loosening the Content Security Policy.

## Why

The roadmap's phase 2 is done when an application with an npm package, a web
font and an icon library builds. Today:

- The build carries no styles. The preview takes one CSS file through `--css`,
  and nothing in the build can reach a font or an image.
- A package whose code imports its own stylesheet, font or image fails with
  `ELN-PACKAGE-ASSET`.
- Any URL import fails with `ELN-MODULE-PATH`, so an application cannot use a
  module from a CDN.
- Some vendor scripts cannot be pinned at all (Stripe.js is served only from
  `js.stripe.com/v3` and has no versioned files), and Google Fonts' CSS changes
  with the browser. They need an explicit, visible exception rather than a
  silent hole in the policy.

## Goals

- `import "bootstrap/dist/css/bootstrap.css"` or `import "./app.css"` in a
  `.eln` file or a local module adds that stylesheet to the application, in the
  order the code imports it.
- Fonts, images and SVG files referenced from those stylesheets reach the build
  and load under the restrictive policy, with no declared origin. `data:` URLs
  inside stylesheets still need `data:` declared, as piece 1 decided.
- `import logo from "./logo.svg"` or `import icon from "lucide-static/icons/x.svg"`
  gives the file's URL, as in Vite, so icon libraries that ship SVG files work.
- Packages that import their own stylesheets or assets work.
- `import confetti from "https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/+esm"`
  works, and the browser verifies its bytes against a hash recorded in a
  lockfile. The build never uses the network.
- Every module a page loads when it opens, application, package and CDN
  alike, carries `integrity` through one import map, whose hash is in
  `script-src` (see Development for hot swaps).
- An unpinned vendor script or stylesheet is declared by name, with a reason,
  in `elnor.json`, and every `check` and build reports it.
- Builds stay relocatable: no URL in the output assumes where the build is
  served, so host pages (piece 3) can serve it under any path.

## Non-goals

- CSS modules, scoped styles and `import styles from "x.css"`. A stylesheet
  import has no bindings.
- Sass, Less, PostCSS and other preprocessors. Their files fail with
  `ELN-ASSET-IMPORT`, naming the file.
- Minifying CSS, optimizing images, `<link rel="preload">`.
- Query suffixes (`?url`, `?raw`, `?inline`) and JSON imports.
- WebAssembly. Instantiating it needs `'wasm-unsafe-eval'` in `script-src`
  (and fetching it, `connect-src`), a policy decision of its own; `.wasm` stays
  refused with `ELN-PACKAGE-ASSET` inside packages and `ELN-ASSET-IMPORT` in
  the application.
- Fetching an imported asset with `fetch()` (for example to inline an SVG).
  The URL is for `<img>`, CSS and links; `connect-src` is not widened.
- Integrity for files that a remote stylesheet loads (its fonts, its images);
  CSS has no way to declare it. Their origins must still be declared.
- Generating host pages (piece 3) and the Vite adapter (piece 4). Both consume
  what this piece puts in the manifest.
- CDNs that need credentials, and `http://` CDNs other than loopback.
- `import.meta` and dynamic `import()` in application code stay refused.
  Generated code may use `import.meta.url`.

## Constraints

- One CSP generator (`src/content-security-policy.mjs`); every policy comes
  from it.
- Builds and checks run offline. Only the lock command uses the network.
- Package and application code is never executed by the CLI.
- Node 24 and Bun 1.4.5 both run every command; `test:bun` keeps passing.
- Errors point at the import in the application's source, as in 2a.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| Stylesheets imported in code (`import "x.css"`) | The order follows the imports, packages that import their CSS work, and the same source works with the Vite adapter; the Surface header and the checker must accept side-effect imports | Chosen |
| Stylesheets listed in `elnor.json` | No language change, but packages that import CSS keep failing and the source differs from Vite's | Rejected |
| esbuild for CSS and assets | Already a dependency; resolves `@import`, the `style` condition and `url()`, and copies assets with hashed names | Chosen |
| lightningcss | Better modern CSS lowering, but another native dependency and asset handling written by us | Rejected |
| Own CSS rewriting | Most code, most room for mistakes | Rejected |
| CDN integrity from a lockfile written by a lock command | Exact, reproducible, offline builds; the command detects a CDN changing a pinned file | Chosen |
| Integrity typed by hand in `elnor.json` | Simpler, but easy to get wrong or leave stale, and transitive imports are missed | Rejected |

## Design

### What the application writes

```ts
// App.eln header or any local module
import "modern-normalize/modern-normalize.css";
import "@fontsource/inter/400.css";
import "./app.css";
import logo from "./logo.svg";
import confetti from "https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/+esm";
```

```json
{
  "version": 1,
  "origins": {
    "script": ["https://cdn.jsdelivr.net", "https://js.stripe.com"],
    "connect": ["https://api.stripe.com"]
  },
  "unpinned": [
    {"url": "https://js.stripe.com/v3/", "type": "script",
     "reason": "Stripe serves Stripe.js only from this URL and publishes no versioned files"}
  ]
}
```

```sh
npm run lock:project -- path/to/App.eln
```

### Imports

- **Side-effect imports in Surface.** The `.eln` header accepts
  `import "specifier";` besides today's `import … from "…"`. The editor
  services, the formatter and the checker treat it like any import.
- **Stylesheets.** An import is classified after it is resolved, not by its
  spelling: a specifier that resolves, with the usual conditions, to a `.css`
  file is a stylesheet. So `import "@fontsource/inter"`, whose package entry is
  `index.css`, is one, like `import "./app.css"`. It must be a side-effect
  import; a default, named or namespace import of anything that resolves to
  CSS fails with `ELN-ASSET-IMPORT`. Inside CSS, `@import` of a package also
  honors the `style` condition, as esbuild does.
- **Assets.** A default import of a file ending in `.svg`, `.png`, `.jpg`,
  `.jpeg`, `.gif`, `.webp`, `.avif`, `.ico`, `.woff`, `.woff2`, `.ttf` or `.otf`
  gives a `string`: the file's absolute URL, computed at run time
  from the module's own URL (`new URL(…, import.meta.url).href`) so the build
  is relocatable. Named imports fail with `ELN-ASSET-IMPORT`.
- **Types.** The fixed TypeScript profile gains ambient declarations for these
  extensions (a default `string` export for assets, nothing for stylesheets),
  so the checker, the editor and the language service agree.
- **URL imports.** An `https://` specifier (or `http://` on loopback, as in
  piece 1) is a CDN import. Its origin must be declared in `origins.script`
  (`origins.style` for a `.css` URL), or it fails with `ELN-CDN-ORIGIN`. Its
  types come from an ambient `declare module "https://…"` in a `.d.ts` listed
  in `types`; without one, TypeScript's own error is reported.
- Unresolvable stylesheet or asset files fail with `ELN-ASSET-RESOLVE`;
  preprocessor files (`.scss`, `.sass`, `.less`, `.styl`) and `.wasm` fail with
  `ELN-ASSET-IMPORT`. `ELN-PACKAGE-ASSET` remains only for those inside
  packages.

### Building stylesheets and assets

- The module planner records stylesheet and asset imports with their importer
  and source span, as 2a records package imports.
- Every stylesheet applies in the evaluation order of the ES modules that
  import it (depth first, as esbuild and Vite order them), including
  stylesheets that package code imports and pinned CDN stylesheets. Each one
  takes its place where its import first evaluates; an import that evaluates
  again adds nothing, as for a module. A component that is discovered but
  never rendered contributes no stylesheet, local or remote.
- esbuild bundles each run of local stylesheets between two CDN stylesheets
  as one segment, a content-hashed `.css` file. A build without CDN
  stylesheets has one segment. Inside a segment, esbuild inlines `@import`:
  the segment file holds the rules of a file imported twice, from code and
  by `@import`, once, at its last position. The file of each segment that
  `@import` reaches holds its rules. The build tests check these files; no
  browser test compares them with unbundled `@import`, for `@layer` order
  among other things.
- A stylesheet that the evaluation walk did not place is an internal error,
  `ELN-STYLESHEET-ORDER`, never appended at the end.
- Files referenced by `url()` and asset imports are copied to
  `.elnor-assets/` with content-hashed names. References stay relative to the
  stylesheet or module that holds them.
- The manifest lists the stylesheet and every asset in `files` with its
  SHA-256, and the preview serves only those, each with its content type.
- An asset import inside package code works like one in the application.
- `data:` URLs inside bundled stylesheets are left as they are. Bootstrap's
  form controls use them, for example. If the bundled stylesheet has a
  `data:` URL and `data:` is not declared in `origins.image` (or
  `origins.font` for a font), `check` and the build fail with
  `ELN-ASSET-DATA`. The error names the stylesheet and the line to add, so the
  page never fails silently under the policy.
- A remote `url()` in a bundled stylesheet needs its origin declared for its
  kind, and a remote `@import` is refused, both with `ELN-ASSET-REMOTE`: the
  `@import` would load a stylesheet nothing pins.

### CDN modules and the lockfile

- `elnor.lock.json` sits next to `elnor.json` and is meant to be committed:

  ```json
  {
    "version": 1,
    "modules": {
      "https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/+esm": {
        "type": "script", "integrity": "sha384-…",
        "imports": ["https://cdn.jsdelivr.net/npm/…"]
      }
    }
  }
  ```

- The lock belongs to the project, and several entries can share it.
  `npm run lock:project -- App.eln [Admin.eln …]` takes one or more entries.
  It adds what they reach and verifies what is already there. It never drops
  an entry on its own initiative; `--prune` removes entries that the entries
  named in that run do not reach.
- `imports` lists the CDN modules an entry imports, so `check` and the build
  can find every module the application reaches without the network.
- For each entry, it reads the application's URL imports, fetches
  each one, records its SHA-384, and follows the static and literal dynamic
  imports (`import()` and `import.defer()`) inside fetched modules (relative
  and absolute paths resolve against the module URL). It refuses a redirect, a
  non-2xx response, a stylesheet or script with the wrong content type, a bare
  specifier inside a CDN module, and an origin not declared for its kind
  (`ELN-CDN-FETCH`, `ELN-CDN-ORIGIN`).
- Each request has 30 seconds (`timeout` in milliseconds through the API),
  counting the headers and the whole body. A request or a body that takes
  longer fails with `ELN-CDN-FETCH`, "the request timed out after … ms",
  naming the URL.
- The content type is compared by its media type, without its parameters and
  without regard to case. A stylesheet must be `text/css`. A script must have
  one of the JavaScript MIME types of the WHATWG MIME Sniffing standard:
  `application/ecmascript`, `application/javascript`,
  `application/x-ecmascript`, `application/x-javascript`, `text/ecmascript`,
  `text/javascript`, `text/javascript1.0` to `text/javascript1.5`,
  `text/jscript`, `text/livescript`, `text/x-ecmascript` and
  `text/x-javascript`.
- An existing entry whose fetched bytes differ fails with `ELN-CDN-CHANGED`
  and the lock is left unchanged, unless that URL is named with `--update`. A
  CDN replacing a pinned file is a signal, never something to absorb silently.
- `--update` with a URL that neither an entry nor a fetched module imports
  fails with `ELN-CDN-LOCK` ("the project does not import it"), and nothing is
  written. When a script module the project names was not loaded (its fetch,
  content type or origin failed), what it imports is unknown, so such a URL
  fails with `ELN-CDN-LOCK` saying that it cannot be checked and naming the
  modules that were not loaded. A URL that is imported but could not be
  locked reports only that failure.
- The file is written in a stable order, so equal graphs give equal locks.
- A dynamic import with a non-literal specifier inside a CDN module cannot be
  locked; the command warns with `ELN-CDN-DYNAMIC` naming the module.
- `check` and the build read the lock without the network. A URL import
  missing from the lock, or a malformed lock, fails with `ELN-CDN-LOCK`,
  pointing at the import and telling the person to run `lock:project`.
- A locked stylesheet URL becomes a `<link rel="stylesheet" integrity crossorigin>`.
  The page links every stylesheet in evaluation order: each CDN stylesheet
  sits between the build's segments, where its import evaluates. Unpinned
  stylesheets from `elnor.json`, which no code imports, come first in
  declared order; the preview's live CSS input comes last.
- This replaces an earlier rule: remote stylesheets were linked before the
  one bundled stylesheet, in import order. That made a theme from a CDN
  override nothing the application imported before it, and let it be
  overridden by rules imported after it only by accident. The cascade now
  follows the imports as written, CDN stylesheets included.
- The lock still pins every remote stylesheet the project imports, rendered
  or not; only the page's list follows evaluation.

### The import map and the policy

- The build records an `integrity` (SHA-384) for every JavaScript file it
  emits, next to the existing SHA-256, and copies the lock entries it used and
  the declared unpinned entries into the manifest, with the remote stylesheets
  in import order (`cdnStylesheets`). The manifest kind becomes
  `elnor-project-build-v3`; the preview keeps reading v2 builds, which have no
  assets.
- Version 5 (`elnor-project-build-v5`) replaces `stylesheet` and
  `cdnStylesheets` with one ordered list, `stylesheets`: `{file, integrity}`
  for a segment of the build, with the SHA-384 of its bytes, and `{url}` for
  a pinned CDN stylesheet, whose integrity stays in `cdn`. The preview checks
  each `{url}` against `cdn` and each `{file}` against `files`, and still
  reads versions 2 to 4, whose pages link CDN stylesheets first.
- A new `src/import-map.mjs` turns a manifest and the URL prefix the build is
  served under into the import map text (an `integrity` entry for every
  module, application, package and CDN) and the import map's own SHA-256.
- `createContentSecurityPolicy` gains a list of inline script hashes. The page
  producer (the preview and the development server now, host pages in piece 3)
  puts the import map first in `<head>` and its hash in `script-src`. The
  manifest's recorded policy is the policy without page-specific hashes, and
  says so.
- The import map `integrity` key works in Chrome and Edge 127, Firefox 138 and
  Safari 18. Earlier browsers ignore it and load the modules unchecked; the
  docs say so.

### Unpinned exceptions

- `elnor.json` gains `unpinned`: a list of `{url, type, reason}`, where `type`
  is `script` (a classic `<script src>`) or `style` (a `<link rel="stylesheet">`),
  `url` is an `https://` URL (`http://` only on loopback, as for origins) whose
  origin is declared for that kind, and
  `reason` is a non-empty sentence. Anything else fails with
  `ELN-PROJECT-CONFIG`. The schema in `schema/elnor.schema.json` follows.
- The page loads them before the application, in the declared order, without
  `integrity`.
- `check` and the build report `ELN-UNPINNED` as a warning for each, with its
  reason, every time; the manifest records them.

### Development

- Stylesheets, assets and `elnor.lock.json` are dependencies: a change rebuilds.
- A rebuild that changes only stylesheets swaps them without remounting, so
  component state survives. The page names each of the build's own
  stylesheets by its index among them, and the swap moves every one of them,
  changed or not, to the new build's URL in its place among the CDN ones,
  each with its `integrity`, applying them together once all have loaded. An
  unchanged one keeps its bytes under the new URL, so the page never links a
  stylesheet of a build the preview has forgotten. A stylesheet that fails to
  load or to match its integrity reloads the page. A change to the CDN
  stylesheets, or to where the build's own ones sit among them, reloads the
  page as a policy change. A hot view replacement never runs on a page that
  links stylesheets of its own: it would leave them on the previous build, so
  that page reloads instead. Any other change keeps today's behavior.
- The preview keeps every build an open page can reference: the current one,
  the previous eight, and every build an open page named in a status poll in
  the last five minutes, as the build it shows or as the build whose modules
  it runs. Moving stylesheets adopts the new build but keeps the modules the
  page opened with, so the page names both. Each poll renews that lease, so a
  page that keeps polling keeps its state through any number of CSS-only
  saves. The lease is that long by design, on an assumption no test here
  checks: that a browser may run the timers of a tab hidden for a while as
  rarely as about once a minute, so a background page may poll that rarely.
  A page that stops polling, closed or asleep, loses the lease;
  once its build is also older than the previous eight, the preview forgets
  it, and the page reloads with `unknown-build` when it polls again.
- In hot mode the module revision, which names the shared module URLs, is
  computed from modules alone. A stylesheet is linked, not imported, so it
  has no shared URL, is not in the import map, and an edit to it keeps every
  shared module URL; the page swaps it as above instead of reloading.
- A change to `elnor.json`'s `unpinned` list is a policy change and reloads the
  page, as origins do.
- `--css` keeps working for fixtures and stays a preview input.
- Integrity in development covers what the page loads at first: the import
  map is fixed when the page loads, and its hash is in the header. Modules
  that a hot swap loads afterward (a new build's entry, shared modules under
  `/.elnor/dev/modules/`) come from the local development server, outside the
  map, and are not checked. Covering them would need nonces, which piece 1
  rejected. A change to the CDN imports changes the lock, and so the policy,
  and reloads the page, so CDN modules are always in the map. The docs state
  this exception, and only the claims a test proves are made.

## Evidence

- Planner and checker tests: side-effect imports in `.eln` headers and local
  modules; stylesheets with bindings and preprocessor files refused; asset
  default imports typed as `string`; named asset imports refused; URL imports
  with undeclared origins refused.
- Build tests with fixture packages: stylesheet order across modules and
  packages, `@import` and the `style` condition, `url()` fonts and images copied
  with hashes, an asset imported by package code, a relocated build whose asset
  URLs still resolve, every file in the manifest with its checksum.
- Lock tests against a local HTTP server: transitive imports, redirect and
  non-2xx refused, a changed file refused without `--update`, stable output,
  two entries sharing a lock without dropping each other's entries, `--prune`,
  `ELN-CDN-DYNAMIC`, deferred imports pinned, every JavaScript MIME type and
  upper-case input, a timeout before the headers and during the body, an
  `--update` URL that is not imported or that failed, the build failing on a
  missing lock entry.
- Classification tests: a package whose entry is CSS imported for side
  effects; a binding import resolving to CSS refused; `ELN-ASSET-DATA` with and
  without `data:` declared.
- Policy tests: the import map hash in `script-src`, unpinned origins required,
  the manifest's base policy unchanged by page hashes.
- A browser-matrix application using real packages pinned in Elnor's
  development dependencies (a font from `@fontsource`, an icon library that
  ships SVG files, a stylesheet package) and a local CDN on a second loopback
  origin. It proves: the font and icons render under the policy; a CDN module
  loads with integrity; a CDN module whose bytes change after locking is
  refused by the browser; an unpinned classic script runs; nothing outside the
  declared origins loads.
- A development test: a stylesheet edit keeps component state.

## Left to the builder

- How the planner hands stylesheets and assets to esbuild (one pass with the
  packages or a separate one), as long as the order rule holds.
- Asset and stylesheet file names inside `.elnor-assets/`.
- The lock command's HTTP client.
- How the preview maps extensions to content types.
- Test fixture names and which real packages the browser matrix pins.
