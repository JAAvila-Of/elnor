# Embedded widget example

`FeedbackWidget.eln` asks one question and reports the answer. `page.html` is
a page that Elnor did not generate: it has its own markup, styles and script,
and it mounts the widget into two placeholders with different questions.

```js
import {mount} from '/widget/entry.mjs';

const dispose = mount(element, {question: element.dataset.question}, {
  answered(helpful) { /* the page decides what to do */ },
});
```

`mount(target, props, events)` renders into `target` only and returns a
function that removes what it rendered. The page keeps its placeholders, and
each widget keeps its own state.

## Building it

The page serves the build under `/widget/`, so the build is told so:

```sh
npm run build:project -- examples/embedded-widget/FeedbackWidget.eln --out site/widget --base /widget/
```

Besides the build, the output holds three files for the page:

- `host.html`: paste it inside `<head>`, before `<script type="module"
  src="/page.mjs">`. It declares the import map with the integrity of every
  module, and links the widget's stylesheet with its integrity.
- `host.json`: the same content as data, and `policy`, what the page's
  Content Security Policy must add per directive: `'self'` for the build's
  files, the import map's hash in `script-src`, and any origins the widget's
  project declares in `elnor.json`.
- `entry.mjs`: the stable URL the page imports. The import map sends it to
  the current build, so the page's code never changes between builds. If the
  browser loads it directly, the import map was not applied, and it throws
  `ELN-HOST-ENTRY` instead of running anything unverified.

Copy `host.html` into the page again after each build: its import map names
the new build's files, so its hash in `script-src` changes too. A page whose
server already sets a CSP nonce can avoid editing its policy on every build:
put the nonce on the import map (`<script type="importmap" nonce="...">`) and
leave the hash out; `'self'` and the declared origins are still needed. Files written by this version of Elnor name no path from
the machine that built them, so a new output directory can be served whole.
An output first built by an older version keeps its old generations under
`builds/`, which do name local paths: start from an empty directory, or serve
only the files the current manifest lists and the host files.

`widget.css` styles the widget. A build's stylesheet applies to the whole
page, so every selector stays under `.widget`, the placeholder class the page
gives each widget.

## Limits

- The build is served from the page's own origin.
- Browsers verify the import map's `integrity` from Chrome and Edge 127,
  Firefox 138 and Safari 18. Earlier browsers load the modules without
  checking them, and nothing on the page tells them apart.
- A page that already has an import map must merge `host.json`'s into it;
  browsers that do not merge import maps ignore a second one.
- Development with hot reload stays in Elnor's own preview.

## Test

The [browser matrix](../../tests/browser/embedded-widget.browser.mjs) serves
the page with its own CSP plus `host.json`'s additions and checks that:

- Mounting leaves the markup around the placeholders and the page's heading
  style unchanged, and the page never fetches `entry.mjs` itself.
- The widget's stylesheet applies to each widget.
- Each widget answers on its own, and its event reaches the page.
- Disposing removes the widgets and leaves the placeholders empty.
- A build module whose bytes changed is refused by the browser.
- The same page with a nonce on the import map, and no hash in its policy,
  mounts the widgets.
- The same page without `host.html` fails with `ELN-HOST-ENTRY` and mounts
  nothing.
