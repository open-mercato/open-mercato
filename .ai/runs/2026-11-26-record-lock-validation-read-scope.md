# Authorize record-lock validation reads

## Goal

Apply the shared target read policy before the validation endpoint returns record-lock information.

## Scope

Use the shared target read policy in [#10626](https://github.com/open-mercato/open-mercato/pull/10626) and cover the validation endpoint independently. [#10797](https://github.com/open-mercato/open-mercato/pull/10797) landed this work on the #10626 branch.

## Implementation Plan

Gate validation on the request's resolved organization scope and the shared target read check. Preserve the existing response for authorized requests. Add route and integration coverage for allowed and denied callers.

## Risks

The combined change requires review and validation on the #10626 head after reconciliation with `main`.

Source doc: .ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md

## Progress

PR: #10626 (includes the stacked change from #10797)

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Authorization

- [x] 1.1 Enforce target read access before validation. — 578d1fc0d1
- [x] 1.2 Add endpoint regression coverage. — 578d1fc0d1
- [ ] 1.3 Validate and review the change.

The base reconciliation preserves tenant-scoped settings, scoped audit history, and the reviewed Sales version header. Local validation passed 128 tests across 12 focused suites, the package build, generation, and the enterprise type check. Fresh review, human QA, and hosted CI evidence remain pending.
