# Page destinations (experimental)

This is the first part of phase 3. The compiler and the Surface language
service can read a page header before the imports. The header describes a
destination. It does not register an HTTP endpoint or grant access to data.

```text
page catalog(branch: Branch)

import { book } from "./paths.js";

component Catalog(branch: string) {
  ui {
    a href=(book({branch, isbn: "00123"}, {format: "compact"})) "Book"
  }
}
```

The child in `catalog/books/index.eln` starts with
`page book(isbn: Isbn) query(format: compact | full)` and declares a
component named `Book`. Its link back is `catalog(branch)`. A directory
adds its literal name followed by its parameters in declaration order.
The child inherits path parameters. Query fields belong to a single
destination and are optional. A page cannot shadow its parent's fields.
Choose a unique page name. The generated modules reserve `default`, `then`
and the names on `Object.prototype`.

Use the destination itself in `a href=(destination)`. The builder returns
an object with a branded `href` string for hosts that need to inspect the URL.
Plain strings are rejected by the Surface type check. The runtime validates
the path and the document base before assigning the attribute. Link text
is rendered as text. Components with links use the general renderer.
For the current grammar, path values contain only ASCII letters, digits,
underscores and hyphens. Query values are lowercase ASCII words.

For a reusable component that also runs in a standalone preview, import
the type `PageLink` from [page-link.ts](../../src/page-link.ts). The routed
parent passes a generated function such as `task` as a prop of type
`(id: string) => PageLink`. The child can accept the result without
importing a page tree. See [Task Desk](../../examples/task-desk/types.ts).

## Build and editor hosts

The [executable example](../../tests/page-routes.test.mjs) uses the same
source map for both hosts. Keys are slash-separated paths relative to the
pages directory. Supply every parent page. Directory names use lowercase
ASCII letters. Segment types are public data, either a finite list of
URL-safe names or the rule `digits`. Parameters remain strings.

```js
import {compilePageRoutes} from './src/page-routes.mjs';

const routes = compilePageRoutes(sources, {
  Branch: ['central', 'park'],
  Isbn: 'digits'
});
const target = routes.match('/catalog/central/books/00123', '?format=compact');
```

The result identifies `catalog/books/index.eln`, its name `book`, the
parameters `{branch: 'central', isbn: '00123'}` and the query
`{format: 'compact'}`. Invalid paths, repeated query keys and unexpected
query fields return `undefined`. Pass the pathname and search separately.
The matcher accepts literal segments, without percent-decoding path parts.
Always authorize the matched request on the server.

### Discover pages from disk

Pass the same `pages` option to `checkSurfaceProject`,
`buildSurfaceProject` and `createSurfaceLanguageService`. Use an absolute
path to the directory containing the page folders. For example, with
the two pages above under `pages/catalog` in an ESM project:

```js
import path from 'node:path';
import {buildSurfaceProject} from './src/project-build.mjs';
import {createSurfaceLanguageService} from './src/language-service.mjs';

const directory = path.resolve('pages');
const pages = {directory, segments: {Branch: ['central', 'park'], Isbn: 'digits'}};
const entry = path.join(directory, 'catalog/index.eln');
const service = createSurfaceLanguageService({root: directory, pages});
const built = buildSurfaceProject(entry, {
  pages,
  outputDir: path.resolve('dist/catalog'),
  checkOutputDir: path.resolve('.elnor/check/catalog')
});
const destination = built.matchPage('/catalog/central/books/00123', '?format=compact');
service.dispose();
```

The tools descend through directories containing a regular `index.eln`.
They skip directory links, hidden folders and `node_modules`. The link
builders and local re-exports exist in memory. Reserve `paths.ts` and
its JavaScript and declaration equivalents in those folders and the root.
An existing module causes a conflict and stays untouched.

Use `service.open(file, text)` for unsaved edits, `service.close(file)`
when a buffer closes and `service.invalidateDisk(file)` on disk changes.
While a signature is incomplete, other open pages retain the last valid
links. A body-only edit leaves the generated modules unchanged. The build
checks the files on disk and returns a matcher for that build. By default
only the entry and its dependencies are emitted.

### Build all page entries together

Set `pages.buildAll` to true in the project check and build to include
each discovered page in the same graph. The entry must be one of those
pages. It identifies the owner of the output directory. All pages must
share its nearest `package.json`. A nested package is rejected.

```js
const site = buildSurfaceProject(entry, {
  pages: {...pages, buildAll: true},
  outputDir: path.resolve('dist/site'),
  checkOutputDir: path.resolve('.elnor/check/site')
});
const target = site.matchPage('/catalog/central/books/00123', '?format=compact');
const modulePath = target && site.pageEntries.get(target.name);
```

The returned map associates page names with output-relative module paths.
Use it and the matcher from the same build. Both are in memory. Serve
only the declared browser assets and use the manifest for their integrity
hashes. Never construct a module path from request data.

The compiler reads each page once for discovery and graph construction.
An error in any page stops publication. The build shares a runtime and
uses a single stylesheet order across the graph. Styles are global.
Hot mode is currently limited to single-entry builds.

## Load a page on the server

With `pages.buildAll`, an optional `index.server.ts` beside a page
provides its loader. The checker supplies the adjacent `./page.js`
contract in memory. The [book loader](../../examples/page-navigation/catalog/books/index.server.ts)
uses the inherited branch, the book identifier and the optional format.

```ts
import { page } from "./page.js";

export const load = page.load(({ params, query }) => {
  const { branch, isbn } = params;
  if (isbn !== "00123") return null;
  const format = query.format ?? "full";
  return page.view({
    title: "Book " + isbn,
    description: format + " edition",
    props: { branch, isbn, format }
  });
});
```

The callback can be async. It also receives a request `signal`. Return
`null` for a missing resource. The checker validates the props against
the component. It reports loader diagnostics on the original TypeScript
file during project check and build. The only supported loader import is
`{ page }` from `"./page.js"`. Loader code is trusted server code.

### Edit a loader

Pass `buildAll: true` inside the language service's `pages` option.
The [service tests](../../tests/page-load.test.mjs) exercise completion,
hover and diagnostics on an open `index.server.ts`. For example, given
the book loader text in `source` and the directory and segments above:

```js
const editor = createSurfaceLanguageService({
  root: directory,
  pages: {...pages, buildAll: true}
});
const file = path.join(directory, 'catalog/books/index.server.ts');
editor.open(file, source);
const offset = source.indexOf('query.format') + 'query.'.length;
const fields = editor.completions(file, offset);
const issues = editor.diagnostics(file);
editor.dispose();
```

The service reads the adjacent component on demand. Call `open` for
each unsaved edit to the loader or its page. A changed page parameter
updates inherited parameters in child loaders. Changing a prop updates
the expected shape of `page.view`. Close a buffer to release its edits
and call `invalidateDisk` when a saved file changes. The service uses
UTF-16 offsets in the original TypeScript source.

The server language service starts on demand and keeps its declarations
in memory. It never imports the loader at runtime. These APIs are for
hosts using `createSurfaceLanguageService`. Automatic VS Code integration
is still pending.

### Serve a view

When a build includes loaders, the server can use the returned function
for both the initial document and later data requests.

```js
const view = await site.loadPage(url.pathname, url.search, {
  signal: requestSignal,
  authorize: (target, signal) => canRead(currentUser, target, signal)
});
```

The host supplies the policy and cancels the signal on disconnect.
Authorization must return or resolve to `true` before loading and again
before projection. A denied or missing destination, missing loader,
absent policy or cancelled request returns `undefined`. Discard results
on a closed connection. Handle other errors on the server and send a
generic error response. The [example host](../../tests/browser/page-navigation.browser.mjs)
permits public reads and uses `Cache-Control: no-store`.

The returned data contains the page name, title, description and a fresh
copy of the declared props. Only required strings, finite numbers,
booleans, lists and plain records are supported. The projector copies
own data properties, skips undeclared fields and rejects accessors on
required fields. A view allows up to 10,000 list items and record fields
combined and 1,000,000 UTF-16 units of text. Keep private information out
of every declared field, including the title and description.

The build keeps transpiled server code in memory. On first authorized
use the Node host imports it through a temporary module directory and
removes that directory. Later calls reuse the module. Do not store
request state in module globals. Local `.server.ts` imports in the page
browser graph are rejected. Serve only the browser manifest's assets.

## Share browser navigation

The multi-entry build includes a navigation module in its integrity
manifest. Map `/page-navigation.mjs` to `'/' + site.navigationOutput`
in the host import map. Only an SPA needs to import it. The
[library](../../examples/page-navigation/spa.mjs) and
[Task desk](../../examples/task-desk/navigation.mjs) use the same module.

```js
import {startPageNavigation} from '/page-navigation.mjs';

const router = startPageNavigation({
  root: document.querySelector('main'),
  async prepare({read}) {
    const view = await read();
    return prepareView(view);
  }
});
```

`prepare` receives the destination URL, an abort signal, optional local
state and a `read()` function for same-origin JSON requests without
redirects. Return a synchronous function to publish the prepared view.
Only the current visit can run that function. Keep asynchronous work
inside preparation and pass the signal to other cancellable operations.

The default behavior adds a history entry after preparation and falls
back to document navigation on failure. Task desk sets `eager: true`
to show the URL while activity loads. Its `onError` shows a local
message and clicking the same link retries without a duplicate entry.

Use one controller per document. It manages the history entries it
creates. A host with a draft supplies `confirmLeave`, calls
`router.guard(true)` when editing begins and `router.guard(false)` on
save or cancellation. In the confirmation handler, use
`router.decide(false)` to stay or `router.decide(true)` to continue.
The router restores a guarded history entry before asking. This covers
intercepted links and same-document traversal. Reloads and external
navigation can still lose unsaved edits.

Use `router.local(path, value)` for a same-origin entry with local history
state, optionally with `{replace:true}` as the third argument. Call
`router.dispose()` when the host unmounts to remove listeners and
cancel outstanding work.

## Try both navigation modes

Run `npm run test:browser -- page-navigation`. The [test host](../../tests/browser/page-navigation.browser.mjs)
builds the [catalog](../../examples/page-navigation/catalog/index.eln)
and [book](../../examples/page-navigation/catalog/books/index.eln) together
and starts two loopback servers. Both use the same matcher and module
map. The host serves a fixed
set of modules and public sample data. Unknown books return 404 even
when the URL matches. Only the SPA permits same-origin data requests.

Both modes include the initial props in the document. The browser
imports the selected component on demand. MPA links open a new document.
The [SPA example](../../examples/page-navigation/spa.mjs) intercepts
ordinary local clicks inside the page. It fetches JSON at the same URL,
checks for cancellation after the data and module arrive, and adds a
history entry only for a successful click. A failed request falls back
to document navigation. Back and Forward reuse existing history entries.

This host assumes fixed public pages. It has no user accounts, private
data, persistent layouts or unsaved changes.

## Design and scope

A separate route table would repeat the relationship between the URL and
the component. A first-line declaration lets the compiler verify the page
and component names together. It adds one line to the source and requires
the TypeScript projection to preserve import and diagnostic offsets.
Existing components need no declaration. The segment rules are explicit
host inputs so checking a page never runs a server module.

Loader dependencies, layout lifetime and automatic
configuration in the CLI and VS Code are still pending. A successful
single-entry build alone does not provide those features.
