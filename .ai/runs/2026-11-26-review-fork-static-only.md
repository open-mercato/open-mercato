# Keep untrusted PR review off the maintainer runtime

Refs #10683

Backport of PR #10807 (`535dac92b7`) to `release/v0.9.x` (base `640d12336c`).

## Goal

Apply a trust check to Open Mercato's local review workflow before any PR-head checkout or command. Use the GitHub diff and checks for fork or otherwise untrusted heads.

## Scope and risks

Change the tracked review-skill overrides for the Open Mercato repository on `release/v0.9.x`. Unlike `main` and `release/v0.11.x`:

- `.ai/agentic.config.json` on `release/v0.9.x` does not define `automerge.eligibility.excludeAuthorAssociations`, so the override states the default excluded associations (`first-time-contributor`, `outside-collaborator`, `none`) explicitly while still honoring any excluded associations configured in the trusted base checkout.
- `.ai/trackers/github.md` on `release/v0.9.x` does not define `get-pr-author-association`, so the override uses it when present and otherwise instructs reading `headRefOid`, `headRepository`, `baseRepository`, and `authorAssociation` via `gh` and normalizing to lowercase kebab-case (treating `COLLABORATOR` as `outside-collaborator`).

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Defensive review policy

- [x] 1.1 Document the trusted metadata and static-review path in both overrides (backport of #10807)
- [x] 1.2 Verify links, tracker/config alignment on `release/v0.9.x`, and absence of duplicate v0.9.x PRs
- [x] 1.3 Add reproducible trust-preflight evaluation fixtures (`.ai/skills/om-auto-review-pr/evals/pr-trust-preflight.fixtures.json`) and executable regression tests (`scripts/__tests__/pr-review-trust-preflight.test.mjs`) covering trusted, cross-repo, excluded-association, missing-metadata, legacy-tracker, and direct `om-code-review` scenarios
