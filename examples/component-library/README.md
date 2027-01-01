# Component library example

`elnor-example-kit` is an Elnor component library: a package that ships its
Surface components as source, for Elnor projects to compile with their own
Elnor. [`examples/library-app`](../library-app/README.md) consumes it. See
[component libraries](../../docs/mvp/COMPONENT-LIBRARIES-DESIGN.md) for the
design.

## What makes it a library

`package.json` says three things:

```json
{
  "type": "module",
  "exports": {
    ".": {"elnor": "./src/index.ts"},
    "./forms": {"elnor": "./src/forms/index.ts"}
  },
  "peerDependencies": {"elnor": "^0.0.4"}
}
```

- The `elnor` condition in `exports` marks the package as a library and
  names each entry's TypeScript index. Every subpath an Elnor project imports
  must carry it; a package without it anywhere is an ordinary package, which
  Elnor pre-bundles instead.
- `"type": "module"` makes the `.ts` modules ES modules. A library's modules
  are TypeScript (`.ts` here, or `.mts`) and Surface (`.eln`); a `.js`,
  `.mjs`, `.cts` or declaration file is not a library source.
- The `elnor` peer dependency is the range of Elnor versions the library was
  written for. The consuming project's Elnor checks that its own version is in
  that range, with the `semver` package npm uses, prereleases included (a
  prerelease Elnor is still the Elnor that compiles the library), and reports
  `ELN-LIBRARY-VERSION` when it is not. A test pins this range to the current
  Elnor, so a version bump that forgets the example fails.

`"private": true` only keeps the example from being published by accident; a
real library leaves it out.

## Layout

```text
src/
  index.ts        the package root: Button, everything in forms/, formatCount
  kit.css         Button's styles, imported by the root index
  Button.eln      a button with a typed tone and a pressed event
  format.ts       formatCount, a plain value export
  forms/
    index.ts      the "./forms" subpath: Field
    forms.css     Field's styles, imported by the forms index
    Field.eln     a field whose saved event carries a receipt from nanoid
```

Components are exported by name from the TypeScript indexes, as in an
application's own [index modules](../../docs/mvp/COMPONENT-IMPORTS-DESIGN.md):
`export {default as Button} from "./Button.eln"`, an `export *` of the forms
index, and a value beside them. An `exports` entry that points straight at a
`.eln` file is refused with an error that names this form.

Each entry imports the stylesheets of the components it exports, so an
application gets a component's styles through whichever entry it imports it
from: the root index imports `kit.css`, and the forms index imports
`forms.css`, which the root index also evaluates through its `export *`. An
application that imports only `elnor-example-kit/forms` still gets a styled
Field; had `forms.css` been imported by the root index alone, that Field
would be unstyled. A component re-exported but never rendered contributes
nothing to the build, but an index's own stylesheet imports are evaluated
whenever an application imports from that index.

`nanoid` is the library's one ordinary dependency. It stays a package import:
Elnor pre-bundles it from the library's directory, as for any package, while
the library's own modules and components are compiled as the application's
source. Nothing is served from `node_modules`.

## Test

[`tests/component-library-example.test.mjs`](../../tests/component-library-example.test.mjs)
pins the peer range and builds the app against the library copied and
linked; the [browser test](../../tests/browser/component-library.browser.mjs)
runs the app's flows on both layouts.
