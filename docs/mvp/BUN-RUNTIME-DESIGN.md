# Bun as a runtime for Elnor's CLI

Elnor's CLI (check, build, preview, development) runs on Node.js 24. People who
use Bun expect to run it with Bun too. Saying it works without running it
would be a guess: with Bun 1.1.29 the preview refused every request, because
`req.socket.localPort` was 80. This piece makes Bun a supported runtime with a
pinned minimum version and a verification that runs on every change.

## What was found with Bun 1.4.5

- Check, build, npm package bundling, preview and development work.
- `bun test` runs the `node:test` suite: 1513 of 1521 tests pass.
- The browser matrix served by Bun: 7 of 8 applications pass.
- One failure is Elnor's: diagnostics read `error.line`, which JavaScriptCore
  adds to every `Error`, so a missing file is reported at line 21 instead of 1.
- Five failures come from tests that depend on the runtime they run in:
  undici's `dispatcher` option, three tests that import generated code from a
  `data:` URL, and one that assumes ESM has no `require`.
- Bun 1.4.5 printed anonymous frames for managed actions and their helpers
  when both used anonymous functions under plain object keys. The compiler
  now emits generator methods for managed bodies and computed keys for
  helper functions. Both frames carry their Surface names. For a rejection
  after an await, Bun still prints the driver's declared name (`async run`)
  even though its public `name` is the action name.
- `durable-save` simulates a lost reply with `response.destroy()`, which in Bun
  does not close the browser's connection after the request body was read;
  destroying the socket works in both runtimes.
- Microsoft Defender quarantines an unsigned `bun.exe` that Node starts from a
  temporary directory (`Behavior:Win32/SuspBunActivity.A`), a pattern npm
  worms use. Tests that stand in for Bun never name the file `bun.exe`; the
  pinned binary is not affected.
- With `await using`, Bun 1.4.5 and Node 24.21.0 preserve the same chain when
  two disposers fail after a body error. Both follow the ordering in
  [ECMA-262 DisposeResources](https://tc39.es/ecma262/multipage/abstract-operations.html#sec-disposeresources).
  The latest failure goes in `error` and the prior failure in `suppressed`.
  Bun leaves the wrapper message empty. Node and Elnor's managed actions
  use `An error was suppressed during disposal`. The differential test checks
  both chains, including the original messages and the disposal order.

## Goals

- Bun 1.4.5 is the minimum supported version, declared in `engines` and pinned
  in a separate development package under `scripts/bun`. Node installs work
  on platforms without Bun, and verification uses the exact local version.
- `npm run test:bun` runs the whole unit suite and the browser matrix with that
  Bun, and passes.
- Elnor behaves the same on both runtimes: diagnostics, host checks and
  servers.

## Non-goals

- Bun-specific APIs (`Bun.serve`, `bun:sqlite`) or a Bun build adapter.
- Deno.
- Making `npm test` slower: Node remains the default suite.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| Whole suite and browser matrix with Bun on every change | About ten more minutes; finds divergences like the diagnostic line | Chosen |
| A quick smoke run of the CLI commands and the matrix | About a minute, but the diagnostic line bug came from the suite | Rejected |
| Upgrade the global Bun | Touches the user's system and does not pin the verified version | Rejected |

## Design

- **Diagnostics.** A source read failure uses line 1 unless the error is one of
  Elnor's own (`ELN-` codes), which carry a real line. The same rule applies
  wherever an arbitrary error's `line` is read.
- **Host check.** The preview compares the `Host` header with the port the
  server listens on (`server.address().port`) instead of the socket's local
  port.
- **Portable tests.** Generated code is imported from a temporary file instead
  of a `data:` URL. The bundle test that expects a missing `require` states the
  runtime's behavior: browsers and Node have no `require` in ESM, Bun does.
  The lost-reply fixture destroys the socket.
- **Runtime-specific tests.** The test of undici's `dispatcher` is
  skipped under Bun with its reason in the
  test source (`skipUnderBun`). The runner checks the JUnit skip names and
  total, including the Windows-only case and any environment limitations
  recorded by `skipForEnvironment` during that run. The stack
  trace test checks helper and generator names on both runtimes and allows
  Bun's declared driver name on the asynchronous frame.
- **Running the matrix with Bun.** `scripts/browser-matrix.mjs` already runs
  under Bun; `test:bun` invokes it with the pinned Bun.
- **On every change.** A CI job runs `test:bun` on Linux, Windows and macOS.
  It installs with `npm ci --ignore-scripts` like the other jobs, then
  `npm run setup:bun` installs the separate locked package and runs only
  Bun's install script. `test:bun` refuses a missing or mismatched binary.

## Evidence

- `npm test` and `npm run test:browser` still pass on Node.
- `npm run test:bun`: the unit suite passes with only the listed skips, and all
  browser matrix applications pass when served by Bun.
- A test that a missing source file is reported at line 1 on both runtimes.

## Left to the builder

How `test:bun` composes the two runs, the skip helper's name, and the
temporary file helper for generated modules.
