# Execution Plan — Calendar Sync Hub + Google Calendar Provider

- **Date:** 2026-12-15
- **Slug:** calendar-sync-hub-google-calendar
- **Branch:** `feat/calendar-sync-hub-google-calendar`
- **Base branch:** `main`
- **Source doc:** `.ai/specs/2026-11-19-calendar-sync-hub-google-calendar.md`
- **Spec PR:** #10009 (merged)
- **Run ID:** `bb0f1e31-438b-49bf-88e9-6f53cef6db09`

## Tasks

| Phase | Step | Title | Exec | Status | Commit |
|---|---|---|---|---|---|
| 1 | 1.1 | Add communication_channels OAuth fallback, lifecycle_generation, reauth helper, and events | inline | done | step 1.1 |
| 1 | 1.2 | Make communication_channels push lifecycle provider-agnostic and add webhook/primary guards | inline | done | step 1.2 |
| 1 | 1.3 | Add integrationLogService.count and Phase 1 unit tests | inline | done | step 1.3 |
| 2 | 2.1 | Add shared meetingEntryPoint helper and customers meeting fields, encryption, and guards | inline | done | step 2.1 |
| 2 | 2.2 | Add customerPersonEmailMatcher, customerInteractionAccess, and includeLinked filter | inline | done | step 2.2 |
| 2 | 2.3 | Add customers calendar item-source extension point, external rendering, and composer filters | inline | done | step 2.3 |
| 3 | 3.1 | Scaffold OSS @open-mercato/calendar-sync package, provider contract, registry, and conformance suite | inline | done | step 3.1 |
| 3 | 3.2 | Add calendar_sync entities, migrations, RLS inventory, and fake adapter | inline | done | step 3.2 |
| 3 | 3.3 | Implement calendar_sync lifecycle reconciliation, setups, and connection management | inline | done | step 3.3 |
| 3 | 3.4 | Add calendar_sync connections, setups, and settings APIs, UI pages, and i18n | inline | done | step 3.4 |
| 4 | 4.1 | Implement inbound placement, shared-meeting identity, and status/demotion engine | inline | done | step 4.1 |
| 4 | 4.2 | Add inbound, work, demote workers, schedules, CLI, redacted events API, and calendar widgets | inline | done | step 4.2 |
| 5 | 5.1 | Add auto-create, manual promotion command/API/worker, person subscriber, and details actions | inline | done | step 5.1 |
| 6 | 6.1 | Add link API, enricher, editor sync widget, and outbound worker/subscribers | inline | done | step 6.1 |
| 6 | 6.2 | Add webhook route, notifications, Full resync progress job, and integration wiring | inline | done | step 6.2 |
| 7 | 7.1 | Extract OSS @open-mercato/google-auth package and re-export from channel-gmail | inline | done | step 7.1 |
| 7 | 7.2 | Create Enterprise @open-mercato/enterprise-channel-google-calendar package with conformance tests | inline | done | step 7.2 |
| 7 | 7.3 | Wire workspace deps, modules.ts, template sync, Dockerfile, env examples, and enterprise docs | inline | done | step 7.3 |
| 8 | 8.1 | Add Playwright integration tests for customers, communication_channels, hub, and Google provider | inline | done | step 8.1 |
| 8 | 8.2 | Add documentation, spec updates, and second-provider (CalDAV/Graph) readiness tests | inline | done | step 8.2 |
| 9 | 9.1 | Implement Calendar Hub provider setup spec (#12669): OAuth policy, subject binding, catalog API, hub UX, UMES widgets, Google Calendar widget move, 5-locale i18n, and unit/Playwright tests | inline | done | c0fc809f98 |
| 9 | 9.2 | Run 2-3 rounds of om-auto-review-pr (--autofix) and om-auto-qa-pr with browser evidence, resolve CI and conflicts, prepare #12649 for merge | inline | done | 9aee4c5194 |

## Goal

Implement the provider-neutral Calendar Sync Hub and Google Calendar provider specified in `.ai/specs/2026-11-19-calendar-sync-hub-google-calendar.md` (PR #10009), adhering to the maintainer's package boundary directives:
1. All new modules/libraries are separate npm workspace packages:
   - **`packages/calendar-sync` (`@open-mercato/calendar-sync`)** — MIT open-source provider-neutral calendar sync hub (`calendar_sync` module).
   - **`packages/google-auth` (`@open-mercato/google-auth`)** — MIT open-source shared Google OAuth library extracted from `@open-mercato/channel-gmail`.
   - **`packages/enterprise-channel-google-calendar` (`@open-mercato/enterprise-channel-google-calendar`)** — Commercial Enterprise Google Calendar provider (`channel_google_calendar` module, `private: true`, commercial `LICENSE.md`, gated behind `OM_ENABLE_ENTERPRISE_MODULES=true`).
2. Ship full Playwright integration test coverage (`TC-CALSYNC-001..014`, `TC-GCAL-001..004`, `TC-CAL-016`, `TC-CAL-017`, `TC-CHANNEL-EMAIL-033`).
3. Verify and document end-to-end working behavior with `om-auto-qa-pr` (including screenshots attached to the PR).

## Scope

- **Part A (`packages/shared`, `packages/core/src/modules/customers`):** `isAllowedMeetingEntryPointUri`, `CustomerInteraction` meeting fields + encryption/backfill (`meeting_url`, `meeting_details`, `participants`), `beforeTransactionalWrite` on `cancel`/`delete`, `customerPersonEmailMatcher`, `customerInteractionAccess`, `includeLinked` + GIN index, `calendar:customers.item-sources` + `section:customers.calendar-peek.external-details` extension points, external item rendering/conflicts/peek, participant "Create person", email-only composer filters.
- **Part B (`packages/core/src/modules/communication_channels`, `packages/core/src/modules/integrations`, `packages/calendar-sync`):** `communication_channels` prerequisites (fallback keys, type-scoped mailbox guard, `channel.connected`, `markChannelRequiresReauth`, `lifecycle_generation`, provider-agnostic push lifecycle + `push-renew-watch`, issuing-client refresh, webhook 404 for calendar types), `integrationLogService.count`, and the complete standalone MIT OSS `@open-mercato/calendar-sync` hub (contract `calendar-provider.v1`, registry, conformance suite, 7 entities + migrations, lifecycle reconcile + setups, inbound/work/demote/promote/outbound workers, schedules, CLI, APIs, enricher, widgets, user/org settings pages, i18n, notifications, progress jobs).
- **Part C (`packages/google-auth`, `packages/channel-gmail`, `packages/enterprise-channel-google-calendar`):** shared MIT `@open-mercato/google-auth` with Gmail re-exports, and commercial Enterprise `@open-mercato/enterprise-channel-google-calendar` (gated by `OM_ENABLE_ENTERPRISE_MODULES=true`, with `LICENSE.md`, enterprise doc links, conformance suite tests, connect widget, i18n).
- **Monorepo wiring, docs & QA:** `apps/mercato` (`package.json`, `modules.ts`, `.env.example`), `packages/create-app/template` (`yarn template:sync:fix` + `TEMPLATE_COMMENTED_MODULES`), `Dockerfile`, RLS table inventory, integration tests, framework/user docs, spec changelog, `om-auto-review-pr`, and `om-auto-qa-pr`.

## Non-goals

- Implementing Microsoft 365 / Graph or CalDAV production adapter packages (covered by Phase 9 fake profiles in tests only).
- Changing Gmail's runtime behavior or credential storage format.
- Modifying unrelated CRM Calendar or Messages views.

## Risks

- **Large multi-package surface:** mitigated by strict phase-by-phase commits, targeted package builds/tests per step, and cumulative checkpoints.
- **Enterprise vs OSS licensing boundary:** verified via unit tests ensuring `channel_google_calendar` fails closed when `OM_ENABLE_ENTERPRISE_MODULES !== 'true'`, zero commercial code in OSS packages, and `packages/enterprise/LICENSE.md`/`README.md`/`apps/docs/docs/enterprise/overview.mdx` links.
- **Template sync & standalone harness guards:** `calendar_sync` and `channel_google_calendar` follow `TEMPLATE_COMMENTED_MODULES` / `enterpriseModulesEnabled` conventions so `yarn template:sync` and `module-facts-build.test.ts` remain green.
