# Tool composition

Direct tool calls remain the default. Use `search_tools` to discover enabled tool
names and schemas. JS `eval` can compose calls when a workflow needs iteration,
filtering, or aggregation:

```js
const results = [];
for (const path of ["src/main.ts", "src/config.ts"]) {
  const result = await tools.call("read", { path, limit: 40 });
  if (result.isError) throw new Error(result.content);
  results.push({ path, preview: result.content });
}
console.log(results);
```

`tools.call(name, args)` resolves to `{content, isError}`. Inspect failures before
using their content. Tool arguments remain objects; no JSON string encoding is
required. Call `search_tools` first when names or schemas are unknown. The API
is available in JS eval through the harness. Python remains a computation kernel.
Standalone kernel callers can supply a `callTool` callback explicitly; without
one the bridge returns an unavailable error.

## run_code: isolated one-shot composition

`run_code` is the second composition surface, for fan-out work that should keep
no state and touch no host. It runs model-written JavaScript in a QuickJS/WASM
sandbox — one worker thread per execution — where the only capability is calling
registered tools through `tools.<name>(args)`. The script has no filesystem,
network, or Node access of its own; each nested call passes normal harness
authorization, permissions, hooks, and budgets, and intermediate results stay
inside the script. Only the script's output and return value reach the model.

Small values persist across runs with `store(key, value)` / `load(key)`;
everything else is stateless. A 120-second deadline bounds each run, with 30
seconds of teardown room beyond it. Scripts may not call `run_code`, `eval`,
`workpool`, `completion`, or `wait`. The tool description lists the callable
tools and is rebuilt lazily from the current list; contexts without nested-call
support never register the tool.

Choose by shape, not habit: `eval` for iterative workflows whose state should
survive across calls, and for Python computation; `run_code` for isolated
one-shot orchestration — read many files, filter before results reach context,
aggregate, and return the conclusion in one round trip. Neither surface replaces
the other; both route nested calls through the same authorization path.

## Execution and lifecycle

The kernel emits JSON-line requests containing evaluation IDs and nested call
IDs. The manager routes only requests belonging to active evaluations. Replies
are correlated to both IDs. Saved JS callbacks expire when their evaluation
closes. Kernel timeout or cancellation resets the subprocess.

Nested execution uses `executeToolBatch` with the parent's permission policy,
hooks, event sink, and cancellation, plus the registry's normal argument
preparation and deadlines. Each nested call gets a distinct execution event ID.
Denied calls return error results without executing their target. Nested attempts
consume the same run budget as top-level calls. A nested budget denial stops the
outer run even if JS catches the error. Execution, denial, and failure counts
include nested calls. A terminating
nested tool closes composition and propagates termination to the parent.

Nested calls run serially, including calls submitted with `Promise.all`. Eval is
an exclusive stage in the outer schedule; its child schedule does not reacquire
the outer scheduler slot. Calls to `eval`, `workpool`, `completion`, and `wait`
are rejected to avoid kernel reentrancy.

Limits per evaluation are 32 outstanding calls and 100 total calls. The JS
client limits argument frames to 64KiB, and the manager caps reply frames at
128KiB. Oversized replies return an explicit error; ask tools for smaller or
paginated results. Kernel protocol frames also have their existing byte cap.

Composition retains eval's host-execution model. It is not an OS sandbox; Bun
and host I/O remain available. The local `process` and `require` convenience
shims do not replace authorization or isolation. Tool calls made through the
bridge independently pass harness authorization.

Verification policies receive compact execution evidence from direct and nested
calls, including mutation receipts and explicit failure status. Full nested
results stay inside the kernel and do not become extra conversation messages.
Legacy callers without execution evidence retain transcript-based verification.

## Resource results

Resource URIs identify content and do not dispatch tool calls. Large successful
eval outputs produce a bounded preview and, when artifact storage is initialized,
a `local://` reference plus resource metadata in result details. The read tool
supports paginated access. This is internal metadata, not an MCP `resource_link`
content block in provider messages.

## Validation

Integration tests cover hooks rewriting nested arguments, denied operations,
sequential execution without scheduler deadlock, recursion rejection, parent
cancellation and clean restart, stale callbacks, oversized arguments and replies,
and total call limits. No performance advantage over direct calls is claimed;
latency, task success, model turns, and context bytes still need measurement on
representative workflows.
