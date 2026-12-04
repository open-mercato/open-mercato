# Extensible Locale Set

## TLDR

The set of languages Open Mercato can serve was a closed TypeScript union
(`type Locale = 'en' | 'pl' | 'es' | 'de' | 'ko'`), so a downstream application could not add
a language without patching `node_modules` or waiting for a platform release. This spec makes
the set extensible at three levels — compile time (a registry interface apps augment), runtime
(a `globalThis` locale registry), and operations (the existing tenant-scoped
`translations.supported_locales` setting now drives the UI locale set, not just the content
translation editor) — while leaving an application that adds nothing byte-for-byte unchanged.

**No new language is added by this change.** The shipped set remains `en, pl, es, de, ko`.

## Overview

Three independent mechanisms, each useful on its own:

| Level | Who uses it | Mechanism |
|-------|-------------|-----------|
| Type | Application developer | `declare module` augmentation of `LocaleRegistry` |
| Runtime | Application developer | `registerLocales([...])` at bootstrap |
| Operations | Tenant administrator | Settings → Module Configs → Translations |

Plus two supporting changes that make an added locale actually usable: a shared locale-label
resolver that degrades gracefully for any code, and a default-locale fallback layer in
`loadDictionary` so an untranslated locale renders English rather than raw keys.

## Problem Statement

`packages/shared/src/lib/i18n/config.ts` was four lines, and its first line was the blocker:

```ts
export type Locale = 'en' | 'pl' | 'es' | 'de' | 'ko'
```

A union type is a compile-time construct. No environment variable, config value, DI
registration or runtime hook can widen one. Three consequences followed:

1. **Adding a language required a platform release.** Korean was added in commit `2d44e63e6`,
   an edit to this file — precisely the coupling this spec removes.
2. **Local widening did not compile.** Three exhaustive `Record<Locale, string>` label maps
   (`packages/ui/src/backend/ProfileDropdown.tsx`, `packages/ui/src/frontend/LanguageSwitcher.tsx`,
   `packages/checkout/src/modules/checkout/components/PayPage.tsx`) became errors the moment an
   app widened the union, and `packages/shared/package.json` resolves `types` to source, so an
   app's `tsc` type-checks those files.
3. **Downstream apps patched `node_modules`** in two packages, and every platform release
   touching either file rejected the patches.

The platform was also inconsistent with itself. `packages/core/src/modules/translations/` already
treats supported locales as **runtime, tenant-scoped, `string[]` configuration**, with a finished
admin screen (`LocaleManager`) that offers all 183 ISO 639-1 codes, an ACL feature
(`translations.manage_locales`), a mutation guard, and a `PUT /api/translations/locales`
endpoint. Nothing in `detectLocale()`, `/api/auth/locale`, `LanguageSwitcher` or
`ProfileDropdown` read it. A tenant could add French and translate product titles into French,
but no one could switch the admin UI to French.

## Proposed Solution

### 1. Type layer — `LocaleRegistry`

```ts
export interface LocaleRegistry { en: true; pl: true; es: true; de: true; ko: true }
export type Locale = keyof LocaleRegistry & string
```

An application widens it from its own source tree:

```ts
declare module '@open-mercato/shared/lib/i18n/config' {
  interface LocaleRegistry { cs: true }
}
```

Unaugmented, `Locale` resolves to exactly the previous five-member union — same assignability,
same exhaustiveness. This is the idiom TypeScript uses on itself: `lib.es5.d.ts` declares
`NumberFormatOptionsStyleRegistry` with `type NumberFormatOptionsStyle = keyof …Registry`, and
`lib.es2020.intl.d.ts` additively merges `unit` into it.

Critically, an app that opts in **keeps exhaustiveness over its own extended set** — a
`Record<Locale, T>` in that app must now cover six locales. Widening `Locale` to `string` would
have silently destroyed that guarantee for the platform and every app relying on it.

### 2. Runtime layer — `locale-registry.ts`

A `globalThis`-keyed registry, matching the idiom already used by
`lib/modules/registry.ts`, `lib/i18n/dictionary-cache.ts` and `lib/di/container.ts` (all of which
document the same reason: tsx/esbuild can load one file as several module instances).

- `registerLocales(codes)` — normalizes (`pt_BR` → `pt-br`), validates against ISO 639-1,
  invalidates the dictionary cache, idempotent, and **warns rather than throws** on an unknown
  code so one bad entry cannot take an app down at boot.
- `getSupportedLocales()` — the platform baseline plus registered extras. Returns the `locales`
  array itself when nothing is registered, so the zero-config path allocates nothing, and memoizes
  the merged array otherwise so its identity is stable between mutations (`useSupportedLocales()`
  hands it straight to callers, and a fresh array per render would re-fire any `useEffect`
  depending on it).
- `isSupportedLocale(code)` — normalizes its argument the same way `registerLocales` normalizes
  what it stores, so the two cannot disagree about `pt-BR` vs `pt-br`.

The read side (`getSupportedLocales`, `isSupportedLocale`, `getRegisteredLocales`,
`normalizeLocaleCode`) lives in a separate `locale-set.ts` whose only import is `./config`, and
`locale-registry.ts` re-exports it so callers still have one import path. The split is what keeps
`context.tsx` — a `"use client"` module — from dragging the logger facade, the dictionary cache and
the ISO 639 table into every route that mounts `I18nProvider`: `locale-registry.ts` constructs its
logger lazily rather than at module scope for the same reason, since a module-level factory call is
a side effect no bundler can drop.

`locales` and `defaultLocale` keep their names, types and values. Consumers that validate user
input moved from the static array to `getSupportedLocales()`: `resolveSupportedLocale`,
`detectLocale` (both the cookie and `Accept-Language` branches), and `/api/auth/locale`.

The type layer is **advisory**; this is the authority. Declaration merging applies when a package
is *installed*, not when it is *enabled*, so the types can claim a locale the running app never
registered. Every entry point therefore validates at runtime regardless.

### 3. Client layer — through the existing provider

Server-side registration cannot reach client components: `lib/i18n/server.ts` pulls `server-only`,
and `LanguageSwitcher` is a `"use client"` component. The seam already existed — the root layout
computes locale configuration server-side and passes it into the client `I18nProvider`, exactly
as `localeLocked` does.

- `I18nContextValue` gains `supportedLocales`.
- `I18nProvider` gains an **optional** `supportedLocales` prop, defaulting to
  `getSupportedLocales()`, so the ~15 existing tests that mount `<I18nProvider locale dict />`
  are untouched.
- `useSupportedLocales()` is the hook the three label sites now iterate.

**Nested providers.** The backend layout mounts a *second* `I18nProvider` inside the root
layout's, and an inner provider wins for its whole subtree. Two rules follow, and both are
tested: a provider omitting a prop **inherits** it from the enclosing provider before falling
back to the process registry (so a future prop cannot be silently downgraded by a nested mount),
and a layout that resolves its own locale MUST resolve the served set too — otherwise it detects
against the process-wide set and can render a locale the root layout already rejected.
`resolveTranslations(options?)` takes the served set for exactly this; omitted, it behaves as
before and makes no tenant lookup, so the ~900 route-handler call sites are unaffected.

### 4. Label layer — `resolveLocaleLabel(locale, t?)`

Replaces all three exhaustive maps with one resolver:

1. shipped table → `t ? t('common.languages.german', 'Deutsch') : 'Deutsch'`
2. `Intl.DisplayNames([locale], { type: 'language' })` → the endonym for any code, no dependency
3. `locale.toUpperCase()` → never blank

The shipped five keep hand-written labels because `Intl` disagrees on casing (`español`,
`polski` vs. the rendered `Español`, `Polski`). `ProfileDropdown` passes no translator (it
renders endonyms); `LanguageSwitcher` and `PayPage` pass one (they render localized names). Output
is byte-identical for all five locales in all three components.

`locale-label.ts` deliberately does **not** consult `./iso639`. All three callers are client
components — the admin shell, the storefront switcher and the public checkout pay page — and
`iso639.ts` is a 186-entry table behind a module-scope `Set` that no bundler can tree-shake, so an
import here would ship 7 KB of language catalogue to a conversion-critical public route to render
five labels rung 1 already answered. `Intl.DisplayNames` names essentially any code an app would
plausibly register, so the catalogue was only ever a fallback for a fallback; a code `Intl` cannot
name degrades to its uppercased form. Server and admin callers that genuinely need the catalogue
(`TranslationManager`, `PUT /translations/locales`) keep importing `getIso639Label` directly.
`locale-label.test.ts` asserts the import graph so a future transitive import is caught.

### 5. Operations layer — the existing settings screen becomes authoritative

`packages/core/src/modules/translations/di.ts` registers a resolver that reads
`moduleConfigService.getValue('translations', 'supported_locales', { scope: { tenantId } })`.
`@open-mercato/shared` cannot read tenant configuration itself, so the dependency is inverted the
same way `registerTranslationOverlayPlugin` already inverts it for content translations.

The served set is the tenant's selection **intersected** with what the app can actually serve.
Intersecting rather than replacing means a code configured but with no dictionary source behind
it can never reach a language switcher, so a typo in the settings screen cannot strand a tenant
in a broken UI. An empty intersection falls back to the full set for the same reason, and the
resolver never throws — it runs in the root layout, where a failure would take down every page.

`defaultLocale` is always kept in a non-empty served set. `detectLocale` falls back to it whenever
neither the cookie nor `Accept-Language` matches, so a served set that excluded it would render a
page in a language the page's own switcher does not offer — a blank `Select` trigger, no checked
row in the profile menu, and no way for the user to get back. A selection that matches *nothing*
servable is treated as a typo rather than an opinion and still falls back to the full set, so the
default is not resurrected into a one-entry set. `detectLocale` re-checks its own fallback against
the set it was handed, so a caller that narrows by hand cannot reintroduce the same hole.

**Registration timing.** The resolver is registered at *module scope* in `translations/di.ts`,
not inside `register()`. Module DI registrars only run when the first request container is built,
but the root layout resolves the served set without ever building one — inside `register()` the
first render of a fresh process finds an empty slot and serves the un-narrowed set. The app
bootstrap imports `di.generated.ts` statically, so module scope fills the slot at import time.

**Two meanings, one setting.** The same stored value now answers two different questions: which
languages *content* can be translated into (any ISO 639-1 code) and which of those the *admin UI*
can be shown in (only codes the app has a dictionary for). The screen must not let a successful
add imply both: `GET /api/translations/locales` returns an additive `servable` array, and a chip
or suggestion outside it is labelled "content only". The default locale's remove control is
disabled with an explanation, because the served set keeps it whatever the selection says — a
chip list that claims otherwise is simply wrong.

Because this repurposes an **existing** persisted setting — until now it drove only the
content-translation editor — the upgrade note for it is a standalone, load-bearing heading with a
pre-upgrade instruction, not a footnote on a "no action required" entry. Tenants who narrowed the
selection for content-translation reasons would otherwise silently lose UI languages on deploy.

### 6. Dictionary fallback

Only ~76% of `t()` call sites (9,002 of 11,908 measured) pass an inline English fallback, so a
locale with no dictionary would render ~24% of its strings as raw keys such as
`translations.locales.title`. `loadDictionary(locale)` now layers the default-locale dictionary
underneath **locales outside the shipped baseline only**, then overlays the requested locale.
The shipped five keep byte-identical merge and cache semantics; an added locale degrades to
English, which is what every comparable platform does.

### 7. Tooling layer — translation checkers follow the locale set

`scripts/i18n-check-sync.ts` and `scripts/i18n-check-values.mjs` hard-coded
`['pl', 'es', 'de', 'ko']` as their target locales, a third copy of the platform set that had to be
edited by hand when `ko` was added. They also scan app-local modules, so an app that adds a language
got no key-parity check for it, and an app that does not serve a shipped language was told every one
of its modules is missing that file — with `--fix` writing English placeholders for it.

Both checkers now resolve target locales per module through `scripts/lib/i18n-locale-set.mjs`:

- **Outside `apps/`** (framework packages, official modules): the `locales` literal read from
  `packages/shared/src/lib/i18n/config.ts`, the same source of truth as the runtime. The parser
  anchors on `export const locales … = [`, so the `Locale[]` annotation cannot be mistaken for the
  literal (the pre-existing `scripts/dev.mjs` issue noted below).
- **Inside `apps/<app>/`**: the locale files present in `apps/<app>/src/i18n/`. That directory is
  already the step an app takes to add a language (upgrade note: add `src/i18n/<code>.json`), so it
  doubles as the app's declaration of which languages its own modules must carry. File names must
  use the normalized code `registerLocales` stores (lowercase, hyphenated: `pt-br.json`), and only
  count when their base code is an ISO 639-1 language from `packages/shared/src/lib/i18n/iso639.ts`
  (the table `registerLocales` validates against) or a code declared in `config.ts`, so an unrelated
  file such as `faq.json` or `app.json` is ignored. An app without that directory follows the platform set.

The resolver fails closed: an unreadable or inconsistent `config.ts` (including a `locales` array
that is not entirely string literals) and a locale-shaped app file that is not normalized
(`pt-BR.json`, `zh_Hant.json`) abort the check instead of silently dropping a language. In this repository both scopes resolve to `en, pl, es, de, ko`, so
the checked locales, the findings, and the exit codes are unchanged; only the sync checker's
header changes, listing each resolved scope with its locales.

## Architecture

```
                    ┌─ compile time ─────────────────────────────┐
  app source ──────►│ declare module … { interface LocaleRegistry }│──► Locale widens
                    └────────────────────────────────────────────┘

                    ┌─ runtime (authority) ──────────────────────┐
  app bootstrap ───►│ registerLocales([...])  →  globalThis       │
                    │            getSupportedLocales()            │
                    └───────────────┬────────────────────────────┘
                                    │
  tenant settings ──► translations/di.ts registers resolver       │
                                    │                             │
                      resolveSupportedLocalesForRequest()  ◄──────┘
                        = tenant selection ∩ servable
                                    │
              root layout ──────────┴──────────────┐
                    │                              │
       detectLocale({ supportedLocales })   I18nProvider supportedLocales
                    │                              │
              loadDictionary                useSupportedLocales()
             (default-locale base                  │
              layer for added locales)   LanguageSwitcher / ProfileDropdown / PayPage
                                                   │
                                          resolveLocaleLabel(locale, t?)
```

## Data Models

No schema change. The operations layer reuses the existing `module_configs` row
`(module_id='translations', name='supported_locales', tenant_id=<tenant>)`, written by the
already-shipped `PUT /api/translations/locales`. No migration.

## API Contracts

| Route | Change |
|-------|--------|
| `POST /api/auth/locale` | Validates against the **request's** served set (`resolveSupportedLocalesForRequest()`) instead of a module-scope `Set` snapshot. A locale outside the caller's tenant selection is now a 400. |
| `GET /api/auth/locale` | Same. |
| `GET /api/translations/locales` | Additive `servable: string[]` in the 200 body — the locales the app can render its own UI in. `locales` is unchanged. |
| `PUT /api/translations/locales` | Unchanged. |

The zod schema on `/api/auth/locale` changed from `z.enum(locales)` to
`z.string().refine(isSupportedLocale)`. Both the `Set` and the enum were built at **module
scope**, so a locale registered after first import would have been rejected for the process
lifetime. The published OpenAPI document consequently describes `locale` as a string rather than
enumerating five values — accurate, since the valid set is now per-deployment and per-tenant. The
field carries a `.describe()` pointing at the `servable` array of `GET /api/translations/locales`,
which is the only source that can answer the question for the caller's own tenant.

Both handlers write a year-long `locale` cookie that `detectLocale` later reads back against the
request's served set. Validating the write against the wider process-wide registry let a tenant
that had selected `['en','pl']` `POST {"locale":"de"}`, receive `200 {"ok":true}`, and then see
English on every subsequent render — success reported, nothing changed, and the stale cookie losing
silently from then on. Resolving through `resolveSupportedLocalesForRequest()` makes the write side
agree with the read side. `defaultLocale` stays accepted whatever the selection says, because the
resolver keeps it servable; an unresolvable tenant lookup falls back to the full set, as everywhere
else.

## UI/UX

No visual change out of the box. The language switcher and profile dropdown render the same five
languages with the same labels. When a locale is added, it appears in both, labelled with its
endonym (e.g. `čeština`), and untranslated chrome falls back to English.

The Translations settings screen changes in three ways, all of them about not overstating what an
action did: its description names both effects of the setting; a locale the app cannot serve its
UI in is marked "content only" on its chip and in the add suggestions; and the default locale's
remove control is disabled with an explanation rather than accepting a removal the served set
immediately undoes.

**Out of scope, deliberately.** The English dictionary mixes endonyms (`common.languages.german =
"Deutsch"`) with exonyms (`korean = "Korean"`), so the same language reads `한국어` in the profile
menu and "Korean" on the login page. Pre-existing, and this change pins the rendered strings on
purpose; reconciling the convention touches five dictionaries and the label tests, so it belongs
in its own change.

## Configuration

| Surface | Who | Effect |
|---------|-----|--------|
| `declare module` augmentation | developer | widens `Locale` for the app's own typecheck |
| `registerLocales([...])` | developer | adds to the served set at runtime |
| Settings → Module Configs → Translations | tenant admin | narrows the served set for that tenant |
| `OM_FORCE_LOCALE` | ops | unchanged — still pins the app to one locale |

## Alternatives Considered

**Widen `Locale` to `string`.** One line, no new idiom. Rejected: it deletes every compile-time
guarantee the platform and its applications have. An app relying on an exhaustive
`Record<Locale, …>` as a drift guard would silently lose it with no error anywhere. The prior-art
survey found this is what most platforms do (Medusa, Shopify, Odoo, WordPress all use a plain
string), but they never had the union in the first place, so nothing regresses for them.

**Branded string (`string & { __locale?: never }`).** Accepts any code without augmentation, but
gives neither exhaustiveness nor autocomplete — most of the downside of `string` plus confusion.

**Generate the union from the filesystem** (as Saleor generates its enum from a CLDR dump at
boot). Rejected: the generator already discovers locales from `**/i18n/*.json`, but a generated
union in `config.ts` would still be a platform-owned file, and the app's own dictionaries live
outside the packages, so it does not solve the ownership problem.

**Make `detectLocale()` read tenant config itself.** Rejected: it is called from
`resolveTranslations()` on essentially every API route, and adding a container construction plus
a database read to that path is a real performance change. The optional options bag lets the one
caller that has request context (the root layout) pay the cost once per render.

## Implementation Approach

1. `config.ts` — `LocaleRegistry` + derived `Locale`; both `export const` lines untouched.
2. New `locale-registry.ts` — `globalThis` registry, resolver slot, request resolution.
3. New `locale-label.ts` — the three-rung label resolver (no ISO catalogue on the client path).
4. `locale.ts`, `server.ts`, `context.tsx` — read the registry; optional `detectLocale` options;
   optional provider prop; `useSupportedLocales()`; default-locale fallback in `loadDictionary`.
5. Three label sites — drop `Record<Locale, string>`, use the hook and the resolver.
6. `/api/auth/locale` — lazy validation, against the request's served set.
7. `translations/di.ts` + `lib/supported-locales.ts` — register the tenant resolver.
8. Root layout + `AppProviders` in the app and the create-app template.
9. Tests and the `config.typecheck.tsx` compile-time guard.
10. `scripts/lib/i18n-locale-set.mjs` + both translation checkers resolve target locales per scope,
    with `scripts/__tests__/i18n-locale-set.test.mjs`.

## Migration & Backward Compatibility

**Nothing is required of existing applications.** An app that adds nothing keeps the same five
locales, the same default, the same detection order, the same dictionary merge and cache
semantics, and the same rendered labels.

Per `BACKWARD_COMPATIBILITY.md`, every touched surface stays within its classification:

| Surface | Category | Change |
|---------|----------|--------|
| `Locale` | 2 — Type Definitions (STABLE) | Additive. Resolves to the identical union unless an app opts in; it can only ever **widen**, never narrow. |
| `locales`, `defaultLocale` | 2 (STABLE) | Unchanged — same name, type, value, order, and literal source text. |
| `detectLocale()` | 3 — Function Signatures (STABLE) | New **optional** parameter. |
| `I18nProvider` | 2 (STABLE) | New **optional** prop. |
| `resolveSupportedLocale`, `loadDictionary`, `useT`, `resolveTranslations` | 3 (STABLE) | Signatures unchanged. |
| `@open-mercato/shared/lib/i18n/*` | 4 — Import Paths (STABLE) | Additive only; two new modules, nothing moved or renamed. |
| `/api/auth/locale` | 7 — API Route URLs (STABLE) | Same URL, same status codes. |

Nothing is deprecated, so the deprecation protocol does not apply.

The one behaviour difference an application can observe: a locale **outside** the shipped
baseline now receives the default-locale dictionary as a base layer. This cannot affect
`en`/`pl`/`es`/`de`/`ko`, and no such locale can exist without the app opting in.

## Risks & Impact Review

| # | Scenario | Severity | Area | Mitigation | Residual |
|---|----------|----------|------|------------|----------|
| 1 | `Locale` accidentally degrades to `string` in a later refactor, silently deleting exhaustiveness everywhere | High | `packages/shared` | `config.typecheck.tsx` asserts `Locale` is mutually assignable with the five-member union and **not** with `string`; `locale-augmentation.test.ts` compiles fixtures with the real compiler | Low |
| 2 | Types claim a locale the running app never registered (declaration merging applies to *installed*, not *enabled*, packages — a documented Fastify pitfall) | Medium | app typecheck | The runtime registry is the sole authority; every validation point calls `getSupportedLocales()`/`isSupportedLocale()` rather than trusting the type | Low |
| 3 | A tenant configures a locale with no dictionary and strands its users | Medium | `translations` | The served set is intersected with what is servable; an empty intersection falls back to the full set; `defaultLocale` is always kept servable so the rendered locale is always selectable | Low |
| 3b | An existing tenant that narrowed `translations.supported_locales` for the content editor silently loses UI languages on upgrade | High | `translations` | Standalone UPGRADE_NOTES heading with an explicit pre-upgrade review instruction; `defaultLocale` guarantee bounds the worst case | Medium |
| 4 | The tenant-config read fails or is slow in the root layout, breaking every page | High | root layout | The resolver is wrapped in try/catch at two levels and falls back to the full set; `ModuleConfigService` caches 60s with tag invalidation; the read is skipped entirely for anonymous requests | Low |
| 5 | A module-scope snapshot of the locale set rejects a later-registered locale for the process lifetime | Medium | `/api/auth/locale` | Both the `Set` and the zod enum were replaced with per-request evaluation | Low |
| 6 | Rendered language labels change for existing locales | Medium | `packages/ui`, `packages/checkout` | The shipped five keep hand-written labels (measured: `Intl` returns lowercase `español`/`polski`); `locale-label.test.ts` pins all five in both the translator and no-translator modes | Low |
| 6b | A nested `I18nProvider` (backend layout) drops the served set and the admin switcher offers every shipped locale | High | app layouts, `packages/shared` | The backend layout resolves and passes the set explicitly; `I18nProvider` inherits an omitted prop from the enclosing provider; asserted at the rendered-option level in `ProfileDropdown.test.tsx` and on the layout's props in `layout-locale-set.test.tsx` | Low |
| 6c | An admin adds a locale the app cannot serve and believes the UI language set changed | Medium | `translations` | `GET /translations/locales` reports `servable`; non-servable chips and suggestions are labelled "content only"; the card description names both effects | Low |
| 7 | The default-locale base layer leaks English strings into `pl`/`es`/`de`/`ko` | High | `packages/shared` | The layer applies only to locales outside the shipped baseline; `dictionary-locale-fallback.test.ts` asserts an English-only key does **not** appear in Polish | Low |
| 8 | The translation checkers silently stop checking a locale (config literal unreadable, or an app's `src/i18n/` emptied by mistake) | Medium | `scripts/` | An unreadable or inconsistent `config.ts` throws and fails the run; an app directory with no locale files falls back to the platform set rather than to nothing; the header prints every resolved scope and locale list; `i18n-locale-set.test.mjs` pins both behaviours | Low |

**Known pre-existing issue, not introduced here:** `scripts/dev.mjs` regex-parses `config.ts` as
text to build the dev splash screen, and its `parseStringArrayLiteral` finds the `[` of the
`Locale[]` type annotation before the array literal, so it already returns `[]` and falls back to
a stale four-locale list. Verified identical before and after this change. Worth a follow-up.

## Success Metrics

- An application can serve a locale the platform does not ship without patching any
  `@open-mercato/*` package — verified by compiling a downstream-app fixture.
- A tenant administrator can change the served set from Settings with no deploy.
- Zero-config behaviour is unchanged: the existing i18n test suites pass untouched.

## Final Compliance Report

| Requirement | Status |
|-------------|--------|
| No patching or forking to add a locale | Met — proven by `locale-augmentation.test.ts` |
| Works at runtime **and** type level | Met |
| Works in client components | Met — via `I18nProvider` prop + `useSupportedLocales()` |
| UI degrades gracefully for an unlabelled locale | Met — four-rung resolver, never blank |
| No regressions with zero config | Met — 7 pre-existing i18n suites pass unmodified |
| Backward compatible per `BACKWARD_COMPATIBILITY.md` | Met — additive only, table above |
| Type safety preserved | Met — exhaustiveness retained on the app's own extended set |
| Tests for the mechanism + regression coverage | Met — 5 new suites |
| No `any`, kebab-case filenames, zod validation, no new dependencies, no hand-written migrations | Met |

**Tests rewritten:** one — `apps/mercato/src/app/__tests__/layout.test.tsx` (and its template
mirror) `jest.mock`s `@open-mercato/shared/lib/i18n/server` with an explicit export list, so the
new `resolveSupportedLocalesForRequest` had to be added to the mock. This is a mock-completeness
change, not a behaviour change; an assertion covering the new prop was added alongside it.

## Open Questions

1. Should an application be able to override `defaultLocale`, not just the served set? Out of
   scope here; `OM_FORCE_LOCALE` covers the pinning case.
2. Should `isValidIso639` accept region subtags (`pt-BR`)? It rejects them today, which is
   stricter than every platform surveyed. `registerLocales` validates the base code so `pt-br`
   can be registered in code, but the settings screen cannot offer it.
3. Should UI chrome translations become DB-editable, so an operator could translate a new
   language without a deploy? Only Odoo and WordPress do this, both file-based. Deliberately out
   of scope.

## Changelog

### 2026-09-03
- Initial specification and implementation.
- Design-review follow-up: nested-provider inheritance plus an explicit served set in the backend
  layout; boot-time resolver registration; `servable` on `GET /translations/locales` with the
  "content only" qualifier and the default-locale removal guard on the settings screen. Endonym-vs-exonym
  label inconsistency recorded as out of scope; end-to-end integration coverage of the tenant narrowing
  is still open (code-review test gap 4).

### 2026-09-14
- Upstream code-review follow-up (PR #5887). Dropped the ISO 639-1 rung from `resolveLocaleLabel`
  so the 186-entry catalogue stops shipping in the storefront and public checkout client bundles,
  with an import-graph regression test. `/api/auth/locale` now validates writes against the
  request's served set rather than the process-wide registry, so a locale outside the tenant
  selection is a 400 instead of a silently-discarded cookie. `detectLocale` matches
  `Accept-Language` against the narrowed set directly, so `de, en` on an `en`-only tenant picks
  `en` instead of discarding the header. Settings screen: the chip list renders the effective
  served set (default locale pinned) instead of the raw stored selection, the post-save cache
  write refetches rather than inventing an empty `servable`, and `wms` warehouse country search
  uses the served set.

### 2026-09-15
- Tooling follow-up: `i18n-check-sync.ts` and `i18n-check-values.mjs` stop hard-coding
  `pl, es, de, ko`. Framework modules follow the `locales` literal in `config.ts`; modules under
  `apps/<app>/` follow that app's `src/i18n/` locale files, so an app that adds or drops a language
  is checked for exactly its own set. Same checked locales, findings, and exit codes in this
  repository; the sync checker's header now lists the resolved scopes.
- Review follow-up (PR #6114): the `config.ts` parser now requires the whole `locales` array to be
  string literals (a spread, identifier, empty member, empty array, or duplicate aborts the run instead of
  silently dropping members), and `i18n-check-values --module` filters modules before deriving the
  compared locales, so a platform module is never reported against an app-only locale. Covered by
  parser regressions in `i18n-locale-set.test.mjs` and CLI-level cases in `i18n-check-values-scopes.test.mjs`.
- An app's locale files must use normalized codes (lowercase, hyphenated — the form `registerLocales` stores).
  A locale-shaped file such as `pt-BR.json` or `zh_Hant.json` now aborts the run with the rename to make,
  instead of being silently left out of the app's checked set.

### 2026-11-04
- Follow-up #8436: app dictionary files count only when their base code is an ISO 639-1 language (read
  from `iso639.ts`) or a code declared in `config.ts`. Unrelated JSON files such as `faq.json` or `app.json`
  no longer enter either checker's target set, and the normalized-name check only fires for real language
  codes (`pt-BR.json` still aborts; `FAQ.json` is ignored). An undeclared code must also be a well-formed
  BCP 47 tag (`Intl.getCanonicalLocales`), so region, script and variant locales such as `pt-br`, `zh-hant`,
  `es-419`, `ca-valencia` or `de-1996` keep being checked — the same codes `registerLocales` accepts, since it
  validates only the ISO 639-1 base — while `my-app.json` or `id-map.json` is ignored. Known limit: a name that
  is itself a well-formed tag, such as `en-config.json` (`config` has the shape of a variant subtag), is read as
  a locale. A three-letter base such as `fil` must be declared in `config.ts`; `registerLocales` rejects it too.
- The `config.ts` parser ignores commented-out declarations, rejects a second `locales`/`defaultLocale`
  declaration, rejects declared codes that are not normalized, and requires `defaultLocale` to be a single
  string literal (an `as`/`satisfies` type suffix is allowed).

### 2026-11-30
- Follow-up #10954: an app can now **narrow** the served set with `restrictLocales(codes)`, the
  counterpart of `registerLocales`. See [Narrow the Supported Locale Set](2026-11-30-narrow-supported-locales.md).
