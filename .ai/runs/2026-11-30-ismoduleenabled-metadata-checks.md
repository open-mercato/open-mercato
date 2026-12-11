# Execution plan — migrate module-presence metadata checks to `isModuleEnabled`

Refs #10144 (follow-up: "Migrate the remaining metadata checks … to the shared helper").

## Goal

Replace ad-hoc "is module X enabled" checks implemented as `em.getMetadata().has/find(Entity)` with the shared `isModuleEnabled` helper (`@open-mercato/shared/security/enabledModulesRegistry`), keeping the metadata check as the fallback when the module registry is not bootstrapped (`!hasEnabledModulesRegistry()` — unit tests, ad-hoc ORM contexts).

## Scope

Triage of every site on `origin/main`:

| Site | Intent | Decision |
|------|--------|----------|
| catalog `api/products/route.ts` (SalesChannel) | sales enabled | migrate |
| catalog `commands/products.ts` (SalesTaxRate) | sales enabled | migrate |
| catalog `commands/variants.ts` (SalesTaxRate) | sales enabled | migrate |
| catalog `seed/examples.ts` (SalesChannel) | sales enabled | migrate |
| catalog `services/catalogBuyerPricingService.ts` (SalesTaxRate) | sales enabled | migrate (one-line, trivial; #11103 is an issue, not a PR) |
| `customer_accounts/lib/moduleEntityRegistration.ts` | returns the class registered in this EM (class identity across split chunks) | keep — entity-registration intent |
| `messages/lib/optionalModules.ts` | attachments / notifications enabled | migrate |
| `wms/setup.ts` (FeatureToggle) | feature_toggles enabled | migrate |
| agent_orchestrator `lib/seeds.ts` ×2 (CustomerDeal) | customers enabled | migrate |
| record_locks `lib/notificationsAvailability.ts` | notifications enabled | migrate |
| security `lib/inAppNotifications.ts` | notifications enabled | migrate |
| sync-akeneo `api/discovery/route.ts`, `lib/catalog-importer.ts`, `lib/preset.ts` (SalesChannel) | sales enabled | migrate |

Pattern: `hasEnabledModulesRegistry() ? isModuleEnabled('<id>') : <existing metadata check>`; catalog and sync-akeneo get one package-local helper each so the pattern is not repeated per call site.

## Non-goals

- No change to `tryResolve` helper copies (separate follow-up).
- No new shared/public API.
- Not touching files under open PRs (#11301 catalog bulk, #11296 record_locks widgets, #11295 agent_orchestrator processes).
- `customer_accounts/lib/moduleEntityRegistration.ts` stays as is.

## Implementation Plan

### Phase 1: core
- 1.1 catalog: add `lib/salesModuleAvailability.ts` helper and migrate the five catalog sites + tests.
- 1.2 messages + wms: migrate with registry-first check + tests.

### Phase 2: enterprise
- 2.1 agent_orchestrator seeds, record_locks and security notification availability + tests.

### Phase 3: sync-akeneo
- 3.1 sync-akeneo helper and three sites + tests.

## Risks

- A bootstrapped registry and EM metadata could disagree only in non-app contexts; when the registry is not bootstrapped the old metadata check is used, so behavior is unchanged when all modules are enabled.

## Progress

PR: #11304

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: core

- [x] 1.1 catalog sales-availability helper and five sites — c38adcff4b
- [x] 1.2 messages and wms — 09111c15f2

### Phase 2: enterprise

- [x] 2.1 agent_orchestrator, record_locks, security — 6770e0c50d

### Phase 3: sync-akeneo

- [x] 3.1 sync-akeneo sales-channel availability — 88b30adb66
