# Packages

Workspace packages arranged in three architectural layers.

```
Layer 1 — Foundation
├── log-natives      N-API: pi-ast, pi-edit, pi-grep, pi-walker, pi-diff, snapcompact, pi-tokens
├── log-snapcompact  Bitmap PNG frame compaction (native rasterizer)
├── log-compaction   Context budgets, summarization, serialization, checkpoints
├── log-autoresearch Autonomous experiment loop (run → measure → keep/discard)
├── log-eoh          Evolution of Heuristics — session logic, persistence, dashboard
├── log-rag          Hybrid search: dense + BM25, cross-encoder reranking, query rewriting
└── log-eval         Outcome-grounded evaluation runner and reports

Layer 2 — Core
└── log-core → log-compaction, log-natives
    Provider loop, execution harness, hooks, policies, tool contracts,
    conversation state, durable session storage, compaction.
    Must not import feature or application packages.

Layer 3 — Application
├── log-runtime → log-autoresearch, log-core, log-eoh, log-natives,
│                 log-rag, log-snapcompact
│   Composition layer — tools, skills, commands, MCP, memory, plugins,
│   Claude Code adapters, EoH, configuration, transcript state.
│   Facade: AgentRuntime.
│
└── log-tui → log-autoresearch, log-core, log-runtime
    Terminal UI with differential rendering, overlays, input control,
    flex layout, image protocol, session tree view.

         ┌───────────────┐
         │   log-tui     │  ← presentation layer
         ├───────────────┤
         │ log-runtime   │  ← composition / application layer
         ├───────────────┤
         │   log-core    │  ← agent engine
         ├───────────────┤
         │ log-compaction │  ← foundation (context management)
         └───────────────┘
```

## Dependency rules

1. **Foundation → Core → Application.** Packages in a lower layer must never
   import packages from a higher layer. This is enforced by the architecture
   contract test in `packages/log-tui/src/__tests__/architecture-contracts.test.ts`.

2. **log-core is product-independent.** It must not import Logician feature
   or application packages. Runtime integrations belong in `log-runtime`.

3. **log-runtime may depend on feature packages.** Feature packages and
   `log-core` must never depend on `log-runtime`.

4. **All workspace imports must be declared.** The architecture test verifies
   that production imports use declared `dependencies`/`devDependencies` and
   reference exported package subpaths.

## Package descriptions

### Foundation

| Package | Scope |
|---|---|
| `@logician/log-natives` | N-API bindings wrapping the `pi-natives` Rust crate: `pi-ast` + `pi-edit` (structural search/rewrite, streaming edits), `pi-grep` (PCRE2-backed file search), `pi-walker` (native glob, replaces `fd`/`rg --files`), `pi-diff` (unified diff engine), `snapcompact` (bitmap PNG frame rasterizer, from the standalone `snapcompact` crate), `pi-tokens` (token counting), plus fuzzy-find and file-descriptor utilities. Platform-specific `*.node` binary built via napi-rs. |
| `@logician/log-compaction` | Context budgeting, summarization, serialization, and compaction checkpoints. Depends on log-snapcompact; never imports log-core. |
| `@logician/log-snapcompact` | Local, deterministic context compaction via bitmap PNG frames. Frame rasterization and PNG encoding are delegated to native code (`@logician/log-natives`' `renderSnapcompactPng`). Supports accented Latin characters via native font glyph table queries. Zero external runtime dependencies. |
| `@logician/log-autoresearch` | Autonomous experiment loop — run, measure, keep or discard. Ported from `pi-autoresearch`. Provides hooks, paths, JSONL helpers, compaction, and shortcuts for the research agent workflow. |
| `@logician/log-eoh` | Evolution of Heuristics (EoH, arXiv 2401.02051). Session logic, persistence, compaction, hooks, engine, evaluator, LLM integration, population management, and prompts. |
| `@logician/log-rag` | SOTA retrieval-augmented generation: hybrid search (dense + BM25), smart chunking, cross-encoder reranking, query rewriting, context management. |
| `@logician/log-eval` | Outcome-grounded evaluation runner and reports for Logician agent trials. CLI entry point `logician-eval`. |

### Core

| Package | Scope |
|---|---|
| `@logician/log-core` | Lean agent engine: provider loop, `AgentHarness` (functional execution kernel), `AgentSession` (interactive coordination), `SessionStore` (durable JSONL conversation tree), `EventJournal`, `CancellationScope`, compaction. Exports focused subpaths (`./harness`, `./session`, `./event-journal`, `./runtime`, etc.). Depends on `log-compaction` and `log-natives` for foundation behavior and contracts. Tool contracts (`ToolCall`, `ToolResult`, `ToolResource`, `StopReason`) live in its own `contracts/` module. |

### Application

| Package | Scope |
|---|---|
| `@logician/log-runtime` | Logician runtime composition — the full application facade (`AgentRuntime`). Combines `log-core` with tools, skills, commands, MCP, memory, plugins, Claude Code adapters, EoH, configuration, and transcript state. Exports 16+ subpaths (`./application`, `./commands`, `./skills`, `./tools`, `./trust`, `./sessions`, etc.). Built-in tools use native engines where available: `grep` uses the PCRE2-backed native engine (with `rg` fallback for multi-path/cross-line), `glob` uses the native `pi-walker` engine (no `fd`/`rg` dependency), `diff` uses the native unified diff engine. |
| `@logician/log-tui` | Terminal UI layer. Differential rendering engine, flex layout, input controller (vi-style), overlays (choice popup, settings, session tree, research dashboard), image protocol (kitty graphics), status/tail bars, work surface management. Depends on `log-autoresearch`, `log-core`, `log-runtime`. |

## Subpath exports

Each package declares explicit subpath exports in `package.json` `exports`.
Importing via a path not listed in `exports` is considered a violation and will
be caught by the architecture contract test.

## Runtime feature modules

Within runtime features, keep capability contracts separate from dispatch and
resource ownership when those responsibilities vary independently. The hub uses
`features/hub/hub-contract.ts` for schema, prompt guidance, and capability denial;
`features/hub/hub-tool.ts` dispatches requests, and
`features/hub/process-manager.ts` owns named processes and their lifecycle.

Delegation keeps Markdown discovery and built-in agent definitions in
`features/delegation/agent-catalog.ts`, and FIFO spawn admission/cancellation in
`features/delegation/concurrency-limiter.ts`. Tool factories and child execution
composition remain in `features/delegation/definitions.ts`, which re-exports the
catalog and limiter for existing callers. Discovery-only callers import the
catalog directly. Each catalog load owns its built-in definition objects, tool
allowlists, and per-tool budget maps; changing one loaded catalog cannot mutate
another through shared built-ins. A granted spawn slot is rechecked for cancellation before
entering the callback and always released, including on callback failure.

Eval separates bounded UTF-8/JSON-line framing and response validation in
`features/eval/kernel-protocol.ts` from process lifecycle in
`features/eval/kernel-manager.ts`. Embedded Python/JavaScript protocol loops,
managed capture, and language helpers live in `features/eval/kernel-scripts.ts`. Transport failures terminate the kernel
and await closure before rejecting pending evaluations. Single eval and workpool
share argument validation and timer bounds through `features/eval/eval-request.ts`;
tool adapters preserve failure state in structured tool results. Shared FIFO
admission, bounded waiting, cancellation, deadlines and drain-on-close live in
`features/eval/evaluation-admission.ts`, used by both language managers. The runtime owns the stable tool-facing kernel
interface through `application/conversation/session-kernels.ts`; conversation changes
close the old manager and gate new evaluations on cleanup instead of leaking
interpreter state or invalidating held tool references.

## Documentation source references


`bun run docs:check-source-paths` verifies literal inline TypeScript source
references in the current architecture, guide, and reference pages against
workspace sources. Full paths and shorter suffixes are accepted; the check
rejects missing sources and empty audits. CI runs it after the code checks.
It does not validate prose claims, external URLs, historical design notes,
or Markdown links, and basename-only references cannot establish module identity.

## Why flat layout

The workspace packages with a 3-layer dependency graph
fit comfortably in a flat `packages/` directory. Reorganization into
subdirectories (`foundation/`, `core/`, `app/`) would add workspace config
churn without solving a real pain point. This arrangement is revisable if
the package count grows beyond ~12 or the dependency depth exceeds 4 layers.
