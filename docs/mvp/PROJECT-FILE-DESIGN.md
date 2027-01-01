# Project file and declared origins

Phase 2 of the [roadmap](../ROADMAP.md) lets an application load packages,
fonts and icons from npm or a CDN. This first piece gives a project somewhere to
declare the external origins it trusts, per kind of resource, and generates the
Content Security Policy from that declaration. The later pieces (npm packages
and assets, a stable output for host pages, the Vite adapter) build on it.

## Why

Today the policy is a constant in `src/server.mjs`. The preview edits it with a
string replacement to allow its reload channel, and the browser harness keeps a
third copy. An application cannot load an image from its own API host or a font
from a CDN without changing Elnor's source. The policy must stay restrictive by
default and widen only where the project says so, in a file a reviewer can read.

## Goals

- A declarative `elnor.json` next to the project's `package.json`, with a
  published JSON Schema so editors complete and validate it.
- Origins declared per kind: `script`, `style`, `font`, `image`, `media` and
  `connect`.
- One generator produces every policy Elnor sends or records: the Studio
  server, the project preview, the development server and the build.
- The build records the policy and the normalized origins in its manifest, so
  whoever serves the output applies the same policy.
- Without `elnor.json`, the generated policy is byte-for-byte the current one.

## Non-goals

- Subresource integrity for CDN scripts, bare npm imports and assets (piece 2).
- A stable entry and a manifest without absolute paths (piece 3).
- The Vite adapter (piece 4).
- `frame-src`, workers, nonces or hashes for inline code, report endpoints and
  per-environment configuration.
- Diagnostics for `elnor.json` inside the editor beyond what the schema gives.

## Anti-goals

- Executing project code to read configuration.
- Any way to declare `'unsafe-inline'`, `'unsafe-eval'`, `*` or a bare scheme
  such as `https:`. A declaration only adds named origins.
- A project file that silently does nothing: unknown keys and invalid origins
  fail the check, the build and the preview.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| `elnor.json` with a published schema | Declarative and verifiable without running code; no conditional logic | Chosen |
| `elnor.config.ts` with a typed `defineConfig` | Typed and programmable, but building runs arbitrary code and the policy cannot be verified statically | Rejected |
| An `"elnor"` key in `package.json` | No new file, but weak completion and the security policy mixed with npm metadata | Rejected |

## Design

### Location

The project root is the nearest ancestor of the entry that contains
`package.json`. Elnor reads `elnor.json` only from that directory; it does not
search further up and does not merge files. No `package.json` means no project
file. This keeps discovery to one deterministic place, and piece 2 needs the
same root to resolve packages.

### Format

```json
{
  "$schema": "../../schema/elnor.schema.json",
  "version": 1,
  "origins": {
    "font": ["https://fonts.gstatic.com"],
    "style": ["https://fonts.googleapis.com"],
    "image": ["https://images.example.com", "data:"],
    "connect": ["https://api.example.com", "wss://live.example.com"]
  }
}
```

`version` is required and is `1`. `origins` and each kind are optional. `$schema`
is ignored by the validator. Any other key fails with `ELN-PROJECT-CONFIG`.

### Accepted origins

- `https://host` or `https://host:port`, where the host may start with one
  `*.` label. No path, query, fragment or credentials.
- `wss://host[:port]` only in `connect`.
- `http://` and `ws://` only for `localhost`, `127.0.0.1` and `[::1]`, so local
  APIs and test hosts work without weakening production origins.
- `data:` only in `image` and `font`, which icon sets and font CSS use.
- Origins must use ASCII characters. Use the ASCII (Punycode) form of an
  internationalized domain name.
- Origins are lower-cased, default ports dropped, duplicates removed and the
  list sorted, so equal declarations produce equal policies.

Every rejection names the file, the kind and the offending value.

### Unpinned vendor files

[Piece 2b](ASSETS-AND-CDN-DESIGN.md) adds `unpinned`, a list of
`{url, type, reason}` for vendor scripts (`script`) and stylesheets (`style`)
that cannot carry integrity, such as Stripe.js or Google Fonts' CSS. The URL
follows the origin rules above (`https://`, or `http://` on loopback) and its
origin must be declared for its type. The reason must be a non-empty sentence.
Pages load these files before the application without `integrity`, and every
check and build repeats each one as `ELN-UNPINNED`. Pinned CDN modules live in
`elnor.lock.json` instead, which only `npm run lock:project` writes.

### One generator

A new `src/content-security-policy.mjs` exports a pure function that takes the
normalized origins and the options Elnor itself needs (the development reload
channel adds `connect-src 'self'`). It always emits `'self'` for the kinds that
have it today, appends declared origins in a fixed directive order, and keeps
`default-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`
and `frame-ancestors 'none'`. `src/server.mjs`, `src/project-preview.mjs` and
`tests/browser/harness.mjs` use it instead of their own strings.

### Check, build and preview

- The project check reads and validates `elnor.json` and reports it as a
  dependency, so the development server rebuilds when it changes.
- The build manifest becomes `elnor-project-build-v2` and adds
  `contentSecurityPolicy` and `origins`. Old outputs are rejected with a
  message asking for a rebuild.
- The preview takes the policy from the manifest it verified on each
  navigation, so the page and its header always come from the same build.
- The TypeScript profile `elnor-mvp-fixed` does not change: the project file
  carries no compiler options.

### Host pages

A page that Elnor did not generate keeps its own policy. The manifest's
`origins` tells its author what to add. The embedded widget README documents
this until piece 3 provides the stable output.

## Evidence

- Unit tests for the generator, every accepted and rejected form, the location
  rule and the default policy staying unchanged.
- Build and preview tests for manifest v2, rejection of v1, and the header
  matching the manifest.
- A development test that edits `elnor.json` and observes a rebuild.
- A browser-matrix application that loads an image from a declared second
  loopback origin and fails to load one from an undeclared origin.

## Left to the builder

Names of internal functions, the exact message wording, the schema file layout
and how the browser-matrix application serves its second origin.
