# Logician

One TypeScript package owns the coding application, agent engine, CLI/TUI,
optional integrations and development evaluation tooling. The native build stays
in `../log-natives`; package-level interfaces use explicit exports.

From the repository root:

```sh
bun install
bun run --filter @logician/log-natives build:if-needed
bun run dev
bun run ci
bun run eval:smoke
```

`src/cli/index.ts` is the executable entry point. `src/application/` composes
sessions and tools; `src/engine/` owns execution and remains independent of the
application and UI. `src/tui/` owns presentation. Optional retrieval lives under
`src/retrieval/`, with transformers/vector libraries in `optionalDependencies`.
Evaluation code, pinned corpora and fixtures live under `tools/evaluation/`.

Internal imports are relative. External hosts can use `@logician/logician`,
`@logician/logician/engine/session` and the other focused exports. Optional
workflows are activated explicitly through `/optional/*`; the root interface
does not load retrieval, memory or research implementations.

The main tsconfig covers the application and evaluation tooling. The strict
overlay retains stronger indexed-access/optional-property checks for engine and
evaluation code. Test commands exclude intentionally broken evaluation fixtures.
The full package/module rationale is in `docs/architecture/packages.md` at the
repository root.
