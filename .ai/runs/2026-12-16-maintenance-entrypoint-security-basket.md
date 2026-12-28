# Maintenance entry-point security basket

Status: complete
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

### Phase 3: Stabilize reported CI

3.1 Carry the independently reviewed calendar assertion correction while retaining target-organization label and old-event isolation checks.
3.2 Validate this port and publish current-head CI evidence; keep registry401/429 failures and pending hosted gates unwaived.

## Risks and non-goals

- CI follow-up: Calendar’s unchecked-view precondition can contradict URL-restored or retained Agenda state. The fix waits for actual target-organization data and then excludes the previous event. Docker registry401/429 failures are a separate unresolved prerequisite; no skip, retry, credential or workflow-policy change is included.

The parent accepted managed ephemeral QA under the documented autonomous default. The independent continuation completed all requested automated rounds on its own exact-head production app and disposable PostgreSQL. This preparation introduces no dependency, migration, reset, public contract or source declaration changes. No base merge, history rewrite, branch deletion or personal human-QA waiver is authorized. Full repository tests/typecheck remain outside the operator lean scope; hosted checks and ordinary independent approval still govern merge.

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

## Verified automated review and QA

Independent continuation e8ab67f1, separate from the preparer, completed three explicit source-review/autofix passes and three real live QA executions at f1e4a1e35cd56451643e807fa6bcffe94ca4ac91. No source fixes were needed. The reviewer used the author account and posted COMMENT, not a fabricated native self-approval. Each round passed 14 native SSO tests with no skips/flakiness, five headless browser checkpoints, and real PostgreSQL locking/ownership races. Screenshots and evidence are published:

- Round 1: https://github.com/open-mercato/open-mercato/pull/12854#issuecomment-7783178518
- Round 2: https://github.com/open-mercato/open-mercato/pull/12854#issuecomment-7783257881
- Round 3: https://github.com/open-mercato/open-mercato/pull/12854#issuecomment-7783347129

The production app built successfully with immutable current-lock assets, Node 24, Playwright 1.62.1 and headless Chromium 149. Cold and warm deep readiness passed. Each round verified allowed/refused framing, nonce response/rendered-script parity and reload, hydrated toggle, 404, Polish mobile shell, native authority/tenant checks and actual built SsoConfigService races with one verified claim and generic 409 loser. Current-lock 96 scoped tests, strict affected-source types and lint pass. The supported CI flag skips Next's duplicate whole-app typecheck, not the strict changed-source graphs. Earlier native package type failures remain historical prerequisite limits.

Parent independently inspected the source diff, original authors/trailers, three native result JSONs (42 executions, zero skips/flaky/unexpected), browser observations/screenshots and empty owned-process/container cleanup. Its earlier targeted SSO validation also passes. No executable change followed the tested head; this final commit updates only the plan.

Hosted test still reports the deliberate draft guard before promotion; fresh reported checks remain unwaived. No whole-repository test/typecheck gate or native independent approval is claimed. Protected needs-human-qa remains pending. Ready promotion is for maintainer review, not merge. Original source closure is supersession by the credited replacement, not a statement that it has merged. Runtime emitted QueryIndexScopeError during fixture hard-deletion despite passing assertions; no changed-line cause is established and it remains disclosed for follow-up.

All continuation-owned app/worker/browser/embedding processes and disposable databases stopped; recorded process/container lists are empty and ports closed. Parent releases only its own chain claims during finalization.

## Autonomous continuation: strict affected-source TypeScript

Both strict affected-source checks now pass (exit 0): the monorepo + standalone proxy files together, and SsoConfigService separately, including their transitive imports. Temporary configurations extend the repository tsconfig.base.json, retain strict checking, disable emit/incremental writes, and resolve every installed workspace package to this worktree's src using actual package.json names. No ambient stubs, relaxed diagnostics, or source edits were used. The SSO transitive graph required apps/mercato/.mercato/generated/web-research-adapters.generated.ts; generated it with the repository's generateWebResearchAdapters({resolver:createResolver(process.cwd()),quiet:true}), then mapped @/.mercato/* to this worktree's real generated directory. The generated registry/checksum remain ignored and are not committed.

Commands: `timeout 180 node_modules/.bin/tsc --project /tmp/entrypoint-proxy-scoped-tsconfig.json` and `timeout 180 node_modules/.bin/tsc --project /tmp/entrypoint-sso-scoped-tsconfig.json`. Both output no diagnostics. This is affected-source validation; the earlier native package typecheck failures and whole-gate limits remain explicitly disclosed. No code change means the existing 96 passing tests still apply.

This scoped improvement preceded the independent continuation above. The preparer did not start an environment; the authorized continuation subsequently completed the managed live rounds. No personal QA waiver or native approval was inferred.

## Progress

PR: #12854

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve both fixes

- [x] 1.1 Publish this plan as a watchable draft PR. — 5179b15b56
- [x] 1.2 Carry #12824 with original authorship and source reference. — 2ccb6c990a
- [x] 1.3 Carry #12838 with original authorship and source reference. — e0eff9c710

### Phase 2: Scoped verification and handoff

- [x] 2.1 Run focused proxy/CSP/SSO tests, scoped typechecks and review the current-main diff. — evidence below
- [x] 2.2 Complete three actual current-head independent review/autofix and live QA rounds. — f1e4a1e35cd56451643e807fa6bcffe94ca4ac91 (tested functional head; three PR evidence comments below)
- [x] 2.3 Record current-head CI and release claims, retaining a draft while verification remains blocked. — parent finalization; automated verification complete, human QA and hosted checks retained

### Phase 3: Stabilize reported CI

- [x] 3.1 Correct calendar scope assertions without requiring a transient view reset. — 44a78379a562884ebdcf99b38ec44907c8f87429 (reviewed source5737eb0062; port patch/author/date match, scoped types and one-test native collection pass; live CI remains pending)
- [ ] 3.2 Validate and publish current-head CI evidence without waiving infrastructure failures.
