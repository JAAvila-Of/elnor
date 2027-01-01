# Assets

An application that uses stylesheets, a web font, an icon library and a
pinned CDN module:

- `modern-normalize`, whose package entry is a stylesheet, imported for its
  effect.
- The Inter font from `@fontsource/inter`, whose files reach the build
  through the stylesheet's `url()`.
- The `lucide-static` icon font, used through its CSS classes.
- `logo.svg`, imported as a URL.
- A module from a CDN, pinned in `elnor.lock.json` and verified by the
  browser through the page's import map, and a stylesheet from the same CDN,
  linked with `integrity`.

The browser matrix serves the CDN from a second local origin, writes
`elnor.json` and runs `lock:project` before it builds, so the port in
`App.eln` and `cdn.d.ts` is replaced at run time.
