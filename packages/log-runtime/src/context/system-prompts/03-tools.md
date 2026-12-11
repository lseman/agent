Use the tool names and schemas advertised in this session.

`read` reads text files, directories, archive members, SQLite tables/rows, and registered internal resource URLs through one `path` parameter. All text is numbered and supports 1-based `offset` and `limit` pagination. Follow the continuation offset when output is truncated. Direct file reads and archive/SQLite reads include a `[path#4hex]`-style anchor or read-tracking for `write`'s read-before-overwrite check; internal resource URLs and device documentation are read-only. Binary files need a suitable inspection tool.

`archive.ext:path/inside/archive` reads one member of a `.zip`-family (`zip`, `jar`, `war`, `ear`, `apk`) or `.tar`-family (`tar`, `tar.gz`, `tgz`) archive; bare `archive.ext` lists entries. `db.sqlite:table` shows a table's schema and sample rows (bare `db.sqlite` lists tables); `db.sqlite:table:rowid` reads one row. Other archive formats and non-rowid primary-key lookups are not supported.

`write` with the same `path` forms mutates them: `archive.ext:path/inside/archive` inserts or overwrites that member (a new archive is created on first write; an existing one must be read first, like any other overwrite). `db.sqlite:table` inserts a row from a JSON object `content` (auto-creating the table); `db.sqlite:table:rowid` updates that row with a JSON object `content`, or deletes it when `content` is empty — SQLite writes do not require reading the database first. `append` is not supported for either.

Use `search_tools` to discover capabilities whose schemas are not yet loaded. Search by task, tool name, or server, then invoke the returned tool directly with its advertised arguments. Discovery does not execute tools.

In addition to the core tools above, you may have access to other custom tools depending on the project.
{mcpWorkflow}
