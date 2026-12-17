# Date And Locale Settings

## TLDR

Open Mercato has several date and locale formatting paths: i18n locale detection, `DatePicker` locale-derived display formats, `DataTable`'s `NEXT_PUBLIC_DATE_FORMAT`, dashboard widgets using `Intl`, and module-local `date-fns` formatting. The immediate CI fix keeps `date-fns` as the shared formatting dependency and makes standalone apps install it directly. This spec tracks the follow-up: one system-wide settings contract for locale, date, date-time, time, timezone, and first-day-of-week defaults, with environment-variable bootstrap and an admin settings UI.

## Resolved Questions

Q1. Should tenant settings override environment defaults, or should environment variables remain hard overrides in production?
**Resolved (2026-11-03):** tenant settings override env. Env variables are bootstrap defaults only. Resolution order per field: `user override -> tenant setting -> env default -> locale/system fallback`.

Q2. Should user profile locale/date preferences override tenant defaults in the first implementation, or be deferred?
**Resolved (2026-11-03):** a user may override the **timezone only**. Locale keeps following the existing i18n locale cookie; date, date-time and time formats and first day of week stay tenant-wide.

Q3. Should date/time patterns use `date-fns` tokens only, or should the settings UI store `Intl.DateTimeFormatOptions` presets instead of free-form patterns?
**Resolved (2026-11-03):** the settings UI offers presets plus a validated custom `date-fns` pattern. `auto` (the default) keeps the locale-derived `Intl` rendering. Stored values are always `date-fns` patterns or `auto`, matching the existing `NEXT_PUBLIC_OM_*` env variables.

## Problem Statement

Date formatting is currently fragmented:

- `packages/ui/src/backend/DataTable.tsx` reads `NEXT_PUBLIC_DATE_FORMAT` and applies a local formatter.
- `packages/ui/src/primitives/date-picker.tsx` and `date-range-picker.tsx` derive display formats from a local day-first locale list.
- CRM schedule forms use `date-fns` for internal ISO date/time input seed values.
- Dashboard widgets and some module pages call `Date#toLocaleString()` directly.
- Standalone generated apps did not install `date-fns` directly even though package exports expose raw TypeScript sources that import it during app typechecking.

This creates two failure modes: standalone type-resolution drift, and inconsistent date/locale output across pages.

## Proposed Solution

Create a shared localization settings contract with three layers:

1. **Environment defaults** for deployment-wide bootstrap:
   - `NEXT_PUBLIC_OM_DATE_FORMAT`
   - `NEXT_PUBLIC_OM_DATE_TIME_FORMAT`
   - `NEXT_PUBLIC_OM_TIME_FORMAT`
   - `OM_DEFAULT_LOCALE`
   - `OM_DEFAULT_TIMEZONE`
   - `OM_FIRST_DAY_OF_WEEK`
2. **Tenant/system settings** persisted through the existing settings/configs surface, editable by admins.
3. **User time zone override** on the profile (Q2: the time zone only; locale and formats stay tenant-wide).

Unset env values, and values such as `system` / `auto`, should fall back to locale-derived defaults.

4. **Database session timezone** (server-only, independent of the display settings):
   - `OM_DB_DEFAULT_TIMEZONE` — optional IANA zone (for example `UTC`, `Europe/Warsaw`). When present, application Postgres connections (the MikroORM pool, CLI migrations and raw `pg` clients, the events bridge, pgvector pools, scheduler supervisor) starts with `-c TimeZone=<zone>`. When unset, these connections keep the server's default `TimeZone`. Backup sessions keep their fixed UTC zone, and tenant-boundary schema and role maintenance hooks keep their existing settings.
   - The value is validated with `Intl` and passed on as the current IANA name of the zone it names (letter case normalized; aliases such as `US/Eastern` and old names such as `Asia/Calcutta` become `America/New_York` and `Asia/Kolkata`), because current tzdata builds of Postgres ship aliases and old names only in an optional package; an invalid value fails at connection setup with an error naming the variable (Postgres would otherwise reject every connection with `FATAL: invalid value for parameter "TimeZone"`).
   - It affects only SQL that depends on the session zone: `date_trunc` on `timestamptz`, `CURRENT_DATE`, `timestamptz::date` and `?::date` comparisons. All stored instants are `timestamptz` and MikroORM serializes Dates in UTC, so persisted values do not change.

## Data Models

- **Tenant settings:** one JSON blob per tenant in `module_configs` (`module_id = 'configs'`, `name = 'date_locale'`), read and written through `ModuleConfigService`. Shape (`DateLocaleSettingsInput`, every field optional, `auto` or absent means "inherit"):
  ```ts
  { locale?: string; dateFormat?: string; dateTimeFormat?: string; timeFormat?: string; timeZone?: string; firstDayOfWeek?: 0|1|2|3|4|5|6 }
  ```
- **User override:** nullable `timezone text` column on `users` (additive migration). `null` means "use the organization default".

## API Contracts

- `GET /api/configs/date-locale` (`configs.date_locale.view`): `{ settings, effective, sources, envDefaults, updatedAt }` for the caller's tenant.
- `PUT /api/configs/date-locale` (`configs.date_locale.manage`): body `DateLocaleSettingsInput`, zod-validated (IANA zone, safe `date-fns` pattern, `firstDayOfWeek` 0–6). Optimistic locking through the standard `updatedAt` header; stale writes return 409.
- `GET/PUT /api/auth/profile`: gains optional `timezone` (`string | null`) and returns `updatedAt`; PUT honours the optimistic-lock header and returns 409 on a stale save.

## Architecture Notes

- Keep internal HTML date input values in ISO `yyyy-MM-dd`; only display labels should use configurable formats.
- Use `date-fns` tokens for free-form pattern support unless the final design switches to `Intl` presets.
- Centralize helpers in a shared UI formatting module instead of repeating day-first locale lists.
- Preserve `NEXT_PUBLIC_DATE_FORMAT` as a backwards-compatible alias for existing apps.
- Persist settings only after all consumers are inventoried (done in the Phase 2 audit). Tenant settings live in the existing `module_configs` table, so they need no migration; the user time zone is the one schema change, the additive nullable `users.timezone` column (`Migration20261103120000_auth`).

## Phasing

### Phase 1: Dependency And Env Baseline

- Add `date-fns` and `date-fns-tz` to the standalone app template dependencies.
- Add `NEXT_PUBLIC_OM_DATE_FORMAT` and `NEXT_PUBLIC_OM_DATE_TIME_FORMAT` public display-format aliases.
- Keep `NEXT_PUBLIC_DATE_FORMAT` as a legacy alias.
- Add focused UI tests for format resolution.

### Phase 2: Codebase Audit

- Inventory every `date-fns`, `date-fns-tz`, `toLocaleDateString`, `toLocaleString`, `Intl.DateTimeFormat`, and custom formatter use.
- Categorize each call site as internal value formatting, user-visible display, API serialization, or document/export formatting.
- Decide which call sites must remain ISO/stable and which should use user-visible settings.

#### Audit results (2026-11-03)

About 400 call sites format dates directly; ten files used the shared helpers. Classification:

- **Display (migrate):** bare `toLocaleString()` / `toLocaleDateString()` across workflows, scheduler, customers, sales, documents, webhooks, sso, data_sync, integrations, forms, messages, eudr, warranty_claims, checkout, currencies, audit_logs, inbox_ops, ai_assistant, staff and wms pages; `DatePicker` / `DateRangePicker` (still on the day-first locale list, forced `HH:mm`); `Calendar` (week start only from the date-fns locale); schedule components (forced 24h); `dateRanges.ts` (hard-coded Monday); dashboard widgets; `formatDistanceToNow` without locale; 15 copies of "browser timezone" and several "today" helpers computed in UTC.
- **Internal values (keep ISO):** `yyyy-MM-dd` / `yyyy-MM-dd'T'HH:mm` input and filter values, `toDateInputValue` / `toUtcDateInputValue`, calendar keys, timezone math helpers (planner, tillio, warranty business hours, customers calendar, currency providers).
- **API serialization (keep ISO):** CRUD responses, AI tools, `crud/exporters.ts`. Exception migrated: `customers/api/interactions/conflicts` returned a server-zone `HH:mm` string.
- **Documents/exports (BC review):** CSV/XLSX exports, `workflows/lib/interpolation-pipeline.ts`, `documents/lib/templateFill.ts` `{{date}}` stay unchanged. Server-rendered user text (quote email "valid until", server-side "today"/week boundaries) moves to the resolved tenant timezone.

### Phase 3: Settings Contract

- Define a typed `DateLocaleSettings` payload in shared infrastructure.
- Add read helpers that resolve `user override -> tenant setting -> env default -> locale/system fallback`.
- Add validation for supported locales, timezones, and date/time pattern safety.

### Phase 4: Admin Settings UI

- Add a backend settings page for locale/date defaults using existing backend UI primitives.
- Add preview examples for date, date-time, time, timezone, and first-day-of-week effects.
- Add role/feature gating through existing settings/configuration access patterns.

### Phase 5: Consumer Migration

- Migrate user-visible UI components first: DataTable, DatePicker, DateRangePicker, schedules, dashboards, and document tables.
- Migrate document/export formatting only after BC review because those outputs can be contractual.
- Add integration coverage for settings read paths and representative UI surfaces.

## Integration Coverage

- CRM calendar day, week, month, and agenda use the same display time zone as deal activities. Grid day boundaries and time labels use that zone, and a selected grid slot opens the editor for the corresponding instant (#9623, browser coverage in `TC-CAL-014`).
- API/settings path for reading and updating date/locale settings; two disposable tenants prove foreign query/body/cookie scope cannot read or mutate another tenant (`TC-CONF-015`).
- Backend settings UI page smoke test.
- Customer portal page rendering in its tenant's zone and pattern (`TC-CONF-014`).
- Personal time zone: API override (`TC-AUTH-PROFILE-TZ-001`), settings applied after a form login (`TC-AUTH-PROFILE-TZ-002`), picking, saving, reloading and clearing it on the profile page (`TC-AUTH-PROFILE-TZ-003`), and a stale second tab getting the conflict bar (`TC-AUTH-PROFILE-TZ-004`).
- DataTable date column formatting with env fallback and persisted settings fallback.
- DatePicker and DateRangePicker display formatting with locale-derived fallback (unit tests), and a backend DatePicker showing the tenant pattern and week start (`TC-CONF-016`). The settings page preview and save flow is covered by `TC-CONF-013`.
- `OM_DB_DEFAULT_TIMEZONE`: `TC-CONF-DB-TZ` opens real PostgreSQL connections with and without the startup option. It verifies `SHOW TimeZone`, `date_trunc` on both sides of local midnight, timestamp-to-date casts, and `CURRENT_DATE` in a non-UTC zone. Unit tests cover connection option wiring in the ORM, CLI, events bridge, pgvector and scheduler probe.
- `TC-AUTH-PROFILE-TZ-MIGRATION` runs the nullable `users.timezone` migration up and down against a temporary users table and verifies that existing rows survive.
- Standalone app integration build/typecheck with `date-fns` available as a direct dependency.

## Risks And Mitigations

- **Pattern ambiguity:** `YYYY`/`DD` mean different things across formatter libraries. Mitigation: normalize common legacy tokens and validate patterns before saving.
- **HTML input breakage:** date inputs require ISO values. Mitigation: keep input state separate from display formatting.
- **BC drift in exports/documents:** invoice or CSV date formats may be relied on externally. Mitigation: classify document/export formatting separately and migrate only behind explicit settings.
- **Client env leakage:** only public display preferences should use `NEXT_PUBLIC_` variables. Server-only tenant defaults stay behind `OM_` variables and API/settings resolution.
- **DB session zone shifts reports:** setting `OM_DB_DEFAULT_TIMEZONE` on an existing deployment moves `date_trunc` day/week buckets and `CURRENT_DATE` comparisons to the new zone. Severity medium (dashboards, overdue-deal counts, AI usage day buckets). Mitigation: opt-in, unset keeps current behavior, documented in `.env.example` and troubleshooting docs. Residual: operators must choose the zone deliberately.
- **Invalid DB zone blocks startup:** a typo in `OM_DB_DEFAULT_TIMEZONE` fails every connection. Mitigation: validate before connecting and fail with a message naming the variable. Residual: none beyond a clear startup error.
- **Default rendering change:** moving `DatePicker` / `DateRangePicker` to the `Intl` path changes the default display for some locales (for example `ko` no longer falls back to `MMM d, yyyy`). Mitigation: env and tenant patterns still pin any format. Residual: low, cosmetic.

## Final Compliance Report

- No direct ORM relationships proposed.
- Tenant-scoped persisted settings must include tenant/organization scope where applicable.
- API inputs must use zod validation.
- UI work must use existing backend settings and design-system primitives.
- Backward compatibility requires keeping `NEXT_PUBLIC_DATE_FORMAT` as an alias for at least one minor release.

## Migration & Backward Compatibility

Required by `BACKWARD_COMPATIBILITY.md` (deprecation protocol step 5). Every surface below is additive or keeps a bridge; the operator-facing notes are in `UPGRADE_NOTES.md`.

| Surface | Category | Change | Bridge / migration |
|---|---|---|---|
| `users.timezone` | DB schema (additive) | New nullable column (`Migration20261103120000_auth`) | None needed; `null` keeps the organization default. |
| `GET/PUT /api/configs/date-locale` | API route (additive) | New route | — |
| `GET/PUT /api/auth/profile` | API response/request (additive) | Optional `timezone` field, returned on PUT only when sent; `updatedAt` on GET and PUT; optional optimistic-lock header on PUT | Existing clients unaffected: without the header PUT is not version-checked. |
| `GET /api/customers/interactions/conflicts` | API response (value semantics) | `startTime`/`endTime` use the caller's `timezoneOffsetMinutes` (UTC when omitted) instead of the server process zone; ISO `startsAt`/`endsAt` added | Legacy fields kept; new clients should read `startsAt`/`endsAt`. Documented in [the upgrade note](../../upgrade-notes/unreleased/2026-12-11-date-locale-settings.md). |
| `GET /api/sales/quotes/public/{token}` | API response (additive) | Optional `display: { timeZone, locale }` with the tenant's resolved settings, so the public page names the same validity day as the quote email | Existing clients unaffected. |
| `configs.date_locale.view` / `configs.date_locale.manage` | ACL features (additive) | New features granted in `setup.ts` | Existing tenants: `yarn mercato auth sync-role-acls`. |
| `customers/lib/localDay.USER_TIMEZONE` | Exported constant | Deprecated | Kept with `@deprecated`, pointing to `getUserTimeZone()`; removal no earlier than the next minor. |
| `resolveDateFnsLocale` (`ui/primitives/date-locale`) | Import path | Implementation moved to `date-fns-locales.ts` | Re-exported from the original module. `TimeDisplayFormat` stays defined in `date-locale.ts`. |
| `formatDisplayDate*`, `resolveDisplay*Format`, `resolveDateRange`, `getVisibleRange` | Function signatures (additive) | Optional trailing `settings` / `weekStartsOn` parameters | Existing calls unchanged. |
| `WidgetDataScope.weekStartsOn`, `AppProvidersProps.dateLocaleSettings` | Types (additive) | Optional fields | — |
| `NEXT_PUBLIC_DATE_FORMAT`, `NEXT_PUBLIC_DATE_TIME_FORMAT` | Config (alias) | Superseded by `NEXT_PUBLIC_OM_*` | Kept as legacy aliases. |
| Default rendering (`DataTable`, pickers, `Calendar`, schedules) | Visible defaults | Intl medium/short instead of `toLocaleString()`; pickers no longer force `HH:mm`; Monday week start unless a locale says otherwise | Pin the old look with `NEXT_PUBLIC_OM_DATE_TIME_FORMAT` / `OM_FIRST_DAY_OF_WEEK`; documented in `UPGRADE_NOTES.md`. |
| `OM_DB_DEFAULT_TIMEZONE` | Config (additive, opt-in) | Postgres session `TimeZone` | Unset keeps current behavior. |

## Changelog

- 2026-11-13: Added tenant-isolation integration coverage, preserved personal time zones during user command replay, removed dynamic redirect regex construction, and reported resolver fallback failures through telemetry.

- 2026-05-18: Drafted from PR #1963 CI follow-up. Phase 1 is the immediate dependency/env baseline; Phases 2-5 are tracked as follow-up work.
- 2026-08-25: Partial Phase 5 for the sales document detail, its Returns / Shipments / Payments tabs, and `DataTable`. `primitives/date-format` gains `formatDisplayDate` / `formatDisplayDateTime` — `Intl`-formatted in the application locale when no env pattern is set, per the fallback rule above — plus `toDateInputValue` / `toUtcDateInputValue` for the two frames a date column can carry. `DataTable` renders through the same helper instead of a fourth inline env chain, so **every backend table moves from the locale-neutral `yyyy-MM-dd HH:mm` to the application locale** — including a 12-hour clock under `en`, the default locale, where `2026-07-01 00:00` becomes `Jul 1, 2026, 12:00 AM`; operators wanting the previous rendering set `NEXT_PUBLIC_OM_DATE_TIME_FORMAT=yyyy-MM-dd HH:mm`. Date inputs stay `yyyy-MM-dd`, as the Architecture Notes require. Not migrated: `DatePicker`, `DateRangePicker`, schedules, dashboards, and the sales documents list (`SalesDocumentsTable`), which still formats its Date column with a bespoke `toLocaleString()` cell. The settings contract itself is untouched — this is env-var only, so Phase 5 stays open.
- 2026-11-03: Resolved Q1–Q3 (tenant overrides env; user override is timezone only; presets plus validated `date-fns` patterns). Added `OM_DB_DEFAULT_TIMEZONE` for the Postgres session `TimeZone`, the Phase 2 audit results, Data Models and API Contracts. Implementation of Phases 3–5 starts on `feat/date-locale-settings`.
- 2026-11-03: Implemented on `feat/date-locale-settings`.
  - **DB:** `OM_DB_DEFAULT_TIMEZONE` via `@open-mercato/shared/lib/db/session` (`getPgSessionConfig`), wired into the ORM pool, CLI, scheduler supervisor, events bridge, pgvector and integration fixtures.
  - **Contract:** `@open-mercato/shared/lib/date-locale` (types, presets, validation, `resolveDateLocaleSettings`), request and scope resolver slots in `.../date-locale/registry`, with the scope resolver registered by `configs`. Stored in `module_configs('configs','date_locale')`; `GET/PUT /api/configs/date-locale` (`configs.date_locale.view|manage`, optimistic locking); Settings → System → Date & time page.
  - **User override:** `users.timezone` (migration `Migration20261103120000_auth`), `auth.users.update` + `/api/auth/profile`, Profile → Time zone page (optimistic locking on the user's `updatedAt`). A timezone-only change counts as a self-profile edit for undo/redo, and the time zone is part of the stale-replay comparison.
  - **Client:** `DateLocaleSettingsProvider` in the root layout, plus nested providers in the backend layout (re-rendered on the client-side login redirect, so the signed-in tenant/user settings apply without a reload) and the portal layout (tenant of the organization in the URL); `formatDisplayDate|DateTime|Time`, `formatLocalDisplayValue`, `todayInZone`, `useDisplayTimeZone`, `useWeekStartsOn` in `@open-mercato/ui/primitives`. DatePicker/DateRangePicker use `Intl` by default (no forced 24h); Calendar defaults `weekStartsOn` from settings; schedule views follow the 12/24h setting.
  - **Consumers:** display call sites migrated across customers, sales, catalog, documents, forms, messages, workflows, scheduler, webhooks, staff, wms, eudr, warranty_claims, planner, dashboards, AI assistant and smaller modules. The enterprise screens (security/MFA, SSO, agent orchestrator) ship in a separate follow-up PR, because `packages/enterprise/` only accepts changes authored by allowlisted maintainers; until it lands they keep their current formatting.
  - **Server:** quote email valid-until in the tenant zone/locale (the public quote page renders the same long date with the same helper, so it matches the email whoever opens the link; the viewer's own pattern never applies there), dashboard week presets and weekly chart buckets use the tenant first day of week (date-bucket group keys from `/api/dashboards/widgets/data` carry the bucket's calendar date at UTC midnight and are labelled in UTC, so a database session zone other than UTC no longer shifts a bucket into the previous period; with a UTC session the values are unchanged), staff my-work names today in the user zone, interaction conflicts return ISO `startsAt`/`endsAt`.
  - **Kept as-is (Group B):** ISO input/filter values, API/AI-tool serialization, CSV/XLSX exports, `workflows/lib/interpolation-pipeline.ts`, `documents/lib/templateFill.ts`, timezone math helpers, AI usage UTC day windows, timesheet Monday-based week periods, the project KPIs and the my-work "this week" total (kept Monday-based together so they always agree).
  - **Deferred:** leave-request notification variables are still formatted server-side; staff time tracking (entry dialog, timer, task drawer, timesheet period and week picker) names "today" and stores entries in the browser zone, and project assignment start-date defaults keep their existing frames (the team drawer the browser day, the project pages and dialogs the UTC day) because server-side assignment access compares them with the server day, because entries are typed as a browser-zone day and clock and read back in that zone, and mixing in the configured zone would save an entry a day early or late near midnight; `resolveDateRange` server ranges use the process zone; a per-organization (not per-tenant) setting. The My Work dashboard passes the browser zone to the aggregate API so its day, week, and month keys match entry creation. API clients that omit it keep the configured-zone behavior.
  - **Date-only pin:** when the tenant pins only a date pattern, timestamps use it followed by the time pattern or date-fns' localized short time `p`, so they keep their time. An env-only `NEXT_PUBLIC_OM_DATE_FORMAT` stays bare (unchanged behavior).
  - **Schedule dialog:** the activity schedule dialog fills, saves and conflict-checks its date and time on the wall clock of the configured display zone, the zone the activity cards render in (as the calendar editor already did), so an activity opens at the time its card shows and saving it does not move it.
  - **Replay safety:** undo and redo of `configs.date_locale.update` run in the replay transaction (`atomicReplay`), recheck the actor's current `configs.date_locale.manage` feature (undo itself only needs `audit_logs.undo_self`), and answer 409 unless the stored settings, read under a row lock, still match the state the logged change produced (undo) or the undo restored (redo). The route passes the canonical `auth.sub` to mutation guards, so an API key is evaluated as `api_key:<id>` with its own feature set.
  - **Settings cache namespace:** module-config cache keys carry the active cache tenant, and only API routes run inside one, so the settings read and the update command's writes pin `runWithCacheTenant(tenantId)`. Without it a layout render read a `tenant:global` copy that a save never updated and showed the previous settings for up to the 60 s cache TTL.
  - **Provider nesting:** a provider also counts while it renders, until the next commit, so hydration formats with the tenant settings; a render React discards (interrupted transition, error boundary) never keeps deciding. The client store resolves the innermost mounted `DateLocaleSettingsProvider`, so the root layout re-rendering on navigation never replaces the backend/portal layout's settings. Plain `formatDisplay*` calls default to that store in the browser and to env defaults during SSR; SSR-rendered dates must pass `useDateLocaleSettings()`.
  - **Zone names:** validated with `Intl` and stored and sent to Postgres as the current IANA name of the zone (letter case normalized; `US/Eastern` → `America/New_York`, `Asia/Calcutta` → `Asia/Kolkata`), never as an alias or an old name ICU still reports. Time zone pickers list renamed zones under their current tzdata name and always include the stored value. Saving only the profile time zone leaves the session cookie unchanged. Email and password changes end the current session and require signing in again.
  - **Rendering rules:** zone-less strings (`yyyy-MM-dd`, `yyyy-MM-dd HH:mm`) are floating and never shifted into the display zone, including in `DataTable` cells; zone (`X x O z`) and epoch (`t T`) tokens in custom patterns, including the `z` inside the long localized `ppp`/`pppp` tokens, are resolved for the display zone rather than the runtime's; the ordinal suffix `o` (`MMMM do, yyyy`) is accepted after the tokens that support it; a pinned time pattern alone sets the 12/24-hour clock of `Intl` timestamps.
  - **Writes:** `PUT /api/configs/date-locale` runs every registered mutation guard (`runRouteMutationGuards`) and saves through the `configs.date_locale.update` command, so each change is in the action log with the previous values and can be undone.
  - **Formatting locales:** the settings page offers only locales with a bundled date-fns locale (en-US, en-GB, pl-PL, de-DE, es-ES, ko-KR), since others render a custom pattern's month and weekday names in English. A stored locale outside that list is still shown and kept.
  - **Formatting locale tags:** only plain language/script/region tags are accepted (`en-US`, `zh-Hant-TW`). Tags with Unicode or private-use extensions (`th-TH-u-ca-buddhist`) are rejected on save and ignored when stored or set in env, because an `Intl` calendar extension would make the year differ between the default rendering and a pinned `date-fns` pattern. For the same reason, plain tags whose default `Intl` calendar is not Gregorian (`th-TH` Buddhist, `fa-IR` Persian) are rejected too. Regional formatting locales map to their own date-fns locale when one is bundled (`en-GB` → `enGB`, 24-hour clock and day-first `P`), otherwise to the language.
  - **Failures:** a settings lookup that fails falls back to env defaults (or the tenant zone, for the user lookup) and reports the error through telemetry (`shared.date_locale_request_resolver_failed`, `configs.date_locale.scope_resolve_failed`, `user_time_zone_failed`, `unexpected`). Renders without a request scope are treated as anonymous and not reported. The settings record is identified by its tenant ID in the optimistic lock, the mutation guards and the action log.
  - **First day of week:** resolved as configured day → the configured formatting locale's own week start, from the full regional tag via `Intl.Locale` week info (`en-GB` Monday, `en-US` Sunday, `ar-EG` Saturday; runtimes without week info use the CLDR `weekData` region table, including Friday for `MV`) → Monday. The app UI language never decides it, so an unconfigured tenant keeps a Monday week. The settings page shows the effective day and its source (`resolveFirstDayOfWeek` in `@open-mercato/shared/lib/date-locale/weekStart`).

- 2026-12-04: Root and backend layouts share a render-cached settings boundary. It resolves staff auth once and passes its owned container and tenant/user scope to the settings resolver. The portal continues to pass its portal-authenticated tenant scope.
- 2026-12-16: Enterprise display follow-up (superseding #8729). Migrated remaining enterprise date/time display surfaces in `security` (enforcement, users, user form, sign-in timestamps, portal MFA admin widget, portal security & grace notice), `sso` (config list, domain verification challenge/verified timestamps, SCIM tokens/logs, activity tab), `agent_orchestrator` (process detail day dividers & short times, trigger next-run previews, shared `formatDateTime` & `formatTimeShort` across all cockpit pages/drawers, KPI panel, and trace explorer timezone alignment), `database_usage` (snapshot timestamps), `maintenance` (status widget), and `data_exit` (run & erasure timestamps) onto `formatDisplayDate` / `formatDisplayDateTime` / `todayInZone` / `toZonedWallClock` with `useDateLocaleSettings()`. MFA relative-time components remain on `useDateFnsLocale()` (already localized in #10016). Added unit tests across migrated modules and Playwright integration tests (`TC-SEC-DATE-LOCALE-001`, `TC-SSO-UI-003`).
