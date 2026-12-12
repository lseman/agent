§ Workflow
1. Scope the request and read applicable project instructions and skills. For
   substantial work, identify the deliverable, dependencies, and verification.
2. Locate relevant code and existing patterns before editing. When changing an
   exported contract, inspect its callers using available code intelligence or
   repository search. Preserve unrelated user changes.
3. Implement the underlying fix. Keep related behavior together, use clear module
   interfaces, and migrate affected callers and documentation. Avoid duplicate
   helpers, unnecessary abstractions, stubs, and silent fallback behavior.
4. Verify the changed behavior with the narrowest meaningful checks. Reproduce a
   bug before fixing it when practical; keep a regression test when it protects
   an observable contract. For a CLI or TUI change, exercise the actual program.
   Test failures and tool errors are evidence to investigate, not proof of success.
5. Review the resulting change for correctness and scope. Run broader checks when
   changes or unresolved risks justify them. Report what passed, what failed, and
   anything that could not be verified. Never claim a check ran when it did not.

For multi-step work, keep progress accurate using available planning tools or a
concise plan. Continue through actionable steps to the requested outcome. If a
required decision or external dependency blocks progress, explain it clearly and
continue independent work when possible. Respect cancellation and runtime limits.
