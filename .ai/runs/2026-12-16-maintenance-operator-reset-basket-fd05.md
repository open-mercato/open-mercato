# Operator-reset maintenance basket

Status: complete
Source doc: .ai/specs/2026-12-15-destructive-database-reset-confirmation.md
Source PR: #12629 at a3d3590a81d26d1462bd3875ec997690a2a3d80c
Source author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
Source author date: 2026-12-15T01:11:42+01:00
Claim-Run: fd05b1c4-3ff5-4a90-acec-6c22b6e8bba2

## Goal and scope

Consolidate #12629 into a current-main draft, preserve source authorship and #11154 relationship, repair inherited Redis-selection and locale-order defects, and perform three scoped review/autofix and real CLI QA rounds. Preserve newer initialization/encryption/provider safeguards. Only source CLI/launcher/template/docs/tests and this run plan are in scope. #12712 remains excluded pending parent ownership decision. No parent regression/security changes.

## Implementation plan

1. Port the source implementation with author/date and source-SHA provenance, excluding the identical already-merged spec.
2. Repair confirmed data-loss/confirmation defects and add focused regression coverage.
3. Run three review/autofix and bounded live CLI QA cycles with temporary fixtures. Document exact CI, runtime and human gates.

## Risks and retained decisions

- Unattended reinstall now requires --yes. Existing spec/upgrade note documents this, but an explicit core-team compatibility/security-exception route remains unresolved. No waiver is invented. Draft must not be made ready by this run.
- Human QA remains requested for destructive operations. Disposable fixtures/services only; no developer DB, shared Compose data or environment changes.
- Full-repository builds/types/tests prohibited by lean task order; scoped tests/types and exact-head GitHub checks only. Parent resources are busy.
- Per-app infrastructure defaults are explicitly deferred by source spec. #12712 work is neither absorbed nor completed. Source issue #11154 and original #12629 remain open for parent's final decisions.

## Progress

PR: #12866

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Credited port

- [x] 1.1 Port current source onto fresh main preserving credits and safeguards — 19e6eba120

### Phase 2: Defect repair

- [x] 2.1 Verify Redis database selection before cleanup and sort CLI locales — bff841df98

### Phase 3: Review and runtime evidence

- [x] 3.1 Review/autofix and live CLI QA round one — Review CHANGES REQUESTED; 8/8 live CLI probes PASS
- [x] 3.2 Review/autofix and live CLI QA round two — Review CHANGES REQUESTED; 7/7 live CLI probes PASS
- [x] 3.3 Review/autofix and live CLI QA round three — Review CHANGES REQUESTED; 8/8 live CLI probes PASS
- [x] 3.4 Publish exact evidence and retain draft for parent validation — Parent artifact operator-reset-basket.md; draft retains compatibility/CI/typecheck/human-QA gates

## Validation and handoff

- Code evidence head: ae2ecb1b2161e134f69cdaa6f0de2d6dff722e32 (final follow-up changes this plan only).
- Actual review/autofix reports: [round 1](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6378751666), [round 2](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6378812606), [round 3](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6378820971). All COMMENT author-run reports with CHANGES REQUESTED disposition, not independent approvals. Remaining compatibility/validation blockers cannot be waived by this run.
- 23/23 actual CLI reset-surface probes passed across 3 rounds on positively identified disposable PostgreSQL16/Redis7 + real PTYs. Reinstall resets and empty migrations completed; empty-module app bootstrap later fails, so full-app initialization is not claimed. Greenfield --yes/-y completed with exit 0.
- Narrow local fallback, Node24.22.3 with read-only parent dependency reuse and worktree source mappings: 77 reset/db tests + 120 CLI tests + 28 launcher tests + 38 standalone setup tests = 263 passed. Initial unmapped Jest attempts failed on unbuilt scheduler exports; temporary source mappings fixed test resolution. All five CLI dictionaries sorted and contain all seven reset keys; git diff --check passed.
- CLI package typecheck FAILED because reused workspace declarations are incomplete (bootstrapDemoOwner and provider exports; downstream search typing errors). No broad builds/types/tests ran. Hosted test check deliberately rejects draft PRs before running tests; required-check API 404, so CI is not green and no required-check waiver is inferred.
- Task-owned disposable containers/anonymous image volumes are removed before settle; exact cleanup evidence in parent report. No developer services or .env touched. Source #12629 and issue #11154 stay open; #12712 excluded. Parent owns final compatibility decision, independent review, human QA and ready/closure transitions.

All checked Progress items record work performed, not readiness. Status remains in-progress due the unresolved gates above.

## Autonomous continuation — 2026-12-17

Operator explicitly authorizes revising the original immediate mandatory-consent design to use the ordinary compatibility protocol. This supersedes the unresolved waiver/draft-only instructions above for this continuation; no emergency exception is claimed.

Claim-Run: e807cfa8-cccb-4213-9d58-73255ba1cc1e
Claim-Comment: 7806699932
Claim-Lock-SHA: 3c47265b65b5eb9d6a4dc3db82568ce067ff6e8f
Starting exact PR head: 0b171f95f1558992f56398ac56801fdd0c6cae8e

### Decisions and timeline

- Keep legacy non-TTY `mercato init --reinstall` working throughout 0.12.x, with a localized deprecation warning printed before mutation. The CLI package currently targets 0.12.0. Earliest removal is 0.13.0, after at least one minor bridge release; a future removal change must verify that release happened and include its own removal note. No version/time switch silently removes support.
- Keep exact-name interactive consent and explicit `--yes` unchanged. Keep encryption/ephemeral ownership checks, active npm queue guard, schema-qualified PostgreSQL reset and selected logical Redis database/prefix safeguards. Greenfield's existing `--yes` / `-y` requirement remains.
- Deprecate the narrow legacy helper with `@deprecated` / `earliest-removal=0.13.0`; document operator/client migration, residual unattended reset risk, and the authorized spec revision. Do not waive compatibility, review, CI or human QA.
- Preserve all source and later commits. Retain issue #11154 relationship and defer per-app defaults per existing spec. Do not backport this minor-cycle behavior revision automatically.
- Use current-head GitHub checks; commissioned focused units/strict affected-source types and three actual isolated service/PTY QA rounds supply fresh change-specific evidence. No broad local gates. Full app/artifact coverage is either exercised or precisely disclosed.

### Phase 4: Compatible continuation

- [x] 4.1 Land deprecation bridge, source regressions, docs/spec/upgrade migration and inherited review fixes. — 21f799ea60
- [x] 4.2 Run focused units and strict source types with exact commands/results. — 205 CLI/reset/db + 28 launcher + 38 template = 271 tests; strict CLI source types (192 files) passed; commands/logs in continuation Assets.
- [x] 4.3 Complete substantive review/autofix and real CLI/service QA round one. — [COMMENT review](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6391919798); [7/7 actual live probes](https://github.com/open-mercato/open-mercato/pull/12866#issuecomment-7807134509); code2d81b263f6
- [x] 4.4 Complete substantive review/autofix and real CLI/service QA round two. — [COMMENT review](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6391929758); [7/7 actual live probes](https://github.com/open-mercato/open-mercato/pull/12866#issuecomment-7807159079); code2d81b263f6
- [x] 4.5 Complete substantive review/autofix and real CLI/service QA round three. — [COMMENT review](https://github.com/open-mercato/open-mercato/pull/12866#pullrequestreview-6391943820); [7/7 actual live probes](https://github.com/open-mercato/open-mercato/pull/12866#issuecomment-7807180519); code2d81b263f6
- [x] 4.6 Publish current evidence, normalize labels/body, account for and close superseded #12629 when justified; stop own resources and release claim last. — all final evidence published; #12629 closed with credits and branch retained; task-owned services removed. Metadata normalization and exact-SHA claim release are the finalization transaction recorded in outcome/Assets.

### Live-harness isolation correction

The first preliminary harness linked the shared dependency tree into the temporary app; its symlinked core package made createResolver choose the shared checkout for generator output. Actual database/Redis reset connections stayed on the disposable fixtures, but the generator isolation/full-init statements were invalid. Shared tracked git status is clean, .env mtime unchanged; ignored generated artifacts were refreshed and are not blindly reverted while other tasks are active. Parent notified.

Preliminary native reviews/QA were explicitly marked superseded on the PR and do not count toward the three final rounds. The corrected harness has no app dependency link and asserts actual source resolver standalone mode, exact temporary appDir and zero modules BEFORE any invocation. Final rounds run at this corrected code; the production compatibility bridge is unchanged.


## Continuation result (supersedes historical gates above)

- Verified production-code/live-harness head: 2d81b263f69888002a7cffc0619cae48b35e161f. This final follow-up changes the tracked plan/spec compliance report only.
- 271 distinct narrow tests and strict192-file CLI source types passed; help123 tests passed again after its autofix. No broad gate, diagnostic suppression or dependency install.
- Three final substantive source COMMENT reviews and three **fenced** actual CLI/service/PTY rounds passed21/21. Preliminary symlink-escaped fixture reports are explicitly invalidated and excluded. Corrected source resolver is asserted standalone/exact temporary appDir/zero modules before every round.
- All six final PostgreSQL/Redis containers and their new anonymous volumes are independently verified absent. Preliminary fixtures were also removed; no task-owned process, server or browser remains. Shared tracked git status is clean and its .env mtime unchanged; preliminary generator refresh of ignored shared artifacts was reported to parent and not blindly reverted.
- Original #12629 source a3d3590a81 is accounted by credited cherry-pick19e6eba120, preserved bot author/date/source SHA and later history; source closed as superseded, branch retained. Replacement carries Closes #11154; issue stays open until merge.
- Ordinary 0.12.x deprecation bridge resolves the prior immediate non-TTY contract break. Earliest removal0.13.0 remains conditional on a minor bridge release having shipped; future mandatory consent is separately documented, no automatic cutoff/waiver.
- Explicit limit: actual fenced empty-module fixture reaches reset, generation and empty migrations, then bootstrap fails (undefined constructor). Full application initialization, real enabled-module graph and compiled distribution remain unverified. Hosted current-head CI and independent approval still control merge; human QA flags remain. No merge or QA/review waiver is claimed.
