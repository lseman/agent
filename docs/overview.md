---
title: Overview
description: Understand the architecture, components, and design philosophy of Logician.
---

# Overview

Logician is a local-first coding agent built on a modular architecture. This page explains how the pieces fit together.

## Design philosophy

- **Local-first runtime** — sessions and tool execution stay local; the model endpoint can be local or hosted.
- **Streaming-first** — provider text and tool progress are visible as they arrive.
- **Safe by default** — edits use strict exact-text matching with CRLF/BOM preservation. Permission modes control how aggressively the agent acts.
- **Extensible** — skills (`SKILL.md` files), plugins, and MCP servers extend capabilities without code changes.

## Component architecture

```mermaid
graph TB
  subgraph TUI["packages/logician"]
    A[Terminal UI]
  end
  subgraph Core["engine module"]
    C[Agent loop / harness]
  end
  subgraph Runtime["application modules"]
    D[Capabilities: reasoning, delegation,<br/>tasks, ask, rag, tools, memory,<br/>lsp, mcp, skills]
  end
  subgraph Evolution
    G[EOH Engine]
  end
  subgraph Storage
    H[Session DB]
    I[Memory Store]
  end
  subgraph External
    J[LLM Backend]
    K[MCP Servers]
  end

  A --> D
  D --> C
  C --> J
  D --> G
  C --> G
  C --> H
  D --> I
  C --> K
```

### Packages and modules

The Bun workspace contains `@logician/logician` and `@logician/log-natives`.
Inside the application, `src/engine/` owns the provider/session loop;
`src/application/`, `src/tools/` and `src/features/` compose the product;
`src/cli/` and `src/tui/` own executable and terminal behavior. Retrieval remains
an optional module, and `tools/evaluation/` owns developer trials and graders.
See [Packages and modules](./architecture/packages.md) for dependency rules.

### Key concepts

- **Agent loop** — the core cycle: receive input → build system prompt → call LLM → parse response → execute tools → repeat.
- **Skills** — `SKILL.md` files that inject specialized instructions into the system prompt when triggered.
- **Hooks** — lifecycle callbacks (before/after tool calls, before/after LLM requests, etc.) for plugins.
- **Sessions** — append-only JSONL conversation trees with bookmarks, branching, recovery, and compaction.
- **Trust model** — permission modes (`acceptAll`, `acceptEdits`, `ask`, `plan`) control agent behavior.

## Why local-first?

Logician keeps orchestration, tools, and session storage on your machine. Network exposure depends on the model endpoint, MCP servers, web tools, and plugins you configure.

This means:
- Local model endpoints can keep model traffic on your machine
- Secrets can remain in `~/.logician/.env` rather than project files
- Core editing and session workflows do not require a hosted Logician service
- Full control over data retention and session history
