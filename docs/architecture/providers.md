---
title: Provider Requests
description: Error categories, deadlines, stream framing, and provider-attempt cancellation.
---

# Provider Requests

Provider error categories, retry eligibility, Retry-After parsing, and HTTP/network
classification have one owner separate from transport. The backend retains its
original error exports for callers. HTTP request/stream handling consumes those
classifiers; retry and compaction behavior continue to use the same error class.

## Deadlines and response cleanup

Provider initial-response deadlines own only the wait for HTTP headers. Their
timer is released when fetch resolves or fails. Stream-idle deadlines and explicit
caller/request cancellation retain the response-body lifetime, so healthy long
streams are not limited by the initial-response timeout.

The SSE terminal marker ends response consumption independently of transport EOF.
The backend cancels and releases its reader on completion or read failure, retaining
text/usage already received. A provider leaving the socket open after completion
therefore does not keep the tool/model loop waiting for the idle deadline.

HTTP error diagnostics in streaming generation use a dedicated bounded body reader:
64 KiB capture, the configured idle deadline, caller/request cancellation, and
reader cleanup. Partial diagnostics retain known HTTP status/Retry-After semantics;
a truncated or stalled body does not erase the recovery category from its headers.

## Stream framing and tool calls

Streamed tool-call accumulation has a dedicated Map-backed owner keyed by validated
provider indexes. Snapshots sort actual entries and preserve index-derived fallback
IDs across partial/final views. Invalid indexes fail before array/property mutation;
large sparse indexes do not allocate or scan absent positions.

Provider data-event framing is separate from JSON interpretation. The incremental
SSE decoder handles UTF-8, CR/LF/CRLF, multiline data, and optional field spacing;
JSON processing receives only blank-line-terminated payloads. It does not implement
EventSource reconnection or retain event-ID metadata.

The SSE decoder defaults to an 8 MiB retained-event budget covering data fields and
an unfinished line, counted in decoded UTF-8 bytes. Its constructor permits an
explicit override. Oversized framing fails and releases the provider reader;
completed events reset the framing budget. This is not a whole-response/RSS bound.

## Attempt cancellation

Provider attempts own a CancellationScope in
`packages/logician/src/engine/execution/provider/turn.ts`. The composed caller/rule
signal cancels the harness wait even when a custom backend ignores its signal.
Streaming callbacks stop publishing and invoking rule processing once their
attempt is aborted or settled. This does not forcibly terminate arbitrary
backend work; backend transport cleanup and queued host-event delivery retain
their own responsibilities.

See [Agent Loop](./agent-loop.md) for turn policy and
[Durability & Recovery](./run-kernel.md) for persisted conversation state.
Provider streams and attempt-local delivery are distinct from durable checkpoints.
