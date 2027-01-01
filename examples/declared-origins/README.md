# Declared origins example

`Gallery.eln` shows two boxes whose backgrounds come from two image hosts. The
project's `elnor.json` declares only the first host, so the page loads that
image and the browser blocks the other one.

```json
{
  "$schema": "../../schema/elnor.schema.json",
  "version": 1,
  "origins": {
    "image": ["http://127.0.0.1:4391"]
  }
}
```

`elnor.json` sits next to the project's `package.json`. Elnor reads it only
from there, the nearest directory above the entry that has a `package.json`.
Each kind (`script`, `style`, `font`, `image`, `media`, `connect`) lists the
external origins the project trusts. The project's own origin stays allowed as
before, and a kind that lists nothing adds nothing.

Accepted origins:

- `https://host` or `https://host:port`, optionally `https://*.example.com`
  with at least two labels after `*.`.
- `wss://host` in `connect`.
- `http://` and `ws://` only for `localhost`, `127.0.0.1` and `[::1]`.
- `data:` in `image` and `font`.

Anything broader, such as `*`, `https:`, `'unsafe-inline'` or an origin with a
path, fails the check with `ELN-PROJECT-CONFIG`. The schema gives editors
completion and validation.

## Building and previewing

```sh
npm run build:project -- examples/declared-origins/Gallery.eln --out .elnor/declared-origins/build
npm run preview:project -- .elnor/declared-origins/build --css examples/declared-origins/style.css
```

The build's `manifest.json` records `origins` and the `contentSecurityPolicy`
generated from them, and the preview sends that policy. Nothing listens on
ports 4391 and 4392 here, so both boxes stay blank; the
[browser test](../../tests/browser/declared-origins.browser.mjs) starts two
image hosts on free ports and declares the first one.

## Test

The browser matrix checks that the page carries the policy recorded by the
build, that the declared host is reached, and that the undeclared host is
never reached and is reported as an `img-src` violation.
