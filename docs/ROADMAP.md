# Elnor roadmap

Status on 2027-01-01. **Phases 1 through 3 are closed.** Phase 4 covers
server actions, authentication and authorization.

This page is the single entry point to the plan. The
[goals](../GOALS.md) say why Elnor exists and what it must not trade away, the
[vision](VISION.md) says what makes it different, and the
[capability backlog](mvp/ECOSYSTEM-ROADMAP.md#owner-requested-capability-backlog-dx-throughout)
keeps the detail of each capability. Progress notes from before this map are
in the [phase log](mvp/PHASE-LOG.md).

## Direction

Elnor makes asynchronous work declarative: every operation has an owner, a
policy, a lifecycle and a destination, and the compiler checks the guarantees
that follow from them. Developer experience comes first, then security and
performance, and the correct way to solve a problem wins over a cheaper one.
Rendering performance must stay on par with Svelte and React, but it is not
what Elnor competes on.

Work is chosen by what the applications below need, not by what would make
Elnor look different.

## Rules for using this map

- Every change runs against the application matrix. A regression shows up as
  the application that broke.
- A capability arrives with the application that needs it, or makes an
  existing one simpler. A capability that no application needs waits.
- A change of direction gets an entry in the [direction log](#direction-log)
  before the work starts: what changes, why, what is set aside, and which
  applications show the reason.
- Every capability passes the [DX budget](#dx-budget) before it is promoted.
- Close a phase when the promised features are in place, its applications
  and regression tests pass, and there are no known correctness or security
  defects in scope. Check performance against the relevant baseline and
  resolve significant regressions before closing. Track further optimizations
  separately. Keep one phase active at a time.

## Application matrix

Each kind of application Elnor must support has one application in
`examples/`, or names the capability that blocks it. "Gate" is how the
application is checked today. The browser matrix (`npm run test:browser`)
runs in CI on Linux, Windows and macOS; its flows are in `tests/browser/`.

| Application | Example | Gate today | Blocked by |
| --- | --- | --- | --- |
| Client-rendered single-page app | `task-desk`, `components`, `authoring`, `component-imports` | Node tests with a fake DOM; browser matrix | Nothing |
| Single-page app with a local host that owns the database | `persistent-task-desk` | Node tests; browser matrix | Nothing (loopback fixture without real accounts) |
| App whose writes survive a reload | `durable-save` | Node tests; browser matrix | Nothing (Experimental) |
| Component mounted in a page that is not Elnor's | `embedded-widget` | Browser matrix | Nothing |
| App that uses npm packages, web fonts and icon libraries | `npm-packages`, `assets`, `declared-origins`, `vite-host` | Node tests; browser matrix compares CLI and Vite output | Nothing for the example |
| Component library consumed by another project | `component-library`, consumed by `library-app` | Node tests; browser matrix, with the library copied and linked | Nothing |
| Elnor components added to an existing Vite project | [`vite-host`](../examples/vite-host/README.md) | Node tests; browser matrix in development and preview | Experimental, one Surface entry per application |
| Single-page app with routes | `task-desk`, `page-navigation` | Browser matrix, including draft protection and late loads | Passed, experimental |
| Multi-page app | `page-navigation` | Browser matrix with native document navigation | Passed, experimental |
| App whose BFF owns the database, through server actions | none | none | Server actions (phase 4) |
| App whose BFF sits in front of another API | none | none | Server actions (phase 4) |
| App with sign-in, sessions and data per user | none | none | Server actions and authentication (phase 4) |
| App with roles and permissions, where each user sees and does only what their role allows | none | none | Authorization (phase 4) |
| App shared by several organizations, each seeing only its own data | none | none | Authorization (phase 4) |
| App where users upload files and download them later | none | none | Server actions (phase 4) |
| App that exposes HTTP endpoints or receives webhooks from other services | none | none | Server actions (phase 4) |
| App that receives server updates in real time, over WebSocket or server-sent events | none | none | Real-time channels (phase 5) |
| Server-rendered app with hydration | none | none | Server rendering (phase 6) |
| Static site rendered at build time | none | none | Server rendering and routing (phase 6) |
| Content site edited from a CMS, whose pages are regenerated when the content changes | none | none | Server rendering and regeneration (phase 6) |
| App composed of server components and client components | none | none | Server components (phase 7) |
| App that runs background and scheduled work, such as sending email or retrying a failed delivery | none | none | Background work (phase 8) |
| App translated into several languages | none | none | Internationalization (phase 9) |
| App that works offline and can be installed | none | none | Offline and installation (phase 10) |
| App that sends push notifications | none | none | Offline and installation (phase 10) |

## Phases

The order was agreed on 2026-11-25 and extended the same day with
authentication and real-time channels. On 2026-12-20 it was extended with
authorization and phases 8 to 10. Each phase unlocks the next rows of the
matrix. Each phase ends when its applications pass their
gate.

1. **Regression matrix.** Move the browser runs of the existing applications
   into the repository as repeatable headless runs with the restrictive CSP,
   add the component mounted in a foreign page, and run them in CI. Done
   when one command runs every application's browser flows and a deliberate
   regression in one application fails only that application.
2. **Packages and assets** (CAP-10). Bare npm imports, a Vite adapter, and
   CSS, fonts and icons from packages or CDNs. External origins are declared
   per kind in the project and produce the CSP of the preview, the build and
   the server. Imported CDN modules require integrity. The explicit
   [unpinned exception](mvp/ASSETS-AND-CDN-DESIGN.md) for classic scripts
   requires a reason and a declared origin. Done when an application
   with an npm package, a web font and an icon library builds through Vite and
   through Elnor's CLI, another project consumes a packaged component
   library, and an existing Vite project renders Elnor components.
3. **Routing and pages**, with the shared state that pages need (CAP-02). Each
   route loads its code and data when it is visited, sets its own title and
   meta tags, moves focus to the new page and announces it, and has defined
   not-found and error pages. Done when the routed single-page app and the
   multi-page app pass.
4. **Server actions, authentication and authorization** (CAP-08), with
   updating the data after a mutation (CAP-03) and the account lifecycle
   (CAP-02). Sign-in supports the project's own accounts and external
   identity providers through OpenID Connect. Roles and permissions are
   declared in the project, checked on the server for every action and every
   record it touches, and reflected in the interface; an organization's data
   is isolated from every other organization. The same phase brings file
   uploads with declared limits, HTTP endpoints and webhooks verified by their
   signature, environment variables and secrets that never reach the browser,
   and deployment to a Node server. Done when both BFF applications, the
   signed-in app, the app with roles, the app shared by organizations, the
   upload app and the endpoint app pass: a typed mutation reaches an
   authorized handler, malformed and unauthorized calls fail safely, a user
   without a permission cannot run an action even by calling it directly, no
   record of another organization is ever returned, a lost reply has a defined
   outcome, and after signing out the next user sees none of the previous
   user's data. Durable intents become one option of a server action, not its
   center.
5. **Real-time channels.** A component declares what it subscribes to, and
   Elnor owns the connection: it reconnects, resumes without losing or
   repeating messages, closes the channel when the component goes away, and
   checks the session of every subscription. The origin is declared in the
   project like any other. Done when the real-time app passes, including a
   server restart and a subscription refused for another user.
6. **Server rendering** (CAP-05), with the metadata search engines and link
   previews read, a sitemap, responsive images, and pages regenerated when
   their content changes. Done when the server-rendered app hydrates without a
   second render, the static site is generated at build time, and the content
   site updates a changed page without rebuilding the others.
7. **Server components** (CAP-07). Done when the composed application passes
   and the client output contains no server-only code.
8. **Background work.** Work that no request or component owns: queued jobs
   with retries, scheduled jobs and sending email, each with an owner, a
   policy and a lifecycle like any other operation. Done when the background
   app sends an email after a sign-up, retries a failed delivery without
   sending it twice, and runs a scheduled job after a server restart.
9. **Internationalization.** Translated messages with plurals, dates and
   numbers in the user's locale, routes per locale and right-to-left layouts.
   Done when the translated app switches language without a reload and the
   checker reports a message missing in one language.
10. **Offline and installation.** A service worker generated from the build,
    reads that work without a network, writes queued while offline and sent
    once when the network returns, installation, and push notifications. Done
    when the offline app works without a network, sends each queued write
    exactly once, and the push app receives a notification while closed.

### Phase 2 application review

Phase 2 closed on 2026-12-31. All 14 applications passed all 70 browser
flows with Node and Edge on Windows. The Vite adapter remains experimental.
The TypeScript plugin still adds time to the first editor request. Further
startup optimization is tracked separately from package and asset support.

On 2026-12-26, the 13 applications then in the matrix passed all 66 browser
flows in Edge on Windows with both Node and Bun. Run `npm run test:browser` and follow the
[Bun verification steps](mvp/VERIFICATION.md#bun) to repeat the checks.

| Question | Evidence | Scope |
| --- | --- | --- |
| Does the same application build with the CLI and Vite? | [Field guide](../tests/browser/vite-host.browser.mjs) compares each CLI file hash with its Vite output and loads Inter and Lucide. | The comparison covers Elnor output. Vite owns the host page. |
| Can another project consume a component library? | [Library consumer](../tests/browser/component-library.browser.mjs) checks copied and linked packages, subpaths, props, events and styles. | The consumer compiles the library source. |
| Can an existing Vite page use Surface? | [Vite host](../examples/vite-host/README.md) passes a prop and receives an event in development and preview. A broken edit leaves the last working component usable. | One entry. Successful edits reload the page and reset local state. |

### Routing and pages

Phase 3 closed on 2027-01-01. In the [acceptance run](https://github.com/JAAvila-Of/elnor/actions/runs/53175875664),
all 15 applications passed all 84 browser flows with both Node and Bun
on Windows, Ubuntu and macOS. The browser was Edge on Windows and Chrome
on Ubuntu and macOS. The page APIs remain experimental.

The [experimental page destinations](mvp/PAGE-ROUTES.md) support typed
links and matching from the same page declarations. The build and language
service generate the modules in memory when given a pages directory.
The [library browser test](../tests/browser/page-navigation.browser.mjs)
serves the same two pages in SPA and MPA modes from a single build.
The compiler discovers all entries with `pages.buildAll`. The two
server loaders use typed parameters and project their results to the
component props. The Surface language service checks unsaved loader
edits and completes parameters, query fields and view props. The host
supplies authorization and prepares the view for the shared navigation module.

The [Task desk example](../examples/task-desk/README.md#try-direct-links-and-history)
now serves `/tasks/TASK-1` through a dedicated host. The standard preview
keeps its single entry at `/`. The [browser flows](../tests/browser/task-desk.browser.mjs)
cover direct visits, reloads, draft protection on links and history traversal,
late activity responses, retries and missing tasks and modules.
Both applications use the [shared navigation controller](mvp/PAGE-ROUTES.md#share-browser-navigation)
for same-document history and cancellation. The desk supplies the draft
decision and loading UI. The library also runs with native document navigation.

### Phase order

The order of phases 8 to 10 is provisional. An application in the matrix that
needs one of them sooner moves it forward, with an entry in the direction log.

Throughout every phase:

- Surface authoring and the editor: formatting, diagnostics, completion.
- The development loop and stateful hot updates (CAP-06).
- Composition and effects (CAP-01), persistence (CAP-04) and schemas (CAP-09)
  advance when an application in the matrix needs them.
- The performance matrix stays the regression baseline for rendering.
- Security boundaries are shown before a capability is accepted.

Durable intents stay Experimental. They receive fixes, and new work only when
an application in the matrix needs it.

## Production readiness

An application that passes its gate is not yet ready for production. Elnor
reaches 1.0 when every application in the matrix passes its gate and each item
below has its own check:

- **Deployment.** Adapters for a Node server, static hosting, and serverless
  and edge platforms, with environment variables and secrets per environment.
- **Testing.** Utilities to render a component, interact with it and assert
  on the result; Vitest through the Vite adapter; control of time and
  responses in asynchronous operations.
- **Accessibility.** The checker reports missing labels and alternative text,
  and the browser matrix runs an accessibility audit on every application.
- **Errors.** Components that contain a failure in their subtree, error
  pages, and a hook that reports errors to a service.
- **Observability.** Logs and traces of every operation with its owner and
  policy, and developer tools that show state and operations in the browser.
- **Security.** Origin checks and CSRF protection, rate limits on actions and
  sign-in, security headers, and a dependency audit in CI.
- **Performance.** Code split by route, components loaded when needed,
  prefetching, long lists rendered in parts, and size budgets per build.
- **Interface.** Enter and leave transitions, view transitions, and content
  rendered outside its parent, such as dialogs.
- **Editors.** The language service available to other editors through the
  Language Server Protocol, not only to VS Code.
- **Getting started.** A command that creates a project from a template, a
  documentation site with a tutorial and a reference, and guides for moving
  from React and Svelte.
- **Releases.** Elnor published on npm with semantic versioning, a stability
  policy, and upgrade notes for every breaking change.

Native mobile apps and desktop apps beyond wrapping the web build are out of
scope unless the owner decides otherwise.

## DX budget

Each capability is measured on the application that needs it, against the same
application written by hand without the capability:

- the code the developer writes, in nonblank lines, including host wiring;
- the concepts the developer must learn, named one by one;
- the configuration needed for the common path, which should be none;
- whether mistakes are reported on the original source, with a fix to apply;
- whether the developer can say where each piece of code runs and who owns
  each piece of data.

A capability that needs more code or more concepts than the handwritten
version is simplified or rejected. The durable save example is the reference:
67 lines against 196 written by hand.

## Decided conventions

- Components live in `.eln` files and their logic is TypeScript.
- Server actions will live in `*.server.ts` modules; `*.server.eln` is
  reserved for server components. The browser receives only generated clients.
- Boundaries are validated with Standard Schema, as forms already are.
- External origins are declared per CSP directive in the project and are never
  widened automatically; Elnor suggests the missing line.
- The general renderer is the default; the region backend is an experiment.
- Public content is in English and commits follow Conventional Commits.

Requirements already decided for server actions (phase 4):

- Both a BFF that owns the database and a BFF in front of another API are
  supported. With its own database, the intent receipt is written in the
  handler's transaction. In front of another API, the intent key is forwarded
  as `Idempotency-Key`. An API without idempotency supports durable intents
  only as a declared at-most-once mode, where a lost reply is reported as
  unavailable and never sent again.
- A single-page app without a BFF uses the same declarations against an API
  that speaks the intent protocol.
- The editor reports writes over HTTP that do not go through a declared
  action, and a BFF serves the application with a restricted `connect-src`.
- Requests to the API behind the BFF use server credentials; the session is
  an `HttpOnly` cookie that never reaches application code.

## Direction log

| Date | From | To | Why |
| --- | --- | --- | --- |
| 2026-11-10 | Open technical spikes | A small MVP on the existing JS/TS implementation | The viability closure found no structural blocker and no measured need for Rust ([closure](spikes/004/VIABILITY-CLOSURE.md)) |
| 2026-11-11 | DX first, performance later | Performance on par with Svelte and React as a required target, DX still first | The owner made performance a pillar ([target](mvp/PERFORMANCE-TARGET.md)) |
| 2026-11-14 | Small runtime optimizations | An own compiler-to-runtime design, the region backend | No small change produced a consistent gain ([design](mvp/REGION-BACKEND-DESIGN.md)) |
| 2026-11-16 | Open-ended performance work | Bounded parity, 10% CPU over Svelte on a fixed matrix, then a DX phase | Majority parity was reached in two cohorts ([acceptance](mvp/BROAD-PARITY-ACCEPTANCE.md)) |
| 2026-11-18 | A local application pilot | A mapped backlog of state, data, server and tooling capabilities | The owner asked for every area to be mapped with DX throughout ([backlog](mvp/ECOSYSTEM-ROADMAP.md#owner-requested-capability-backlog-dx-throughout)) |
| 2026-11-22 | Asynchronous work as application patterns | Action groups in the language | Stale responses, double submits and work that outlives a component kept needing hand-written code ([policy](mvp/ASYNC-POLICY.md)) |
| 2026-11-23 | Region backend toward the default | General renderer as the default | Regions showed no CPU advantage and a runtime two to three times larger ([default](mvp/GENERAL-RENDERER-DEFAULT.md)) |
| 2026-11-23 | Rendering speed as the differentiator | Declarative asynchronous work as the differentiator | Speed alone would make Elnor one more framework ([vision](VISION.md)) |
| 2026-11-25 | Capabilities chosen by the vision | Capabilities chosen by the application matrix | Durable intents took a large share of the work without an application that needed them; this map |
| 2026-11-25 | Six phases without sign-in or real-time updates | Authentication joins server actions, real-time channels become phase 5, offline and translation get rows | The matrix lacked kinds of application that most projects need; asynchronous updates from the server fit the vision directly |
| 2026-12-20 | A map that ended at server components, with authorization only per operation and offline and translation unscheduled | Roles, permissions, organizations, uploads, endpoints and deployment join phase 4; regenerated content sites join phase 6; background work, translation and offline become phases 8 to 10; a Vite project that adopts Elnor gets a row; a production readiness list defines 1.0 | The owner asked for the map to cover everything a complete framework needs; business apps and software sold as a service need roles and permissions |
| 2026-12-31 | Phase 2 review remained open for editor startup work | Close packages and assets and focus on routing and pages | The CLI, Vite host and library consumer passed their flows. Further editor tuning can be measured separately. |

Two patterns stand out. Plans lagged behind the turns, so the map was out of
date each time. Several turns came after a large investment that measurements
did not support, the region backend most clearly. Writing the entry before
starting is meant to show a new turn against the earlier ones while it is
still cheap.
