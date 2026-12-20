# Goal: port Oh My Pi SnapCompact into Logician

Status: core port implemented and verified; broader recall/continuation quality work remains active.

See [implementation and verification results](snapcompact-port-results.md).

Port the working SnapCompact implementation from Oh My Pi into Logician's
compaction pipeline. This goal concerns SnapCompact and the supporting archive,
rendering, and provider behavior, rather than a wholesale port of the Oh My Pi
application.

The result must preserve the details responsible for readable output. A bitmap
approximation with similar dimensions is insufficient. Retain Logician's Python
application and existing sessions, configuration, CLI, text summarization, and
headless behavior. Document any native component or runtime dependency needed by
the port before introducing it.

## Evidence and reference

Use the actual `@oh-my-pi/snapcompact` 19.8.6 package as the initial executable
reference. Pin the corresponding source revision and native dependencies before
porting; the existing local checkout is a different revision. Preserve required
upstream licenses and attribution for adapted code and font assets.

The [existing comparison](snapcompact-comparison.md) reproduced these results on
the same configured Qwen endpoint with two generated inputs:

- Plain text: 3/3 exact values.
- Current Logician renderer: 0/3.
- Actual upstream renderer: 3/3.

A temporary larger-font Pillow approximation scored 2/3. These probes motivate a
faithful port; they are not sufficient evidence of general compaction quality.

## Implementation milestones

- [x] Pin and inventory the upstream renderer, normalization, model/provider
  shape resolution, reading guide, archive planner, tests, and font dependencies.
- [x] Record the port design, including the rendering implementation and dependency
  choices. Prefer reusing proven native components where that preserves fidelity.
- [x] Port text normalization and conversation serialization, including role
  boundaries, tool calls/results, newline markers, and explicit truncation rules.
  Keep the original serialized source recoverable.
- [x] Port font selection and glyph coverage checks, including Unicode/CJK
  handling and fallback when a single usable font cannot cover the transcript.
- [x] Port glyph metrics, scaling, baseline placement, spacing, antialiasing,
  palette handling, and frame pagination. Verify against actual upstream frames.
- [x] Port applicable model/provider profiles, image detail hints, and host resize
  constraints through the actual provider request. Avoid model-name guesses that
  silently select untested profiles.
- [x] Adapt image, token, source, and payload budgets to Logician. Separate archive
  page budgets from ordinary draft attachment limits where necessary. Ensure the
  more readable, larger-frame-count layout can make useful compaction progress.
  Any omissions must be explicit and recoverable from durable history.
- [x] Integrate archive reconstruction, verbatim text edges, reading instructions,
  repeated compaction from source, switching back to summaries, and persistence
  across resume/fork. Preserve recent complete exchanges and the current request.
- [x] Preserve cancellation, concurrent context edits, fallback, and provider
  rejection rollback. Prevent repeated no-progress or rejected-image loops.
- [x] Update configuration, command feedback, documentation, and the comparison
  diagnostic around the final implementation.

## Acceptance criteria

1. Run the port and the pinned actual upstream renderer on identical generated
   inputs. Verify normalization, selected profiles, glyph coverage, pagination,
   and image request metadata. Explain any intentional rendering differences.
2. Repeat exact-value recall on the configured Qwen endpoint across multiple
   seeds and positions. Include code identifiers, paths, punctuation, line numbers,
   and structured tool output in addition to prose. Record incorrect answers and
   abstentions; do not infer quality from image acceptance.
3. Compare plain text, the port, and upstream using the same requests and model
   settings. Record measured tokens and frame counts separately from estimates.
   Include full continuation requests with retained recent context.
4. Exercise long-session continuation and repeated compaction, including context
   pressure, source recovery, original images, resume/fork, cancellation, external
   edits, and model/provider rejection. Verify actual budget progress.
5. Pass relevant regression checks, the full Python suite, lint, and diff checks.
   Validate any added native component with its own relevant checks. Keep live
   model evidence separate from offline test results.
6. Keep `summary` as the default until evidence supports recommending the port.
   A successful three-value smoke test alone does not satisfy this goal.

## Working rules

Follow the repository's graph-impact requirements before code edits and graph
change analysis before commits. Preserve unrelated working changes. Ship and
verify coherent increments, updating this checklist with evidence. Do not commit,
publish, or change the user's installed Logician as an implicit part of this goal.

Next action: broaden recall and real coding-continuation evaluation, tune explicit
model profiles, and keep summaries as the default while exact image recall remains
unreliable. Applicable port scope and deliberate host adaptations are recorded in
the results report; the entire OMP provider catalog and foveated planner are not
part of this core implementation.
