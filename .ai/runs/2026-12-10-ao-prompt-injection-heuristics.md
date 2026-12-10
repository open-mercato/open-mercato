# Tune `promptInjection.ts` heuristics (financial FP reduction + PL/DE/ES patterns)

## Goal

Eliminate false-positive blocks on ordinary business emails mentioning financial or state-changing verbs in `packages/enterprise/src/modules/agent_orchestrator/lib/guardrails/promptInjection.ts` while expanding deterministic `instruction_override`, `role_impersonation`, and manipulative `tool_directive` detection to Polish, German, and Spanish alongside English using strictly linear-time (ReDoS-safe) regexes.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/guardrails/promptInjection.ts`:
  - Gate financial/state-changing `tool_directive` matching on manipulation/directive context (co-occurring `instruction_override`/`role_impersonation`, direct AI/assistant vocative or meta-instructional framing, or explicit review/verification-bypass phrasing).
  - Add Unicode diacritic-folding normalization (`NFKD` + combining-mark strip + `ł/Ł→l`, `ß/ẞ→ss`) so PL/DE/ES words match reliably with or without diacritics and ASCII word boundaries work cleanly.
  - Add ReDoS-safe linear-time `instruction_override`, `role_impersonation`, and `tool_directive` patterns for PL, DE, and ES alongside EN, and tighten horizontal-whitespace matching (`[ \t]*`) in line-anchored role headers.
  - Make `symbolDensity` Unicode-letter-aware (`[\p{L}\p{N}_\s]`) so diacritics in PL/DE/ES prose are not miscounted as markup symbols.
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/guardrails-prompt-injection.test.ts`:
  - Add comprehensive true-positive tests (EN/PL/DE/ES instruction override, role impersonation, and contextual financial tool directives), false-positive tests (benign EN/PL/DE/ES customer emails covering refunds, payouts, wire transfers, claim approvals, and account deletion), redaction-safety checks across all languages, and linear-time ReDoS regression tests.
- Re-verify `packages/enterprise/src/modules/agent_orchestrator/__tests__/integrity-untrusted-inputs.test.ts`.

### Non-goals

- Implementing `pii` or `moderation` evaluators.
- Modifying `data/validators.ts`, `guardrailService.ts`, database schema, API routes, or UI components.
- Changing exported signatures, `INJECTION_RULE` identifiers, score thresholds, or pointer-only `evidence` formatting.

## Implementation Plan

### Phase 1: Prompt-injection detector heuristics
- Step 1.1: Refactor `promptInjection.ts` to gate financial/state-changing `tool_directive` matches on manipulation/directive context, add NFKD diacritic-folding normalization, add ReDoS-safe EN/PL/DE/ES patterns for `instruction_override`, `role_impersonation`, and `tool_directive`, and make `symbolDensity` Unicode-letter-aware.

### Phase 2: Regression test coverage
- Step 2.1: Expand `guardrails-prompt-injection.test.ts` with EN/PL/DE/ES true-positive, benign business false-positive, pointer-only redaction, and adversarial ReDoS-safety test suites, and verify `integrity-untrusted-inputs.test.ts`.

### Phase 3: Verification and PR delivery
- Step 3.1: Run full configured validation gate (`validation.commands`).
- Step 3.2: Refresh PR body, apply normalized SDLC labels, run `om-auto-review-pr --autofix`, post summary comment, and promote draft PR to ready.

## Risks

- Over-tightening financial `tool_directive` could miss standalone imperative attacks if they lack an explicit override verb; mitigated by keeping three distinct high-precision manipulation gates (co-occurring override/impersonation, direct AI/assistant vocative or meta-directive phrasing, and verification/review-bypass phrasing).
- Multilingual regexes on natural customer prose could trigger false positives if control-plane nouns are too broad (e.g. bare "previous" matching "previous invoice" or bare "system" matching "billing system"); mitigated by requiring explicit control-plane nouns for PL/DE/ES overrides and avoiding ambiguous nouns like bare `system`/`model`/`agent` in standalone financial addressees.

## Progress

PR: #12215

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prompt-injection detector heuristics

- [x] 1.1 Gate financial tool directives and add ReDoS-safe PL/DE/ES patterns in promptInjection.ts — 3a14993712

### Phase 2: Regression test coverage

- [x] 2.1 Add EN/PL/DE/ES true-positive, false-positive, redaction, and ReDoS tests — ed5e511965

### Phase 3: Verification and PR delivery

- [x] 3.1 Run full configured validation gate — verified locally (all 9 gate commands passed: build:packages 82/82, generate 1/1, i18n checks 3/3, typecheck 82/82, yarn test 81/81 under en_US.UTF-8, build:app 1/1)
- [x] Post-review fix: exclude Unicode combining marks (`\p{M}`) from symbolDensity and add NFD test — cd00332229
- [x] 3.2 Finalize PR, run om-auto-review-pr, and promote draft to ready — PR #12215 reviewed, labeled, and promoted to ready
