# npm packages example

`App.eln` imports two real npm packages:

- `nanoid`, an ESM package whose `browser` export condition points at a
  different file than the one Node uses. Elnor resolves types and bundled code
  with the `browser` condition, so the browser file is the one that runs.
- `cookie`, a CommonJS package. `model.ts` imports its named export
  `parseCookie`, which works as it does in Node.

Both are pinned in Elnor's own `devDependencies`, so `npm install` at the
repository root installs them; this example's directory has its own
`package.json`, and packages resolve from the nearest `node_modules` upwards.

## Building and previewing

```sh
npm run check:project -- examples/npm-packages/App.eln
npm run build:project -- examples/npm-packages/App.eln --out .elnor/npm-packages/build
npm run preview:project -- .elnor/npm-packages/build
```

`check:project` also bundles packages, so it reports failures that only
bundling finds, such as a package that imports a Node built-in. The build
writes the bundled packages to `.elnor-packages/` in its generation and lists
them in `manifest.json` with their checksums; nothing is served from
`node_modules`. See [npm packages](../../docs/mvp/NPM-PACKAGES-DESIGN.md).

## Test

The [browser test](../../tests/browser/npm-packages.browser.mjs) checks that
both packages run under the restrictive policy, that package code comes from
the build, and that an action can call the package again.
