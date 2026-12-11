# Harness configuration audit

The core execution profile defaults to `minimal`. Embedded autonomous guards and
continuation are enabled only by the `autonomous` profile. This is the default
execution path to preserve; the audit adds no profiles or strategy registry.

## Removed redundancy

Runtime settings updates previously accepted both `guardMode` and
`guardsEnabled`, plus rules for contradictory combinations. Updates now use only
`guardMode: "auto" | "on" | "off"`. `auto` restores default guard behavior;
`on` enables both guards; `off` disables both. The settings UI and cfg:// already
use this path. The duplicate boolean update key is rejected before mutation.

Persisted `guardsEnabled` remains compatible: it is the stored representation
of that tri-state mode, not an additional runtime update control. Independent
duplicate and failure toggles remain because they configure different behaviors.

## Retained controls

| Concern | Default / behavior | Why retained |
| --- | --- | --- |
| Execution profile | `minimal` | Explicitly separates the ordinary loop from embedded autonomous policy |
| Duplicate guard | On within autonomous defaults | Prevents repeated equivalent calls |
| Failure-loop guard | Off within autonomous defaults | Optional protection against repeated failures; independent from duplicate calls |
| Progress stopping | Off | Distinct opt-in heuristic, not a hard execution limit |
| Verified stopping | Off | Explicit request for verification evidence after mutation |
| Continuation | Runtime configuration defaults on, gated by autonomous profile | Bounded unfinished-work and truncated-response recovery |
| Run budgets | Explicit configured limits | Hard provider/tool/token/time limits, shared by composed calls |
| Retry count and delay | Bounded retries with backoff | Transport recovery, separate from deciding whether a completed response needs more work |
| `autoRetryEnabled` | On | Existing name controls compaction on a context-full response; it is not a general retry-policy selector |
| Proactive compaction | On | Reduces context before a request exceeds capacity |
| Compaction `auto` | Default strategy | Cheap recoverable-content reduction, followed by summarization when needed |
| Compaction `llm` | Explicit strategy | Summarizes even when the cheap pass already saved enough |
| Compaction `shake` | Explicit strategy | Recoverable-content reduction without a summarizing model call |
| Compaction `remote` | Explicit strategy | Provider-native compaction |
| Compaction `snapcompact` | Explicit strategy | Local bitmap-frame representation |

The compaction alternatives have distinct implementations in
`packages/log-compaction/src/orchestration/session-compaction.ts` and
`packages/log-compaction/src/engine/compact.ts`. None is an unused alias, so this
audit does not delete them or change their defaults. Duplicate/failure/progress
controls likewise have live consumers in core builtin hooks.

## Artifact ownership

Artifact storage is now owned by each runtime/conversation. The global registry,
initialization phase, reset helper, and forwarding methods are removed. Tools and
resource handlers receive an artifact manager explicitly. A getter supports
conversation switching while idle; operations capture the manager at their start.
Session-local resource paths and IDs no longer depend on another runtime's
initialization order. Artifact files remain durable; shutdown does not delete them.

No improvement in benchmark performance is claimed by these simplifications.
Validation targets isolation, configured behavior, compatibility of persisted
settings, and removal of redundant execution paths.
