# Execution plan — core built-in reference resolvers

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md

## Goal

Provide built-in `agentReferenceResolver:<module>.<entity>` resolvers for the core ERP/CRM modules (`customers`, `sales`, `catalog`, `business_rules`), each registered in its own module's `di.ts`, enforcing tenant/organization scoping, soft-delete filtering, batched lookups, and RBAC principal authorization (fail-closed without leaking existence), and document the complete shipped catalog in `reference-checks.mdx`.

## Context

PR #8251 introduced the `reference_exists` output-integrity rule and the shared `AgentReferenceResolver` contract in `@open-mercato/shared/lib/ai/referenceResolver`. PR #11420 added the first production resolver (`attachments.document_section`), leaving core ERP/CRM entities without built-in resolvers. This run ships the eight core resolvers requested across `customers`, `sales`, `catalog`, and `business_rules` without introducing any dependency from `@open-mercato/core` or `@open-mercato/shared` on `@open-mercato/enterprise`.

## Scope

- `packages/shared/src/lib/ai/entityReferenceResolver.ts` (new): reusable server-side `createEntityReferenceResolver` factory + `resolveReferencePrincipalSubject` + `isCanonicalUuid` helper built strictly on `@open-mercato/shared/lib/ai/referenceResolver` and `findWithDecryption`, plus unit tests.
- `packages/core/src/modules/customers/`: `lib/referenceResolvers.ts` (`customers.company`, `customers.person`, `customers.deal`), wired in `di.ts`, with unit + DI tests.
- `packages/core/src/modules/sales/`: `lib/referenceResolvers.ts` (`sales.order`, `sales.quote`), wired in `di.ts`, with unit + DI tests.
- `packages/core/src/modules/catalog/`: `lib/referenceResolvers.ts` (`catalog.product`, `catalog.variant`), wired in `di.ts`, with unit + DI tests.
- `packages/core/src/modules/business_rules/`: `lib/referenceResolvers.ts` (`business_rules.rule` resolving by UUID `id` or `ruleId` code with `rule.updatedAt.toISOString()` version), wired in `di.ts`, with unit + DI tests.
- Decoupling verification: ensure zero `@open-mercato/enterprise` imports in all added core/shared files and resilience when optional modules are disabled.
- Documentation & spec: update `apps/docs/docs/framework/ai-assistant/reference-checks.mdx` with the complete built-in resolver catalog and append a changelog entry to `.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md`.

## Non-goals

- No imports from `@open-mercato/enterprise` in `@open-mercato/core` or `@open-mercato/shared`.
- No database migrations or schema changes, and no cross-module ORM relations.
- No changes to `packages/shared/src/lib/ai/referenceResolver.ts` contract types or `attachments.document_section` / `agent_examples.support_policy` resolvers.
- No changes to `referenceExists.ts` runtime rule behavior.

## Risks

- **Existence oracle:** A caller without the entity's view feature (or with no principal / out-of-org scope) must receive `not_found` without querying the entity table or leaking version tokens. Mitigated by authorizing via `rbacService.userHasAllFeatures` before running any entity query and failing closed when no principal is present.
- **PostgreSQL UUID parse errors (`22P02`):** Malformed or non-UUID hallucinated IDs passed to `id: { $in: ... }` would fail the whole batch query. Mitigated by filtering IDs against a canonical lowercase UUID pattern before hitting the database (and only querying `ruleId` for non-UUID strings on `business_rules.rule`).
- **Awilix injection mode compatibility:** Core modules may be registered in containers using either `PROXY` or `CLASSIC` injection mode. Mitigated by using `asScopedService` in every `di.ts` registration and testing both `createScope()` and `InjectionMode.CLASSIC`.

## Implementation Plan

### Phase 1: Shared entity reference resolver helper

1.1 Add `createEntityReferenceResolver` and principal/UUID helpers in `@open-mercato/shared` with comprehensive unit tests.

### Phase 2: Core module resolvers and DI registration

2.1 Implement and register `customers.company`, `customers.person`, and `customers.deal` in `customers` with unit and DI tests.
2.2 Implement and register `sales.order` and `sales.quote` in `sales` with unit and DI tests.
2.3 Implement and register `catalog.product` and `catalog.variant` in `catalog` with unit and DI tests.
2.4 Implement and register `business_rules.rule` in `business_rules` with unit and DI tests.

### Phase 3: Decoupling, documentation, and validation

3.1 Add decoupling verification covering zero enterprise imports and optional-module safety.
3.2 Update `apps/docs/docs/framework/ai-assistant/reference-checks.mdx` and the output-integrity spec changelog.
3.3 Run the full configured validation gate (`validation.commands`).

## Progress

PR: #12210

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared entity reference resolver helper

- [x] 1.1 Add `createEntityReferenceResolver` and principal/UUID helpers in `@open-mercato/shared` with comprehensive unit tests — 1e9e9bccf1

### Phase 2: Core module resolvers and DI registration

- [x] 2.1 Implement and register `customers.company`, `customers.person`, and `customers.deal` in `customers` with unit and DI tests — ce18dc2626
- [x] 2.2 Implement and register `sales.order` and `sales.quote` in `sales` with unit and DI tests — daee107afc
- [x] 2.3 Implement and register `catalog.product` and `catalog.variant` in `catalog` with unit and DI tests — 3bdcf62a94
- [x] 2.4 Implement and register `business_rules.rule` in `business_rules` with unit and DI tests — c59bc9ade1

### Phase 3: Decoupling, documentation, and validation

- [x] 3.1 Add decoupling verification covering zero enterprise imports and optional-module safety — 7198691615, 40089f7c85
- [x] 3.2 Update `apps/docs/docs/framework/ai-assistant/reference-checks.mdx` and the output-integrity spec changelog — fe6a7c4b47
- [x] 3.3 Run the full configured validation gate (`validation.commands`) — 40089f7c85
- [x] Post-review fix: apply tenant/org and soft-delete predicates last so `extraWhere` cannot override scope — 9c364e3dc1
