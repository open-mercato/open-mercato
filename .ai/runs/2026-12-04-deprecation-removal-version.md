# Require a removal version on every new deprecation

## Goal
Make deprecated code findable by release: every new `@deprecated` tag states `earliest-removal=X.Y.Z`, and CI enforces it.

## Scope
- `BACKWARD_COMPATIBILITY.md` Deprecation Protocol step 2
- `scripts/check-deprecations.mts`, tests, allowlist of older tags
- First step of the CI `lint` job
- Marker added to tags that already name a removal version (comments only)

Non-goals: removing deprecated code, dating tags with relative or missing windows, a post-release job.

## Implementation Plan
Phase 1: check, rule, CI step and markers.

## Risks
- Moving or rewording an allowlisted tag fails the check until it gets a version.
- Open PRs that add undated tags (#11582, #11616) need the marker, or `main` turns red after both merge.

## Progress

PR: #11686

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Deprecation removal version

- [x] 1.1 Add the check, the rule, the CI step and the markers — 7294c51f5b
