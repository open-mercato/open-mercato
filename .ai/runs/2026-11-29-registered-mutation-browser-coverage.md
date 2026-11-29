# Execution plan — Registered mutation browser coverage (adopted from PR #10863)

**Origin:** adopted by `om-auto-continue-pr` on 2026-11-29 for issue #11007.
**PR:** #10863 · **Branch:** `fix/issue-9698-confirmed-mutation-input` · **Base:** `main`
**Author:** maintenance App. This plan preserves the existing repair and its merge hold.

## Goal

Prove that registered mutation defaults, coercion and a non-idempotent transform produce the same approved preview and actual write through the browser approval UI, with unchanged stored input and idempotency on replay.

## Scope

AI Assistant integration tests, their local fixtures, and validation of the existing pending-action repair. Reuse the real prepare/confirm handlers and the repository-managed disposable production application/database.

## Non-goals

New production tool registration APIs, provider calls, unrelated source refactoring, release decisions, removing merge holds, or granting QA/CI waivers.

## Evidence

| Conclusion | Source | Confidence |
| --- | --- | --- |
| Registered schema browser coverage remains missing | #11007 and PR #10863 comment 7209098974 | High |
| Real registered tools and confirmation routes can run against the harness database without a provider | TC-AI-ACTIONS-SCOPE-012 | High |
| Existing production approval cards can mount scoped pending actions | TC-AI-ACTIONS-OWNER-009 | High |
| Preserve source repair and its registered callback input contract | PR #10863 current source and latest source approval | High |

## Assumptions

The operator's repeated autonomous-continuation instruction, after the ownership blocker was explained, authorizes this narrow continuation on the existing PR. The existing assignee and merge hold remain. The authenticated App is unassignable; atomic locks, audited claim comments and verified `in-progress` labels identify this run.

An integration-local browser transport adapter may invoke the real exported confirmation handler in the fixture process so the deterministic registered test tool is visible. It must preserve authenticated request data and execute the real route, rechecks and database writes; it must not fabricate success or denial responses. This avoids a production test registration endpoint.

## Risks

Fixture cleanup must cover pending actions, notifications, attachments, products, users and roles. Record comparisons must distinguish the intended title/version mutation from unrelated columns. The browser adapter's process boundary must be explicit in the evidence. Full validation and independent review remain required before declaring completion.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Existing repair

- [x] 1.1 Preserve preview/handler input contract and scoped confirmation checks — 0166e1e07d2046e85fe978d3043fdc00853b1212

### Phase 2: Registered-schema browser regression

- [ ] 2.1 Explore production approval cards and implement owned registered-tool browser fixtures.
- [ ] 2.2 Verify preview/write equality and idempotent replay with defaults, coercion and a non-idempotent transform.
- [ ] 2.3 Verify schema drift, distinct-actor stale versions, transformed attachment scope and Polish narrow-screen recovery.

### Phase 3: Delivery

- [ ] 3.1 Run targeted integration coverage and the configured validation gate; resolve failures within scope.
- [ ] 3.2 Obtain final independent review using the existing single reviewer task and address findings.
- [ ] 3.3 Update the existing PR evidence, preserve holds, release owned locks and report the result.
