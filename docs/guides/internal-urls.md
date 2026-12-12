---
title: Internal Resources
description: rag://, pr://, issue://, local://, and other internal URL schemes.
---

# Internal Resources

Logician exposes internal resources through special `scheme://target` URLs that
you can pass to the `read` and `write` tools. Schemes are case-insensitive.
Prefix a literal filename with `./` if it contains `://`.

## RAG — `rag://`

Retrieval-Augmented Generation operations on the document vector store:

| URL | Action |
|---|---|
| `read rag://` | Shows usage help |
| `read rag://list` | Lists indexed document IDs |
| `write rag://search` | Search docs — pass JSON `{"query":"...", "k?:number"}` |
| `write rag://ingest` | Ingest a document — pass JSON `{"path":"...", "docId?:string"}` |
| `write rag://delete` | Remove a document — pass JSON `{"docId":"..."}` |

`rag://` is an SDK opt-in handler and is not registered by the default coding
runtime. Hosts can explicitly register `RagProtocolHandler` from
`@logician/logician/optional/rag-protocol` when needed.
For interactive use, load the optional document-retrieval extension described
in [Plugins](./plugins.md). It contributes `rag_search`, `rag_ingest`,
`rag_list`, and `rag_delete`; it does not register URL handlers.

## GitHub — `pr://` and `issue://`

Read pull requests and issues through your configured GitHub MCP server:

### `pr://`

| URL | Action |
|---|---|
| `pr://owner/repo` | List open PRs |
| `pr://owner/repo/1428` | PR details |
| `pr://owner/repo/1428/files` | Changed files |
| `pr://owner/repo/1428/comments` | Comments |
| `pr://owner/repo/1428/reviews` | Reviews |
| `pr://owner/repo/1428/commits` | Commits |

### `issue://`

| URL | Action |
|---|---|
| `issue://owner/repo` | List open issues |
| `issue://owner/repo/42` | Issue details |
| `issue://owner/repo/42/comments` | Comments |
| `issue://owner/repo/42/sub-issues` | Sub-issues |

Both require a GitHub MCP server configured; they return a diagnostic message
when unavailable.

## Local workspace and artifacts — `local://`

In a runtime session, reads files under `.logician/artifacts/<session-id>/`. Supports writes. Numeric hosts access artifacts by ID; line-range selectors work on artifacts.

| URL | Action |
|---|---|
| `read local://<path>` | Read a file in the artifacts directory |
| `read local://0` | Read artifact by numeric ID |
| `read local://0:10-30` | Artifact with line range |
| `read local://0:raw` | Artifact verbatim |
| `read local://` | List artifacts directory |
| `write local://<path>` | Write a file in the artifacts directory |
## Merge conflicts — `conflict://`

Lists merge conflicts in a file; `conflict://<file>:<index>` reads one block.
`write conflict://<file>` with `content` set to `ours`, `theirs`, `ours+theirs`,
or `base` resolves that block (or every block for the bare form).

## Subagents — `agent://`

Lists and reads completed subagent results. Use `agent://` to list, `agent://<id>` for the full result, and dot-notation for field access.

| URL | Action |
|---|---|
| `read agent://` | List completed agent IDs |
| `read agent://<id>` | Full result as JSON |
| `read agent://<id>/content` | Final output text only |
| `read agent://<id>/status` | Completion status |
| `read agent://<id>/details.metrics.turns` | Agent metrics |

## Documentation — `log://`

Reads documentation in the workspace `docs/` directory:

| URL | Action |
|---|---|
| `log://` | List documentation |
| `log://guides/` | List doc categories |
| `log://<path>` | Read a doc file |

## Remote hosts — `ssh://`

Reads and writes files on remote hosts via SSH/scp:

| URL | Action |
|---|---|
| `ssh://` | List configured hosts (see `~/.logician/ssh.json`) |
| `ssh://<host>/path` | Read a remote file |
| `write ssh://<host>/path` | Write a remote file |

Writes stage to a temporary file on the remote host and move it into place,
so a failed write never corrupts the target. Existing regular files are
replaced in place (inode and permission bits preserved); directories and
special files are refused; symlinks are replaced with regular files rather
than written through.

## Skills — `skill://`

Reads a loaded skill's full instructions. The `<name>` must be an exact skill
name; invalid names are rejected. Extra paths, queries, and fragments are not
supported.

## `memory://`

This is an optional SDK handler, excluded from the default coding router.
Hosts may explicitly register `MemoryProtocolHandler` with a memory context.
Interactive users can load the [optional memory extension](./plugins.md), which
provides explicit `retain`, `recall`, and `memory_get` tools instead of URLs.

| URL | Action |
|---|---|
| `memory://list` | List observations |
| `memory://memories` | List durable memories |

## Tool discovery

Use `search_tools` to find capabilities and load their schemas, then invoke the
selected tool directly. Tool execution is separate from resource reads and writes.
