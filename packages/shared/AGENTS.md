# Shared Package — Agent Guidelines

Use `@open-mercato/shared` for cross-cutting utilities, types, DSL helpers, and infrastructure. MUST NOT import from `@open-mercato/core` or any domain package — shared has zero domain dependencies.

## Always

1. **MUST use precise types** — no `any`, use zod schemas + `z.infer`
2. **MUST check for existing utilities** before adding new helpers — avoid duplication
3. **MUST export narrow interfaces** (e.g., `QueryEngine`) — never pass `any`/`unknown`
4. **MUST centralize reusable types and constants here** to prevent drift across packages

## Ask First

- Ask before adding a domain-specific helper, new override domain, or shared public type that becomes a cross-package contract.
- Ask before changing import paths documented in this file.

## Never

- Never add domain-specific logic; this package is infrastructure only.
- Never import from `@open-mercato/core` or any domain package; shared has zero domain dependencies.
- Never gate raw feature arrays with `includes(...)`, `Set.has(...)`, or ad hoc wildcard matching.
- Never use `any` for exported shared interfaces.
- Never call `getCliModules()` / `hasCliModules()` / `registerCliModules()` from runtime code. Only the `mercato` bin populates that registry and `getCliModules()` fails **open** (`[]`), so runtime readers silently do nothing outside a CLI process - this is what made the events worker drop every persistent subscriber. Runtime code uses the app registry (`getModules()` from `lib/modules/registry`) or a DI-resolved service; only `packages/cli/**` and a module's own `cli.ts` may read it. Enforced by `src/modules/__tests__/cli-registry-boundary.test.ts`.

## Validation Commands

```bash
yarn workspace @open-mercato/shared test
yarn workspace @open-mercato/shared build
```

## Library Directory (`src/lib/`)

| Directory | When to use | Import path |
|-----------|-------------|-------------|
| `api/` | When building scoped API payloads | `@open-mercato/shared/lib/api/scoped` |
| `auth/` | When you need wildcard-aware feature matching or shared auth helpers | `@open-mercato/shared/lib/auth/featureMatch` |
| `auth/organizationScope` | When an organization-scoped API route must resolve the caller's organization — falls back to `actorOrgId` for an "all organizations" selection, but only while the effective tenant is still the actor's tenant. On `null` for an authenticated caller answer with `organizationScopeRequiredResponse()` (400, code `organization_scope_required`) — never 401 | `@open-mercato/shared/lib/auth/organizationScope` — `resolveActiveOrganizationId(auth)`, `organizationScopeRequiredResponse()` |
| `boolean/` | When parsing boolean strings from env/query params | `@open-mercato/shared/lib/boolean` |
| `browser/` | When persisting client UI state to `localStorage` — use the safe wrappers and the versioned-envelope helper instead of raw `localStorage` reads/writes | `@open-mercato/shared/lib/browser/safeLocalStorage`, `@open-mercato/shared/lib/browser/versionedPreference` |
| `catalog-visibility/` | When combining buyer-facing catalog assortment grants (group-level, channel-level) into one effective visibility check — `AssortmentScope`/`EffectiveAssortmentScope` types plus the pure `matchesOne`/`matchesScope`/`unionScopes`/`intersectScopes` algebra, plus `canonicalizeEffectiveScope`/`hashEffectiveScope` (16-hex digest for cache keys; the hash uses `node:crypto`, server-only). Imports nothing from `catalog`, `customer_groups`, `ecommerce`, or `cart` by construction; `customer_groups`'s `resolveAssortmentScope()` and `ecommerce`'s `BuyerContext.assortmentScope` composition build on top of it | `@open-mercato/shared/lib/catalog-visibility` |
| `commands/` | When implementing undo/redo command pattern | `@open-mercato/shared/lib/commands` |
| `commands/flush` | When a command mutates entities across multiple phases (scalar + relation syncs) — wraps phases in a single atomic flush | `@open-mercato/shared/lib/commands/flush` — `withAtomicFlush(em, phases, { transaction? })` |
| `commands/runCrudCommandWrite` | When a command writes an entity + custom fields + CRUD/index side effects in one logical operation — composes fork → atomic flush → custom-field write → side-effect queue in the only correct order. **Prefer this over composing the primitives by hand for new commands.** | `@open-mercato/shared/lib/commands/runCrudCommandWrite` — `runCrudCommandWrite({ ctx, entityId, action, scope, phases, customFields?, events?, indexer?, sideEffect })` |
| `crud/` | When building CRUD routes | `@open-mercato/shared/lib/crud` |
| `custom-fields/` | When handling custom field payloads | `@open-mercato/shared/lib/custom-fields` |
| `data/` | When you need `DataEngine` or `QueryEngine` types | `@open-mercato/shared/lib/data/engine` |
| `db/` | When resolving the ORM/connection-pool config (`resolvePoolConfig`, pool/timeout env knobs); when serializing a bounded write across processes under a Postgres transaction advisory lock (`withAdvisoryXactLock` — pass the request EntityManager; `fn` does all DB I/O on `txEm`, flushes its own writes, makes at most one external call, never nests `transactional` or forks; `maxConcurrentHolders` caps holders per process) | `@open-mercato/shared/lib/db/mikro`, `@open-mercato/shared/lib/db/advisoryLock` |
| `decimal.ts` | Raw exact decimal math for EXISTING `number` + `<field>Exact` money contracts and for non-monetary FX math (rates) - exact add/subtract/multiply, division that keeps at least 17 significant digits, half-up rounding, and `decimalStringSchema` (accepts number or string, outputs a canonical decimal string). MUST NOT do money math on JS `number`; round amounts with `resolveAmountDecimalPlaces(currency.decimalPlaces)`. New monetary values use `lib/money` instead | `@open-mercato/shared/lib/decimal` |
| `money/` | For EVERY new monetary value, in the shape for its layer: immutable `Money` (exact amount + `Currency`) in domain code (service signatures, command internals), `MoneyInput` in validated request/response payloads, `MoneySnapshot` in trusted messages, `MoneyColumns` in entities. Free functions (`addMoney`, `sumMoney`, `multiplyMoney`, `divideMoney`, `allocateMoney`, `convertMoney`, `rescaleMoney`, `compareMoney`, ...). A `Currency` comes ONLY from `await resolveCurrency(container, { code, tenantId, organizationId })` (no ISO fallback, throws `CurrencyNotResolvedError`). Cross-currency arithmetic throws `CurrencyMismatchError`; equal means same code AND decimal places. Rounding is never implicit: divide/convert/rescale/round take `{ decimalPlaces, mode }`, allocate takes `{ decimalPlaces }`. Client input: `moneyInputSchema` + `resolveMoney` (amounts stay exact; check `fitsCurrencyPrecision(money)` and answer 400 where a field must be in minor units). Queues/caches/events/JSON state: `snapshotMoney` + `restoreMoney` (never feed request input to `restoreMoney`). Persist with `MoneyColumns` (see Money Value Objects below). Spec: `.ai/specs/2026-10-22-money-value-object.md` | `@open-mercato/shared/lib/money` |
| `delivery/` | When scheduling delivery/retry attempts — exponential backoff with jitter for delivery pipelines (currently the push delivery worker) | `@open-mercato/shared/lib/delivery/retry` (`calculateBackoffDelayMs`) |
| `di/` | When setting up dependency injection (Awilix). The app-level hook (`src/di.ts` → `register`) is wired explicitly in BOTH bootstrap paths — `src/bootstrap.ts` for the Next.js runtime, `bootstrapFromAppRoot()` for worker/scheduler/CLI processes. Never rely on the legacy `import('@/di')` fallback: the alias does not exist outside the app bundler. A new HTTP or job entry point that builds containers MUST wrap its work in `runInRequestScope` (`lib/di/request-scope`): module emitters then dispatch on that request's container instead of another request's (#2963). Soft-resolve an optional peer with `tryResolve` | `@open-mercato/shared/lib/di`, `@open-mercato/shared/lib/di/tryResolve` |
| `encryption/` | When querying encrypted entities (MUST use instead of raw `em.find`) | `@open-mercato/shared/lib/encryption/find` |
| `i18n/` | When translating strings — `useT()` client-side, `resolveTranslations()` server-side | `@open-mercato/shared/lib/i18n/context` or `/server` |
| `indexers/` | When building query index helpers | `@open-mercato/shared/lib/indexers` |
| `logger/` | When emitting diagnostics — `createLogger(namespace)` instead of raw `console.*` (migrate incrementally, Boy Scout rule). Message-first with structured fields (`logger.warn('Payload too large', { event, maxBytes })`), errors under `err`, `child(bindings)` for context, `getLogLevel()`/`isLevelEnabled()` to gate expensive fields; level via `OM_LOG_LEVEL`. Never log credentials, PII, or payload bodies | `@open-mercato/shared/lib/logger` |
| `modules/` | When registering or listing modules; `onModulesRegistered(listener)` subscribes to (re-)registrations so a cache derived from the module list can drop what it built from an incomplete one — bootstrap may register an i18n-only set before the full module list merges in, and listeners fire only when the registered set actually changed, so nothing is added to the request path. Its governing contract — notification timing, fail-soft handling of a throwing or rejecting listener, snapshot-based change detection, listener lifetime under HMR, and the globals a test MUST clear — is [`.ai/specs/2026-08-12-module-registry-registration-listeners.md`](../../.ai/specs/2026-08-12-module-registry-registration-listeners.md); `surfaceFingerprint` gives a deploy-time hash of the enabled modules, their declared ACL features, and the backend route manifest — mix it into any cache key whose payload is derived from those (no DB write exists to tag-invalidate on, so an omitted fingerprint serves the pre-deploy payload forever). It cannot see React-element fields such as a route `icon`, so callers MUST still pass a `ttl` | `@open-mercato/shared/lib/modules/registry`, `@open-mercato/shared/lib/modules/surfaceFingerprint` |
| `number.ts` | When parsing numeric strings from env/query params with a fallback and optional min/integer constraint (`parseNumberWithDefault`), or when parsing a number a USER TYPED, which carries the application locale's decimal/group separators (`parseLocaleNumber`, returns `null` — never a silent `0` — on unparseable input). MUST NOT run API/DB values through `parseLocaleNumber`; those are already numbers. When an input REDISPLAYS a stored number (blur, reload, post-save), render it with `formatLocaleNumberInput(value, locale)` (`formatLocaleDecimalInput` for exact decimal strings; `parseLocaleDecimal` parses them back), never `String(value)`, which always emits a dot | `@open-mercato/shared/lib/number` |
| `openapi/` | When generating CRUD OpenAPI specs | `@open-mercato/shared/lib/openapi/crud` |
| `profiler/` | When profiling with `OM_PROFILE` env flag | `@open-mercato/shared/lib/profiler` |
| `search/` | When resolving record ids from the `search_tokens` index — MUST use instead of hand-rolling the Kysely lookup, for raw ORM/Kysely encrypted-column filters; QueryEngine owns this rewrite automatically | `@open-mercato/shared/lib/search/tokenLookup` |
| `string.ts` | When parsing comma-separated lists from CLI args/query params, or coercing a string to `undefined` when blank | `@open-mercato/shared/lib/string` |
| `testing/` | When bootstrapping tests — register only what the test needs | `@open-mercato/shared/lib/testing/bootstrap` |

## Module Types (`src/modules/`)

When you need shared type definitions, import from these:

| Need | Import from |
|------|-------------|
| Dashboard widget types | `@open-mercato/shared/modules/dashboard/widgets` |
| DSL helpers (`defineLink`, `entityId`, `cf.*`) | `@open-mercato/shared/modules/dsl` |
| Event declarations (`createModuleEvents`) | `@open-mercato/shared/modules/events` |
| Search config types (`SearchModuleConfig`) | `@open-mercato/shared/modules/search` |
| Module setup types (`ModuleSetupConfig`) | `@open-mercato/shared/modules/setup` |
| Module registry types (`Module`) | `@open-mercato/shared/modules/registry` |
| Resolving authored `PageMetadata` into a route manifest's flat shape (`resolvePageRouteMetadata`, and `resolveDeclaredPageRouteMetadata` for partial merges such as page overrides) | `@open-mercato/shared/modules/registry` |
| Module-level overrides (`ModuleOverrides`, dispatcher, per-domain compose helpers) | `@open-mercato/shared/modules/overrides` |

`registry.ts` re-exports `resolvePageRouteMetadata` from `@open-mercato/shared/modules/pageRouteMetadata`, where it lives so `overrides.ts` can reuse it without an import cycle. Import it from `registry` — the split is an implementation detail.

## Key Patterns

### Database Connection Pool — MUST keep total demand under `max_connections`

The MikroORM pool is configured from env via `resolvePoolConfig(process.env)` in
`@open-mercato/shared/lib/db/mikro` (pure and unit-testable). Each process gets
its own pool (`DB_POOL_MAX`, default 20). Because background worker jobs each run
in their own request container (one pooled connection per in-flight job), the
peak connection demand of all processes against one database is additive.

- **Invariant:** `web_pool_max + worker_pool_max + scheduler/overhead ≤ Postgres max_connections` (with headroom). Violating it lets background work starve the request/onboarding path — see `packages/queue/AGENTS.md` → Connection Budget.
- Tune per process with `DB_POOL_MAX` (and the opt-in `DB_STATEMENT_TIMEOUT_MS` / `DB_LOCK_TIMEOUT_MS`; `idle_in_transaction` defaults to a finite 120s). Bound the worker's job concurrency with `OM_WORKERS_DB_CONNECTION_BUDGET`.

### Encryption — MUST use instead of raw ORM queries

```typescript
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
const results = await findWithDecryption(em, 'Entity', filter, { tenantId, organizationId })
```

Encryption maps default to tenant-scoped keys. Use the additive `keyScope: 'system'` option only for records that must exist before a tenant does; the system scope remains authoritative after a tenant id is later assigned so existing ciphertext stays readable.

### Search Tokens — QueryEngine filters and direct ORM reads

```typescript
import { findEntityIdsBySearchTokens } from '@open-mercato/shared/lib/search/tokenLookup'

const match = await findEntityIdsBySearchTokens({
  db: em.getKysely<any>(),
  entityType: E.customers.customer_entity,
  query: term,
  fields: ['display_name', 'primary_email'],
  scope: { tenantId, organizationId },
})
if (!match.matched) throw new Error('[internal] Scoped token search is unavailable')
const filters = { id: { $in: match.ids }, tenantId, organizationId }
```

For QueryEngine list routes (`makeCrudRoute` with `entityId` + `fields`), use the normal `$ilike` filter. Both query engines own the token rewrite and apply trusted tenant/organization scope. Do not add a second manual ID-narrowing lookup to that path.

Raw ORM/Kysely predicates compare against stored ciphertext and cannot text-match plaintext. Use `findEntityIdsBySearchTokens` for those paths, with trusted tenant/organization scope, then constrain IDs before a scoped decrypted read. `matched: true` with `ids: []` is an empty result; `matched: false` means the index was not consulted, so do not treat it as successful search or fall back to ciphertext ILIKE.

Both paths require populated `search_tokens` for the entity, encrypted field, and records in the requested scope, enabled search, and a term long enough to tokenize. Declare `indexer` on the real write path, ensure the indexing events/worker run, and reindex existing records. Tokens are built from decrypted query-index documents independently of `search.ts` fulltext/vector policies; adding that file cannot repair an empty index. Prove a real encrypted fixture is indexed and found through the list API, including cross-organization denial; mocked/unit/build gates cannot establish this invariant.

When fallback would compare with ciphertext, both engines retain the existing warn-once log. Outside production, `meta.ciphertextSearchWarnings` additionally reports entity, field, reason and remediation hint on every affected query/list response, including `no-search-tokens`. No values, hashes or tenant IDs are exposed. Production response metadata is unchanged.

- `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=true` routes plaintext columns to per-word SQL containment; encrypted columns retain token lookup. The flag remains off by default; off, plaintext-column token matches are ANDed with folded containment (`lib/search/tokenContainment`).
- Direct `…WithDecryption` helpers warn outside production about `$like`/`$ilike`/`$re` in encrypted-field ORM predicates (`lib/encryption/likeFilterWarning`); they decrypt returned rows but cannot repair a ciphertext filter.

### Money Value Objects — MUST use for every new monetary value

```typescript
import { resolveCurrency, createMoney, sumMoney, divideMoney, snapshotMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import { MoneyColumns, moneyToColumns, moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
```

Adopter recipe for a new entity:
1. Embed: `@Embedded(() => MoneyColumns, { prefix: 'total_', nullable? }) total!: MoneyColumns` — produces `total_amount numeric`, `total_currency_code text`, `total_currency_decimal_places int`. MikroORM discovers the embeddable from the referencing entity; no re-export is needed.
2. Migration: `yarn db:generate`, keep only this entity's three columns per money field.
3. Boundary: commands/services convert with `moneyToColumns(money)` / `moneyFromColumns(columns)` (`columns ? moneyFromColumns(columns) : null` for nullable fields). Entities never hold `Money`.
4. Mixing stored money with freshly resolved money after a tenant precision change throws `CurrencyMismatchError`; call `rescaleMoney(stored, freshCurrency, rounding)` at the read boundary.
5. If the entity also references `currencies.Currency` by `currency_id` (an FK-id, as ledger, payables and cash documents do), keep it as the relational link for joins, reporting and rate lookups and keep `MoneyColumns` per amount as the snapshot (the "FK-id + snapshot" pattern). On write, load the currency row for the id with the same tenant/organization scope (`findOneWithDecryption`, `deletedAt: null`), resolve its code with `resolveCurrency`, and store the id next to `moneyToColumns(money)`. Never rebuild a stored `Money`'s currency from the id on read: the referenced currency can since have been disabled, soft-deleted, renamed (code changed) or re-scaled, while the snapshot restores exactly as written.

MUST NOT: build a `Currency` by hand or from the ISO table, pass request input to `restoreMoney`, round implicitly, or hide a `CurrencyMismatchError` in a `try`/`catch`. `lib/money/internal.ts` is not public API. Docs: `apps/docs/docs/framework/data-integrity/money-value-objects.mdx`.

### Boolean Parsing — MUST use instead of ad-hoc parsing

```typescript
import { parseBooleanToken, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
```

### Comma-Separated List Parsing — MUST use instead of ad-hoc splitting

```typescript
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
```

`parseCommaSeparatedList(value)` splits on commas, trims each entry, and drops blanks. Non-string
inputs (`null`/`undefined`) yield `[]`. MUST use it instead of hand-rolling
`value.split(',').map((s) => s.trim()).filter(Boolean)` when reading CLI flags or query params.

Keep the surrounding guard when a call site distinguishes "not supplied" (`undefined`) from
"supplied but empty" (`[]`) — the helper always returns an array:

```typescript
const roleNames = rolesCsv ? parseCommaSeparatedList(rolesCsv) : undefined
```

### Browser Storage — use the shared helpers instead of raw `localStorage`

Persisted client UI state MUST go through the shared `browser/` helpers, never raw `window.localStorage` reads/writes scattered per component:

```typescript
import { readJsonFromLocalStorage, writeJsonToLocalStorage } from '@open-mercato/shared/lib/browser/safeLocalStorage'
import { readVersionedPreference, writeVersionedPreference, clearVersionedPreference } from '@open-mercato/shared/lib/browser/versionedPreference'
```

- `safeLocalStorage` — SSR-safe, error-swallowing JSON get/set/remove. Use for raw values.
- `versionedPreference` — wraps a value in a `{ v, data }` envelope so schema changes can migrate or safely discard stale data. `readVersionedPreference(key, version, isValid, fallback, { legacyIsValid })` validates the envelope, discards version-mismatched or malformed data, and (when `legacyIsValid` is supplied) migrates a pre-envelope bare value forward on the next write. `readVersionedIdSet`/`writeVersionedIdSet` are convenience wrappers for the common "set of ids" shape.

**Versioning threshold** — when to reach for `versionedPreference` vs. a raw scalar:

- **Trivial scalar flags** (a single boolean/number/string with no schema to evolve, e.g. `om:sidebarCollapsed`, `om:progress:expanded`) MAY stay raw via `safeLocalStorage` (or a plain `'1'`/`'0'`). Add a one-line comment noting the deliberate choice.
- **Structured values** (objects, records, arrays of objects — anything whose shape can change incompatibly, e.g. a perspective snapshot, a model-picker selection, a sessions cache) MUST use a versioned envelope so a future shape change can migrate or discard old data instead of crashing or silently corrupting state.
- A slot that already carries its own inline version discriminator (e.g. `{ v, ... }` checked on read) is already migratable and need not be re-wrapped — re-wrapping changes the on-disk format and discards existing user data.

### i18n — MUST use for all user-facing strings

```typescript
// Client-side (React components)
import { useT } from '@open-mercato/shared/lib/i18n/context'
const t = useT()

// Server-side
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
const { t } = await resolveTranslations()
```

**User-facing vs internal errors.** When a `throw new Error(...)`, `createCrudFormError(...)`, `raiseCrudError(...)`, `toast.*(...)`, `CrudHttpError`/helper, or `NextResponse.json({ error })` message will surface to a user, route it through `t('module.errors.<key>')`. When it's a developer-only assertion (programming bug, container/wiring issue, contract violation that should never be triggered at runtime), prefix the literal with `[internal]` so the i18n hardcoded-string checker treats it as opted out:

```typescript
throw new Error('[internal] Event bus not available in container')
```

The detection scripts (`yarn i18n:check-hardcoded`, `yarn i18n:check-values`) live in `scripts/`. See `.ai/specs/2026-05-26-missing-translations-audit-and-remediation.md` for the full convention and the per-module allowlist format (`<module>/i18n/.hardcoded-allowlist.json`).

### Zod `.refine()`/`superRefine` messages — opt in to translation via `params.i18nKey`

A zod schema's built-in messages (`z.uuid()`'s "Invalid UUID", `min`/`max`, etc.) are not
translated — that is a separate, larger effort and out of scope here. A `.refine()` or
`superRefine` call's own `message`, however, is business-rule text this codebase writes, and
it CAN opt in to translation: attach `params: { i18nKey, i18nFallback }` alongside `message`,
and `makeCrudRoute`'s `handleError` (via `translateZodIssues` in
`packages/shared/src/lib/crud/factory.ts`) translates that issue's `message` through
`translate(i18nKey, i18nFallback)` before it reaches the client.

```typescript
const schema = z.object({ /* ... */ }).refine(
  (value) => /* business rule */,
  {
    message: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.',
    params: {
      i18nKey: 'ledger.errors.journalEntryLineNotOneSided',
      i18nFallback: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.',
    },
  },
)
```

This is per-schema, per-message and additive: an issue whose `params` has no `i18nKey` string
is left exactly as `.refine()` produced it — zero behavior change for every schema that hasn't
opted in. See `packages/core/src/modules/ledger/data/validators.ts` for the first real usage.

MUST NOT rely on this for a schema's own built-in type/format messages — only a `.refine()`/
`superRefine` custom `message` carries a `params` bag zod will pass through onto the issue.

### Request Scoping — use for scoped API payloads

```typescript
import { withScopedPayload, createScopedApiHelpers } from '@open-mercato/shared/lib/api/scoped'
```

### Feature Policy and Matching

Server authorization MUST use the consolidated policy:

```typescript
import {
  authorizeFeatures,
  resolveEffectiveFeatures,
} from '@open-mercato/shared/security/featurePolicy'
```

- Prefer the realm service (`rbacService.userHasAllFeatures` or `customerRbacService.userHasAllFeatures`) when a user and scope are available.
- Use `authorizeFeatures(required, subject)` only when the caller already has an ACL snapshot. It owns removed-feature, disabled-module, unrestricted-user, scope, and wildcard ordering.
- Use `resolveEffectiveFeatures(grants)` for browser capability payloads. It returns concrete IDs and never wildcards.
- Raw `loadAcl` / `getGrantedFeatures` remain valid for ACL management and infrastructure inspection, not as authorization entrypoints.

The low-level helpers remain pure for browser checks over effective projections and isolated grant-matching utilities:

```typescript
import { hasFeature, hasAllFeatures } from '@open-mercato/shared/security/features'
```

- Use `hasFeature(granted, 'module.action')` for single-feature checks.
- Use `hasAllFeatures(granted, required)` for arrays such as `features`, `requireFeatures`, or handler guard lists.
- MUST NOT use these low-level helpers as server authorization entrypoints.
- MUST NOT gate feature arrays with `includes(...)`, `Set.has(...)`, or ad hoc `every(...includes(...))` checks.

### CRUD HTTP Errors — MUST use the shared helpers instead of hand-rolling `CrudHttpError`

`@open-mercato/shared/lib/crud/errors` owns the standardized error shapes. Use the helper, not a raw `new CrudHttpError(...)`:

```typescript
import { assertFound, notFound, badRequest, forbidden, conflict } from '@open-mercato/shared/lib/crud/errors'

const deal = assertFound(await em.findOne(Deal, { id }), translate('customers.errors.deal_not_found', 'Deal not found'))
```

| Status | Helper |
|--------|--------|
| 400 | `badRequest(message)` |
| 403 | `forbidden(message?)` |
| 404 | `notFound(message?)` — or `assertFound(value, message)` when guarding a lookup |
| 409 | `conflict(message)` |

MUST rules:
- MUST NOT hand-roll `throw new CrudHttpError(404, { error: msg })`. Pick the helper that fits the call site:
  - **Inline lookup** → `const deal = assertFound(await em.findOne(Deal, { id }), msg)`. It throws the standardized 404 and returns the value narrowed to `T`, so there is no nullable intermediate binding.
  - **Guard statement** (multi-line lookup, or a compound condition such as `if (!entity || entity.tenantId !== auth.tenantId)`) → `throw notFound(msg)`. TypeScript already narrows the value after the throw, so this keeps tenant-scoping conditions explicit without losing type safety.
- `message` is passed through verbatim and is never derived from an entity name — keep routing 404 copy through `translate(...)` so it stays translatable.
- `assertFound` treats every falsy value as missing. Use it for entity/object lookups only, never to guard numbers or strings where `0`/`''` are valid results.

### Query Parameter Parsing — MUST NOT rebuild the query object with `Object.fromEntries`

```typescript
import { buildQueryParams, readQueryParamList, toQueryValueList } from '@open-mercato/shared/lib/crud/query-params'
```

`Object.fromEntries(url.searchParams.entries())` keeps only the LAST value of a repeated key, so `?status=win&status=loose` silently becomes `'loose'` (#5548). `buildQueryParams(url.searchParams)` groups instead: a key seen once stays a string, a key seen twice or more becomes `string[]`. It never splits on commas, so `?ids=a,b` and free-text filters keep their literal value. Where a field's contract says a comma separates values, use `readQueryParamList(searchParams, key)` (or `toQueryValueList(raw)` on an already-parsed value) — they treat the repeated and comma forms as equivalent. MUST use these instead of a per-route `getAll` + split + trim copy.

### CRUD Multi-ID Filtering

- Use `parseIdsParam()` and `mergeIdFilter()` from `@open-mercato/shared/lib/crud/ids` for factory-level `ids` query support.
- Keep `ids` format as comma-separated UUIDs (`?ids=uuid1,uuid2`) and intersect with existing `id` filters.

### Command Undo Pattern — read the snapshot via `extractUndoPayload`

A command's `buildLog()` returns `payload: { undo: { before, after } }`, but the command bus persists that under `commandPayload` (column `command_payload`, wrapped in a redo envelope) — **the stored `ActionLog` row has no top-level `payload`**. Reading `logEntry.payload` inside an `undo()` handler is therefore always `undefined`, which makes undo a silent no-op (issue #2504).

MUST rules:
- Inside `undo()`, read the snapshot **only** through `extractUndoPayload<UndoPayload<TSnapshot>>(logEntry)` from `@open-mercato/shared/lib/commands/undo`. It unwraps `commandPayload` (and the redo envelope) and falls back to `snapshotBefore`/`snapshotAfter`.
- Snapshot `Date`s come back as ISO strings: pass `{ dateFields: [...] }` (or `datePaths`) to `extractUndoPayload` before assigning them to entities (#6336).
- NEVER access `logEntry.payload` in an undo handler. The `logEntry` parameter is typed as `CommandUndoLogEntry`, which intentionally omits `payload` so this footgun is a compile-time error.
- Delete-undo should be robust to either deletion strategy: clear `deletedAt` when the row survives (soft delete), otherwise re-create the entity from the snapshot (mirror `packages/core/src/modules/sales/commands/configuration.ts`).

### Module-Level Overrides (`@open-mercato/shared/modules/overrides`)

Downstream apps replace or disable any contract a module presents through a single `entry.overrides` field on a `ModuleEntry`. The umbrella spec is `.ai/specs/implemented/2026-05-04-modules-ts-unified-overrides.md`; phases 1-19 are wired.

| Use case | Helper |
|----------|--------|
| Walk `enabledModules` and dispatch every `overrides.<domain>` shape to wired appliers | `applyModuleOverridesFromEnabledModules(enabledModules)` |
| Register a per-domain runtime hook (used by each wired phase) | `registerModuleOverrideApplier('<domain>', applier)` |
| API routes | `applyApiRouteOverrides()`, `composeApiRouteOverrides()`, `applyApiOverridesToManifests()` |
| Page routes | `applyPageRouteOverrides()`, `composePageRouteOverrides()`, `applyPageOverridesToManifests()` |
| Subscribers / workers / CLI / ACL / encryption / setup | `applyModuleOverridesToModules()` plus `applySubscriberOverrides()`, `applyWorkerOverrides()`, `applyCliOverrides()`, `applyAclFeatureOverrides()`, `applyEncryptionMapOverrides()` |
| Widgets | `applyInjectionWidgetOverridesToEntries()`, `applyInjectionWidgetOverridesToTables()`, `applyDashboardWidgetOverridesToEntries()`, `applyComponentOverridesToEntries()` |
| Notifications / interceptors / enrichers / guards | `applyNotificationTypeOverridesToEntries()`, `applyNotificationHandlerOverridesToEntries()`, `applyApiInterceptorOverridesToEntries()`, `applyCommandInterceptorOverridesToEntries()`, `applyResponseEnricherOverridesToEntries()`, `applyPageGuardOverridesToEntries()` |
| DI | `applyDiOverridesToContainer()` |
| Sidebar nav ordering | `applyNavGroupOrderOverrides()`, `getNavGroupOrderOverride()` |
| CrudForm sections | `applyFormSectionOverrides()`, `composeFormSectionOverrides()` |

MUST rules:
- `entry.overrides` is the ONLY canonical override surface — never patch upstream module source.
- API-route override keys are `'METHOD /api/path'` (method case-insensitive, path leading slash optional). Trailing slashes are stripped.
- Page-route override keys are `'/backend/path'` or `'/frontend/path'`.
- `null` disables the matching method; `{ handler, metadata? }` replaces it. Disabling every method on an entry drops the entry.
- The dispatcher SHOULD run from `bootstrap.ts` BEFORE any registry first-loads (`registerApiRouteManifests`, widget registries, notification registries, etc.) so the overrides take effect when the registry stores entries. It MUST also run in the browser before `ClientBootstrap` re-registers the injection/dashboard/notification registries — pass `{ domains: ['widgets', 'notifications'] }` there so server-only appliers are not reported as unwired — otherwise the raw generated registries overwrite the filtered ones and a disabled widget returns on hydration (#5152).
- `widgets.injection` keys accept EITHER identifier: the generated `entry.key` (`module:widget:file`) or the widget's own `entry.widgetId` (`module.injection.widget`). Both the entries registry and the injection tables resolve either spelling, so listing one is enough; listing both is accepted silently, and only genuinely conflicting values warn.
- An `enabledModules` entry gated on a **server-only** env var (anything not `NEXT_PUBLIC_*`) MUST NOT carry `widgets` or `notifications` overrides. The browser re-evaluates `modules.ts` with those reads `undefined`, so the entry is absent there: the server dispatches the override and the client does not, and the widget returns on hydration with nothing logged. Declare such an override on an ungated entry, or gate it on a `NEXT_PUBLIC_` var. Outside production `ClientBootstrap` warns for every module id in `enabled-module-ids.generated` that the browser-evaluated list is missing.
- Adding a new override domain MUST follow the umbrella spec: typed sub-shape + composer + runtime hook + tests + AGENTS.md/docs update + status-table tick.
- `nav.groupOrder` **prepends** group ids ahead of the built-in ordering; ids it does not name keep their current position. It is a default, resolved beneath role and per-user sidebar preferences, and an absent override MUST leave ordering byte-identical.
- Address `forms.sections` entries as `<hostId>/<formVariant>/<formOperation>/<sectionId>`. Preserve `null` through composition so the resolver can restore a base section or omit an addition. Runtime descriptors and registry validation belong outside the shared override composer.
- Declare facts and loader identities with `defineCrudFormSections` and `lazyCrudFormSectionRuntime` from `@open-mercato/shared/modules/form-sections`. Bind conventional hosts with `defineCrudRouteSectionHost` from `@open-mercato/shared/lib/crud/form-sections/derived-route-host`. Authorization, final-input validation, and target locking belong to the [section policy adapter](../../.ai/docs/module-development.md#crudform-section-policies).
- Nav ordering state lives on `globalThis` because its reader is `@open-mercato/core` while its writer is app bootstrap; a module-local variable would be invisible across duplicated module instances in standalone builds. The injection-widget `key`⇄`widgetId` alias index is on `globalThis` for the same reason — `@open-mercato/ui` writes it while filtering entries, `@open-mercato/core` reads it while filtering tables.

### Query Engine Extensibility (UMES)

Query engines support optional extension hooks via `QueryOptions.extensions`:

```typescript
import type { QueryExtensionsConfig } from '@open-mercato/shared/lib/query/types'

const result = await queryEngine.query('customers:person', {
  tenantId: auth.tenantId,
  organizationId: auth.orgId,
  extensions: {
    userId: auth.userId,
    container: diContainer,
    userFeatures: auth.features,
    resolve: (name) => diContainer.resolve(name),
  },
})
```

When `extensions` is provided:
- Sync `*.querying` subscribers can block or modify query options.
- Query-level enrichers (with `queryEngine.enabled: true`) run after the SQL query.
- Sync `*.queried` subscribers can modify the final result.
- Tenant/org scope guards are always re-applied after subscriber modifications.

Key types:
- `QueryExtensionsConfig` — Extension context (`@open-mercato/shared/lib/query/types`)
- `EnricherQueryEngineConfig` — Enricher opt-in config (`@open-mercato/shared/lib/crud/response-enricher`)
- `EnricherSurfaceSelector` — Registry selector (`@open-mercato/shared/lib/crud/enricher-registry`)
- `SyncQueryEventPayload` / `SyncQueryEventResult` — Event contracts (`@open-mercato/shared/lib/query/sync-query-event-types`)

To enable an enricher for query-engine pipelines, add `queryEngine` config:
```typescript
const enricher: ResponseEnricher = {
  id: 'mymodule.enricher',
  targetEntity: 'customers.person',
  queryEngine: { enabled: true, engines: ['basic', 'hybrid'], applyOn: ['list', 'detail'] },
  // ... enrichOne, enrichMany
}
```

## Before Adding a New Utility

1. Search existing `src/lib/` directories for similar functionality
2. Check if the utility belongs here (infrastructure) or in a domain package
3. Export a narrow, typed interface — avoid leaking implementation details
4. Add tests in `__tests__/`
5. Verify no circular dependency with domain packages
