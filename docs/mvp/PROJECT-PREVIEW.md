# Local project preview

For automatic rebuilding of saved sources, use the separate
[development command](PROJECT-DEVELOPMENT.md). The command below remains a
read-only consumer of existing builds. That development command also
supports [versioned props/CSS updates](PREVIEW-INPUTS.md) on navigation; the
standalone command described here keeps its startup snapshot.

The builder and preview are separate commands. Run from `elnor`:

```sh
npm run build:project -- path/to/App.eln --out path/to/build-output
npm run preview:project -- path/to/build-output --props path/to/props.json --css path/to/style.css
```

`--props` and `--css` are optional. Props default to `{}`; their file must
contain a JSON object. Relative paths resolve from the command directory. The
default address is `http://127.0.0.1:4185`. `--port <number>` selects a port;
`--port 0` requests an available port and prints its address. Some browser
ports are restricted; prefer the default. No environment port is inferred.
The command opens no browser/editor, builds nothing and writes no sources or
output files.

## Saved build and reload contract

An owned [project build](PROJECT-BUILD.md) is required. The server validates
the published manifest, ownership, fixed profile, paths and SHA-256 of every
listed module, and that each SHA-384 `integrity` the manifest records for a
module or stylesheet is that of its bytes, so a page never declares an
integrity the browser would refuse. `entryOutput` selects the entry
independently of source/declaration names. Application imports and
initializers execute in the browser, never in the server. This executes a
local application; it is not an untrusted-code sandbox.

Every navigation verifies the current published build. Rebuild, then reload
to adopt a new generation without restarting the server. Open pages retain
their original module/bootstrap bytes. A changed module or entry within an
already served generation is refused. Verification failure returns HTTP 503
with recovery text instead of silently displaying an old page as current.
Previously snapshotted modules remain available to existing pages while their
generation is kept, as described below.

Props and one explicitly selected CSS file are snapshotted at server startup;
restart to change them. Props contain only JSON values; callbacks, mocks and
root event handlers are not configured here. Required prop types are not
checked against JSON at startup. Mount failures appear in the page status and
browser console; module-loading failures remain in the console. There is no
source freshness check, watch, automatic build, HMR, tsconfig loading or
arbitrary asset directory. A successful page load does not establish that
sources are up to date.

## Serving boundary

The CLI binds to `127.0.0.1`, requires its numeric loopback Host/port and
accepts only GET/HEAD. Responses carry the restrictive CSP recorded in the
build's manifest, plus `nosniff` and `no-store`: external same-origin
scripts/styles, no `unsafe-eval`, and `connect-src 'none'` unless the
project's `elnor.json` declares other origins. The only inline script is the
page's import map, and `script-src` names it by its SHA-256. The preview
recomputes that policy from the manifest's `origins` and refuses a manifest
whose policy or origins do not match; a page always carries the policy of the
build it was generated from. A version 1 manifest is refused with a request to
rebuild. Bundled npm packages under `.elnor-packages/` are served like other
listed modules; nothing is served from `node_modules`. With the experimental
hot mode, package files share the module graph revision and stable URLs with
local modules, so a component edit keeps one package instance on the page.
Only snapshotted `.mjs` allowlist entries, the build's stylesheets and assets,
bootstrap, index and the selected CSS are served, each with the content type
of its extension.

The preview serves version 2 to version 5 manifests; version 4 and later name
sources relative to the project and bind ownership through a hashed marker.
For version 3 and later the page opens with one import map. It declares the
integrity of every module the page loads when it opens: each `.mjs` file of
the build at its served URL (and its shared revision URL in hot mode), the
bootstrap, the development reload client, and each pinned CDN module.
Browsers verify the bytes before running them: Chrome and Edge from 127,
Firefox from 138 and Safari from 18. Earlier browsers ignore the `integrity`
key and load the modules unchecked. `<head>` then links the unpinned
stylesheets from `elnor.json`, the build's stylesheets in the order the
manifest lists them, and the selected CSS. Each of the build's own
stylesheets carries the `integrity` its file record holds: a version 5 build
records one for every stylesheet, and older builds may not. Each pinned
remote one carries its locked `integrity` and `crossorigin="anonymous"`. A
version 3 or 4 build links its pinned remote stylesheets before its own one.
Unpinned scripts load as classic scripts, without integrity, before the
application. Every URL that reaches the page is checked against the
manifest's origins first. Sources, metadata JSON, unrelated files and
directory listings are not exposed. Output/module/metadata/CSS paths
through a symlink or junction at or below the output directory are refused,
as are CSS and props files that are themselves links; links above them, such
as macOS's `/var` and `/tmp` (`--css /tmp/style.css`), are accepted. The CLI reads the selected props
JSON file; it is not a public route.

Verified bytes stay in memory for the generations an open page can reference:
the current one, the previous eight that the server served, and every
generation a development page named in a status poll in the last five
minutes, as the build it shows or as the build whose modules it runs. Each
poll renews that lease; a poll that names a generation already released
leases nothing. The lease is that long by design, on an assumption no test
here checks: that a browser may run the timers of a tab hidden for a while as
rarely as about once a minute, so the polls of a page in a background tab may
come that far apart. Any other generation's routes,
entry and signatures are released, except files a kept generation also
serves, such as a shared module in hot mode. A development page that stopped
polling, closed or asleep, and whose generation was released, reloads on its
next status check; a plain preview page, which does not poll, keeps only the
previous eight, and a file it loads from a released generation gets 404 and
needs a reload. Disk collection is not implemented. Verification reads
synchronously on navigation. There is no production throughput, hostile
filesystem race, cross-browser security or whole-filesystem transaction
guarantee. Hashes detect disagreement with the local manifest; they are not
publisher signatures.

## Evidence

Nine Node cases cover entry selection, literal props, explicit CSS,
generations, changed-entry refusal, allowlist/Host/method boundaries, corrupt
manifests, checksums, linked paths, non-execution and CLI behavior. The
initial test run failed before implementation. The existing 31
authoring/build cases passed independently before this increment.

Later Node cases in `tests/project-preview.test.mjs` cover a recorded
SHA-384 that does not match the bytes, for a module and for a stylesheet;
the bound of the current and previous eight generations; a shared module that
outlives the generation that first published it; the lease, its renewal, its
five-minute default, and that naming a released generation leases nothing; a
poll that publishes a generation while keeping the one the page runs; and
stored version 4 outputs, a development one among them.

A headless Edge 157 pilot on 2026-11-11 checked literal props, CSS,
increments and child events, old-page behavior after rebuild, and a new
generation after reload. Inline-script and fetch probes were blocked by CSP.
Scripts/evidence are retained under
`elnor/.elnor/mvp/project-preview-pilot/run-20261111a`. No screenshots or
desktop editor were used; the owned browser/server were closed. This is
automated evidence, not independent human DX validation or a browser matrix.

This increment's final full gate, `npm run verify:headless`, passed on
2026-11-11: 421/421 Node cases, zero skips, the four-component check and all
fifteen native editor tasks. Evidence:
`elnor/.elnor/headless/runs/run-0nZDqp`, Linux/Xvfb, exit code 0, image
`sha256:589825832a731e99e9f49384f2c8a4da2dd6ef26f6675fec06b8e7aed29571fb`.
No Windows desktop editor gate ran. The preceding `run-lSCh2l` passed 420
cases before the additional changed-entry regression and guard were added.
