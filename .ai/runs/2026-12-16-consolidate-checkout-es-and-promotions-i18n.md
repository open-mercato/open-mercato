# Execution Plan: Consolidate Checkout Spanish & Promotions Audit Translations

Source doc: `.ai/specs/2026-05-26-missing-translations-audit-and-remediation.md`
Engine: om-auto-create-pr (steps: 6, --loop: no)

## Goal

Combine the two remaining translation-only open PRs (#6899 and #12263) into a single clean PR against `main`, preserving `Co-authored-by` attribution for both original authors (`@etor6233` and `@pidubiel`), resolving conflicts against `origin/main`, updating the i18n value baseline, and verifying via validation gate, `om-auto-review-pr --autofix`, and `om-auto-qa-pr`.

## Scope

- **Checkout Spanish translations (from #6899 by `@etor6233`, Refs #2077)**:
  - `packages/checkout/src/modules/checkout/i18n/es.json` (381 translated/corrected values preserved alongside the 10 keys added on `main`).
- **Promotions audit action labels (from #12263 by `@pidubiel`, Closes #12081)**:
  - `packages/promotions/src/modules/promotions/i18n/{de,es,ko,pl}.json`
  - `packages/core/src/compat/locales/promotions/{de,es,ko,pl}.json`
  - `packages/promotions/src/modules/promotions/__tests__/i18n-audit-labels.test.ts`
- **i18n baseline**:
  - `scripts/i18n-baseline.json` updated via `yarn i18n:check-values --update-baseline`.
- **Non-goals**:
  - No runtime code, API, schema, or UI component changes.
  - Do not re-add `scripts/i18n-values-allowlist.json` entry already present on `origin/main`.

## Implementation Plan

### Phase 1: Consolidate translation changes with author attribution

1.1 Apply PR #6899 Spanish checkout translations merged cleanly with `origin/main` (crediting `@etor6233`).
1.2 Apply PR #12263 promotional code audit action translations, compat mirrors, and unit test (crediting `@pidubiel`).

### Phase 2: Baseline update & validation

2.1 Regenerate `scripts/i18n-baseline.json` via `yarn i18n:check-values --update-baseline` and run targeted i18n + unit tests.
2.2 Run the configured validation gate (`validation.commands`).

### Phase 3: PR lifecycle, review & QA

3.1 Refresh PR body, normalize labels, close superseded PRs #6899 and #12263 linking this PR, and run `om-auto-review-pr --autofix`.
3.2 Run `om-auto-qa-pr` browser verification and attach visual evidence.

## Risks

- `scripts/i18n-baseline.json` can drift if `main` merges other i18n changes concurrently; regenerate cleanly against latest `origin/main`.
- Self-authored PR cannot be self-approved via GitHub review API (`review-pr --approve` rejects self-approval); `om-auto-review-pr` will surface this limitation honestly while posting the complete review report.

## Progress
PR: #12767

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Consolidate translation changes with author attribution

- [x] 1.1 Apply PR #6899 Spanish checkout translations merged with origin/main — 2ddd48a577
- [x] 1.2 Apply PR #12263 promotions audit action translations, compat mirrors, and unit test — 8a678c612e

### Phase 2: Baseline update & validation

- [x] 2.1 Update scripts/i18n-baseline.json and run targeted i18n and unit tests — b0052aca7c
- [x] 2.2 Run configured validation gate — b0052aca7c

### Phase 3: PR lifecycle, review & QA

- [x] 3.1 Refresh PR body, normalize labels, close #6899/#12263, and run om-auto-review-pr --autofix — completed
- [x] 3.2 Run om-auto-qa-pr browser verification and attach evidence — PASS (7/7)
