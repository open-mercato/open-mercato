# Narrow the Supported Locale Set

## TLDR

An application cannot remove shipped locales from the set Open Mercato serves: `es`, `de` and `ko`
are always accepted from the `locale` cookie and `Accept-Language`, and always offered in the
language switcher, even when the app ships only `en` + `pl` (#10954). This spec adds one public
function, `restrictLocales(codes)`, next to `registerLocales`. It sets an app-level allow-list that
`getSupportedLocales()` intersects with the shipped and registered locales. Every consumer that
already reads `getSupportedLocales()` sees the narrowed set, and four call sites that still read the
raw `locales` constant move to the runtime set. Without a `restrictLocales` call nothing changes.

## Overview

[Extensible Locale Set](2026-09-03-extensible-locale-set.md) made the locale set **widen**: an app
adds a language with `registerLocales`, and a tenant narrows the switcher through the
`translations.supported_locales` setting. Nothing let the **app** narrow the shipped baseline.

| Level | Who | Mechanism | Direction |
|-------|-----|-----------|-----------|
| Runtime | App developer | `registerLocales([...])` | widen |
| Runtime | App developer | `restrictLocales([...])` (new) | narrow |
| Operations | Tenant admin | `translations.supported_locales` via the resolver slot | narrow, per request |
| Operations | Ops | `OM_FORCE_LOCALE` | pin one locale |

## Problem Statement

- `getSupportedLocales()` returns `locales` plus registered extras; `locales` is a constant.
- `registerLocales` only appends and has no inverse.
- `registerSupportedLocalesResolver` can narrow, but it is one global slot that the `translations`
  module already claims, and it only reaches `resolveSupportedLocalesForRequest()`. `detectLocale()`
  without options and `resolveTranslations()` in every route handler read the un-narrowed set.
- `OM_FORCE_LOCALE` pins a single locale; it cannot select a subset.

An app serving only `en` + `pl` therefore answers API requests in German when the browser sends
`Accept-Language: de`, and has to wrap its layouts and proxy with its own allow-list to prevent it.

## Proposed Solution

### `restrictLocales(codes: readonly string[] | null): void`

Exported from `@open-mercato/shared/lib/i18n/locale-registry` and re-exported from
`@open-mercato/shared/lib/i18n/server`, exactly like `registerLocales`.

- Stores an allow-list on `globalThis` (`__openMercatoI18nLocaleRestriction__`) in `locale-set.ts`,
  the same pattern and module as the registry, so it stays coherent across duplicated module
  instances and stays free of logger/ISO imports for client bundles.
- `getSupportedLocales()` returns `(shipped + registered) ∩ allow-list`, **always keeping
  `defaultLocale`**, in the platform's order. The result is memoized under the existing cache key, so
  the array identity stays stable between mutations.
- Each call **replaces** the allow-list; `null` lifts it. The intersection is computed on read, so it
  composes with `registerLocales` in either order, and allowing a code never registers it.
- Codes are normalized like `registerLocales` normalizes them. A code that is not an ISO 639-1
  language is ignored with a warning; a valid code the app does not serve has no effect.
- When the allow-list actually changes, the memoized set is reset and `invalidateDictionaryCache()`
  runs, matching `registerLocales`. An unchanged call does neither.

### Consumers that follow automatically

These already read `getSupportedLocales()` (verified, not assumed):

- `detectLocale()` — cookie and `Accept-Language` branches, plus `OM_FORCE_LOCALE` through
  `resolveForcedLocale` → `resolveSupportedLocale`. A forced locale outside the allow-list is
  ignored like any unsupported value.
- `resolveSupportedLocalesForRequest()` — the tenant resolver stays a single slot and now intersects
  with the narrowed base, including its "matches nothing → full set" fallback.
- `I18nProvider` / `useSupportedLocales()` — the root and backend layouts pass the request's resolved
  set, so the language switcher and profile menu show the narrowed list.
- `/api/auth/locale`, `resolveSupportedLocale`, `workflows` start validation, `wms` warehouse search.

### Call sites moved off the raw `locales` constant

| File | Before | After |
|------|--------|-------|
| `onboarding/api/post/onboarding.ts` | `locales.includes(raw)` | shipped **and** served: `locales.includes(raw) && getSupportedLocales().includes(raw)` |
| `onboarding/lib/ready-email.ts` | `locales.includes(raw)` | shipped **and** served, as above |
| `translations/api/get/locales.ts` | default selection and fallback `[...locales]` | shipped locales that are still served |
| `translations/components/TranslationManager.tsx` | client fallback `[...locales]` | shipped locales in `useSupportedLocales()` |
| `promotions/components/BenefitCard.tsx` | `getSupportedLocales()` read in the browser | `useSupportedLocales()` |

`BenefitCard` is a client component. The browser's own registry never sees a server-side
`restrictLocales` (or `registerLocales`) call, so it reads the set the server resolved for the request
through the i18n context instead.

Onboarding keeps the shipped-locale acceptance rule and only intersects it with the served set. An
app that registers a custom locale without an allow-list therefore still gets onboarding emails in
the default locale, exactly as before; only a restricted app narrows the accepted set.

The translations default selection deliberately stays "shipped locales" rather than the full served
set, so an app that only calls `registerLocales` keeps today's default; it is only narrowed.

### Left on the raw constant on purpose

`loadDictionary` (`server.ts`) uses `locales` to decide whether a locale needs the default-locale base
layer — that is about which locales **ship dictionaries**, not which are served, and a narrowed-away
shipped locale still ships its dictionary. `locale-registry.ts` uses it to skip re-registering shipped
codes. Neither is a served-set check.

## Architecture

```
registerLocales(['cs'])  ──► registered set ─┐
                                             ├─► getSupportedLocales() = (shipped + registered) ∩ allow-list ∪ {default}
restrictLocales(['en','pl']) ─► allow-list ──┘        │
                                                      ├─► detectLocale / resolveTranslations (API handlers)
                                                      ├─► resolveSupportedLocalesForRequest ─► tenant resolver ∩
                                                      │        └─► layouts ─► I18nProvider ─► switchers, BenefitCard
                                                      └─► /api/auth/locale, onboarding, translations
```

## Data Models

None. The allow-list is process-local runtime state set at bootstrap.

## API Contracts

No HTTP contract changes. `GET /api/translations/locales` keeps its shape; with an allow-list,
`servable` and the default `locales` selection are narrowed.

New TypeScript export (additive):

```ts
import { restrictLocales } from '@open-mercato/shared/lib/i18n/server'

restrictLocales(['en', 'pl'])
```

`getLocaleRestriction()` is exported from `locale-set`/`locale-registry` as a read-only test seam,
mirroring `getRegisteredLocales()`.

## Alternatives Considered

- **`OM_LOCALES=en,pl` env var.** The client bundle cannot read a server env var, so it would need a
  `NEXT_PUBLIC_` twin and two sources of truth. Out of scope; an app can call `restrictLocales` with
  its own env parsing.
- **`unregisterLocales(codes)`.** A deny-list goes stale when the platform ships a new locale: the new
  one would appear in every app until it is denied too. An allow-list is closed by default.
- **Make the tenant resolver composable and default `detectLocale` to it.** Larger change (every
  route handler would make a tenant lookup), and it still would not cover the raw `locales` readers.

## Implementation Approach

1. `locale-set.ts`: allow-list storage, intersection in `getSupportedLocales()`, change detection.
2. `locale-registry.ts`: `restrictLocales` with normalization, validation and cache invalidation;
   re-export from `server.ts`.
3. Move the call sites above to the runtime set.
4. Unit tests: `shared/lib/i18n/__tests__/locale-restriction.test.ts`, plus the translations
   `locales` route, onboarding start route and ready email (restricted, and registered without an
   allow-list), and `BenefitCard`.
5. Integration tests `translations/__integration__/TC-TRANS-023-served-locale-set.spec.ts` (shared
   instance) and `TC-TRANS-024-restricted-locale-set.spec.ts` (dedicated restricted instance), plus the
   `startIsolatedAppInstance` helper and the integration-only bootstrap hook (see below).
6. Docs: standalone app guide, `UPGRADE_NOTES.md`.

## Migration & Backward Compatibility

Nothing is required of existing applications. Without a `restrictLocales` call, `getSupportedLocales()`
returns exactly what it returned before (shipped plus app-registered locales; the `locales` instance
itself when nothing is registered). Onboarding and the translations default selection keep their previous result: they stay limited
to shipped locales, so an app that only calls `registerLocales` sees no change there either.

One deliberate exception: the promotions `BenefitCard` locale picker now reads the request's served
set from the i18n context instead of the browser registry, which only ever saw the shipped
locales. Even without `restrictLocales` it therefore follows a tenant's
`translations.supported_locales` selection and includes app-registered locales, as noted in
`UPGRADE_NOTES.md`.

| Surface | Category (`BACKWARD_COMPATIBILITY.md`) | Change |
|---------|----------------------------------------|--------|
| `restrictLocales`, `getLocaleRestriction` | 3 — Function Signatures | New exports, additive |
| `@open-mercato/shared/lib/i18n/server` | 4 — Import Paths | One more re-export, additive |
| `getSupportedLocales`, `isSupportedLocale`, `detectLocale` | 3 | Signatures unchanged |
| `locales`, `defaultLocale`, `Locale` | 2 — Types | Unchanged |
| `GET /api/translations/locales` | 7 — API Routes | Same URL and shape |

Nothing is deprecated.

## Integration Coverage

| Path | Kind | Unrestricted app (TC-TRANS-023, shared instance) | Restricted app (TC-TRANS-024, dedicated instance) | Unit |
|------|------|--------------------------------------------------|---------------------------------------------------|------|
| `GET /api/translations/locales` | API | `servable` contains every shipped locale | `servable` is exactly `en`, `pl` | `locales-scope.test.ts` |
| `POST /api/auth/locale` | API | `de` → 200, unserved `fr` → 400 | `de` → 400, `pl` → 200 | `auth/api/__tests__/locale.route.test.ts` |
| Page negotiation (`detectLocale` in the root layout, `Accept-Language`) | UI | `Accept-Language: de` renders `<html lang="de">` | `Accept-Language: de` falls back to `<html lang="en">` | `locale-restriction.test.ts` |
| Language selector (`ProfileDropdown` via `I18nProvider`) | UI | every shipped locale offered | only `English` and `Polski` offered | `ProfileDropdown.test.tsx`, `locale-restriction.test.ts` |
| `POST /api/onboarding` verification email, workspace-ready email | API | — | — | `onboarding-start-account-privacy.test.ts`, `ready-email.test.ts` |
| `BenefitCard` benefit label locales | UI | — | — | `BenefitCard.test.tsx` |

`restrictLocales` is a process-level bootstrap call, and the shared integration instance serves specs
that switch to `es`/`de`/`ko`, so it keeps the full set. TC-TRANS-024 instead starts **dedicated
instances** with `startIsolatedAppInstance` (`@open-mercato/core/helpers/integration/appInstance`): the
same production build and database, only the Next.js web server (no workers or scheduler competing for
jobs), plus `OM_INTEGRATION_RESTRICT_LOCALES=en,pl`. The app reads that variable in
`src/lib/i18n/register-dictionary-loader.ts` — the call site the standalone guide documents, which
both the root layout and the API/backend bootstrap import — and calls `restrictLocales` with it.

The allow-list lives on `globalThis`, so once any entry point has loaded the bootstrap, every other
entry point in that process sees it. To prove each entry point bootstraps it on its own, readiness is
probed on a static asset (no app code runs), and the API routes and the pages each get a fresh
instance: the API assertions run before any page has rendered.

The hook is honored only when `OM_INTEGRATION_TEST=true`, so it is inert in development and
production. It ships in the app and the create-app template (they are kept in sync), but it is a test
seam, not a supported way to configure locales: apps call `restrictLocales` directly, and the spec's
rejection of an `OM_LOCALES` env var (Alternatives Considered) stands. The spec skips with a reason only
outside the ephemeral integration runtime; inside it, a missing prerequisite fails the run.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|------|----------|------------|----------|
| A typo empties the allow-list and the app serves only the default locale | Low | Unknown codes warn at boot; the default locale is always kept, so the UI stays usable | Visible in logs, easy to fix |
| `restrictLocales` called only in a client module | Low | Documented as a server bootstrap call; client components read the server-resolved set through the context | None for the platform's own components |
| Stored per-user locales (e.g. notification or push copy) for a narrowed-away locale still load that dictionary when passed straight to `loadDictionary` | Low | Shipped dictionaries still exist, so copy renders correctly; only served-set checks change | Such copy may arrive in a locale the UI no longer offers |
| The type layer still claims `es`/`de`/`ko` | Low | Same as for registered locales: types are advisory, runtime is the authority | Unchanged |

## Final Compliance Report

- Tenant scoping: unaffected; the allow-list is process-level, the tenant resolver still narrows per request.
- No new dependencies, entities, migrations, events, ACL features or API routes.
- No hard-coded user-facing strings; the warning is a developer log.
- Backward compatible: additive exports only; no behavior change without the call, except the
  `BenefitCard` locale picker following the request's served set (see Migration & Backward Compatibility).

## Changelog

### 2026-11-30
- Initial specification and implementation (#10954): `restrictLocales`, the runtime set in
  onboarding and translations, `BenefitCard` reading the served set from the i18n context.
- Review follow-up: onboarding accepts shipped **and** served locales, so an app-registered locale
  without an allow-list keeps the previous default-locale email; added the Integration Coverage
  section and `TC-TRANS-023`.
- Second review follow-up: `TC-TRANS-024` covers the restricted app end to end on a dedicated app
  instances (`startIsolatedAppInstance` helper, integration-only `OM_INTEGRATION_RESTRICT_LOCALES`
  hook in the app's dictionary-loader bootstrap, mirrored in the create-app template), with the API
  routes and the pages each on a fresh instance.
