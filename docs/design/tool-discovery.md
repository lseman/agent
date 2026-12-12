# Tool discovery

Everyday tools remain immediately available. Specialized defaults and MCP tools
are registered as execution targets, while their schemas are withheld until
`search_tools` discovers them. Search does not execute a tool or authorize its use.
Explicit `deferred: false` registrations remain immediately advertised.

## Ownership and ranking

`packages/log-runtime/src/tools/default-tools.ts` owns the everyday-tool visibility
policy. ToolRouter applies that policy once per admitted tool and keeps the
projected object stable across snapshots. A caller receives a separate array;
visibility projection does not mutate caller-owned metadata. Registry refreshes
can therefore preserve discovery for unchanged tools when unrelated tools arrive.
A removed or replaced tool still loses its discovery state.

`packages/log-core/src/tools/search-index.ts` owns lexical ranking and selection.
The index includes names, labels (up to 256 characters), compact prompt snippets
(up to 1,000 characters), server/tool metadata, descriptions (up to 4,000
characters), and top-level parameter names. Replacement and removal retire their
old postings. This is lexical retrieval, without embeddings or network requests.

An exact, case-sensitive dispatch name ranks first. Remaining candidates rank by
query-term coverage, weighted lexical score, and then name. Bounded lookup uses a
worst-first heap and materializes only the requested results. Score accumulation
still scales with matching postings; this is not a total-memory bound. Calls
without a limit retain full-ranking behavior. The registry requests at most 20
matches, preserving its existing provider-schema promotion limit.

## Offline checks

```sh
bun run bench:tool-discovery
bun run bench:default-tools
```

The discovery benchmark retains six expected top-ranked MCP cases and adds broad
queries over 1,200, 12,000 and 24,000 synthetic tools. Each size has 30 warmups and
300 measured lookups. The default-tools benchmark checks stable identities across
300 snapshots, records initial versus eager registry-definition bytes, and
requires AST search/edit, sandbox and file-diff queries to resolve correctly.
Both run offline without a model or MCP connection.

The default catalog measured on 2026-12-12 contains 20 tools, with 13 initial
registry definitions including search_tools. Eager definitions occupy 25,378 UTF-8
bytes versus 17,717 initially; after four one-tool discovery queries, 20,717 bytes.
This profile excludes session-added subagents, optional extensions, browser/LSP
managers and connected MCP tools. These are serialized registry definitions,
not provider token counts or a live inference latency measurement.

A three-run comparison of the former full-sort search routine with bounded
selection is retained in `docs/design/tool-discovery-measurements.json`, including
runtime, fixture size, sampling details and source fingerprints. It uses the
same current index documents, with the legacy query method loaded from the
recorded Git revision in a separate benchmark process. Both variants use the
current registry and five-result limit. This compares the query implementation,
not complete releases or task quality. Median lookup times improve at all three
sizes; the small-catalog p95 measurements are mixed. Larger broad-query lookups
show lower p95 times. Do not generalize this synthetic result to every workload.

Tests cover label/snippet retrieval, exact-name priority, bounded selection against
full ordering over a fixed permutation, ties, replacement/removal, limits, schema
promotion and discovery persistence across an unrelated catalog change. The
persistence regression failed before the router identity fix.

## Remaining work

Natural-language task completion, provider-token savings, cold startup with real
extensions and connected-tool retrieval quality still require representative
workloads. These offline checks do not establish them. Keep the broader harness
improvement goal active while gathering that evidence and inspecting other hot
paths.

## Registration lifecycle

Within a registry, registering a different tool object under an existing name
retires its discovery promotion and cached observations. The replacement must be
discovered before its schema is advertised. Re-registering the same object keeps
both, and avoids rebuilding the lexical index. Treat registered tool objects as
stable definitions; replace the object when its schema or behavior changes.

Each registration has a private identity. Calls already executing may finish for
their original caller, but cannot write cached results after their registration
is removed or replaced. Removing and then reusing the same object creates a new
identity as well. Cache invalidation affects only the named tool, releases its
byte accounting, and leaves other tools' observations intact.
