# Execution plan — Add om-mockup-prototype mockups for bounded Work Inbox pagination (adopted from PR #10300)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-02 because PR #10300 carried no execution plan.
**PR:** #10300 · **Branch:** `cez/84f2b620` · **Base:** `main`
**Author:** @open-mercato-maintenance — this plan interprets the explicit user continuation request (`add om-mockup-prototype generated mockups`) on top of the author's design-only PR; correct it by editing this file or commenting on the PR.
**Claim-Run:** `dd520e8d-81a2-4ba4-ae66-9bf501c62965` · **Claim-Comment:** `7352131905`

## 🎯 Goal
Add a clickable, commentable `om-mockup-prototype` backend prototype under `.ai/prototypes/work-inbox-bounded-pagination/` illustrating the Work Inbox user stories, Q1–Q4 design decisions, and A1–A10 UI/state coverage from PR #10300, verify it in Chromium via Playwright, and attach rendered screenshots to PR #10300 while keeping the PR strictly design-only.

## Scope
- `.ai/prototypes/work-inbox-bounded-pagination/REQUIREMENTS.md` — story map with role-goal-outcome user stories and acceptance criteria grounded in the PR's spec and current `packages/core/src/modules/workflows/backend/work-inbox/page.tsx`.
- `.ai/prototypes/work-inbox-bounded-pagination/` — generated via `.ai/skills/om-mockup-prototype/scripts/init-mockup.mjs` (`index.html`, `tokens.css`, `components.css`, `screens.css`, `prototype.css`, `prototype.js`, `comments.js`, `README.md`) with 10 stable screens (`s1`–`s10`).
- `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md` — add a pointer to the clickable prototype in the `UI/UX` section and a changelog entry without altering any Phase 0 decision or approval gate.
- PR #10300 — attach browser-verified mockup screenshots via `attach-image-evidence` and post the final resume summary.

## Non-goals
- No production or runtime TypeScript/TSX changes (`packages/` and `apps/` remain untouched).
- No database migrations, schema changes, API edits, or new dependencies.
- No resolving or waiving Phase 0 architecture/contract gates (Q1–Q4 remain `NEEDS HUMAN CONFIRMATION`, readiness remains `no-go` for implementation, and #8165 remains open).
- No editing shared root governance files (`UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, `AGENTS.md`).

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| Goal is to add `om-mockup-prototype` generated mockups to PR #10300 | Explicit user invocation (`https://github.com/open-mercato/open-mercato/pull/10300 add om-mockup-prototype generated mockups`) | high |
| PR #10300 is a design-only PR for bounded Work Inbox pagination (`Refs #8165`) with 3 Markdown docs and no runtime code | `gh pr view 10300`, commit `e4d3117e32`, `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md` | high |
| Repo-local `.ai/skills/om-mockup-prototype/SKILL.md` owns `.ai/prototypes/<slug>/` via `init-mockup.mjs` and `sync-tokens.mjs` | `.ai/skills/om-mockup-prototype/SKILL.md`, `.ai/prototypes/data-sync-retry-resume/`, `.ai/prototypes/sign-in-activity/` | high |
| Existing Work Inbox UI components, filters, status/priority chips, empty states, and i18n copy define the authentic baseline | `packages/core/src/modules/workflows/backend/work-inbox/page.tsx`, `empty-state.ts`, `presentation.ts`, `i18n/en.json` | high |
| All CI checks on `e4d3117e32` passed (`lint`, `ds-lint`, `test`, `guard`, `CodeQL`); no unresolved review comments exist | `gh pr checks 10300`, `list-review-comments`, `list-issue-comments` | high |

## Assumptions
- **Story map placement:** PR #10300's spec lacks formal user-story sections, and `.ai/skills/om-mockup-prototype/SKILL.md` requires user stories before prototyping. Following `.ai/prototypes/data-sync-retry-resume/REQUIREMENTS.md`, we author a companion `REQUIREMENTS.md` inside `.ai/prototypes/work-inbox-bounded-pagination/` derived strictly from the existing spec and UI code so we do not expand the spec's scope or alter Phase 0 gates. Most reversible: reviewers can edit or remove it independently.
- **No silent UI expansion:** The spec's `UI/UX` section states no new rendered UI is authorized in this backend design. The prototype therefore mirrors the existing `WorkInboxPage` anatomy verbatim and surfaces open Q1–Q4 UX/copy implications (such as page-scoped diagnostics copy in Q3 and unsupported-provider degradation in Q2) explicitly in `.notes` callouts and screen 1's decision matrix rather than inventing unauthorized new UI controls.
- **Adoption mode:** Executed in `auto` mode because this is a cockpit task run with an explicit goal provided by the user.

## Risks
- Prototype screens could be mistaken for approved UI redesign or implementation sign-off if not labeled clearly; mitigated by explicit banners/notes stating every Q1–Q4 decision remains an unapproved proposal and keeping PR #10300 design-only.
- `tokens.css` drift against `apps/mercato/src/app/globals.css`; mitigated by generating via `init-mockup.mjs` and verifying with `sync-tokens.mjs --check`.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Design specs and pre-implementation readiness audit for bounded Work Inbox pagination (#8165) — e4d3117e32

### Phase 2: Story map and interactive prototype

- [x] 2.1 Write story map REQUIREMENTS.md and initialize .ai/prototypes/work-inbox-bounded-pagination/ via init-mockup.mjs — 507440ce72
- [x] 2.2 Build interactive screens s1–s10 covering Q1–Q4, A1–A10, role/empty/degraded/error states, and link prototype from spec UI/UX section — 349ac3505b

### Phase 3: Verification, review, and PR handoff

- [x] 3.1 Verify tokens sync, click-through, keyboard navigation, dark/light themes, comments, and storage isolation in Playwright and capture PR screenshots — 349ac3505b
- [x] 3.2 Run docs/prototype validation checks and authoritative om-auto-review-pr pass — 6c204529e4
