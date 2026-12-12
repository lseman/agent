# Packages and modules

Logician has two workspace packages:

| Package | Owns | Why it is separate |
| --- | --- | --- |
| `@logician/logician` | Agent engine, product composition, CLI/TUI, tools, integrations, retrieval and developer evaluation | One application with one release and dependency graph |
| `@logician/log-natives` | Native bindings and their build scripts | A Rust compiler, N-API ABI and platform-specific binary artifact |

The former core, runtime, TUI, retrieval and evaluation packages have been
combined. There are no forwarding packages or source-import compatibility
aliases. Internal code uses relative imports. Root scripts retain `dev`, `start`,
`test`, `ci`, `eval:smoke`, `eval:live` and benchmark commands.

## Application layout

```text
packages/logician/
  src/
    engine/          provider loop, sessions, contracts, policies, context
    application/     composition and interactive/goal/task coordination
    tools/           default coding tool implementations
    features/        MCP, plugins, skills and optional workflows
    configuration/   user configuration and model/auth resolution
    resources/       internal URLs and artifact access
    persistence/     application sessions and transcript persistence
    transcript/      transcript model and selectors
    retrieval/       optional indexing, inference, ranking and storage
    cli/             bootstrap, commands and headless execution
    tui/             terminal presentation, input and UI coordination
  tools/evaluation/  graders, runners, reports, corpora and fixtures
  tests/             Node workflow suites
  themes/            bundled terminal assets
```

`engine/` remains independent of application, presentation and optional feature
code. Its internal layer rules still apply. Presentation cannot reach product
orchestration; shared pure formatting/contracts have explicit allowed imports.
The CLI loads interactive presentation only for interactive commands. Evaluation
fixtures are intentionally broken inputs and are excluded from the product test
and type-check globs; the evaluation runner tests them separately.

The main package interface is application composition. Focused `/engine`,
`/engine/session`, `/engine/harness`, `/engine/cancellation`, `/configuration`,
`/sessions` and `/tools` exports support embedding without source-path aliases.
Optional integrations use `/optional/*`. `/retrieval` and `/evaluation` are
explicit entry points; they are not re-exported from default composition.

## Dependencies and checks

Transformers and vector storage are optional dependencies of the application.
They load only when retrieval is explicitly used. Moving their code into the
application does not add it to the default tool set or startup import graph.
A deployment that omits optional dependencies can run the default coding agent;
retrieval requires installing those dependencies. Evaluation has no separate
runtime dependency requirement and runs as development tooling.

One application tsconfig checks all ordinary modules. A small strict overlay
preserves `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` for engine
and evaluation code; it is a compiler check, not a package. The native build has
its own configuration. Architecture tests enforce engine layers, module cycles,
presentation ownership, lazy defaults, dependency declarations and explicit
exports. They protect responsibilities rather than former package names.

## Native workspace

The maintained crates are `log-ast`, `log-diff`, `log-edit`, `log-minimize`,
`log-natives`, `log-snapcompact` and `log-walker`. Their dependency declarations,
Rust paths and Cargo lockfile use those names. The JavaScript addon remains
`@logician/log-natives`. Upstream oh-my-pi attribution and license notices remain.
The crates retain their existing AST/edit/walk/render responsibilities; this
migration does not replace the native implementation or introduce another ABI.

Add a package only when an actual independent build, distribution or dependency
installation needs one. A feature, a CLI command or a reusable folder does not
by itself require a package.
