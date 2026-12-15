# Harness contract review — 2026-12-14

Reviewed the current working tree at HEAD `35978dec`, including the existing
uncommitted architecture and hook changes. This checks execution contracts and
documentation; it is not a coding-quality comparison with other agents.

## Direction

| Reference pattern | Logician's implementation | Practical limit |
| --- | --- | --- |
| [Codex: shared harness and client protocol](https://openai.com/index/unlocking-the-codex-harness/) | Terminal and headless entry points use `createAgent`; client contracts expose execution, conversation control, notifications, and retained-event replay. | The interface is in-process. It is not Codex App Server or a network RPC transport. |
| [Claude Code: explicit lifecycle and decision contracts](https://code.claude.com/docs/en/hooks) | Typed preflight/result hooks, per-handler deadlines, failure policies, diagnostics, and explicitly scoped compatibility imports. | Compatibility covers the documented subset, not every Claude event, handler type, or permission behavior. |
| [Pi: native extension lifecycle and interception](https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/extensions.md) | Native factories, ordered tool interception, activation startup/shutdown, reload, and unload cleanup. | `adaptPiHooks` is a hook bridge, not the full Pi SDK or UI/session interface. |

Keep one execution mechanism and explicit adapters. Additional orchestration
layers are not needed for these contracts.

## Findings repaired

1. **Startup prompts disappeared after a tool turn.** Live configuration snapshots
   replaced the effective run prompt with the configured base prompt. Snapshots
   now retain both concepts. Unchanged host configuration preserves assembled
   context and startup overrides; deliberate host changes still refresh. Overrides
   do not mutate host configuration or automatically carry into the next run.
2. **Policy registration was not atomic.** A duplicate later handler could leave
   earlier handlers installed. A failed bundle now rolls back its own additions.
3. **Native activation events were declared but never emitted.** Registry startup
   now awaits `session_start`. Stop/reload close admission and await
   `session_shutdown` before unload. Shutdown attempts later handlers even after
   a required failure, and unload still runs. Pending startup receives cancellation.
4. **Documentation described nonexistent APIs and obsolete interception.** Removed
   priority, bus-wide timeout/error-mode, and `HookBus.observe()` examples. Execution
   notifications are passive; `tool_call`/`tool_result` perform native interception.
   Host and extension vocabularies, deadline defaults, prompt lifetime, activation
   lifetime, compatibility limits, and cleanup now have explicit descriptions.

The public interactive client also exposes existing read-only event snapshots,
sequence cursors, and replay subscriptions. The minimal headless contract remains
small. Documentation navigation includes Hooks and Embed the Harness.

## Verification

- Full `bun run ci`: type checks, lint/ratchet, formatting, dependency checks,
  documented source paths, 2,351 Bun tests, and 53 Node workflow tests passed.
- Scripted harness smoke: 10/10 expected outcomes matched.
- Documentation build passed. VitePress reports its bundle-size advisory.
- Regressions reproduce prompt loss and partial policy installation before the
  repairs. Coverage also checks deliberate prompt refresh, run isolation, public
  replay, startup/shutdown ordering, reload, cancelled startup, and cleanup failure.
- GitNexus change analysis returned neither partial nor truncated results. Its
  CRITICAL assessment spans the combined dirty tree, including pre-existing work.
  The index is dated December 12 and keyword search is degraded; source inspection
  and executable regressions supply the current-tree evidence, including new files.

Logs: `/tmp/logician-hook-audit-final-ci.log`,
`/tmp/logician-hook-audit-final-smoke.log`, and
`/tmp/logician-hook-audit-final-docs.log`.

## Remaining product decisions

Native provider protocols, a remote client transport, and session-wide operating
system isolation remain separate work. Hook deadlines bound waiting; JavaScript
handlers must cooperate to stop their underlying side effects. Native activation
identity is not a conversation-switch event. Live held-out coding trials are
still required before making capability or superiority claims.
