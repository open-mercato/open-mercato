# Execution Plan — Enterprise Date & Time Settings Display Migration

Source doc: `.ai/specs/2026-05-18-date-locale-settings.md`
Supersedes: #8729 (authored by `@WojciechSoczynskiTHEY` / Wojciech Soczynski `<w@th-ey.com>`)

## Goal

Migrate enterprise UI date and timestamp displays (`security`, `sso`, `agent_orchestrator`, `maintenance`, `data_exit`) onto the settings-aware `formatDisplayDate` / `formatDisplayDateTime` / `todayInZone` / `toZonedWallClock` helpers from `@open-mercato/ui/primitives/date-format` + `useDateLocaleSettings()`, authored under an allowlisted maintainer account so `Enterprise Contribution Guard` passes while preserving full contributor credit for `@WojciechSoczynskiTHEY`, backed by unit tests, Playwright integration tests, automated review rounds, and browser QA screenshot documentation.

## Scope

- **Security (`packages/enterprise/src/modules/security/`):**
  - `backend/security/enforcement/page.tsx` (`enforcementDeadline`)
  - `backend/security/users/page.tsx` (`lastLoginAt`)
  - `components/SecurityUserForm.tsx` (`method.lastUsed`)
  - `components/SignInDisplay.tsx` (`SignInTime` absolute & tooltip formatting)
  - `widgets/injection/portal-user-mfa-section/widget.client.tsx` (`method.lastUsedAt`)
  - `components/portal/PortalSecurityPage.tsx` (`method.createdAt`, `method.lastUsedAt`)
  - `components/portal/PortalMfaGraceNotice.tsx` (`formatPortalMfaDeadline`)
- **SSO (`packages/enterprise/src/modules/sso/`):**
  - `backend/page.tsx` (`createdAt`)
  - `backend/sso/config/[id]/page.tsx` (`challengeExpiresAt`, `verifiedAt`, `token.createdAt`, `log.createdAt`, `identity.lastLoginAt`)
- **Agent Orchestrator (`packages/enterprise/src/modules/agent_orchestrator/`):**
  - `backend/processes/[id]/page.tsx` (`dayKeyOf`, `dayLabelOf`, `formatTimeShort` timezone alignment)
  - `backend/processes/definitions/TriggerEditor.tsx` (`formatNextRuns`)
  - `components/types.ts` (`formatDateTime`, `formatTimeShort` with zone awareness for instants)
  - `components/processKpis/ProcessKpiPanel.tsx` (`snapshot.computedAt`)
- **Maintenance, Data Exit & Database Usage (`packages/enterprise/src/modules/{maintenance,data_exit,database_usage}/`):**
  - `maintenance/widgets/injection/maintenance-status/widget.client.tsx` (`formatUntil`)
  - `data_exit/components/format.ts` (`formatDateTime`) and client callers passing `locale` + `useDateLocaleSettings()`
  - `database_usage/components/formatters.ts` (`formatSnapshotTimestamp`), `UsagePageHeader.tsx`, and `EntityDetailDrawer.tsx`
- **Tests & Docs:**
  - Focused unit tests verifying tenant pattern, timezone, and formatting locale resolution across enterprise helpers/components.
  - Self-contained Playwright integration tests verifying live enterprise screens reflect tenant date/time settings and clean up/restore settings afterward.
  - Spec changelog entry in `.ai/specs/2026-05-18-date-locale-settings.md`.

### Non-goals

- Do not revert the 5 MFA relative-time files (`MfaMethodCard.tsx`, `MfaProviderMethodListItem.tsx`, `OtpEmailProviderDetails.tsx`, `PasskeyProviderDetails.tsx`, `TotpProviderDetails.tsx`): PR #10016 already localized them with `useDateFnsLocale()` and pinned exact strings in `MfaRelativeTime.locale.test.tsx`.
- Do not change intentional UTC formatters (`backups/components/format.ts` `formatUtcTimestamp`, `security/workers/sign-in-notification.ts`, `maintenance/lib/page/render.ts`).
- No API, schema, migration, ACL, or event contract changes.

## Risks

- **SSR/hydration mismatch:** client components rendered during SSR must pass `useDateLocaleSettings()` explicitly into `formatDisplay*` / `todayInZone` so server HTML matches hydrated client output.
- **Enterprise CI gating:** `Enterprise Contribution Guard` checks both PR opener and every commit author touching `packages/enterprise/`. Every commit must use an allowlisted primary author (`pkarw`), preserving `@WojciechSoczynskiTHEY` via `Co-authored-by` trailers and PR body attribution.
- **Tenant-wide date settings in integration tests:** integration tests mutating `/api/configs/date-locale` must run serially and restore original settings via `restoreDateLocaleSettingsAfterEach()` + `finally`.

## Implementation Plan

### Phase 1: Migrate Enterprise Date & Time Display Call Sites

- Step 1.1: Migrate Security module display date/time call sites to `formatDisplayDate` / `formatDisplayDateTime` with `useDateLocaleSettings()`.
- Step 1.2: Migrate SSO module display date/time call sites to `formatDisplayDate` / `formatDisplayDateTime` with `useDateLocaleSettings()`.
- Step 1.3: Migrate Agent Orchestrator, Maintenance, and Data Exit display date/time call sites to `formatDisplayDate` / `formatDisplayDateTime` / `todayInZone` / `toZonedWallClock` with `useDateLocaleSettings()`.

### Phase 2: Unit & Integration Coverage + Spec Changelog

- Step 2.1: Add unit tests covering tenant date/time format patterns, timezones, and locales across migrated enterprise components and helpers.
- Step 2.2: Add self-contained Playwright integration tests for enterprise screens following tenant date & time settings, and update `.ai/specs/2026-05-18-date-locale-settings.md` Changelog.

### Phase 3: Validation, Review/Autofix & Browser QA Rounds

- Step 3.1: Run validation checks (typecheck, unit tests, i18n, build, integration tests) and fix any failures.
- Step 3.2: Normalize PR labels and run multiple rounds of `om-auto-review-pr --autofix` and `om-auto-qa-pr` with screenshot walkthrough documentation on PR comments until clean.
- Step 3.3: Finalize PR (`Status: complete`, flip to ready, release lock) and close original PR #8729 referencing this PR with author credit.

## Progress

PR: #12813

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Migrate Enterprise Date & Time Display Call Sites

- [x] 1.1 Migrate Security module display date/time call sites — 6f32adc496
- [x] 1.2 Migrate SSO module display date/time call sites — 2686a63183
- [x] 1.3 Migrate Agent Orchestrator, Maintenance, and Data Exit display date/time call sites — 369163a3c1

### Phase 2: Unit & Integration Coverage + Spec Changelog

- [x] 2.1 Add unit tests for migrated enterprise date/time displays — 28cfe2c697
- [x] 2.2 Add Playwright integration tests and update spec changelog — e553532c02

### Phase 3: Validation, Review/Autofix & Browser QA Rounds

- [x] 3.1 Run validation gate and integration tests — 485701c908
- [x] 3.2 Run review autofix and browser QA screenshot rounds — 279802f08b
- [x] 3.3 Finalize PR and close original PR #8729 — 279802f08b
