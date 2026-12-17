# Update Vite for Dependabot alert 630

## Goal

Resolve Dependabot alert 630 (GHSA-p4f5-76q4-ffq7, CVE-2026-140097) in the root Storybook development dependency.

## Scope

Update the exact Vite pin in the root manifest and regenerate its Yarn lockfile entries with Yarn 4.17.1 and the five-day publication age gate. Validate how Storybook uses the pinned package. Additional dependency upgrades and application code are outside this run's scope.

## Implementation plan

### Phase 1. Upgrade and verify resolution

1.1 Resolve Vite 8.2.6 and verify the installed dependency graph against the alert's affected range.

### Phase 2. Verify and review

2.1 Run the configured validation gate and the Storybook build and smoke checks.
2.2 Record independent review of the final change.

## Risks

The registry returns 404 for the first patched version, 8.2.5. Vite 8.2.6 is the next published patch in the same minor and updates its Rolldown dependency. Storybook build and smoke checks cover the consumers of both.

## Progress
PR: #12937

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Upgrade and verify resolution

- [x] 1.1 Resolve Vite 8.2.6 and verify the installed dependency graph against the alert's affected range. — 378a2f501f

### Phase 2: Verify and review

- [ ] 2.1 Run the configured validation gate and the Storybook build and smoke checks.
- [ ] 2.2 Record independent review of the final change.
