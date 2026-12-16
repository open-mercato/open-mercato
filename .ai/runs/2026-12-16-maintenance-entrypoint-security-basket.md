# Maintenance entry-point security basket

Status: in-progress
Engine: om-auto-create-pr (steps: 6, --loop: no)

## Goal

Consolidate exactly #12824 and #12838 on current main, retaining original authorship and complete functional changes, while keeping originals open until three review/autofix and QA rounds actually pass.

## Scope

- Both existing page proxies and their shared proxy request-gate tests.
- Enterprise SSO transaction advisory-lock execution and its five affected tests.
- This plan only; no parent regression-basket commits.

Base: b977c1dbac276db2ac4804731390f1a18bacd508 (origin/main at preparation).
Sources: #12824 at 8ade73e382623fa54ea56edc6bfdce985adf173f; #12838 at e235ea200d3656c64c345819fe6dce7f702d7ea4.
Both original commits are authored by open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>; cherry-pick with source trailers preserves credit.
Source doc: .ai/specs/2026-12-10-guided-tours-module.md
Related contracts: .ai/specs/enterprise/2026-11-26-sso-verified-email-domains.md and .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md.

## Implementation Plan

### Phase 1: Preserve both fixes

1.1 Publish this plan as a watchable draft PR.
1.2 Carry #12824 with original authorship and source reference.
1.3 Carry #12838 with original authorship and source reference.

### Phase 2: Scoped verification and handoff

2.1 Run focused proxy/CSP/SSO tests, scoped typechecks and review the current-main diff.
2.2 Complete three actual current-head independent review/autofix and live QA rounds.
2.3 Record current-head CI and release claims, retaining a draft while verification remains blocked.

## Risks and non-goals

Browser QA mode is pending on the parent. Do not boot an environment, use a visible browser, or duplicate that question. Live embedding (approved origin success, disallowed origin rejection, nonce rendering), deployed PostgreSQL concurrency, and three complete review/QA rounds remain required. Prior source approvals and author test claims do not transfer. The preparer cannot approve its own PR with its author identity; do not publish a native review under another identity. No children are authorized. Full repository validation is outside the task's lean scope; run only relevant tests and scoped typechecks and disclose missing generated/declaration prerequisites. No dependencies, migration, reset, public contract changes, source declaration changes, merge into main, force push, branch deletion, or original closure.

## Progress

PR: #12854

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve both fixes

- [x] 1.1 Publish this plan as a watchable draft PR. — 5179b15b56
- [x] 1.2 Carry #12824 with original authorship and source reference. — 2ccb6c990a
- [x] 1.3 Carry #12838 with original authorship and source reference. — e0eff9c710

### Phase 2: Scoped verification and handoff

- [x] 2.1 Run focused proxy/CSP/SSO tests, scoped typechecks and review the current-main diff. — evidence below
- [ ] 2.2 Complete three actual current-head independent review/autofix and live QA rounds.
- [ ] 2.3 Record current-head CI and release claims, retaining a draft while verification remains blocked.

## Preparation evidence

Runner: local. Reused main checkout dependencies through ignored symlinks; native Jest configs map tested workspace sources into this worktree.

- Changed SSO suites: 5 suites, 50 tests pass using enterprise native Jest configuration.
- Both proxies: 15 tests pass using app native Jest configuration.
- Existing shared CSP policy: 24 tests pass using shared native Jest configuration.
- Existing guided-tour config: 7 tests pass using guided-tours native Jest configuration.
- Scoped ESLint on all nine changed TypeScript files: exit 0, with a Pages-directory discovery warning. `git diff --check`: pass.
- Scoped enterprise TypeScript: exit 1, 15 diagnostics, missing workspace provider declarations and resulting implicit types (event transport, Meilisearch, pgvector, memory/Redis rate-limit providers).
- Scoped app TypeScript: exit 1, 158 diagnostic lines, missing generated registries and workspace declarations plus dependent type errors. Neither typecheck is green. No diagnostic names either changed production file.
- Initial root Jest attempt failed before assertions with TS5011 rootDir; a temporary config then exposed an incorrect root alias. Native package configs pass and no repository test configuration was changed.
- Both source production files and the proxy test had identical pre-change blobs on selected main and source parents. Cherry-picks required no conflict resolution; production diff is exactly the original intended fix.
- Source inspection found no additional code defect: both flags and exact-origin resolver stay unchanged; request and response nonce CSP remain identical. Installed MikroORM EntityManager.execute forwards getTransactionContext(); SSO config/domain lock keys and order remain unchanged.

## Remaining gates

0/3 complete independent review/autofix rounds and 0/3 live QA rounds. Source inspection is author evidence, not an independent approval. The PR author and current CLI identity are both pkarw, so no native self-review is posted. Draft PRs are skipped by the installed triage skill; current-head review-start triage is not asserted. A suitable independent reviewer and current-head triage remain required.

Browser QA mode remains pending on the parent. No environment, database service or browser was started. Live checks must prove approved-host framing, non-allowlisted-origin refusal, nonce-rendered content, and SSO transaction lock retention/release plus concurrent ownership conflicts. Use exact OM_INTEGRATION_SPECS filtering when the authorized native environment is available.

Hosted CI run 49874036892 on implementation head 0430f214fe398c61c932d8920d8f80d51769977d failed solely at the explicit draft guard: “Draft pull request: CI does not run on drafts. Mark the PR ready for review to run the checks.” Do not promote or waive it during this preparation. Final-head checks remain to be verified after authorized promotion. Original PRs remain open; no source claim, assignee, label, branch or review was changed.

## Autonomous continuation: strict affected-source TypeScript

Both strict affected-source checks now pass (exit 0): the monorepo + standalone proxy files together, and SsoConfigService separately, including their transitive imports. Temporary configurations extend the repository tsconfig.base.json, retain strict checking, disable emit/incremental writes, and resolve every installed workspace package to this worktree's src using actual package.json names. No ambient stubs, relaxed diagnostics, or source edits were used. The SSO transitive graph required apps/mercato/.mercato/generated/web-research-adapters.generated.ts; generated it with the repository's generateWebResearchAdapters({resolver:createResolver(process.cwd()),quiet:true}), then mapped @/.mercato/* to this worktree's real generated directory. The generated registry/checksum remain ignored and are not committed.

Commands: `timeout 180 node_modules/.bin/tsc --project /tmp/entrypoint-proxy-scoped-tsconfig.json` and `timeout 180 node_modules/.bin/tsc --project /tmp/entrypoint-sso-scoped-tsconfig.json`. Both output no diagnostics. This is affected-source validation; the earlier native package typecheck failures and whole-gate limits remain explicitly disclosed. No code change means the existing 96 passing tests still apply.

The parent environment hold and no-further-children instruction remain in force. Parent was notified through the task inbox of the scoped improvement and outstanding independent review/QA coordination. No environment was started and no readiness/review/QA waiver was inferred from the autonomous nudge.
