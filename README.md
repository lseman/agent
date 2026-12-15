<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="logo/logician-logo-dark.svg">
  <img src="logo/logician-logo.svg" alt="Logician" width="800">
</picture>

### A local-first coding agent built for the terminal

Streaming, extensible, SSH-ready, and designed to turn instructions into verified code changes.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Bun](https://img.shields.io/badge/Bun-%E2%89%A51.3.14-14151a?logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178c6?logo=typescript&logoColor=white)](https://typescriptlang.org)
![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)

[Install](#install) · [Quick start](#quick-start) · [Features](#why-logician) · [Documentation](docs/index.md) · [Architecture](#architecture)

</div>

---

Logician is a terminal coding agent for OpenAI-compatible model backends. The default workflow combines code tools, persistent sessions, skills, plugins, and MCP servers. Memory, document retrieval, and research workflows activate through optional extensions.

It works equally well at a local workstation, inside `tmux`, or over SSH—and it also exposes a structured JSONL mode for automation.

## Why Logician

| | Capability | What it gives you |
|---|---|---|
| ⚡ | **Streaming-first TUI** | Live responses, thinking modes, tool cards, overlays, and steering without leaving the terminal |
| 🛠️ | **Code-aware execution** | Hashline edits, AST-aware structural rewrites, LSP diagnostics, fuzzy matching, and post-edit verification |
| 🌐 | **Browser automation** | Full Puppeteer-driven browser with tab lifecycle, navigation, interaction, screenshots, and accessibility snapshots |
| 🧠 | **Optional memory extension** | Workspace-scoped observations and durable lessons with lexical + semantic retrieval via Memoriam |
| 📚 | **Optional retrieval extension** | Dense and BM25 retrieval, structural chunking, reranking, source attribution, and context budgeting |
| 🔌 | **Extensibility** | `SKILL.md` capabilities, plugins, lifecycle hooks, custom events, and MCP tools |
| 🌿 | **Parallel agents** | `spawn_agent` and `spawn_agents` with scoped tool sets, concurrency limits, budget enforcement, and peer coordination |
| 🛡️ | **Controlled autonomy** | Permission modes, sandbox profiles, workspace trust, loop guards, and cancellation |
| 💾 | **Durable sessions** | Append-only JSONL journals, bookmarks, branching, rewind, recovery, and compaction |
| 🧪 | **Optional autoresearch extension** | Run measured experiment loops and keep improvements that beat the baseline |
| 🧮 | **Optional reasoning extension** | Explicit `reason` tool for ToT, Reflexion, SSR, Auto-CoT, Best-of-N, Self-Consistency, GoT, and Cover |
| 📈 | **Context compression** | Legroom SDK integration for pre-provider payload compression, reducing context window usage |
| 🗺️ | **Repository map** | Query-ranked file/symbol/import index with hard token budget, scoped to source files |
| 🎯 | **Goal tracking** | Set completion conditions; the agent loops until the goal is met or budget is exhausted |
| 🧬 | **Optional EOH extension** | Evolve self-evaluating Python heuristics with generations, status, and best selection |
| 📋 | **~30 slash commands** | Categorized, fuzzy-searchable commands for sessions, agent control, context, skills, reasoning, display, permissions, and more |
| 🤖 | **Headless operation** | Versioned JSONL events for scripts, CI, editors, and other agent systems |

## Install

### Prebuilt binary

```bash
curl -fsSL https://raw.githubusercontent.com/lseman/logician/main/packages/logician/install.sh | bash
```

The installer supports Linux and macOS on `x86_64` and `arm64`. To install a specific release:

```bash
curl -fsSL https://raw.githubusercontent.com/lseman/logician/main/packages/logician/install.sh | bash -s -- 0.3.0
```

### From source

```bash
git clone https://github.com/lseman/logician.git
cd logician
bun install
bun start
```

### Requirements

| Requirement | Details |
|---|---|
| Runtime | Bun `>=1.3.14` or Node.js `>=22.19.0` |
| Model | An OpenAI-compatible API endpoint |
| Search | `rg` and `fd` are optional but recommended |
| Web search | An optional SearXNG instance |
| Integrations | Optional stdio or streamable HTTP MCP servers |

## Quick start

Logician defaults to an OpenAI-compatible endpoint at `http://127.0.0.1:8080`. Create `.logician.json` in your project when you need to override it:

```json
{
  "baseUrl": "http://127.0.0.1:8080",
  "model": "your-model",
  "permissionMode": "acceptEdits",
  "executionProfile": "autonomous"
}
```

Then start Logician from the repository you want to work on:

```bash
logician
```

Give it an outcome, not a sequence of keystrokes:

```text
Fix the failing authentication tests, preserve the public interface, and verify the result.
```

Inside the composer:

```text
/ Enter commands  ·  Ctrl+Enter steer now  ·  Ctrl+O tools
```

## Everyday workflows

### Interactive coding

Ask Logician to inspect, implement, test, and explain changes in one continuous session. Tool calls remain visible and interruptible, and you can steer the active turn with `Ctrl+Enter`.

### Durable sessions

The TUI and agent harness share one canonical session record. Each conversation
is stored locally under `.logician/sessions/sessions/<session-id>/` as an append-only
`messages.jsonl` tree plus `meta.json` for its name, workspace, timestamps, and
active branch leaf. This supports resume, fork, discard, rewind, labels, and
compaction without a separate SQLite history database.

The journal remains human-inspectable and portable. Session browsing currently
uses the per-session metadata directly; a future SQLite search index can be
added as a rebuildable cache without changing the durable format.

### Headless automation

Use `bun start -- --help` for entry points, `bun start -- exec --help` for
headless usage, and `bun start -- --version` for the installed version.

```bash
bun start -- exec --jsonl "fix the failing test"
```

Standard output contains versioned content, tool, error, terminal-metadata, and completion records. Diagnostics are written to standard error so the JSONL stream remains machine-readable.

### Environment diagnostics

```bash
bun start -- doctor
bun start -- doctor --json
```

`doctor` checks configuration, local dependencies, MCP declarations, skills, permissions, and sandbox readiness without contacting the model or starting MCP servers.

### Extend the agent

- Add focused instructions and workflows with [`SKILL.md`](docs/guides/skills.md) files.
- Package skills, hooks, commands, and integrations as [plugins](docs/guides/plugins.md).
- Connect external tools through [MCP](docs/guides/mcp.md).
- [Try your first hook](docs/guides/hooks.md) with `logician hooks init`, test the generated fixture, and manage live handlers with `/hooks`.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+L` | Open the model selector |
| `Ctrl+G` | Jump to a file in the current working set |
| `Ctrl+O` | Expand or collapse tool execution details |
| `Alt+J` / `Alt+K` | Move between tool cards |
| `Alt+Enter` | Toggle the focused tool card |
| `Ctrl+Shift+T` | Cycle thinking display mode |
| `Ctrl+S` | Open the session manager |
| `Ctrl+K` | Cycle sandbox mode |
| `Ctrl+P` | Toggle plan and act modes |
| `Ctrl+Enter` | Send immediate steering or flush queued steering |
| `Ctrl+M` / `Alt+M` | Open the inference-mode selector |
| `Ctrl+I` | Toggle autonomous and minimal execution |
Type `/help` for the live command list. Common entry points include `/sessions`, `/context`, `/compact`, `/agents`, `/plugins`, `/mcp`, `/permissions`, and `/settings`.

## Architecture

Logician is a TypeScript monorepo organized as a layered agent runtime:

```mermaid
flowchart LR
    User([User or automation]) --> TUI[Terminal UI / JSONL]
    TUI --> Runtime[Runtime composition]
    Runtime --> Core[Agent core + client protocol]
    Core --> TUI
    Core --> Model[OpenAI-compatible model]
    Core --> Tools[Built-in and MCP tools]
    Runtime --> Subagents[Subagents]
    Extensions[Explicit extension activation] -.-> Runtime
    Extensions -.-> Optional[Memory, retrieval, reasoning, research]
```

| Workspace package | Responsibility |
|---|---|
| `@logician/logician` | Agent engine, application composition, tools, CLI/TUI, optional workflows, retrieval and evaluation tooling |
| `@logician/log-natives` | Rust N-API search, edits, tokenization and bitmap rendering |

The application uses internal modules for responsibilities rather than a package
for each layer. Transformers/vector storage remain optional dependencies, and
specialized workflows load explicitly. Memoriam under `ecosystem/memoriam` is a
separate Python process integration, outside the Bun workspace.

The core flow is deliberately simple:

```text
input → provider → streamed events → tool calls → results → next turn → settled
```

Hooks, plugins, optional extensions, guardrails, and UI projections observe or transform that lifecycle through explicit event seams rather than owning separate agent loops.

Read the [architecture overview](docs/architecture/overview.md), [agent loop](docs/architecture/agent-loop.md), [hook system](docs/architecture/hooks.md), and [session model](docs/architecture/sessions.md) for the deeper design.

## Safety and control

Logician separates execution policy from permissions:

- **Execution profile** decides whether the built-in agent policy actively continues unfinished work (`autonomous`) or yields control to its caller (`minimal`).
- **Permission mode** decides which operations require confirmation (`acceptAll`, `acceptEdits`, `ask`, or `plan`).
- **Sandbox mode** controls process isolation independently of both.
- **Workspace trust** gates project-provided skills, plugins, and other executable configuration.

This separation lets you use an autonomous agent with strict permissions or embed a minimal loop with broader tool access.

## Development

Workspace packages live under `packages/`. The terminal application is in
`packages/logician`, runtime integration is in `packages/logician`, and the
reusable engine is in `packages/logician`. Other hosts can consume the same
engine and integration modules.

```bash
bun install
bun run dev         # launch from source
bun run typecheck   # check all workspaces
bun run lint        # run Biome
bun run test        # run the main test suites
bun run ci          # typecheck + lint + ratchet + format + dead code + doc paths + tests
bun run perf:check  # quick import/memory budgets
bun run perf:soak   # 120-turn latency and retained-growth budgets
```

Documentation lives in [`docs/`](docs/index.md). Run its local site with:

```bash
cd docs
npm install
npm run dev
```

## Documentation

- [Getting started](docs/getting-started.md)
- [Configuration](docs/guides/configuration.md)
- [Terminal UI](docs/guides/terminal-ui.md)
- [Sessions and compaction](docs/guides/sessions.md)
- [Skills](docs/guides/skills.md)
- [Plugins](docs/guides/plugins.md)
- [Hooks](docs/guides/hooks.md)
- [Embed the Harness](docs/guides/embedding.md)
- [MCP](docs/guides/mcp.md)
- [Subagents](docs/guides/subagents.md)
- [Agent Evaluation](docs/guides/agent-evaluation.md)
- [Troubleshooting](docs/guides/troubleshooting.md)

## License

MIT
