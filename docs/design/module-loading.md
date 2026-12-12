# Module loading and idle process storage

The default-tool library should construct tools without importing the agent engine
or preparing storage for processes that have never been launched. This matters to
embedding applications and library consumers as well as to default composition.
It is separate from full TUI startup, which also needs the engine and UI.

## Library organization

Everyday ask/todo assembly lives in
`packages/log-runtime/src/tools/builtin-coding-tools.ts`. Delegation assembly and
its shared concurrency limiter live in
`packages/log-runtime/src/features/delegation/default-tools.ts`. The old
`packages/log-runtime/src/tools/builtin-blocks.ts` entry point re-exports both
interfaces for compatibility. Default coding composition imports the focused
module; the subagent coordinator imports delegation's module.

Core provides `@logician/log-core/cancellation` as a focused package export for
CancellationScope and CancellationError. MCP transports and Claude hook adapters
use it directly. Configuration defaults and truncation helpers use the existing
configuration-contract export instead of the core barrel. The main core export
continues to provide its existing embedding interface.

Before this change, the static workspace import closure of the default-tool
factory contained 263 TypeScript modules: 126 runtime, 115 core, 13 compaction,
and nine snapcompact. It now contains 121: 118 runtime and three core contract or
lifecycle modules. The graph counts static workspace imports after type erasure;
it excludes dynamic imports and third-party implementation modules. A regression
check requires default-tool construction to remain independent of the core barrel,
execution/providers/persistence, compaction and delegation.

## Create storage when processes need it

HubProcessManager construction no longer creates its state directory. The first
validated, admitted process launch initializes storage. ToolRouter allocates a
unique runtime-owned path in memory rather than calling mkdtemp during
construction. BackgroundTaskRegistry similarly creates its log directory when a
log path is requested or a task is registered, including explicit log paths.
New directories use mode 0700 on POSIX; existing directories retain their modes.
The existing temporary-directory fallback on directory creation failure remains.

Unused construction, inspection, reservation/release and shutdown leave process
storage uncreated. Active process ownership, readiness, output retention and
shutdown mechanisms remain owned by their existing modules. Tests verify actual
first-use logs, mode, cancellation/validation before launch, runtime isolation,
and a fresh subprocess that imports and constructs unused default tools under an
empty temporary directory.

## Reproduce the measurements

```sh
bun run bench:module-loading
bun run bench:default-tools
```

The module-loading benchmark samples fresh processes with a warm filesystem cache:
two warmups and 15 retained samples per entry. It reports import-only latency,
absolute process RSS, and the static workspace closure. It excludes runtime
initialization, UI rendering, model requests and filesystem-cache misses. The
default-tool profile retains the same 20 available tools, 13 initial definitions,
and 17,717 initial serialized definition bytes after this reorganization.

Final observations and source fingerprints are retained in
`docs/design/module-loading-measurements.json`. Initial exploratory import samples
were approximately 50–54 ms for default tools; the final benchmark is around
33 ms at the median. The initial sample has fewer repetitions and no discarded
warmups, so these timings are descriptive rather than a controlled release
comparison. The dependency reduction and absence of idle process directories are
independently checked. No full TUI startup speedup or live task-quality improvement
is claimed from this benchmark.
