# Harness direction for Logician

Research date: 2026-12-12. This is a design comparison based on public primary
sources and the current checkout, not a benchmark ranking. Existing uncommitted
changes are part of the inspected checkout; they are not all changes from this audit.

## What to borrow

| Reference | Documented approach | Implication for Logician |
| --- | --- | --- |
| [Pi coding agent](https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/README.md) | Minimal harness; extensions, skills, templates, SDK, RPC and noninteractive modes; workflows such as subagents are optional | Keep the ordinary coding session small. Add specialized workflows through existing extensions rather than expanding every request. |
| [Pi agent core](https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/agent/README.md) | Explicit message conversion, request preparation, turn finalization, tool events and steering queues | Keep transcript state, model context, and scheduling contracts explicit and independently testable. |
| [Codex noninteractive mode](https://developers.openai.com/codex/noninteractive) | Scriptable execution, JSONL events, final-output capture and structured output | Treat the headless command as a product interface with stable receipts and useful failure diagnostics. |
| [Claude Code architecture](https://code.claude.com/docs/en/how-claude-code-works) | Context gathering, action and verification in an interruptible loop | Optimize for completing and checking real work while remaining easy to steer. |
| [Claude Code best practices](https://code.claude.com/docs/en/best-practices) | Short instructions, discoverable skills, executable checks, deterministic hooks where required | Avoid making every preference a mandatory controller. Use independently observed outcomes to judge completion. |

The linked Pi README now points to earendil-works/pi. This audit used the live
README served at the historical pi-mono URL, not an assumed frozen revision.
Upstream descriptions are evidence of documented behavior, not proof of relative
quality, security or performance.

## What Logician already has

The architecture overview and inspected source already expose most of these
building blocks:

- `packages/log-core/src/execution/agent-loop.ts` and its phase modules own execution.
- `packages/log-core/src/agent/queues/message-queue.ts` owns queued messages;
  `packages/log-core/src/execution/phases/steering.ts` handles in-loop steering.
- `packages/log-runtime/src/application/` composes sessions and capabilities;
  optional workflows live under `packages/log-runtime/src/features/`.
- `packages/log-eval/src/execution/runner.ts` runs independent graders in trial
  workspaces. Reports retain execution and replay modes and provenance.
- `docs/design/harness-improvements.md` records extensive reliability work and
  the remaining live-model validation blocker. Historical scripted tests are
  useful evidence of harness behavior, but cannot establish coding quality.

These observations support improving the existing harness rather than adding a
second orchestration framework. They do not establish feature parity.

## Priorities and acceptance criteria

1. **Establish task-quality evidence.** Run the pinned baseline against a working
   model endpoint, retaining the model, configuration, source revision, fixture
   digests, trajectories and grader outcomes. Compare candidate and baseline on
   the same tasks with equal trial counts. Report per-task success, duration,
   timeouts and tool usage. Separate replay and scripted controls from live
   executions. Do not infer an improvement from a single aggregate percentage.
2. **Measure context efficiency.** On that same task set, compare default tools
   and on-demand discovery, recording initial request size, subsequent request
   size, cache usage when available, successful tool discovery and task outcomes.
   Keep a context reduction only when it preserves task success within the
   uncertainty of the trial sample.
3. **Verify interactive control end to end.** Add a request-level scenario where
   steering arrives during a tool batch. Assert tool-result pairing, which tools
   actually execute, the next request's user instruction and terminal receipt.
   Existing queue and UI tests alone cannot establish the whole behavior.
4. **Measure extension cost and isolation.** Compare startup and first-request
   cost with no optional workflows and with representative extensions. Retain
   real unload/reload and cancellation controls. Add capabilities only when their
   behavior and lifecycle can be tested through the existing extension interface.
5. **Expand realistic tasks after the baseline.** Add multi-file fixes, failed
   tests requiring recovery, long command output, and a compaction/resumption
   task. Protect grader inputs and include false-completion controls. Use held-out
   tasks before claiming general improvement.

For comparisons with external harnesses, hold fixtures, prompts, graders, model
and budgets constant wherever possible. Record mismatches such as unavailable
providers, different model versions or permission policies. Never label those
runs as isolating the harness alone.

## First delivered improvement

The Markdown evaluation report now includes task outcomes separated by execution
and replay mode, plus actionable failed-trial diagnostics: timeout, exit status,
artifact capture and failed grader summaries. It escapes table separators and
newlines and avoids copying full grader evidence into the summary. JSON report
schema and grading behavior remain unchanged.

This improves inspection of existing evaluation evidence; it does not itself
raise the agent's coding success rate. Tests cover repeated trials, mixed modes,
false completion, diagnostic formatting and empty reports.

## Remaining prerequisite

The latest local design record reports unavailable model endpoints. This audit
has not run a live task comparison or rechecked those endpoints. A working model
configuration is necessary for priorities 1 and 2; further scripted passes cannot
replace that evidence. No live task-quality or parity claim is made here.
