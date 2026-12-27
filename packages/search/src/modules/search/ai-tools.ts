import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { z } from 'zod'
import type {
  SearchEntityConfig,
  SearchResult,
  SearchOptions,
  SearchStrategyId,
  SearchViewer,
} from '@open-mercato/shared/modules/search'
import {
  canReadSearchEntity,
  type SearchEntityConfigLookup,
  type SearchEntityDenyReason,
} from './lib/entity-access'
import {
  planScopedSearch,
  resolveSearchEntityOrganizationIds,
  resolveSearchReadScope,
} from '@open-mercato/core/modules/directory/utils/searchReadScope'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildAiToolAccessSubject } from '@open-mercato/shared/lib/access/aiTool'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import type { AiToolLoadBeforeSingleRecord } from '@open-mercato/shared/lib/ai/tool-types'
import { normalizeCustomFieldKey } from '@open-mercato/shared/lib/custom-fields/keys'

const searchToolsLogger = createLogger('search.ai-tools')
const API_KEY_SUBJECT_PREFIX = 'api_key:'

/**
 * AI Tools definitions for the Search module.
 *
 * These tool definitions are discovered by the ai-assistant module's generator
 * and registered as MCP tools. The search module does not depend on ai-assistant.
 *
 * Tool Definition Format:
 * - name: Unique tool identifier (module_action format, no dots allowed)
 * - description: Human-readable description for AI clients
 * - inputSchema: Zod schema for input validation
 * - requiredFeatures: ACL features required to execute
 * - handler: Async function that executes the tool
 */

/**
 * Tool context provided by the MCP server at execution time.
 */
type ToolContext = {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: {
    resolve: <T = unknown>(name: string) => T
  }
  userFeatures: string[]
  isSuperAdmin: boolean
  apiKeyId?: string | null
  principalApiKeyId?: string | null
  apiKeyUserId?: string | null
}

/**
 * Tool definition structure.
 */
type AiToolDefinition = {
  name: string
  description: string
  inputSchema: z.ZodType<any>
  requiredFeatures?: string[]
  /**
   * Optional flag — when true, the tool is treated as a write by the
   * agent runtime and routed through the pending-action approval card.
   * Mirrors the public `AiToolDefinition.isMutation` flag without taking
   * a hard dependency on `@open-mercato/ai-assistant` here.
   */
  isMutation?: boolean
  loadBeforeRecord?: (input: unknown, ctx: ToolContext) => Promise<AiToolLoadBeforeSingleRecord | null>
  handler: (input: any, ctx: ToolContext) => Promise<unknown>
}

/**
 * Minimal shape of the `searchIndexer` DI service consumed by the per-entity
 * ACL / field-policy resolution below. Aliased rather than redeclared so the
 * tools and the global-search route cannot drift apart, and still narrow enough
 * to avoid importing the full `SearchIndexer` class into the tool module.
 */
type SearchIndexerLike = SearchEntityConfigLookup

class SearchToolAuthorizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SearchToolAuthorizationError'
  }
}

/**
 * Resolve the search config for an entity type and enforce the per-entity view
 * feature(s). Data-returning tools (`search_get` / `search_aggregate`) MUST NOT
 * rely on the search-administration `search.view` feature to gate record reads.
 *
 * Fails closed: when the entity is not configured for search, or has no
 * `aclFeatures` declared, access is denied so records are never exposed without
 * an explicit owning-module grant.
 */
function authorizeEntityAccess(entityType: string, ctx: ToolContext): SearchEntityConfig {
  const searchIndexer = ctx.container.resolve<SearchIndexerLike>('searchIndexer')
  const config = searchIndexer.getEntityConfig(entityType)

  if (!config) {
    throw new SearchToolAuthorizationError(
      `[internal] Entity type "${entityType}" is not configured for search`
    )
  }

  let denial: SearchEntityDenyReason | undefined
  const allowed = canReadSearchEntity(
    entityType,
    searchIndexer,
    { grantedFeatures: ctx.userFeatures, isSuperAdmin: ctx.isSuperAdmin },
    {
      onDeny: (_entityId, reason) => {
        denial = reason
      },
    },
  )
  if (allowed) return config

  if (denial === 'no-acl-features') {
    throw new SearchToolAuthorizationError(
      `[internal] Entity type "${entityType}" does not declare aclFeatures; access denied`
    )
  }

  if (denial === 'missing-result-filter') {
    throw new SearchToolAuthorizationError(
      `[internal] Entity type "${entityType}" declares aclFeaturesMode "any" without filterResults; access denied`
    )
  }

  const required = config.aclFeatures ?? []
  throw new SearchToolAuthorizationError(
    `[internal] Insufficient permissions for entity "${entityType}". Required: ${required.join(', ')}`
  )
}

/**
 * The caller the search runs for, so entities with a per-record `filterResults`
 * hook (e.g. document sections) apply their own open rule instead of dropping
 * every hit. An API-key caller is the key itself (`api_key:<id>`, no user), so
 * owner checks see the key's own ACL rather than its creator's. A session key is
 * the key together with its verified user (`principalApiKeyId`, `apiKeyUserId`).
 */
function buildSearchViewer(ctx: ToolContext): SearchViewer | undefined {
  if (!ctx.userId || !ctx.tenantId) return undefined
  const principalApiKeyId = ctx.principalApiKeyId || null
  const requesterApiKeyId = typeof ctx.apiKeyId === 'string' && ctx.apiKeyId.length > 0 ? ctx.apiKeyId : null
  const subjectApiKeyId = ctx.userId.startsWith(API_KEY_SUBJECT_PREFIX)
    ? ctx.userId.slice(API_KEY_SUBJECT_PREFIX.length)
    : null
  const apiKeyId = principalApiKeyId ?? requesterApiKeyId ?? subjectApiKeyId
  const apiKeyUserId = principalApiKeyId ? ctx.apiKeyUserId ?? null : null
  return {
    auth: {
      sub: apiKeyId ? `${API_KEY_SUBJECT_PREFIX}${apiKeyId}` : ctx.userId,
      tenantId: ctx.tenantId,
      orgId: ctx.organizationId ?? null,
      features: [...ctx.userFeatures],
      isSuperAdmin: ctx.isSuperAdmin === true,
      ...(apiKeyId
        ? { isApiKey: true, keyId: apiKeyId, ...(apiKeyUserId ? { userId: apiKeyUserId } : {}) }
        : { userId: ctx.userId }),
    },
    container: ctx.container,
  }
}

/**
 * Apply an entity's per-record `filterResults` hook to records a data-returning
 * tool reads directly through the query engine. Entities without the hook keep
 * every record; with the hook, a missing viewer or a throw keeps none.
 */
async function filterRecordsByVisibility<TRecord extends Record<string, unknown>>(
  entityType: string,
  records: TRecord[],
  config: SearchEntityConfig,
  ctx: ToolContext,
  organizationIds: string[] | undefined,
): Promise<TRecord[]> {
  const allowedIds = organizationIds ? new Set(organizationIds) : null
  records = records.filter((record) => {
    const tenantId = record.tenantId === undefined ? record.tenant_id : record.tenantId
    const organizationId = record.organizationId === undefined ? record.organization_id : record.organizationId
    return (tenantId === undefined || tenantId === ctx.tenantId)
      && (!allowedIds || organizationId === undefined || allowedIds.has(organizationId === null ? '' : String(organizationId)))
  })
  const filterResults = config.filterResults
  if (!filterResults || records.length === 0) return records
  const viewer = buildSearchViewer(ctx)
  if (!viewer || !ctx.tenantId) return []
  const candidates: Array<{ record: TRecord; result: SearchResult }> = []
  for (const record of records) {
    const recordId = typeof record.id === 'string' ? record.id : null
    if (!recordId) continue
    const recordOrganizationId = record.organizationId === undefined ? record.organization_id : record.organizationId
    const organizationId = typeof recordOrganizationId === 'string' ? recordOrganizationId : null
    candidates.push({ record, result: { entityId: entityType, recordId, organizationId, score: 1, source: 'tokens' } })
  }
  if (!candidates.length) return []
  try {
    const visible = new Set(
      await filterResults({
        entityId: entityType,
        results: candidates.map((candidate) => candidate.result),
        tenantId: ctx.tenantId,
        organizationIds,
        viewer,
      }),
    )
    return candidates.filter((candidate) => visible.has(candidate.result)).map((candidate) => candidate.record)
  } catch (error) {
    searchToolsLogger.warn('Result visibility filter failed; returning no records', {
      entityType,
      error: error instanceof Error ? error.message : String(error),
    })
    return []
  }
}

/**
 * Strip fields that the entity's field policy marks as sensitive
 * (`hashOnly` exact-match PII or fully `excluded`) from a query-engine record.
 * Defense-in-depth so even an authorized caller never receives decrypted PII or
 * fields a `fieldPolicy` keeps out of search.
 */
function stripSensitiveFields(
  record: Record<string, unknown>,
  config: SearchEntityConfig
): Record<string, unknown> {
  const sensitive = new Set<string>([
    ...(config.fieldPolicy?.hashOnly ?? []),
    ...(config.fieldPolicy?.excluded ?? []),
  ])
  if (sensitive.size === 0) return record
  const sensitiveKeys = new Set(Array.from(sensitive, normalizeCustomFieldKey))
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    const fieldName = key.replace(/^cf[:_]/, '')
    if (sensitive.has(fieldName) || sensitiveKeys.has(normalizeCustomFieldKey(key))) continue
    safe[key] = value
  }
  return safe
}

/**
 * Determine whether a field is a safe aggregation grouping key for an entity.
 * Only fields explicitly declared `searchable` are allowed; `hashOnly` and
 * `excluded` (PII / sensitive) fields can never be enumerated via group-by.
 */
function isGroupByAllowed(field: string, config: SearchEntityConfig): boolean {
  const sensitive = new Set<string>([
    ...(config.fieldPolicy?.hashOnly ?? []),
    ...(config.fieldPolicy?.excluded ?? []),
  ])
  if (sensitive.has(field)) return false
  const searchable = config.fieldPolicy?.searchable ?? []
  return searchable.includes(field)
}

// =============================================================================
// Tool Definitions
// =============================================================================

const SEARCH_VIEW_FEATURES = ['search.view']

function resolveToolAccessSubject(ctx: ToolContext) {
  return buildAiToolAccessSubject({
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    container: ctx.container as unknown as AwilixContainer,
    apiKeyId: ctx.apiKeyId ?? null,
    principalApiKeyId: ctx.principalApiKeyId ?? undefined,
    apiKeyUserId: ctx.apiKeyUserId ?? undefined,
  }, SEARCH_VIEW_FEATURES)
}

const searchQueryTool: AiToolDefinition = {
  name: 'search_query',
  description: `Search across all data using hybrid search. Use this FIRST for finding records.

Returns: title, subtitle, entityType, recordId, url for each match.
Searches customers, products, orders, deals, and more in one call.`,
  inputSchema: z.object({
    query: z.string().min(1).describe('The search query text'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe('Maximum number of results to return (default: 20)'),
    entityTypes: z
      .array(z.string())
      .optional()
      .describe(
        'Filter to specific entity types (e.g., ["customers:customer_person_profile", "catalog:product"])'
      ),
    strategies: z
      .array(z.enum(['fulltext', 'vector', 'tokens']))
      .optional()
      .describe('Specific search strategies to use (default: all available)'),
  }),
  requiredFeatures: ['search.global'],
  handler: async (input, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required for search')
    }

    const searchService = ctx.container.resolve<{
      search: (query: string, options: SearchOptions) => Promise<SearchResult[]>
    }>('searchService')
    const searchIndexer = ctx.container.resolve<SearchIndexerLike>('searchIndexer')
    const subject = { grantedFeatures: ctx.userFeatures, isSuperAdmin: ctx.isSuperAdmin }
    const viewer = buildSearchViewer(ctx)
    const scope = viewer ? await resolveSearchReadScope(viewer, { selectedId: ctx.organizationId }) : null
    const plan = planScopedSearch(scope, searchIndexer, input.entityTypes, subject)
    if (!plan) return { query: input.query, totalResults: 0, results: [] }

    const rawResults = await searchService.search(input.query, {
      tenantId: ctx.tenantId,
      organizationIds: plan.organizationIds,
      entityTypes: plan.entityTypes,
      strategies: input.strategies as SearchStrategyId[],
      limit: input.limit,
      viewer,
    })
    const results = plan.filterResults(rawResults)

    return {
      query: input.query,
      totalResults: results.length,
      results: results.map((result) => ({
        entityType: result.entityId,
        recordId: result.recordId,
        score: Math.round(result.score * 100) / 100,
        source: result.source,
        title: result.presenter?.title ?? result.recordId,
        subtitle: result.presenter?.subtitle,
        url: result.url,
      })),
    }
  },
}

const searchStatusTool: AiToolDefinition = {
  name: 'search_status',
  description:
    'Get the current status of the search module, including available search strategies and their availability.',
  inputSchema: z.object({}),
  requiredFeatures: ['search.view'],
  handler: async (_input, ctx) => {
    const searchService = ctx.container.resolve<{
      getStrategies: () => Array<{
        id: string
        name: string
        priority: number
        isAvailable: () => Promise<boolean>
      }>
      getDefaultStrategies: () => string[]
    }>('searchService')

    const strategies = searchService.getStrategies()
    const defaultStrategies = searchService.getDefaultStrategies()

    const strategyStatus = await Promise.all(
      strategies.map(async (strategy) => ({
        id: strategy.id,
        name: strategy.name,
        priority: strategy.priority,
        isAvailable: await strategy.isAvailable(),
        isDefault: defaultStrategies.includes(strategy.id),
      }))
    )

    return {
      strategiesRegistered: strategies.length,
      defaultStrategies,
      strategies: strategyStatus,
    }
  },
}

// =============================================================================
// search.get - Retrieve full record details by entity type and ID
// =============================================================================

const searchGetTool: AiToolDefinition = {
  name: 'search_get',
  description: `Get full record details by entityType and recordId from search_query results.`,
  inputSchema: z.object({
    entityType: z
      .string()
      .describe('The entity type (e.g., "customers:customer_company_profile", "customers:customer_deal")'),
    recordId: z.string().describe('The record ID (UUID)'),
  }),
  requiredFeatures: ['search.view'],
  handler: async (input, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required')
    }

    const entityConfig = authorizeEntityAccess(input.entityType, ctx)

    const viewer = buildSearchViewer(ctx)
    const scope = viewer ? await resolveSearchReadScope(viewer, { selectedId: ctx.organizationId }) : null
    const searchIndexer = ctx.container.resolve<SearchIndexerLike>('searchIndexer')
    const organizationIds = resolveSearchEntityOrganizationIds(scope, searchIndexer, input.entityType)
    const accessSubject = scope ? resolveToolAccessSubject({ ...ctx, organizationId: scope.selectedId }) : null
    if (organizationIds?.length === 0 || !accessSubject) {
      return {
        found: false,
        entityType: input.entityType,
        recordId: input.recordId,
        error: 'Record not found',
      }
    }

    const queryEngine = ctx.container.resolve<{
      query: (entityId: string, options: QueryOptions) => Promise<{ items: Record<string, unknown>[]; total: number }>
    }>('queryEngine')

    const result = await queryEngine.query(input.entityType, {
      tenantId: ctx.tenantId,
      organizationIds,
      accessSubject,
      filters: { id: input.recordId },
      includeCustomFields: true,
      page: { page: 1, pageSize: 1 },
    })

    const [rawRecord] = await filterRecordsByVisibility(
      input.entityType,
      result.items.filter((record) => record.id === input.recordId).slice(0, 1),
      entityConfig,
      ctx,
      organizationIds,
    )
    if (!rawRecord) {
      return {
        found: false,
        entityType: input.entityType,
        recordId: input.recordId,
        error: 'Record not found',
      }
    }

    const record = stripSensitiveFields(rawRecord, entityConfig)

    // Extract custom fields
    const customFields: Record<string, unknown> = {}
    const standardFields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (key.startsWith('cf:') || key.startsWith('cf_')) {
        customFields[key.replace(/^cf[:_]/, '')] = value
      } else {
        standardFields[key] = value
      }
    }

    // Build URL based on entity type
    let url: string | null = null
    const id = record.id ?? record.entity_id ?? input.recordId
    if (hasEnabledModulesRegistry() && !isModuleEnabled('customers')) {
      url = null
    } else if (input.entityType.includes('person')) {
      url = `/backend/customers/people/${id}`
    } else if (input.entityType.includes('company')) {
      url = `/backend/customers/companies/${id}`
    } else if (input.entityType.includes('deal')) {
      url = `/backend/customers/deals/${id}`
    } else if (input.entityType.includes('activity')) {
      const entityId = record.entity_id ?? record.entityId
      url = entityId ? `/backend/customers/companies/${entityId}#activity-${id}` : null
    }

    return {
      found: true,
      entityType: input.entityType,
      recordId: input.recordId,
      record: standardFields,
      customFields: Object.keys(customFields).length > 0 ? customFields : undefined,
      url,
    }
  },
}

// =============================================================================
// search.schema - Discover searchable entities and their fields
// =============================================================================

const searchSchemaTool: AiToolDefinition = {
  name: 'search_schema',
  description:
    'Discover searchable entities and their fields. Use this to learn what data can be searched and what fields are available for filtering.',
  inputSchema: z.object({
    entityType: z
      .string()
      .optional()
      .describe('Optional: Get schema for a specific entity type only'),
  }),
  requiredFeatures: ['search.view'],
  handler: async (input, ctx) => {
    const searchIndexer = ctx.container.resolve<{
      getAllEntityConfigs: () => Array<{
        entityId: string
        enabled?: boolean
        priority?: number
        strategies?: string[]
        fieldPolicy?: {
          searchable?: string[]
          hashOnly?: string[]
          excluded?: string[]
        }
      }>
    }>('searchIndexer')

    const allConfigs = searchIndexer.getAllEntityConfigs()
    const entities: Array<{
      entityId: string
      enabled: boolean
      priority: number
      strategies?: string[]
      searchableFields?: string[]
      hashOnlyFields?: string[]
      excludedFields?: string[]
    }> = []

    for (const entityConfig of allConfigs) {
      if (input.entityType && entityConfig.entityId !== input.entityType) {
        continue
      }

      entities.push({
        entityId: entityConfig.entityId,
        enabled: entityConfig.enabled !== false,
        priority: entityConfig.priority ?? 5,
        strategies: entityConfig.strategies,
        searchableFields: entityConfig.fieldPolicy?.searchable,
        hashOnlyFields: entityConfig.fieldPolicy?.hashOnly,
        excludedFields: entityConfig.fieldPolicy?.excluded,
      })
    }

    if (input.entityType && entities.length === 0) {
      return {
        found: false,
        entityType: input.entityType,
        error: 'Entity type not configured for search',
      }
    }

    return {
      totalEntities: entities.length,
      entities: entities.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)),
    }
  },
}

// =============================================================================
// search.aggregate - Get counts grouped by field values
// =============================================================================

const searchAggregateTool: AiToolDefinition = {
  name: 'search_aggregate',
  description:
    'Get record counts grouped by a field value. Useful for analytics like "how many deals by stage?" or "customers by status". Samples up to 100 records — percentages may not reflect the full dataset for large entity sets.',
  inputSchema: z.object({
    entityType: z
      .string()
      .describe('The entity type to aggregate (e.g., "customers:customer_deal")'),
    groupBy: z
      .string()
      .describe('The field to group by (e.g., "status", "industry", "pipeline_stage")'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe('Maximum number of buckets to return (default: 20)'),
  }),
  requiredFeatures: ['search.view'],
  handler: async (input, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required')
    }

    const entityConfig = authorizeEntityAccess(input.entityType, ctx)

    if (!isGroupByAllowed(input.groupBy, entityConfig)) {
      throw new SearchToolAuthorizationError(
        `[internal] Field "${input.groupBy}" is not an allowed grouping key for "${input.entityType}"`
      )
    }

    const viewer = buildSearchViewer(ctx)
    const scope = viewer ? await resolveSearchReadScope(viewer, { selectedId: ctx.organizationId }) : null
    const searchIndexer = ctx.container.resolve<SearchIndexerLike>('searchIndexer')
    const organizationIds = resolveSearchEntityOrganizationIds(scope, searchIndexer, input.entityType)
    const accessSubject = scope ? resolveToolAccessSubject({ ...ctx, organizationId: scope.selectedId }) : null
    if (organizationIds?.length === 0 || !accessSubject) {
      return {
        entityType: input.entityType,
        groupBy: input.groupBy,
        total: 0,
        buckets: [],
      }
    }

    const queryEngine = ctx.container.resolve<{
      query: (entityId: string, options: QueryOptions) => Promise<{ items: Record<string, unknown>[]; total: number }>
    }>('queryEngine')

    // Fetch records and aggregate in memory
    // Note: For large datasets, this should use database GROUP BY
    const result = await queryEngine.query(input.entityType, {
      tenantId: ctx.tenantId,
      organizationIds,
      accessSubject,
      page: { page: 1, pageSize: 100 },
    })

    const items = await filterRecordsByVisibility(
      input.entityType,
      result.items,
      entityConfig,
      ctx,
      organizationIds,
    )
    const counts = new Map<string | null, number>()
    for (const item of items) {
      const value = item[input.groupBy]
      const key = value === null || value === undefined ? null : String(value)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }

    const total = items.length
    const buckets = Array.from(counts.entries())
      .map(([value, count]) => ({
        value,
        count,
        percentage: Math.round((count / total) * 100 * 100) / 100,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, input.limit)

    return {
      entityType: input.entityType,
      groupBy: input.groupBy,
      total,
      buckets,
    }
  },
}

const searchReindexInputSchema = z.object({
  entityType: z
    .string()
    .optional()
    .describe(
      'Specific entity type to reindex (e.g., "customers:customer_person_profile"). If not provided, reindexes all entities.'
    ),
  strategy: z
    .enum(['fulltext', 'vector'])
    .optional()
    .default('fulltext')
    .describe('Which search strategy to reindex (default: fulltext)'),
  recreateIndex: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Fulltext only: whether to clear the reindexed documents first (the given entity type, within the current organization when one is set); reindexing all entities with no organization recreates the whole index (default: false)'
    ),
})

const searchReindexTool: AiToolDefinition = {
  name: 'search_reindex',
  description:
    'Trigger a reindex operation for search data. This rebuilds the search index for the specified entity type or all entities.',
  inputSchema: searchReindexInputSchema,
  requiredFeatures: ['search.reindex'],
  // Reindex changes server-side index state — must surface as a write so
  // any agent that whitelists it routes through the approval card.
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    if (!ctx.tenantId) return null
    const input = searchReindexInputSchema.parse(rawInput)
    const targetEntity = input.entityType?.trim() || 'all'
    const recreateIndex = input.strategy === 'fulltext' ? input.recreateIndex : false
    return {
      recordId: targetEntity,
      entityType: 'search.index',
      recordVersion: null,
      operation: 'reindex',
      before: {
        strategy: null,
        targetEntity: null,
        recreateIndex: false,
        organizationScope: null,
      },
      after: {
        strategy: input.strategy,
        targetEntity,
        recreateIndex,
        organizationScope: ctx.organizationId ?? 'all',
      },
      display: {
        fieldLabels: {
          strategy: 'Strategy',
          targetEntity: 'Target entities',
          recreateIndex: 'Clear index before reindexing',
          organizationScope: 'Organization scope',
        },
      },
    }
  },
  handler: async (input, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required for reindex')
    }

    const searchIndexer = ctx.container.resolve<{
      reindexEntityToFulltext: (params: any) => Promise<any>
      reindexAllToFulltext: (params: any) => Promise<any>
      reindexEntityToVector: (params: any) => Promise<void>
      reindexAllToVector: (params: any) => Promise<void>
    }>('searchIndexer')

    const baseParams = {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      recreateIndex: input.recreateIndex,
      useQueue: true,
    }

    if (input.strategy === 'vector') {
      if (input.entityType) {
        await searchIndexer.reindexEntityToVector({
          ...baseParams,
          entityId: input.entityType,
        })
        return {
          status: 'started',
          strategy: 'vector',
          entityType: input.entityType,
          message: `Vector reindex started for ${input.entityType}`,
        }
      } else {
        await searchIndexer.reindexAllToVector(baseParams)
        return {
          status: 'started',
          strategy: 'vector',
          entityType: 'all',
          message: 'Vector reindex started for all entities',
        }
      }
    } else {
      if (input.entityType) {
        const result = await searchIndexer.reindexEntityToFulltext({
          ...baseParams,
          entityId: input.entityType,
        })
        return {
          status: 'completed',
          strategy: 'fulltext',
          entityType: input.entityType,
          ...result,
        }
      } else {
        const result = await searchIndexer.reindexAllToFulltext(baseParams)
        return {
          status: 'completed',
          strategy: 'fulltext',
          entityType: 'all',
          ...result,
        }
      }
    }
  },
}

// =============================================================================
// Export
// =============================================================================

/**
 * All AI tools exported by the search module.
 * Discovered by ai-assistant module's generator.
 */
export const aiTools = [
  searchQueryTool,
  searchStatusTool,
  searchGetTool,
  searchSchemaTool,
  searchAggregateTool,
  searchReindexTool,
]

export default aiTools
