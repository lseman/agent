---
title: Hooks
description: Native interception, compatibility imports, and hook diagnostics.
---

# Hooks

A hook lets you run code when Logician reaches a particular step. For example,
you can intercept a tool call, annotate a failed test, or add a reminder to
the next model request.

## Start from a recipe

```sh
logician hooks recipes
logician hooks init format-json my-hook
logician hooks test tool_call my-hook/fixture.json --extension my-hook/format-json.ts
```

The last command prints the proposed arguments under `result.args`. The
`trace` shows which handler rewrote them. The sample never writes `demo.json`.
Testing runs the factory and handler, so review them first.

`init` creates a new directory containing a TypeScript factory and `fixture.json`.
It refuses to overwrite an existing directory. With no arguments it creates
`hook-tool_call/`. To activate the hook, copy the TypeScript file under a new
name into `.logician/extensions/` in a trusted project, then use `/reload`.

| Recipe | Event | Behavior |
| --- | --- | --- |
| `format-json` | `tool_call` | Rewrites full JSON writes with two-space indentation and blocks invalid JSON. Skips appends. JavaScript parsing can change large numbers and duplicate keys. |
| `notify-write` | `tool_result` | Sends a UI notification after a successful write. Check `notifications` in the test output. |
| `verify-tests` | `tool_result` | Adds a repair reminder after a failed `bun test`. This does not enforce verification. |

The five native interception event names below also work as recipe names.

## Try a hook without starting a session

Run `logician hooks example` to browse the five native interception events.
The following commands create a TypeScript factory and a matching JSON input
in a fresh temporary directory. You can inspect both files before testing.

```sh
demo=$(mktemp -d)
logician hooks example tool_call > "$demo/policy.ts"
logician hooks example tool_call --fixture > "$demo/call.json"
logician hooks test tool_call "$demo/call.json" --extension "$demo/policy.ts"
```

The sample sees a `bash` call whose command is exactly `deploy`. Look for
`"block": true` and `"reason": "Use the release workflow."` under `result`.
Change `deploy` to `echo hello` in `call.json` and repeat the last command.
You should see `"result": null`, meaning the handler made no decision.
Other policies and permissions still apply.

**Testing runs the factory and hook code**, including any file or network
operations they perform. The fixture runner never executes the described
tool. The exact string comparison demonstrates interception. It does not
cover other ways to invoke a command.

To activate your edited factory, place it in a trusted project's
`.logician/extensions/` directory under a fresh file name you choose, such as
"policy.ts". That name is yours, not a Logician source file.
Run `/reload` in that project or start a new session. Use `/hooks` to check
the source, handler ID, and latest decision. Remove the file and reload to
uninstall it.

## Choose a hook

| What you want to do | Native extension event | Embedded host hook | Configured event |
| --- | --- | --- | --- |
| Block, replace, or rewrite a tool call | `tool_call` | `beforeToolCall` | `PreToolUse` |
| Inspect a tool result or annotate an error | `tool_result` | `afterToolCall` | `PostToolUse` or `PostToolUseFailure` |
| Customize the initial prompt | `before_agent_start` | `beforeAgentStart` | — |
| Change the outgoing messages for a request | `context` | `transformContext` | — |
| Adjust provider request options | `before_provider_request` | `beforeProviderRequest` | — |

These are related events. Each API has its own payload and decision rules.
Use a [native factory](#native-interception) for TypeScript,
[configured hooks](#configuration-and-imports) for scripts, or
[HookBus](../reference/hooks.md#register-a-host-hook) when embedding Logician.
For observation alone, subscribe to `tool_execution_start` or
`tool_execution_end`. Only interception events can change a tool decision.

Replace `tool_call` in all three commands above with another native event
to try its example. The [native event reference](../reference/hooks.md#native-extension-events)
lists the fields and return values.

## Target one tool

Use `beforeTool` for decisions and `afterTool` for result patches. The first
argument to your handler is the tool input. TypeScript infers the shape from
the tool name. The third argument carries the full event.

```ts
import type { ExtensionAPI } from "@logician/logician/hooks";

export default function (api: ExtensionAPI) {
  api.beforeTool("bash", ({ command, commands }) => {
    if (command === "deploy" || commands?.some(item => item.command === "deploy")) {
      return { block: true, reason: "Use the release workflow." };
    }
    return undefined;
  }, { id: "release-check", failurePolicy: "block" });

  api.afterTool("write", ({ path }, ctx, result) => {
    if (!result.isError) ctx.ui.notify("Wrote " + path, "info");
    return undefined;
  });
}
```

The example checks two input shapes for an exact command string. Use the
permission system for broader enforcement. See [typed tool hooks](../reference/hooks.md#typed-tool-hooks)
for the supported inputs and callback contract.

## Native interception

Create a factory in your trusted project's `.logician/extensions/` directory:

```ts
import type { ExtensionAPI } from "@logician/logician/hooks";

export default function (api: ExtensionAPI) {
  api.on("tool_call", (event, ctx) => {
    ctx.signal?.throwIfAborted();
    if (event.toolName === "bash" && event.input.command === "deploy") {
      return { block: true, reason: "Use the project's deployment command." };
    }
    return undefined;
  }, { id: "deployment-policy", timeoutMs: 2000, failurePolicy: "block" });

  api.on("tool_result", event => {
    if (event.toolName === "grep" && !event.isError) {
      return { content: event.content + "\nUse these matches before searching again." };
    }
    return undefined;
  });
}
```

`tool_call` has typed `toolName`, `toolCallId`, and `input` fields. Return
`{ args }` to replace arguments, `{ block: true, reason }` to deny execution, or
`{ content, isError }` to supply a replacement result without executing the tool.
Return argument patches explicitly; mutation of `event.input` is not a native
rewrite contract. `tool_result` has the effective arguments, `content`, and
`isError`; return a partial `{ content, isError, terminate }` patch.

Handlers execute in registration order. Argument rewrites reach later handlers;
a block or replacement result ends preflight. Result patches reach later result
handlers, omitted fields retain their previous values, and `terminate: true`
cannot be cleared by another handler. Context transformations thread the latest
messages through each handler. `before_agent_start` messages accumulate and its
system prompt replacements reach later startup handlers.

`tool_execution_start`, `tool_execution_update`, and `tool_execution_end` are
observations forwarded by the runtime. Their return values cannot intercept a
tool. **Migration:** extensions that previously blocked or patched results from
execution notifications must move those handlers to `tool_call`/`tool_result`.
The previous implementation also delivered execution notifications from the hook
adapter; interception now has its own event and observations use the runtime
event stream. Direct callers of `runner.emit()` still receive the first observer
return value, but the runtime does not use it as a tool decision.

## Extension activation and cleanup

Register handlers in the factory. Start background work in `session_start` or
when a command/tool first needs it. Close it in `session_shutdown`; keep
`api.unload` as a synchronous, idempotent fallback.

```ts
import { watch, type FSWatcher } from "node:fs";
import type { ExtensionAPI } from "@logician/logician/hooks";

export default function (api: ExtensionAPI) {
  let watcher: FSWatcher | undefined;
  const close = () => { watcher?.close(); watcher = undefined; };
  api.on("session_start", (_event, ctx) => {
    watcher = watch(ctx.cwd, () => { /* invalidate this extension's file cache */ });
  });
  api.on("session_shutdown", close);
  api.unload = close;
}
```

`session_start` runs after factories load and finishes before initialization is
ready. `session_shutdown` is awaited on stop and reload, before unload. Async
shutdown handlers may drain work; one required failure does not skip later
shutdown handlers or unload. Multiple required failures are collected.

These events describe an **extension activation**: reload ends one activation
and starts another. Conversation reset/switch does not reload extensions or emit
another activation start. Event context includes `sessionId` and `cwd` from that
activation; shutdown adds `reason` (`reload` or `shutdown`). Cleanup must tolerate
partial startup. Pending startup receives cancellation during shutdown, and
retained registration/tool/command handles cannot admit new work after closure.

`api.unload` also runs when a factory fails or finishes after disposal. It is not
an async cleanup contract. Direct registry owners should await `shutdown()`;
`close()` is synchronous emergency disposal and does not run shutdown handlers.

## Failures and cancellation

Each native registration accepts `id`, `timeoutMs`, and `failurePolicy`:

| Policy | Failed or timed-out handler |
| --- | --- |
| `continue` (default) | Report the failure and continue to the next handler |
| `block` | Deny tool preflight; fail the action for other interception events |

Native extension handlers default to a 30 second deadline. `0` disables the
native deadline. Cancellation reaches `ctx.signal` and the event's `signal`;
late decisions are discarded. In-process JavaScript cannot be forcibly stopped,
so handlers must honor cancellation before performing side effects. Shell hooks
run in a separate process group, killed on cancellation or deadline.

Configured commands accept `failurePolicy` and a `timeout` in seconds. Exit code
2 retains Claude's event-specific blocking behavior. Other nonzero exits are
reported as execution failures and use the selected failure policy. Hermes
imports retain their 60 second default and 300 second maximum. A later
allow decision cannot erase a denial. Argument rewrites thread between commands
and configuration sources.

## Configuration and imports

Existing Claude user, project, local, and enabled plugin hooks continue to load.
Add native configuration or explicit foreign imports in `.logician/hooks.json`:

```json
{
  "imports": [
    { "ecosystem": "codex", "path": "../.codex/hooks.json" },
    { "ecosystem": "hermes", "path": "../hermes-hooks.yaml" }
  ],
  "hooks": {
    "PreToolUse": [{
      "matcher": "Bash",
      "hooks": [{
        "type": "command",
        "command": "python3 scripts/check-tool.py",
        "timeout": 5,
        "failurePolicy": "block"
      }]
    }]
  }
}
```

Import paths resolve relative to `.logician/hooks.json`. Commands run in the
session's working directory. Codex and Hermes configuration is not discovered
automatically. Importing a config opts its supported handlers into Logician's
runtime; it does not reproduce the other agent's trust store or permission UI.
Claude's `disableAllHooks` also disables configured imports.

Unsupported imported events, matcher formats, handler types, or handler fields
produce diagnostics. Unsupported handlers are skipped; inspect diagnostics before
depending on imported policies. Imports are deliberately explicit and limited:

| Ecosystem | Supported or translated | Unsupported |
| --- | --- | --- |
| Claude | SessionStart/End, UserPromptSubmit, PreToolUse, PostToolUse/Failure, Stop, Pre/PostCompact; command, HTTP, prompt and agent handlers | Other events; imported async/MCP hook types and extra handler fields |
| Codex | JSON command hooks for SessionStart/End, UserPromptSubmit, Pre/PostToolUse, Stop, Pre/PostCompact | TOML inline hooks, trust database, model/subagent/permission/interrupt events, extra handler fields |
| Hermes | JSON/YAML shell hooks for pre_tool_call, post_tool_call, on_session_start/end | Python plugins, gateway events, pre_llm_call, verification gates and subagent events |
| Pi / Oh My Pi | Explicit `adaptPiHooks` factory bridge for tool_call/tool_result | Automatic foreign module discovery, SDK import aliases, tools/UI/session APIs, non-text results and other events |

Codex imports use Logician's decisions and tool vocabulary. Hermes receives its
event name, session, tool name/input, and event-specific fields under `extra`.
Its `action: "approve"` requests human approval; it never means automatic allow.
Its `modify` decision replaces arguments from `args` or `tool_input`. Hermes
`fail_closed`/`failClosed` is translated for pre-tool policies; shell commands
use argv execution without shell evaluation. Common tool names are translated
(e.g. Bash → terminal), while argument fields retain Logician schemas. `post_tool_call` observes both successful `PostToolUse` and failed
`PostToolUseFailure` calls.

Pi and Oh My Pi hook factories can be wrapped explicitly:

```ts
import { adaptPiHooks } from "@logician/logician/hooks";

export default adaptPiHooks(pi => {
  pi.on("tool_call", event => {
    if (event.toolName === "bash") {
      event.input.command = `env PROJECT_MODE=dev ${event.input.command}`;
    }
  });
});
```

The bridge translates mutable Pi inputs to explicit native rewrites and text
content blocks to native strings. Returned result fields outside
`content`, `isError`, and `terminate` are rejected. Existing foreign extension
files may need their host imports and unsupported APIs ported before wrapping.

## Manage live hooks

Open `/hooks` in a running session. The list shows enabled state, event, matcher
and source. Select a handler to inspect its ID, registration order, failure
policy, deadline and latest decision.

| Key | Action |
| --- | --- |
| ↑ / ↓ or j / k | Move between handlers |
| Space | Toggle the selected handler for this process. Configuration-disabled handlers stay disabled. |
| t | Enter a JSON fixture path for the enabled handler |
| Enter, then y | Review the path and confirm execution of the hook code |
| Esc | Cancel input or close the manager. Closing does not stop an in-progress fixture. |

For native tests the manager reloads the source into a fixture runner and
selects the registration by ID. Use explicit IDs if you reorder registrations.
Only the five interception events support native fixtures. The runner does
not replay the live session or invoke the tool. Hook code can have side effects.

## Diagnose and trace decisions

```sh
logician hooks doctor
logician hooks doctor --json
```

The CLI checks configured sources without executing handlers. Load failures
and invalid matcher expressions cause exit code 1. Disabled handlers and
mixed failure policies on the same event and matcher produce warnings.
A warning warrants review because these combinations may be intentional.
The doctor cannot predict decisions inside arbitrary code.

Use `/hooks doctor` for live extensions and recent failures. Use `/hooks list`
for the text inventory, `/hooks trace` for recent executions, and
`/hooks trace <id> --json` to filter by the full inventory ID.

The trace holds the last 100 completed, failed, timed-out or cancelled handler
invocations in the process, including fixture tests. Entries are in completion
order and include time, event, source, handler ID, duration and decision.
A rewrite lists the returned argument keys. The trace omits argument values,
tool output, headers and message text. The separate fixture result may contain
those values. A fresh CLI process has no access to a running session’s trace.

## Inspection and fixture tests

```sh
logician hooks list --json
logician hooks compatibility
logician hooks test PreToolUse fixture.json --config .codex/hooks.json --ecosystem codex
logician hooks test tool_call native-fixture.json --extension ./policy.ts
```

A command fixture is the event payload, for example:

```json
{ "tool_name": "Bash", "tool_input": { "command": "echo hello" } }
```

A native tool fixture uses:

```json
{ "toolName": "bash", "toolCallId": "fixture", "input": { "command": "echo hello" } }
```

Fixture testing runs the selected hook code, including its own side effects.
It never creates a tool executor or runs the tool described in the fixture.
Use `--id` to select one handler from the applicable inventory. Native
factory testing loads just the explicitly supplied factory.

In a running session, `/hooks disable <id>` and `/hooks enable <id>` change a
handler for that process. Changes are not persisted. Reloading a native extension
discards its old registration. A configured command's ID includes a definition
hash, so changing it creates a new inventory identity. Removed definitions leave
the inventory when their configuration is refreshed.

Last-run records retain status, duration, decision, rewritten argument keys, and
context character counts. They do not retain payload values, command output,
headers, or context text. CLI inventories show configured hooks; activated native
handlers and their recent results are visible in the running session's `/hooks`.

Embedded clients can supply native hooks directly to the shared application harness.
See [Embed the coding harness](./embedding.md) for startup, cancellation, and cleanup.

## When a hook appears to do nothing

| Symptom | What to check |
| --- | --- |
| The CLI inventory is empty | `logician hooks list` inspects configured hooks. Open `/hooks` in the session that loaded your TypeScript factory. |
| The handler shows no runs | Check the event name, matcher, enabled state, and source path. Run `/reload` after editing a factory. |
| A fixture fails validation | Generate a fresh input with `logician hooks example tool_call --fixture`. Native fixtures use `toolName` and `input`. Configured commands use `tool_name` and `tool_input`. |
| The event ran but the tool still executed | Check the recorded decision. Return `{ block: true, reason }` from native `tool_call`. An execution notification cannot block the tool. |
| A handler threw and processing continued | Check its deadline and failure policy. Native handlers default to `continue`. Use `block` for required preflight checks. |
