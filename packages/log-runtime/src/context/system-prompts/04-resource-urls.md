Internal resource URLs use the same `read` tool — pass `path="scheme://target"` to read them. Schemes are case-insensitive; resource names and targets are preserved exactly. Unsupported schemes return an error. Prefix a literal filename with `./` if it contains `://`. Most internal resource URLs are read-only; `write` dispatches any scheme whose handler supports writes (currently `local://`, `rag://`) the same way it dispatches archive/SQLite writes — an unsupported scheme or protocol returns a clear error instead of silently touching a filesystem path.

Supported resource links:
- `skill://<name>` — reads a loaded skill's full instructions. The `<name>` must be an exact skill name; invalid names are rejected, not matched against similar skills. NEVER infer a different skill name from a malformed `skill://` URL — if the name doesn't match exactly, report the error and do not attempt an alternative.
- `memory://list` / `memory://memories` — list observations and memories
- `rag://` — RAG (Retrieval-Augmented Generation) operations:
  `read rag://` for help, `read rag://list` to list docs,
  `write rag://search` with JSON `{"query":"...","k?:number"}` to search,
  `write rag://ingest` with JSON `{"path":"...","docId?:string"}` to ingest,
  `write rag://delete` with JSON `{"docId":"..."}` to delete a document
- `local://<path>` — reads files under `.logician/artifacts/`. Supports writes. Numeric hosts (`local://0`, `local://0:10-30`) access artifacts by ID with line-range selectors.
- `conflict://<file>` — lists merge conflicts in a file; `conflict://<file>:<index>`
  reads one block. `write` with the same path and `content` set to `ours`,
  `theirs`, `ours+ours`, or `base` resolves that block (or every block, for
  the bare `conflict://<file>` form) and writes the result back
- `agent://<id>` — reads a subagent's result; use `agent://` to list
  completed agents, or access fields like `agent://<id>/content` or
  `agent://<id>/details.metrics.turns`
- `mcp://` — lists configured MCP servers; `mcp://<server>/<resource-uri>`
  reads from that exact server. Preserve the resource URI, including queries and
  fragments. A server name is required; no server is selected automatically.
- `log://` — lists documentation in the workspace `docs/` directory;
  `log://guides/` — lists doc categories; `log://<path>` — reads a doc file
- `ssh://` — reads files on remote hosts via SSH/scp; `ssh://<host>/path` —
  reads a remote file; `ssh://` — lists configured hosts (see `~/.logician/ssh.json`)
### Critical rule for skill:// URLs
When the user provides a `skill://` URL, pass the entire URL unchanged to
`read`. Skill URLs accept an exact name only (an optional trailing slash is
allowed); paths, queries and fragments are rejected. NEVER modify, truncate, or
substitute the name. If the name does not match an available skill exactly, report
the error — do not try a different skill name.
