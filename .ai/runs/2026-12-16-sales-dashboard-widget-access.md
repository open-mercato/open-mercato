# Enforce sales dashboard document permissions

## Goal

Align authorization for the New Orders and New Quotes dashboard widgets with the corresponding sales document read permissions.

Source doc: .ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md

## Scope

Update the Sales-owned route and widget metadata and cover the permission combinations using the existing dashboard and sales authorization mechanisms. Preserve the existing route URLs, response schemas, widget IDs, and ACL feature IDs.

## Implementation Plan

### Phase 1: Authorization and coverage

1. **1.1 Align both widget and API feature gates.** Keep the dashboard and widget grants and require the matching document read grant using existing conjunctive feature checks.
2. **1.2 Cover the authorization change.** Verify both metadata declarations and exercise the real endpoints with explicit scoped roles.

### Phase 2: Verification

1. **2.1 Verify the patch and obtain independent review.** Run the configured validation gate and targeted authorization tests, then record the review outcome.

## Risks

Custom roles using the widgets should have their corresponding document read grants reviewed by an administrator. Default sales roles already have the applicable grants. The row-level authorization and organization-scope checks continue to apply.

## Progress

PR: #12812

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Authorization and coverage

- [x] 1.1 Align both widget and API feature gates. — 6180ba32f4a9
- [x] 1.2 Cover the authorization change. — 6180ba32f4a9

Explicit organization selection uses its own document grants. The follow-up and its regressions landed in `b3685f4387ef`.

### Phase 2: Verification

- [ ] 2.1 Verify the patch and obtain independent review.
