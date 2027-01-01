# Named component imports

Phase 2 of the [roadmap](../ROADMAP.md) ends when another project consumes a
packaged component library. Libraries are published as Surface sources and
consumed only by Elnor projects, so the consumer compiles them with its own
runtime (decision recorded with piece 3). This document is 3b-1: how a
component is imported by name through an index module, inside one project.
[Component libraries](COMPONENT-LIBRARIES-DESIGN.md) (3b-2) apply the same
mechanism to packages in `node_modules`.

## Why

A library's users expect to write what React and Svelte users write:

```ts
import {Button, Dialog, formatDate} from "my-kit";
```

Today a component can only be imported one way: a single default import of
its `.eln` file, by a relative path (`import Panel from "./Panel.eln"`).
Elnor recognizes components by that `.eln` suffix everywhere: graph
discovery, the checker, the compiler, the region backend, hot replacement,
development watching and the language service. A TypeScript module cannot
import or re-export a `.eln` file at all. A library would force every user to
know the path of every component, and an application cannot group its own
components behind an index either.

## Goals

- An index module written in TypeScript or JavaScript re-exports components:
  `export {default as Button} from "./Button.eln";`.
- A `.eln` file imports components by name from such a module, together with
  ordinary values and types: `import {Button, type ButtonTone, formatDate}
  from "./ui/index.ts";`. Aliases work: `import {Button as PrimaryButton}
  from "./ui/index.ts";`. Specifiers follow the local-module rules: a
  directory is not looked up for an index, as in TypeScript's ESM
  resolution (design call).
- Which component a name refers to is decided by TypeScript's own module and
  symbol resolution, so Elnor, the type checker and the editor always agree:
  aliases, `export *` chains, re-exports of imported bindings, a local
  export shadowing a star export, and ambiguous star exports behave exactly
  as TypeScript defines them.
- Props, events and slots of a component imported by name are checked as for
  a default import, and the editor's hover, completion and go-to-definition
  reach the `.eln` file.
- The index module itself is understood by the editor: VS Code's TypeScript
  resolves `./Button.eln` from a `.ts` file to the component's contract
  through a TypeScript server plugin that the Elnor extension ships, so an
  index shows no false "Cannot find module" and the editor reports what
  `check:project` reports (owner's decision).
- The emitted application is the same as with default imports: a component
  imported by name compiles to a direct import of its component module. Index
  modules never carry a component's code at runtime, so only the components an
  application renders reach its build, and the region backend and hot
  replacement see child components exactly as before.
- Side effects follow ES semantics, with one defined rule for components
  (owner's decision): a component module has no side effects of its own as
  a re-export target, so a component re-exported by an index but never
  rendered contributes nothing, its stylesheets included. Everything else an
  index evaluates (its own stylesheet imports, top-level code, the modules it
  re-exports with `export *` or `export {…} from` that are not components)
  is evaluated in ES order whenever a `.eln` file imports from the index.
- The syntax of Surface does not change. What changes is what a tag may name:
  any import binding that resolves to a component, not only a default import
  of a `.eln` file.

## Non-goals

- Packages in `node_modules`: resolving `my-kit`, its `exports`, the Elnor
  version it supports and a library example consumed by another app. They
  are [component libraries](COMPONENT-LIBRARIES-DESIGN.md) (3b-2).
- Namespace imports used as tags (`import * as ui from "./ui/index.ts"` with
  `ui.Button`): a dotted tag is new syntax. A namespace import of an index is
  allowed for its values; rendering one of its components fails with a clear
  error that names the named-import form.
- Exporting types from a `.eln` file (for example a component's props type),
  and any supported way to name a component's props type. Until then a
  component may not appear in a TypeScript module even in a type position
  (`typeof Button`): its checking contract is internal and must stay free to
  change (design call).
- `tsc` run by the user outside the editor. Like `svelte-check` for Svelte,
  `check:project` is the command-line checker; the plugin serves the editor.
- Components as values: passing a component as a prop, storing it, choosing
  one at runtime. A component is still only usable as a tag.
- Index modules with logic that decides what to export (conditional
  re-exports, `export default someComponentPickedAtRuntime`). Exports must be
  static for TypeScript to resolve them, which ES modules already require.

## Anti-goals

- A second resolver that can disagree with TypeScript. If Elnor and the
  editor could map `Button` to different files, the error a developer sees
  and the code that runs would diverge.
- Silent fallbacks: a tag whose name does not resolve to a component, a
  component used as a value in a TypeScript module, or a component reached
  only through a namespace import never compiles to something that fails
  silently at runtime. Each is a diagnostic at the import or the use; a use
  in a TypeScript module that the static check cannot see fails loudly at
  runtime with the same code, never as an `undefined` value (owner's
  decision).
- A runtime cost for indexes beyond what ES semantics requires: no
  component's code travels through an index module; an emitted index exports
  a marker in its place that fails loudly when used. An index without side
  effects is never requested, and the generated component code does not
  change.
- A wildcard `declare module "*.eln"` in place of real resolution: it would
  hide misspelled or missing `.eln` paths.

## Constraints

- Surface grammar changes require documented alternatives, DX cost and
  justification (AGENTS.md); this design changes no grammar and says so.
- TypeScript's compiler API is the only resolver of names to components.
- Every entry point that compiles Surface uses the same resolution: project
  check, build, preview, development server, Studio's authoring session and
  the language service.
- Builds stay offline; Node 24 and Bun 1.4.5 both run every command.
- The TypeScript server plugin runs inside VS Code's TypeScript server, a
  CommonJS host on VS Code's own Node version. It must load there (bundled or
  through `require` of ES modules, whichever that runtime supports) and use
  the same projection code as Elnor's checker, not a copy that can drift.
- The language service's rule that it executes no TypeScript plugins is about
  plugins from the user's project; the plugin Elnor ships is part of Elnor and
  runs only in VS Code's TypeScript server, in trusted workspaces, like the
  extension itself.
- Correctness over cost, a principle of this project: an unresolved case
  is an error, never a guess.

## Approaches

| Approach | Trade-off | Outcome |
|---|---|---|
| Index modules in TypeScript that re-export `.eln` files | One rule for application folders and packages; TypeScript and the editor already understand re-exports; authors write ordinary TypeScript, as Svelte library authors write `index.js` | Chosen by the owner |
| A component map in the library's `package.json` | No index to analyze, but only for packages, duplicated by hand next to the code, invisible to TypeScript | Rejected |
| A Surface index file (`index.eln`) | Another file kind to learn, which the editor would not understand | Rejected |

How Elnor learns which component a name refers to (design calls):

| Approach | Trade-off | Outcome |
|---|---|---|
| TypeScript's checker resolves each import binding to the virtual module of a `.eln` file | Identical semantics to the editor and the type checker; needs every reachable `.eln` file in the program before resolving | Chosen |
| Elnor follows `export … from` statements itself | Fewer moving parts, but `export *` conflicts, shadowing and re-exported imports would be reimplemented and could diverge from TypeScript | Rejected |
| Index modules export components at runtime and tags call whatever they receive | No static resolution, but the region backend, hot replacement and tree shaking lose the static child graph, and every index becomes a runtime module | Rejected |

## Design

### What an application writes

```ts
// ui/index.ts
export {default as Button} from "./Button.eln";
export {default as Dialog} from "./Dialog.eln";
export * from "./forms/index.ts";
export {formatDate} from "./format.ts";
export type {Tone} from "./tone.ts";
```

```ts
import {Button, Dialog as Modal, formatDate, type Tone} from "./ui/index.ts";

component Page(tone: Tone) {
  ui {
    Button label=("Save") => save()
    Modal title=(formatDate(today))
  }
}
```

Index modules are local modules: the extensions and the ESM-only rule of
local modules apply (`.ts`, `.mts`, `.js`, `.mjs`). A `.eln` specifier is
allowed in a local module only in a re-export (`export {default as X} from
"./X.eln"`, `export {default} from "./X.eln"`) or in an import whose binding
is re-exported and otherwise unused. Any other reference to a component in a
TypeScript or JavaScript module, in a value or a type position, is
`ELN-COMPONENT-USE` at the reference; an `import()` call or an import type
that names a `.eln` file is one, at its specifier. The static check covers
direct references, member reads (by name or literal key) and destructuring
declarations and assignments; a use it cannot see, such as a destructuring
that TypeScript types through a wide union, fails at runtime with the same
code (see Compilation). A dynamic `import()` in a local module is still
refused at build (`ELN-MODULE-DYNAMIC`).

### Discovery and resolution

1. **Discovery** collects every Surface file the program may need. From each
   `.eln` file it follows `.eln` imports as today, and it also parses (without
   type information) every local module a `.eln` file imports, and the
   modules those re-export or import (with a declaration, an `import()` call
   or an import type, as TypeScript loads them), collecting every `.eln`
   specifier they name. It follows every module kind TypeScript loads, by
   the extension as TypeScript spells it (`./x.TS` names none): a `.cts`,
   `.cjs`, `.tsx` or `.jsx` module that packaging refuses where it is named
   (`ELN-MODULE-PATH`) is still read, so the Surface files it names are the
   program's and nothing in it follows from the refusal. Discovery
   over-approximates: a component re-exported by an index but never rendered
   is parsed and type-checked, which is what a developer expects of a file in
   the project. Reading the graph is one function (`src/surface-graph.mjs`)
   that `check:project` and the Surface language service share; what it
   finds (a Surface file that is missing, cannot be read or does not parse, a
   local module that cannot be read) stops the check, in both, before
   anything is type checked.
2. **Resolution** runs on the TypeScript program that already type-checks the
   graph. The host resolves a `.eln` specifier from any file, real or virtual,
   to that file's virtual module. For each import binding of each `.eln`
   file that a tag uses, Elnor asks the checker for the aliased symbol; the
   binding names a component when that symbol is the default export of a
   Surface virtual module. The result is recorded on the Surface record as a
   map from local name to the absolute path of the component's `.eln` file.
3. **Every later stage reads that map** instead of testing `imp.path` for a
   `.eln` suffix: semantic validation of tags, import validation, the
   compiler's component imports, the region backend's child lookup, the hot
   contract and proofs, development watching and the language service.

A tag whose name is imported but does not resolve to a component is
`ELN-COMPONENT-IMPORT`, naming what the binding resolved to (a value, a
type, a namespace) or, when it resolves to nothing, pointing at the error
where the import or a re-export breaks; a Surface file that does not parse
reports its own error instead. One case has no error at the tag: an import
that itself resolves to no module (a module that is missing, a package that
is not installed, an import Elnor refuses) is told where it is written, and
nothing follows from it, at the tag or in the tag's event handlers, whose
parameters the component would have typed. An ambiguous star export is what TypeScript
makes it: `TS2308` in the index, and the name resolves to the first star
export, so the check fails at the index and the tag names that component
(project ruling during implementation). A tag named after a namespace
member is not syntax and stays a parse error; a namespace binding used where
a component is expected reports `ELN-COMPONENT-IMPORT` with the named-import
form to use.

### Compilation

A component imported by name compiles exactly like a default import of the
same file: the generated module imports the component's own output module.
The binding's local name in the `.eln` file only names the tag.

Indexes are planned as local modules, as today. Their `.eln` re-exports are
removed from the emitted JavaScript, because nothing at runtime may read
them (the use rule above). In their place, every local module the build
emits exports a marker under each name that TypeScript's checker resolves to
a component, as ES links the module's exports: directly (`export {default as
X} from "./X.eln"`), through an imported binding (`import B from "./B.eln";
export {B}` or `export default B`), or through `export *` of a sub-index,
including one dropped as side-effect free. A local export shadows a star
export and `export *` carries no default, as ES requires; a name exported
only as a type has no marker, as it has no runtime binding. That holds at
every step of a chain: a step that is type-only (`export type {X}`, `import
type X`, `export type * from`) ends it, and an import or re-export from a
module reaches a name only if that module exports it at runtime, so `import
{X} from "./forms.ts"; export {X}` has no marker when `forms.ts` reaches `X`
only through `export type *`. Star exports and imports that form a cycle
are resolved as ES resolves them (the least fixed point over the modules
reached), so every module of the cycle carries the marker of a component it
reaches. The marker is defined inline in the module: a
function behind a `Proxy` whose every trap (call, construct, property get,
set, `in`, keys, descriptors, prototype) throws `Error("ELN-COMPONENT-USE: X
is the Surface component ui/X.eln; it can only be rendered as a tag in a
.eln file")`. The path is relative to the project root when the build has
one (every project build); otherwise (Studio's internal preview, `emitGraph`
without a root) it is relative to the index, as `./X.eln`. Reading the
binding cannot throw, as ES requires; any use of the value does. Its
creation is marked `/* @__PURE__ */`, it imports nothing, and it never names
the component's module, so a marker loads no component code and no
stylesheet. The markers come first in the module, before its own code, so
top-level code that reaches one through an import cycle while the module
evaluates finds it initialized rather than in its temporal dead zone; a
module evaluated before the index in a cycle still meets the uninitialized
binding, as ES defines. A module's markers hold no state, so the read-only
render proof of hot replacement reads the module without them. A `.eln`
file's import from an index then becomes, in the generated module, a direct
import of each rendered component's module and, unless the index is
side-effect free, an import of the index itself (for its values, or bare for
its side effects), in the position the source import has. Only the values
that the generated code reads count: a default, named or namespace binding
it never reads, or reads only in types, is elided as TypeScript elides it,
so it imports no side-effect-free index.

An index is side-effect free when, after its `.eln` re-exports are removed,
it contains only `export … from` statements and type-only statements, and
every module it re-exports from is side-effect free in turn. Anything else
(a stylesheet import, a top-level statement, a re-export from a module with
its own statements) makes it effectful, and it is evaluated. Stylesheet
order follows the same ES evaluation: an index's stylesheets come where the
index is evaluated, and a rendered component's stylesheets come where the
component's module is evaluated, which is at the `.eln` file's import, as
for a default import. The depth-first walk that orders stylesheets today
follows these edges.

Entry points that emit without the project check (Studio's authoring
session, `emitGraph` called directly) run the same discovery and resolution
before emitting; a graph with named component imports and no resolution
fails with a clear error instead of compiling.

### The TypeScript server plugin

The Elnor VS Code extension contributes a TypeScript server plugin
(`typescriptServerPlugins`). In a trusted workspace it decorates the
language service host of VS Code's TypeScript server:

- A `.eln` specifier imported or re-exported by a `.ts`/`.js` module resolves
  to a virtual script whose text is the component's contract module, produced
  by the same function Elnor's checker uses.
- Go-to-definition on a re-exported or imported component in a `.ts` file
  reaches the `.eln` file.
- `ELN-COMPONENT-USE` is reported in the `.ts` file, as `check:project` reports
  it.
- Every other TypeScript behavior is unchanged; the plugin adds resolution,
  it does not replace the server.

The plugin's virtual scripts follow edits to `.eln` files on disk and in
open editors, so a component's props change in its index's importers
without a restart.

### Development and the editor

- A change to an index module changes which file a name refers to: the
  development server rebuilds, and the hot contract treats it as a change of
  the component graph (a reload, not a state-preserving replacement).
- Elnor's own Surface language service (for `.eln` documents) resolves `.eln`
  specifiers from real modules to their virtual modules, so hover,
  completion, diagnostics and go-to-definition work through indexes, and a
  diagnostic inside a component reached through an index is reported in that
  component's file.

### The example and the matrix

An application in the browser matrix imports its components through an index
with an alias, an `export *` chain and a mixed import of a component and a
value; it renders them, passes typed props and receives events. Its build is
compared with the same application written with default imports: the
component modules are identical.

## Evidence

- Resolution tests: alias, `export {default}`, re-export of an imported
  binding, `export *` chain, local export shadowing a star export, ambiguous
  star export (`TS2308` at the index), type-only import of a component
  (`ELN-IMPORT-TYPE`), a value imported by name used as a tag
  (`ELN-COMPONENT-IMPORT`), a namespace binding (`ELN-COMPONENT-IMPORT`), a
  component referenced in a TypeScript module, as a value or in a type
  position (`ELN-COMPONENT-USE`).
- Type tests: wrong props, events and slots of a component imported by name
  report the same diagnostics as with a default import, at the tag.
- Compiler tests: same component modules with named and default imports; an
  index whose only names are components is absent from the build; an index
  that also exports values is emitted without its `.eln` re-exports and with a
  marker in place of each component.
- Marker tests (`tests/component-imports.test.mjs`): an emitted index that
  carries a value exports a marker for components re-exported directly,
  through `export *` of a components-only sub-index and through an imported
  binding (by name and as the default); a `.ts` helper that reads a component
  from the index's namespace by a destructuring the static check misses
  (`const [...[x1, {Named}]] = [1, lib]`) throws the marker's error with the
  name and path when it calls it, and every other use of a marker throws; the
  emitted index imports nothing and the build stylesheet holds no stylesheet
  of an unrendered component; a name both re-exported explicitly and
  star-exported, and a component star export shadowed by a local value, never
  duplicate an export and load in Node; a name exported only as a type has no
  marker, even when an import reaches it through a type-only star export; the
  index's own top-level code that reaches a marker through an import cycle
  gets the marker's error; modules whose star exports form a cycle, including
  one whose local re-export reads a name back through the cycle, each expose
  the marker, never `undefined`.
- Region backend and hot tests: a child imported by name is found as a child
  component; editing an index reloads.
- Language service tests: hover and go-to-definition through an index, and a
  diagnostic inside a component reached through an index.
- Studio's authoring session builds an application with named imports.
- Side-effect tests: an index with a stylesheet import is evaluated and its
  stylesheet lands in ES order; an index with only re-exports is absent from
  the build; a re-exported component that is never rendered contributes no
  module and no stylesheet; a re-exported TypeScript module with top-level
  code is evaluated.
- Plugin tests, run headless against a TypeScript language service with the
  plugin applied: an index re-exporting `.eln` files has no diagnostics;
  a misspelled `.eln` path is `ELN-IMPORT` at the specifier, as in
  `check:project`; a component's props flow
  to an importer's type checks; go-to-definition reaches the `.eln` file;
  `ELN-COMPONENT-USE` appears for `typeof Button`; and the plugin loads in
  the TypeScript server runtime the extension targets.
- The browser-matrix application above.

## Left to the builder

- The record shape of the resolution map and where it is attached.
- How discovery parses local modules (TypeScript's parser without a program,
  as the module planner already does).
- How emitted indexes drop `.eln` re-exports (a transform in the module
  planner or a post-emit rewrite), as long as no `.eln` specifier reaches the
  output.
- Fixture names and which matrix application carries the example (a new one
  or an extension of `components`).
- How the plugin is packaged for VS Code's TypeScript server runtime, as long
  as it runs the same projection code as the checker.
