# Goal: make Logician a polished everyday coding agent

Status: active

Current priority: **validate and improve the Oh My Pi SnapCompact port in Logician**.
The core port is implemented; [results and limits](docs/snapcompact-port-results.md)
record fidelity checks, model recall failures, and source recovery.
Follow [the port goal and acceptance criteria](docs/snapcompact-port-goal.md)
before resuming general interface and workflow polish.

Improve Logician overall, especially its terminal interface, daily workflow, and
agent harness. Use [Microsoft FreeHand](https://github.com/microsoft/FreeHand)
as a reference for simplicity, responsive interaction, and a small understandable
runtime. Evaluate ideas against Logician's actual users and supported models.

## Product direction

- Keep the conversation and draft central. Favor whitespace, clear typography,
  and restrained color over boxes, repeated labels, and decorative lines.
- Preserve the user's latest input preferences: simple horizontal separators
  above and below the input, the “Send” heading, and no corner decorations or
  multiline side rails.
- Surface details when useful: activity while running, errors when they happen,
  measured usage, attachments, and delivery modes that change message behavior.
- Make typing, streaming, scrolling, interrupting, and resuming feel dependable.
- Keep the harness small and inspectable. Add machinery only to solve an observed
  problem; validate prompt and context changes with the configured model.
- Preserve sessions, drafts, user edits, headless behavior, and existing workflows.

## Milestones in priority order

### 1. Cohesive terminal interface

- [x] Add simple composer separators above and below; keep side rails removed.
- [x] Restore the default “Send” heading, following the user's latest preference.
- [x] Confirm selected completions before executing input.
- [x] Find commands by description when no command prefix matches.
- [x] Show measured context percentage when space permits.
- [ ] Review the whole screen together: welcome, transcript, thinking, commands,
  errors, composer, completions, attachments, and footer.
- [ ] Simplify repeated chrome and excessive blank space while retaining the
  delivery mode heading.
- [ ] Make tool progress and completed command groups easy to scan; keep failures
  discoverable when ordinary output is collapsed.
- [x] Keep active commands visible in collapsed groups; fold successful commands
  after completion and retain failed or interrupted command details.
- [x] Click tool summaries to reveal a list, then expand individual tools
  independently. Preserve the draft and viewport while browsing tool output.
- [x] Simplify the welcome screen by removing its enclosing box while retaining
  workspace, model, session, and help information.
- [ ] Make light and dark themes consistent across controls and menus.

Acceptance: inspect actual terminal renders at narrow and wide widths, short
heights, multiline input, and both themes. Drafts remain readable while replies
stream. Existing terminal behavior checks pass. Update the real terminal preview.

### 2. Smooth everyday workflow

- [ ] Exercise starting, continuing, searching, switching, and forking sessions;
  remove unnecessary steps and confusing feedback.
- [ ] Review file references, pasted text, images, external editing, command
  selection, and keyboard hints as one input workflow.
- [ ] Make steering, queueing, taking back a message, and interruption clear and
  predictable, including while a tool is running.
- [ ] Improve recovery messages for unavailable models, failed connections,
  missing files, and editor failures, with an actionable next step.
- [x] Show connection and retry states, bound retry waits, honor Retry-After,
  and time out stalled streams without replaying tools. Keep cancellation immediate.

Acceptance: walk through realistic tasks without losing drafts, attachments,
pending messages, or conversation history. Exercise interruption and resume.

### 3. Reliable, understandable harness

- [x] Add optional experimental SnapCompact-style bitmap compaction, with exact
  source archives, recent tool exchanges, summary fallback, and provider rollback.
  Keep text summarization as the default: our renderer failed all three initial
  exact-value checks; actual Oh My Pi rendering passed on the same Qwen endpoint.
- [x] Compare against the actual upstream SnapCompact package and add a reproducible
  exact-value recall diagnostic. Upstream 19.8.6 scored 3/3 versus our renderer's
  0/3 on two generated inputs.
- [x] Port Oh My Pi's applicable SnapCompact rendering and archive pipeline into
  Logician; validate against actual package output and the live Qwen endpoint.
  Core port verified; continuing quality work is the current priority. See
  docs/snapcompact-port-goal.md and docs/snapcompact-port-results.md.
- [ ] Build a repeatable compaction recall/task benchmark and model-specific
  rendering profiles before recommending bitmap archives for everyday use.
- [x] Implement a native MCP tools client for stdio and Streamable HTTP, following
  the user's request. Keep the SDK only for independent development tests.
- [x] Compare the current shell, context, prompt, and metering behavior with
  FreeHand; record concrete gaps before changing architecture. See
  [the source review and proposed increments](docs/freehand-review.md).
- [ ] Audit cancellation, command timeouts, process cleanup, tool result pairing,
  interrupted streams, and session recovery.
- [ ] Verify context editing and compaction preserve the current objective,
  constraints, recent work, and complete tool exchanges.
- [ ] Keep usage honest: distinguish measured values, estimates, and unavailable
  information. Preserve stable text and JSONL behavior.
- [x] Add a repeatable coding-task evaluation runner with fresh workspaces, fixed
  settings, independent graders, repeated trials, and saved metrics. See
  [the evaluation guide](docs/coding-evaluations.md). Offline verification is separate
  from live model task-quality evidence.
- [ ] Evaluate prompt or context-policy changes on repeatable coding tasks using
  the same model and settings; record success, failures, requests, tokens, and
  elapsed time. Retain changes based on evidence.

Acceptance: meaningful regression checks cover changed lifecycle behavior. Live
model checks are reported separately from offline tests; no unverified claims of
better task quality, latency, or cost.

## How to work toward this goal

Ship coherent, reviewable increments and update this checklist with evidence.
Complete the current SnapCompact port priority first. Afterward, prioritize
interface work, then workflow friction, then remaining harness changes.
Use FreeHand as a design reference rather than a requirement for feature parity.
Browser and desktop interfaces are future candidates, not requirements for these
milestones.

Preserve unrelated working changes. Follow AGENTS.md graph analysis requirements
before code edits and commits. Run checks appropriate to each change; use the full
suite for shared runtime changes. Do not commit, publish, or install changes as an
implicit part of this goal.

## Baseline from this conversation

- Full suite after the initial interface pass: 239 tests passed; Ruff passed.
- After the composer cleanup and “Send” removal: 55 interface tests passed;
  relevant Ruff checks and `git diff --check` passed.
- After the welcome and active-command visibility improvements: 241 tests passed;
  Ruff and `git diff --check` passed. Regenerated and visually inspected the
  100-column terminal preview.
- After the native MCP client: 281 tests passed, including 40 native protocol
  tests and existing SDK-server interoperability checks. Ruff, diff, and lockfile
  checks passed. Discovery, calls, and cleanup also passed in an isolated
  production environment with no MCP SDK installed.
- After optional bitmap compaction: 303 tests passed, including 22 new compaction
  and capability checks. Ruff and diff checks passed. Live dense-page recall on
  the configured Qwen endpoint failed 3/3 values with our renderer; upstream later
  passed the same check. The current native strategy remains experimental and
  disabled by default. See docs/snapcompact-comparison.md for the comparison.
- Existing working changes span the harness, sessions, settings, and interface;
  these are not all changes made for this goal.
- After the Oh My Pi core port: 329 Python and 12 Rust tests passed. All nine
  renderable reference cases matched decoded pixels; two additional cases
  matched refusals. Three live Qwen seeds scored 6/9 for both the port and
  upstream. A source-recovery continuation recovered 4/4 exact values.

The fixture continuation comparison in docs/snapcompact-port-results.md scored
4/4 in each of two runs per variant. The experimental hybrid skipped retrieval
once, with inconsistent token savings. Keep summary as the default.

Next increment: expand live recall and coding-continuation checks, using the
pinned upstream renderer as the comparison. The core port matches its tested
pixels and outputs; both still misread some exact values on Qwen. Keep summaries
as the default and investigate model profiles and reliable source recovery.
