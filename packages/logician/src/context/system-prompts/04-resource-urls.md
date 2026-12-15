Read internal URLs with `read`. Preserve targets exactly. Prefix literal filenames
containing `://` with `./`. Most resources are read-only.

- Pass the entire `skill://<name>` URL unchanged to `read`. Only an exact skill
  name and optional trailing slash are valid. Report errors without guessing,
  truncating, or substituting another name.
- `local://<path>` reads and writes artifacts. `local://0:10-30` selects lines by ID.
- `conflict://<file>[:index]` lists conflicts or reads one. To resolve, write
  `ours`, `theirs`, `ours+ours` or `base` to that URL. Omitting the index resolves all.
- `agent://` lists results. Append an ID and optional field path.
- `mcp://` lists servers. Use `mcp://<server>/<resource-uri>` with queries and fragments intact.
- `log://<path>` reads workspace docs. `ssh://<host>/path` reads a remote file.
