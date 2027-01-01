# Library app example

An application that consumes the Elnor component library in
[`examples/component-library`](../component-library/README.md), installed
under the package name `elnor-example-kit`. `App.eln` imports from it as from
any package:

```ts
import {Button as PrimaryButton, formatCount} from "elnor-example-kit";
import {Field} from "elnor-example-kit/forms";
```

- The first import takes a component, under an alias, and a plain value from
  the package root in one statement.
- The second takes a component from the `./forms` subpath.

TypeScript decides what each name is, exactly as for an application's own
[index modules](../../docs/mvp/COMPONENT-IMPORTS-DESIGN.md), so props, events
and slots are checked at the tag: `tone` only accepts `"primary"` or
`"quiet"`, and `Field`'s `saved` event carries a typed entry.

Elnor compiles the library's index and components with the application, as
its own source, and pre-bundles only the library's ordinary dependency,
`nanoid`. In what the check and the build report, and in the build's
manifest, the library's files are named by the package:
`elnor-example-kit/src/Button.eln`.

## Installing the library

**Do not run a package manager in this folder** (`npm install`, `pnpm
install`, `yarn`, `bun install`). `package.json` declares the library
through `file:../component-library`, as an application that depends on it
would. But the library's peer dependency on `elnor` sends npm 7 and later,
pnpm and Bun to the public registry for a package named `elnor`, and Elnor is
not published there: the name is not this project's. The install fails if no
package in the range holds it, and installs someone else's package, running
its install scripts, if one does. Link the library by hand instead, the way
a package manager links a `file:` dependency. Run these from the repository
root, after `npm install` there, which installs `nanoid` for the library.

On macOS and Linux:

```sh
mkdir examples/library-app/node_modules
ln -s ../../component-library examples/library-app/node_modules/elnor-example-kit
```

On Windows, in Command Prompt (a junction needs no privilege):

```bat
mkdir examples\library-app\node_modules
mklink /J examples\library-app\node_modules\elnor-example-kit examples\component-library
```

A linked library's files keep their real path, so `nanoid` resolves from the
library's own folder upwards, to the repository's `node_modules`. A copy of
the library in `node_modules`, as from the registry or a tarball, works the
same way, with `nanoid` installed beside it.

To remove the link, delete the link itself, never its contents, which are the
library's own files:

```sh
rm examples/library-app/node_modules/elnor-example-kit
rmdir examples/library-app/node_modules
```

```bat
rmdir examples\library-app\node_modules\elnor-example-kit
rmdir examples\library-app\node_modules
```

## Building and previewing

```sh
npm run check:project -- examples/library-app/App.eln
npm run build:project -- examples/library-app/App.eln --out .elnor/library-app/build
npm run preview:project -- .elnor/library-app/build
```

A library error is reported at the import that reaches it, in the `.eln`
file or module that writes the specifier: `ELN-LIBRARY-VERSION` when this
Elnor is outside the library's peer range, `ELN-LIBRARY-ENTRY` when its
`exports` or index are malformed. An error inside the library's own files is
reported in those files, under the package name. See
[checking a project](../../docs/mvp/PROJECT-CHECK.md#elnor-libraries).

In VS Code, the Elnor extension resolves the library for `.eln` files and,
through its TypeScript server plugin, for the application's TypeScript
modules; see the [editor notes](../../editors/vscode/README.md).

## Test

[`tests/component-library-example.test.mjs`](../../tests/component-library-example.test.mjs)
installs the library into a temporary copy of this app twice, copied and
linked, builds both and checks that they compile the same component modules
under the package's name. The
[browser test](../../tests/browser/component-library.browser.mjs) serves both
builds under the restrictive policy and checks that the components render, a
typed prop and an event round-trip, the subpath component renders, the
library's stylesheets apply, an application that imports only the `forms`
subpath still gets Field's styles, and nothing is served from `node_modules`.
