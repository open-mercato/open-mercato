# Search Module - Agent Guidelines

When working on search functionality, use this guide. It covers indexing, querying, and configuring search across all entity types.

## Always

1. **MUST** resolve `SearchIndexer` from DI; direct `SearchIndexer` or `VectorIndexService` constructors pass `encryptedCustomFieldKeysResolver` and fail closed without it.
2. **MUST** create a `search.ts` file for every module with searchable entities.
3. **MUST** use `fieldPolicy.excluded` for sensitive fields in fulltext and vector field selection, and `fieldPolicy.searchable` for what `search_get` may return; list further fields for that tool alone in `fieldPolicy.returnable`, which changes no index. With neither list it answers with identity, title and subtitle only; with either, custom fields follow. A field in `excluded` or `hashOnly` MUST NOT appear in `buildSource` text, presenter or `formatResult`. Secret-looking names are always dropped, from tokens too (`@open-mercato/shared/lib/search/secret-fields`). To exclude a field from `search_tokens` (both plaintext and encrypted), declare `fieldPolicy.tokenExcluded` (or `OM_SEARCH_FIELD_BLOCKLIST` at runtime) and reindex; use `fieldPolicy.jsonTokenPaths` to allowlist sub-paths on JSON columns (raw JSON object keys are never tokenized).
4. **MUST** define `formatResult` for every entity that uses the tokens strategy -- without it, users see raw UUIDs instead of names.
5. **MUST** include `checksumSource` in every `buildSource` return value so the indexer can detect changes and skip redundant re-embedding.
6. **MUST** use the `entityId` format `module:entity_name` and ensure it matches the entity registry exactly.
7. **MUST** use `fieldPolicy.hashOnly` to omit PII from plaintext field selection when using a configured hash for exact lookup.
8. **MUST** declare `aclFeatures` on every entity, naming the owning module's view feature(s) — the same gate that entity's own list/read route enforces. `search.global` only authorizes *using* search; `aclFeatures` is what authorizes *reading the records*. Global search, the hybrid `GET /api/search/search` endpoint and the AI tools all fail closed, so an entity without it silently vanishes from results for every non-superadmin.
9. **MUST** use the optional `shouldIndex(ctx)` hook when only some records of an entity may be searchable (per-record opt-in). `SearchIndexer` evaluates it on every index/reindex path; `false` or a throw deletes the record from all strategies (fail closed), and the query index evaluates the same hook per record before writing `search_tokens` (tokens on `true`, deleted on `false`/throw), so tokens work without fulltext/vector providers and every token writer honors the gate.
10. **MUST** use the optional `filterResults(ctx)` hook when indexed records need a per-record read check beyond `aclFeatures` (e.g. the record's own open rule, message participant scope, or polymorphic sales document kinds). `SearchService.search()` runs it per entity after merging and before presenter enrichment, with `SearchOptions.viewer` (`{ auth, container }`); no viewer or a throw drops all of that entity's results (fail closed), and results can come back shorter than `limit`. When the hook hides every result of a full first `tokens` page, `SearchService.search()` reads one more `tokens` page (up to 100 rows, same tenant, organization and viewer) and runs the hook again on it, so a hook can be called twice per search. Callers that should return such entities MUST pass `viewer` (the `/api/search/search` and global search routes do, and so do the `search_query`, `search_get`, `search_aggregate`, `search.hybrid_search` and `search.get_record_context` AI tools — as the user, or as `api_key:<id>` with no user for API-key callers). Callers with no principal (the `search query` CLI, or agent context retrieval without a caller identity) pass none, so such entities stay hidden there; agent context retrieval with a caller identity passes an effective-ACL-clamped `viewer`. Polymorphic entities whose per-row read feature varies by record context may set `aclFeaturesMode: 'any'` alongside all candidate read features in `aclFeatures`, which MUST be paired with `filterResults` (`canReadSearchEntity` and CI drift guards fail closed otherwise).

## Ask First

- Ask before changing search strategy defaults, entity IDs, queue behavior, or vector provider assumptions.
- Ask before indexing a field whose sensitivity is unclear.

## Never

- Never call raw `fetch` against the search API; use `apiCall`/`apiCallOrThrow` from `@open-mercato/ui/backend/utils/apiCall`.
- Never include encrypted or sensitive fields in `buildSource` text output; they end up in plain text in vector stores.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/search test
yarn workspace @open-mercato/search build
```

## Search Strategies -- When to Use Each

Choose strategies based on what users need:

| Strategy | When to use | Backend required |
|----------|-------------|------------------|
| **Fulltext** | Fast, typo-tolerant search (names, descriptions, titles) | App-owned provider in `src/providers/fulltext.ts` (stock: `@open-mercato/fulltext-meilisearch`, `FULLTEXT_DRIVER` / `MEILISEARCH_HOST`) |
| **Vector** | When users need semantic/meaning-based search ("find customers interested in automation") | Embedding provider (`OPENAI_API_KEY` or Ollama) |
| **Tokens** | When you need baseline keyword search that always works, even without external services (compact keyed `HMAC-SHA256 → int8` `search_tokens` with declarative `tokenParentSource` 3-arm `UNION ALL`) | PostgreSQL (always available) |

Declare `fieldPolicy` (`enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`, `tokenExcluded`, `jsonTokenPaths`) and `tokenParentSource` in `search.ts` so `query_index` and `TokenSearchStrategy` keep `search_tokens` compact without hardcoding domain modules. `TokenSearchStrategy` receives `encryptionService` and `kmsService` from DI (`packages/search/src/di.ts`) for per-tenant and global HKDF token hashing.

Strategies automatically become unavailable if their backend is not configured (e.g., no `MEILISEARCH_HOST` means fulltext is unavailable).

Availability covers the **store**, not just its credentials. `VectorDriver` exposes optional `isHealthy()` / `getStatus()`; the pgvector driver reports `false` when the `vector` extension is neither installed nor installable, and `VectorSearchStrategy.isAvailable()` consumes it. Writes (`index`/`delete`/`purge`) stay fail-loud for available strategies — a driver that cannot serve its backend MUST report itself unhealthy rather than throwing per record. Settings > Search shows the reason when the store is unavailable.

## Configure Global Search (Cmd+K)

Search settings (Cmd+K strategies, embedding provider/model, auto-index flag) are
**tenant-scoped**: each tenant reads/writes its own row and never overwrites another
tenant's settings. A tenant with no saved row inherits the instance default (legacy
global row) and finally the env-derived default; GET responses carry a `source` of
`tenant | instance | env`. Scope is always derived from the authenticated context,
never from the request body. The vector index itself (shared pgvector table) stays
instance-level; per-tenant scoping covers settings selection, not the stored vectors.

Set global search dialog strategies per-tenant via **Settings > Search** or the API:

```typescript
// Get current config
GET /api/search/settings/global-search
// Response: { "enabledStrategies": ["fulltext", "vector", "tokens"], "source": "tenant", "updatedAt": "2026-12-01T10:00:00.000Z" }

// Update config (writes only this tenant's row)
POST /api/search/settings/global-search
// Header (optional): x-om-ext-optimistic-lock-expected-updated-at: <updatedAt from GET>
// Body: { "enabledStrategies": ["fulltext", "tokens"] }
// A stale header answers 409 optimistic_lock_conflict; no header keeps last-write-wins.
// Before the tenant has a stored row, the page sends OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION (epoch, via
// buildUpsertOptimisticLockHeader) so a save from a page loaded before another admin's first save also answers 409.
```

Provider availability is verified by an active, cached, fail-closed probe
(`embeddingProviderProbe`): Ollama is checked via `GET {OLLAMA_BASE_URL}/api/tags`
(no longer assumed reachable), key-based providers via env-key presence. The
embeddings GET returns per-provider `available`/`reason`; the embeddings POST
rejects selecting an unreachable provider with `409 { error, reason }`.

## Create a Search Configuration

### Place the file here

```
src/modules/<module>/search.ts
# or
packages/<package>/src/modules/<module>/search.ts
```

### Follow this structure

```typescript
import type {
  SearchModuleConfig,
  SearchBuildContext,
  SearchIndexSource,
  SearchResultPresenter,
  SearchResultLink,
} from '@open-mercato/shared/modules/search'

export const searchConfig: SearchModuleConfig = {
  // Optional: Override default strategies for all entities in this module
  defaultStrategies: ['fulltext', 'vector', 'tokens'],

  entities: [
    {
      entityId: 'your_module:your_entity',  // Must match entity registry
      enabled: true,                         // Toggle search on/off (default: true)
      priority: 10,                          // Higher = appears first in mixed results

      // Strategy-specific configurations below...
    },
  ],
}

export default searchConfig
```

## Configure Each Strategy

### Configure Fulltext

Use `fieldPolicy` to control field selection for fulltext indexing and vector fallback text.

```typescript
{
  entityId: 'your_module:your_entity',

  fieldPolicy: {
    // Indexed and searchable with typo tolerance
    searchable: ['name', 'description', 'title', 'notes'],

    // Also returned by search_get; not an allow-list for any index
    returnable: ['reference_number', 'status'],

    // Omit from plaintext search fields and use an approved hash for exact lookup
    hashOnly: ['email', 'phone', 'tax_id'],

    // Omit from fulltext and vector field selection
    excluded: ['password', 'ssn', 'bank_account', 'api_key'],
  },
}
```

Presenter data is stored directly in the fulltext index during indexing.

### Configure Vector

Use `buildSource` to generate text for embeddings. The returned text is converted to vectors for semantic search.

```typescript
{
  entityId: 'your_module:your_entity',

  buildSource: async (ctx: SearchBuildContext): Promise<SearchIndexSource | null> => {
    const lines: string[] = []

    // Add searchable text - this gets embedded as vectors
    lines.push(`Name: ${ctx.record.name}`)
    lines.push(`Description: ${ctx.record.description}`)

    // Include custom fields
    if (ctx.customFields.notes) {
      lines.push(`Notes: ${ctx.customFields.notes}`)
    }

    // Load related data if needed
    if (ctx.queryEngine) {
      const related = await ctx.queryEngine.query('other:entity', {
        tenantId: ctx.tenantId,
        filters: { id: ctx.record.related_id },
      })
      if (related.items[0]?.name) {
        lines.push(`Related: ${related.items[0].name}`)
      }
    }

    if (!lines.length) return null

    return {
      text: lines,  // String or string[] - gets embedded
      presenter: {
        title: ctx.record.name,
        subtitle: ctx.record.status,
        icon: 'lucide:file',
      },
      links: [
        { href: `/backend/your-module/${ctx.record.id}`, label: 'View', kind: 'primary' },
        { href: `/backend/your-module/${ctx.record.id}/edit`, label: 'Edit', kind: 'secondary' },
      ],
      // Used for change detection - only re-index if this changes
      checksumSource: {
        record: ctx.record,
        customFields: ctx.customFields,
      },
    }
  },
}
```

Presenter data is returned from `buildSource.presenter` and stored alongside vectors.

### Configure Tokens (Keyword)

Tokens index automatically from the `entity_indexes` table. No special indexing configuration needed.

Presenter is resolved at **search time** using `formatResult`. When `formatResult` is not defined, the system falls back to extracting common fields from the document.

```typescript
{
  entityId: 'your_module:your_entity',

  // REQUIRED for token search to show meaningful titles instead of UUIDs
  formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
    return {
      title: ctx.record.display_name ?? ctx.record.name ?? 'Unknown',
      subtitle: ctx.record.email ?? ctx.record.status,
      icon: 'lucide:user',
    }
  },
}
```

**Fallback field resolution order** (when `formatResult` is not defined):
1. `display_name`, `displayName`
2. `name`, `title`, `label`
3. `full_name`, `fullName`
4. `first_name`, `firstName`
5. `email`, `primary_email`
6. `code`, `sku`, `reference`
7. Any other non-system string field

## Use SearchBuildContext

When you need to access record data, custom fields, or related entities inside config functions, use the context object:

```typescript
interface SearchBuildContext {
  /** The database record being indexed */
  record: Record<string, unknown>

  /** Custom fields for the record (cf:* fields without prefix) */
  customFields: Record<string, unknown>

  /** Tenant ID (always available) */
  tenantId?: string | null

  /** Organization ID (if applicable) */
  organizationId?: string | null

  /** Query engine for loading related entities */
  queryEngine?: QueryEngine
}
```

### Load Related Data via QueryEngine

When you need richer search results that include parent or related entity names, use `queryEngine`:

```typescript
formatResult: async (ctx: SearchBuildContext): Promise<SearchResultPresenter | null> => {
  // Load parent entity for better display
  let parentName = 'Unknown'
  if (ctx.queryEngine && ctx.record.parent_id) {
    const result = await ctx.queryEngine.query('module:parent_entity', {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      filters: { id: ctx.record.parent_id },
      page: { page: 1, pageSize: 1 },
    })
    parentName = result.items[0]?.name ?? 'Unknown'
  }

  return {
    title: ctx.record.name,
    subtitle: `Parent: ${parentName}`,
    icon: 'lucide:folder',
  }
}
```

## Follow This Template When Configuring Search Entities

```typescript
{
  /** Entity identifier - MUST match entity registry */
  entityId: 'module:entity_name',

  /** Enable/disable search for this entity (default: true) */
  enabled: true,

  /** Result ordering priority - higher appears first (default: 0) */
  priority: 10,

  /** Override strategies for this specific entity */
  strategies: ['fulltext', 'tokens'],

  /** FOR VECTOR: Generate text for embeddings */
  buildSource: async (ctx) => ({ text: [...], presenter: {...}, checksumSource: {...} }),

  /** FOR TOKENS: Format result at search time */
  formatResult: async (ctx) => ({ title: '...', subtitle: '...', icon: '...' }),

  /** Primary URL when result is clicked */
  resolveUrl: async (ctx) => `/backend/module/${ctx.record.id}`,

  /** Additional action links */
  resolveLinks: async (ctx) => [
    { href: `/backend/module/${ctx.record.id}`, label: 'View', kind: 'primary' },
    { href: `/backend/module/${ctx.record.id}/edit`, label: 'Edit', kind: 'secondary' },
  ],

  /** Per-entity view feature(s) required to read this entity through search */
  aclFeatures: ['module.entity.view'],

  /** FOR FULLTEXT: Control field indexing */
  fieldPolicy: {
    searchable: ['name', 'description'],
    hashOnly: ['email'],
    excluded: ['password'],
  },
}
```

## Use These Types for Search Results

### When you need to define presenter display data, use SearchResultPresenter

```typescript
interface SearchResultPresenter {
  /** Main display text (required) */
  title: string

  /** Secondary text shown below title */
  subtitle?: string

  /** Icon identifier (e.g., 'lucide:user', 'user', 'building') */
  icon?: string
}
```

For an entity-type label, declare a `search.entityType.<module>.<entity>` translation key in your module's `i18n/*.json` (dictionaries merge flat, so a `search.*` key resolves from any module); all search surfaces render that label beside the result title. For per-record detail (such as a status or date), put it in `subtitle`.

### When you need to define action links on results, use SearchResultLink

```typescript
interface SearchResultLink {
  /** URL to navigate to */
  href: string

  /** Link label text */
  label: string

  /** Link style: 'primary' (main action) or 'secondary' (additional) */
  kind: 'primary' | 'secondary'
}
```

### When you need to pass search parameters, use SearchOptions

```typescript
interface SearchOptions {
  tenantId: string
  organizationId?: string | null
  limit?: number
  offset?: number
  strategies?: SearchStrategyId[]  // 'fulltext' | 'vector' | 'tokens'
  entityTypes?: string[]           // Filter by entity types
}
```

### When you need to read search results, use SearchResult

```typescript
interface SearchResult {
  entityId: string                 // e.g., 'customers:customer_person_profile'
  recordId: string                 // Primary key of the record
  score: number                    // Relevance score (0-1)
  source: SearchStrategyId         // Which strategy returned this result
  presenter?: SearchResultPresenter
  url?: string
  links?: SearchResultLink[]
  metadata?: Record<string, unknown>
}
```

### When you need to build an indexable document, use IndexableRecord

```typescript
interface IndexableRecord {
  entityId: string
  recordId: string
  tenantId: string
  organizationId?: string | null
  fields: Record<string, unknown>  // Searchable field values
  presenter?: SearchResultPresenter
  url?: string
  links?: SearchResultLink[]
  text?: string | string[]         // For vector embeddings
  checksumSource?: unknown         // For change detection
}
```

## Rely on Auto-Indexing via Events

When CRUD routes have `indexer: { entityType }` configured, the search module automatically:
1. Subscribes to entity create/update/delete events
2. Indexes new/updated records using the search.ts config
3. Removes deleted records from all indexes

No manual indexing code is needed for standard CRUD operations.

## Integrate Programmatically via DI

When you need search functionality from another module, resolve services from the DI container.

### Use SearchService for Direct Search and Index Operations

```typescript
import type { SearchService } from '@open-mercato/search'

const searchService = container.resolve('searchService') as SearchService

// Execute a search
const results = await searchService.search('john doe', {
  tenantId: 'tenant-123',
  organizationId: 'org-456',
  limit: 20,
  strategies: ['fulltext', 'vector'],
})

// Index a record
await searchService.index({
  entityId: 'customers:customer_person_profile',
  recordId: 'rec-123',
  tenantId: 'tenant-123',
  organizationId: 'org-456',
  fields: { name: 'John Doe', email: 'john@example.com' },
  presenter: { title: 'John Doe', subtitle: 'Customer' },
  url: '/backend/customers/people/rec-123',
})

// Bulk index, delete, purge
await searchService.bulkIndex([record1, record2])
await searchService.delete('customers:customer_person_profile', 'rec-123', 'tenant-123')
await searchService.purge('customers:customer_person_profile', 'tenant-123')
```

### Use SearchIndexer for Config-Aware Indexing

When you need automatic presenter/URL resolution based on `search.ts` config, use `SearchIndexer`:

```typescript
import type { SearchIndexer } from '@open-mercato/search'

const searchIndexer = container.resolve('searchIndexer') as SearchIndexer

// Index with automatic config-based formatting
await searchIndexer.indexRecord({
  entityId: 'customers:customer_person_profile',
  recordId: 'rec-123',
  tenantId: 'tenant-123',
  organizationId: 'org-456',
  record: { id: 'rec-123', name: 'John Doe', email: 'john@example.com' },
  customFields: { priority: 'high' },
})

// Index by ID (loads record from database)
const result = await searchIndexer.indexRecordById({
  entityId: 'customers:customer_person_profile',
  recordId: 'rec-123',
  tenantId: 'tenant-123',
})

// Check entity configuration
if (searchIndexer.isEntityEnabled('customers:customer_person_profile')) {
  // Entity is configured for indexing
}

// Reindex operations
await searchIndexer.reindexEntity({ entityId, tenantId, purgeFirst: true })
await searchIndexer.reindexAll({ tenantId, purgeFirst: true })
```

### DI Token Reference

| Token | Type | When to use |
|-------|------|-------------|
| `searchService` | `SearchService` | When you need to execute searches or directly index/delete records |
| `searchIndexer` | `SearchIndexer` | When you need config-aware indexing with automatic presenter resolution |
| `searchStrategies` | `SearchStrategy[]` | When you need to inspect or iterate over registered strategy instances |
| `activeFulltextProvider` | `ActiveFulltextProvider` | Active full-text provider definition, driver, selection source, and cached health probe |
| `fulltextIndexQueue` | `Queue` | Enqueue or monitor fulltext indexing jobs |
| `vectorIndexQueue` | `Queue` | Enqueue or monitor vector indexing jobs |

## REST API

### Query via GET /api/search

| Parameter | Type | Required | MUST rules |
|-----------|------|----------|------------|
| `q` | string | Yes | MUST be non-empty; this is the search query |
| `limit` | number | No | MUST NOT exceed 100 (default: 50) |
| `strategies` | string | No | Comma-separated: `fulltext,vector,tokens` |
| `entityTypes` | string | No | Comma-separated entity ids; intersected with the entity types the caller may read |

Requires `search.view`, and — like global search — returns only the entity types the
caller holds the declared `aclFeatures` for. Superadmins are exempt.

```bash
curl "https://your-app.com/api/search?q=john%20doe&limit=20" \
  -H "Authorization: Bearer <token>"
```

**Response:**
```json
{
  "results": [
    {
      "entityId": "customers:customer_person_profile",
      "recordId": "rec-123",
      "score": 0.95,
      "source": "fulltext",
      "presenter": { "title": "John Doe", "subtitle": "Customer" },
      "url": "/backend/customers/people/rec-123"
    }
  ],
  "strategiesUsed": ["fulltext", "vector"],
  "timing": 45
}
```

### Other Endpoints

| Endpoint | Method | Permission | When to use |
|----------|--------|------------|-------------|
| `/api/search/search/global` | GET | `search.global` | When you need the Cmd+K palette's results (filtered by the caller's per-entity view features) |
| `/api/search/settings/global-search` | GET | `search.view` | When you need to read which strategies are enabled for Cmd+K |
| `/api/search/settings/global-search` | POST | `search.manage` | When you need to update enabled strategies for a tenant |
| `/api/search/reindex` | POST | `search.manage` | When you need to trigger a fulltext reindex (after bulk data changes) |
| `/api/search/embeddings/reindex` | POST | `search.manage` | When you need to trigger a vector reindex (after embedding config changes) |
| `/api/search/embeddings/status` | GET | `search.view` | When you need to check vector indexing progress or errors |

## Environment Variables

| Variable | When to configure | MUST rules |
|----------|-------------------|------------|
| `FULLTEXT_DRIVER` | Select registered full-text provider (`src/providers/fulltext.ts`) | Canonical `scope/name` ID (e.g. `open-mercato/meilisearch`; legacy alias `meilisearch`). Enterprise adapters also require `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true` |
| `MEILISEARCH_HOST` | Stock Meilisearch endpoint | Valid URL; activates stock driver when `FULLTEXT_DRIVER` is unset |
| `MEILISEARCH_API_KEY` | Stock Meilisearch auth | Server master/admin key (optional in dev) |
| `OPENAI_API_KEY` | When enabling vector search with OpenAI | MUST be a valid OpenAI API key with embeddings access |
| `QUEUE_STRATEGY` | When choosing job processing mode | Set `local` for dev, `async` for production |
| `REDIS_URL` | When using `QUEUE_STRATEGY=async` | MUST be a valid Redis connection URL |
| `QUEUE_REDIS_URL` | When using a separate Redis for queues | Alternative to `REDIS_URL` for queue-specific connections |
| `OM_SEARCH_ENABLED` | When you need to disable the search module entirely | Default: `true`; set to `false` to disable |
| `OM_SEARCH_DEBUG` | When debugging search behavior | Enables verbose debug logging |
| `OM_SEARCH_MIN_LEN` | When tuning the Postgres `search_tokens` index | Default: `3`. Minimum token length + floor of prefix expansion. **Token strategy only** — no effect on fulltext/vector |
| `OM_SEARCH_ENABLE_PARTIAL` | When trading `search_tokens` size for prefix matching | Default: `true`. Prefix/partial expansion for tokens (Meilisearch unaffected); increases `search_tokens` size ~5–6×. **Token strategy only** |
| `OM_SEARCH_HASH_ALGO` | Legacy pre-cutover only (**deprecated**, `earliest-removal=0.13.0`, ignored on `compact_v2`) | Default: `sha256` (accepts `sha1`, `md5`). **Token strategy only** |
| `OM_SEARCH_STORE_RAW_TOKENS` | Legacy pre-cutover only (**deprecated**, `earliest-removal=0.13.0`, ignored on `compact_v2`) | Default: `false`. `compact_v2` never stores raw tokens. **Token strategy only** |
| `OM_SEARCH_FIELD_BLOCKLIST` | To exclude fields from `search_tokens` | Comma-separated, case-insensitive field-name substrings plus built-in `password,token,secret,hash,private_key,credential` and secret-looking names. Use `entityType@pattern` for one entity. After changes, run `yarn mercato query_index reindex --entity <entityType>` for each affected entity. |
| `OM_SEARCH_MAX_FIELD_CHARS` | When bounding large searchable values | Default: `20000`. Maximum input characters considered per field value before splitting or prefix expansion; `0` disables the limit. **Token strategy only** |
| `OM_SEARCH_MAX_TOKENS_PER_FIELD` | When bounding token fan-out for one field | Default: `5000`. Maximum distinct token rows across all values of one field; `0` disables the limit. **Token strategy only** |
| `OM_SEARCH_MAX_TOKENS_PER_RECORD` | When bounding token fan-out for one record | Default: `20000`. Maximum token rows across all fields in one indexed record; `0` disables the limit. **Token strategy only** |
| `OM_SEARCH_MAX_QUERY_TERMS` | When bounding the words one `tokens` query looks up | Default: `10`. Distinct query words looked up by global search, Cmd+K, storefront search, AI search tools, and list-route lookups (`findEntityIdsBySearchTokens` / `findEntityIdsBySearchTokensAcrossSources`); later words are ignored; `0` disables the limit. **Token strategy only** |
| `OM_SEARCH_TOKEN_PRESENCE_CACHE_MS` | When tuning the query engines' "does this entity have search tokens?" probe | Default: `30000` (ms); `0` disables. Process-level TTL cache in `@open-mercato/shared/lib/search/availability` — bounds how long a token purge or first-index is invisible to like/ilike routing. **Token strategy only** |
| `OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY` | When base `customers:customer_entity` rows should stay searchable | Default: `false`. A customer is found through their person/company profile, which carries the detail-page link; the base row adds only a navigation-less duplicate, and one that superadmins saw while nobody else did (#5046). `false` filters the type out of token results; `true` restores the previous behavior, where both rows are returned and the presenter enricher merges the pair. **Read-side only** — the `search_tokens` rows are still written, because `findEntityIdsBySearchTokens` (People/Companies list search) and the query engines' encrypted `like`/`ilike` rewrite resolve ids through them. No reindex needed either way. Policy lives in `packages/core/src/modules/query_index/lib/search-entity-policy.ts`. **Token strategy only** |
| `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` | Defaults to tenant data encryption | `false` allows plaintext. Rebuild via `POST /api/search/reindex` after changes. |
| `OM_LOG_LEVEL` | When debugging presenter enrichment | Set to `debug` to surface presenter enricher diagnostics (replaces the former `DEBUG_SEARCH_ENRICHER` flag) |

## Run Queue Workers

For production with `QUEUE_STRATEGY=async`:

```bash
# Fulltext indexing worker
yarn mercato search worker fulltext-indexing --concurrency=5

# Vector embedding indexing worker
yarn mercato search worker vector-indexing --concurrency=10
```

For development with `QUEUE_STRATEGY=local`, jobs process from `.mercato/queue/` automatically (or `QUEUE_BASE_DIR` if set).

## Use CLI Commands

### Check status
```bash
yarn mercato search status
```
Shows search module status, available strategies, and configuration.

### Run a search query
```bash
yarn mercato search query -q "search term" --tenant <id> [options]
```
Options:
- `--query, -q` - Search query (required)
- `--tenant` - Tenant ID (required)
- `--org` - Organization ID
- `--entity` - Entity types (comma-separated)
- `--strategy` - Strategies to use: `fulltext,vector,tokens`
- `--limit` - Max results (default: 20)

### Index a single record
```bash
yarn mercato search index --entity <entityId> --record <recordId> --tenant <id>
```
Options:
- `--entity` - Entity ID (e.g., `customers:customer_person_profile`)
- `--record` - Record ID
- `--tenant` - Tenant ID
- `--org` - Organization ID

### Reindex entities
```bash
yarn mercato search reindex --tenant <id> [options]
```
Options:
- `--tenant` - Tenant scope (required)
- `--org` - Organization scope
- `--entity` - Single entity to reindex (defaults to all)
- `--force` - Force reindex even if another job is running
- `--purgeFirst` - Purge before reindexing
- `--partitions` - Number of parallel partitions
- `--batch` - Override batch size

### Test Meilisearch connection
```bash
yarn mercato search test-meilisearch
```

### Start a queue worker
```bash
yarn mercato search worker <queue-name> --concurrency=<n>
```
Queues: `fulltext-indexing`, `vector-indexing`

### Show help
```bash
yarn mercato search help
```

## Reference: Full Search Config Example

See `packages/core/src/modules/customers/search.ts` for the reference implementation with:
- Multiple entities (person, company, deal, activity, comment)
- Related entity loading via queryEngine
- Custom field handling
- Presenter with fallback logic
- Field policies for sensitive data

## Common Patterns

### Load a Parent Entity for Display

```typescript
formatResult: async (ctx) => {
  const parent = ctx.queryEngine
    ? await loadParent(ctx.queryEngine, ctx.record.parent_id, ctx.tenantId)
    : null

  return {
    title: ctx.record.name,
    subtitle: parent?.display_name ?? 'No parent',
    icon: 'lucide:file',
  }
}
```

### Include Custom Fields in Vector Source

```typescript
buildSource: async (ctx) => {
  const lines: string[] = []

  // Standard fields
  lines.push(`Name: ${ctx.record.name}`)

  // Custom fields (already extracted without cf: prefix)
  for (const [key, value] of Object.entries(ctx.customFields)) {
    if (value != null) {
      lines.push(`${formatLabel(key)}: ${value}`)
    }
  }

  return { text: lines, presenter: {...} }
}
```

### Use Only Specific Strategies

```typescript
{
  entityId: 'module:entity',

  // Only fulltext - no vector embeddings
  fieldPolicy: { searchable: ['name'] },
  // NO buildSource = no vector search

  // formatResult still needed for token search fallback
  formatResult: async (ctx) => ({ title: ctx.record.name }),
}
```

### Protect Sensitive Data

```typescript
{
  entityId: 'module:entity',

  fieldPolicy: {
    searchable: ['name', 'description'],
    hashOnly: ['email', 'phone'],           // Omit from plaintext search fields
    excluded: ['ssn', 'password', 'token'], // Omit from fulltext and vector field selection
  },

  // Never put these fields in buildSource text
}
```

## Checklist: Add Search to a New Module

- [ ] Create `search.ts` in the module directory
- [ ] Export `searchConfig` with correct `entityId` matching the entity registry
- [ ] Declare `aclFeatures` with the owning module's view feature(s) — omitting it hides the entity from global search for every non-superadmin
- [ ] Define `fieldPolicy` for fulltext (mark sensitive fields as `excluded` or `hashOnly`)
- [ ] Define `buildSource` for vector search (include `checksumSource`)
- [ ] Define `formatResult` for tokens strategy
- [ ] Define `resolveUrl` and `resolveLinks` for result navigation
- [ ] Set `priority` to control ordering in mixed results
- [ ] Verify CRUD routes include `indexer: { entityType }` for auto-indexing
- [ ] Run `yarn generate` after adding the file
- [ ] Test with `yarn mercato search query -q "test" --tenant <id>`

## Checklist: Debug Search Issues

- [ ] Run `yarn mercato search status` to verify strategies and connectivity
- [ ] Run `yarn mercato search test-meilisearch` if fulltext is not returning results
- [ ] Check `OM_SEARCH_ENABLED` is not set to `false`
- [ ] Enable `OM_SEARCH_DEBUG=true` for verbose logging
- [ ] Set `OM_LOG_LEVEL=debug` if presenters are missing or wrong (surfaces presenter enricher diagnostics)
- [ ] Verify the entity has `enabled: true` (or omitted, since default is `true`)
- [ ] Verify the CRUD route has `indexer: { entityType }` for auto-indexing
- [ ] Check queue workers are running if using `QUEUE_STRATEGY=async`

## Where to Find Code When Modifying Search

```
packages/search/src/
├── modules/search/
│   ├── api/              # REST API routes
│   ├── cli.ts            # CLI commands
│   ├── di.ts             # DI registration
│   ├── subscribers/      # Event subscribers (fulltext_upsert, vector_upsert, delete)
│   └── workers/          # Queue workers (fulltext-index, vector-index)
├── fulltext/             # Fulltext drivers (Meilisearch)
├── indexer/              # SearchIndexer implementation
├── queue/                # Queue definitions
├── strategies/           # Strategy implementations
├── vector/               # Vector index service
└── service.ts            # SearchService implementation
```

See `packages/search/src/modules/search/README.md` for complete API reference and advanced configuration.
