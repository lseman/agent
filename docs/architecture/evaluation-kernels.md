---
title: Evaluation Kernels
description: Kernel execution, completion and wait tools, admission, and retained results.
---

# Evaluation Kernels

Coding evaluation kernels are runtime-owned host execution environments. Model
experiment kernels belong to the [optional completion extension](../guides/plugins.md). Their lifecycle
is separate from the [sandbox command profile](../guides/terminal-ui.md).
For executable checks and the limits of scripted evidence, see
[Agent Evaluation](../guides/agent-evaluation.md).

## Execution and cancellation

The JavaScript kernel evaluates requests with an async function and awaits each
request before reading the next protocol line. Top-level await therefore works
for completion fetches while request execution remains serial. The existing
manager deadline still owns termination of a wedged evaluation. Completion code
substitutes JSON-serialized inputs in one pass so placeholder-like text inside
those inputs remains data.

Completion-tool evaluations enter through KernelManager.eval with the tool signal
and a 30-second deadline. They use the extension's separate kernel admission and shutdown, not the coding evaluation kernel. Cancelling an admitted completion stops that kernel process,
terminates its pending fetch, and permits a fresh kernel on the next evaluation;
queued cancellation is handled before execution by the manager.

## Completion and wait results

The completion wait tool prints its serialized registry results for kernel output
capture and enters through manager admission with the tool signal. A zero wait
performs an immediate lookup. Finite polling has a one-second manager-deadline
grace so missing handles can return timeout statuses without resetting completed
results. Handle lists and timeout bounds are validated before entering the kernel.

Completion's schema argument currently enables JSON parsing only. Wait reports
validation as parsed or parse_failed and retains the original response text;
parsed does not mean the response satisfies schema constraints. The tool's
published description reflects this contract. Full structured-output enforcement
would require additional provider and local validation support.

Wait supports consume=true to release requested completion handles after capturing
their serialized results. Results are collected first, so duplicate requested
handles retain their input-order output. Unrequested handles remain stored and
default waits retain all results. Explicit consumption reduces retained registry
state; it does not impose a global memory bound or guarantee delivery rollback
if the host disconnects after consumption.

## Configuration and program ownership

The default tool factory does not register completion or wait. The optional
extension configures their endpoint, model, and chat template independently from
the coding model selector. An explicit completion model overrides that extension's
default. SessionKernels, shared by both hosts, resets ephemeral state on a
conversation change. The coding host awaits shutdown; native extension cleanup
requests shutdown synchronously. Standalone tool factories remain available.

Completion and wait kernel programs, including their literal input serializers,
live together in `packages/logician/src/features/eval/completion-kernel.ts`.
The two tool modules retain argument admission, manager invocation, and result
formatting. Program generation takes validated data and returns source without
performing I/O; the persistent completion-registry behavior stays with those
programs rather than the tool metadata.

The manager owns admission and kernel lifetime, the tool adapters own request
validation and result formatting, and program builders own serialization and
registry access. A kernel reset discards its retained completion handles.
The consume option releases selected registry entries; retained results have no
automatic byte/RSS bound.


## Prompt message boundaries

Completion recognizes system:, user:, and assistant: at the start of a line as
message-role prefixes. Following lines belong to that message until another
prefix appears. For example:

```text
system:Answer concisely.
user:What changed?
assistant:The parser changed.
user:Which checks passed?
```

Plain multiline prompts remain one user message. Actual line breaks are
preserved within content, and literal backslash-n text remains literal. These
message boundaries are verified through the real kernel and HTTP request body;
this does not establish how a particular model follows those instructions.
