# Check literal paths in Money checker fixtures

Source doc: .ai/specs/2026-10-22-money-value-object.md

## Goal

Compare literal file paths in the Money checker's CLI output tests. CodeQL flagged two assertions that partially escaped paths before interpreting them as regular expressions.

## Scope

- Use literal comparisons in the advisory output and remote default branch fixtures in `scripts/__tests__/money-check-new-code.test.mjs`.
- Keep the Money checker's production code, command interface, and dependencies outside this change.

## Implementation Plan

1. Add path punctuation to both flagged fixture cases and confirm the old assertions fail.
2. Compare the output literally and verify both cases pass.
3. Run the configured validation gate and record its results.

## Risks

The assertions must still check the expected file, line, and rule. Fixture names with brackets test that the paths are interpreted literally.

## Verification

- Local runner with Yarn 4.17.1. All nine configured commands passed in order, including both package builds, generation, the three translation checks, typechecking, workspace tests, and the app build.
- Both bracketed fixture cases failed under the old assertions. All 33 focused tests, fixture syntax and lint, and template parity passed after the change.
- GitHub CodeQL reported two matching results in the fixture on the base commit (analysis `2345981848`) and zero on the fixed PR head `265c0a728c` (analysis `2346711290`).

## Progress

PR: #11980

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fixture assertions

- [x] 1.1 Cover path punctuation in the flagged fixtures — 2b274baae0
- [x] 1.2 Compare the output with literal paths — 2b274baae0

### Phase 2: Validation

- [x] 2.1 Run the configured validation gate — 265c0a728c
