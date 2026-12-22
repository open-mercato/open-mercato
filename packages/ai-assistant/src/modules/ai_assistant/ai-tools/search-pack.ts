/**
 * General-purpose `search.*` tool pack (Phase 1 WS-C, Step 3.8).
 *
 * These tools are discovered by the generator alongside any other module
 * `ai-tools.ts`; they expose the existing `@open-mercato/search` runtime to
 * agents that whitelist them via `allowedTools`.
 */
import { z } from 'zod'
import type { SearchOptions, SearchResult, SearchStrategyId, SearchViewer } from '@open-mercato/shared/modules/search'
import {
  canReadSearchEntity,
  type SearchEntityAccessSubject,
  type SearchEntityConfigLookup,
  type SearchEntityDenyReason,
} from '@open-mercato/shared/lib/search/entityAccess'
import { defineAiTool } from '../lib/ai-tool-definition'
import { emitCitations, isSafeHref, type AiCitation } from '../lib/citations'
import type { AiToolDefinition, McpToolContext } from '../lib/types'
import { planScopedSearch, resolveSearchReadScope } from '@open-mercato/core/modules/directory/utils/searchReadScope'

const API_KEY_SUBJECT_PREFIX = 'api_key:'

type SearchServiceLike = {
  search: (query: string, options: SearchOptions) => Promise<SearchResult[]>
}

class SearchToolAuthorizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SearchToolAuthorizationError'
  }
}

function resolveSearchIndexer(ctx: McpToolContext): SearchEntityConfigLookup {
  try {
    const indexer = ctx.container.resolve('searchIndexer') as SearchEntityConfigLookup | undefined
    if (indexer && typeof indexer.getEntityConfig === 'function' && typeof indexer.getAllEntityConfigs === 'function') {
      return indexer
    }
  } catch {
    // fall through to throw
  }
  throw new SearchToolAuthorizationError('[internal] Search entity registry unavailable')
}

function authorizeEntityAccess(
  entityType: string,
  lookup: SearchEntityConfigLookup,
  subject: SearchEntityAccessSubject,
): void {
  if (subject.isSuperAdmin) return
  let denial: SearchEntityDenyReason | undefined
  const allowed = canReadSearchEntity(entityType, lookup, subject, {
    onDeny: (_, reason) => {
      denial = reason
    },
  })
  if (allowed) return
  if (denial === 'unconfigured') {
    throw new SearchToolAuthorizationError(`[internal] Entity type "${entityType}" is not configured for search`)
  }
  if (denial === 'no-acl-features') {
    throw new SearchToolAuthorizationError(
      `[internal] Entity type "${entityType}" does not declare aclFeatures; access denied`,
    )
  }
  if (denial === 'missing-result-filter') {
    throw new SearchToolAuthorizationError(
      `[internal] Entity type "${entityType}" declares aclFeaturesMode "any" without filterResults; access denied`,
    )
  }
  const config = lookup.getEntityConfig(entityType)
  const required = config?.aclFeatures ?? []
  throw new SearchToolAuthorizationError(
    `[internal] Insufficient permissions for entity "${entityType}". Required: ${required.join(', ')}`,
  )
}

function buildSearchViewer(ctx: McpToolContext): SearchViewer | undefined {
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

function toRecordCitation(result: Pick<SearchResult, 'entityId' | 'recordId' | 'presenter' | 'url'>): AiCitation {
  const citation: AiCitation = { kind: 'record', ref: `${result.entityId}:${result.recordId}` }
  const label = typeof result.presenter?.title === 'string' ? result.presenter.title.trim().slice(0, 200) : ''
  if (label) citation.label = label
  if (typeof result.url === 'string' && result.url.length <= 2048 && isSafeHref(result.url)) citation.href = result.url
  return citation
}

function emitRecordCitations(
  ctx: McpToolContext,
  results: ReadonlyArray<Pick<SearchResult, 'entityId' | 'recordId' | 'presenter' | 'url'>>,
): void {
  if (results.length === 0) return
  emitCitations(ctx, results.map(toRecordCitation))
}

const hybridSearchInput = z.object({
  q: z.string().min(1).describe('Search query text.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Maximum results (default 20, max 100).'),
  strategies: z
    .array(z.enum(['fulltext', 'vector', 'tokens']))
    .optional()
    .describe('Subset of strategies to run; defaults to the module defaults.'),
  entityTypes: z
    .array(z.string())
    .optional()
    .describe('Filter to specific entity ids (e.g. "catalog:product").'),
})

const hybridSearchTool = defineAiTool({
  name: 'search.hybrid_search',
  displayName: 'Hybrid search',
  description:
    'Run a global fulltext + vector + token search across enabled entities for the current tenant/organization.',
  inputSchema: hybridSearchInput,
  requiredFeatures: ['search.view'],
  tags: ['read', 'search', 'citations'],
  handler: async (rawInput, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required for search.hybrid_search')
    }
    const input = hybridSearchInput.parse(rawInput)
    const service = ctx.container.resolve<SearchServiceLike>('searchService')
    const limit = input.limit ?? 20
    const started = Date.now()
    const subject: SearchEntityAccessSubject = {
      grantedFeatures: ctx.userFeatures,
      isSuperAdmin: ctx.isSuperAdmin,
    }

    const viewer = buildSearchViewer(ctx)
    const lookup = resolveSearchIndexer(ctx)
    const orgScope = viewer ? await resolveSearchReadScope(viewer, { selectedId: ctx.organizationId }) : null
    const plan = planScopedSearch(orgScope, lookup, input.entityTypes, subject)
    const rawResults = plan ? await service.search(input.q, {
      tenantId: ctx.tenantId,
      organizationIds: plan.organizationIds,
      limit,
      strategies: input.strategies as SearchStrategyId[] | undefined,
      entityTypes: plan.entityTypes,
      viewer,
    }) : []
    const results = plan?.filterResults(rawResults) ?? []
    const timingMs = Date.now() - started
    const strategiesUsed = Array.from(
      new Set(results.map((result) => result.source).filter((id): id is SearchStrategyId => typeof id === 'string')),
    )
    emitRecordCitations(ctx, results)
    return {
      query: input.q,
      totalResults: results.length,
      results,
      strategiesUsed,
      timing: { ms: timingMs },
    }
  },
})

const getRecordContextInput = z.object({
  entityId: z.string().min(1).describe('Entity identifier (e.g. "customers:customer_person_profile").'),
  recordId: z.string().min(1).describe('Record primary key (UUID).'),
})

const getRecordContextTool = defineAiTool({
  name: 'search.get_record_context',
  displayName: 'Get record context',
  description:
    'Resolve presenter, links, and URL for a specific record by re-querying the search index. Returns { found: false } when no hit matches the recordId.',
  inputSchema: getRecordContextInput,
  requiredFeatures: ['search.view'],
  tags: ['read', 'search', 'citations'],
  handler: async (rawInput, ctx) => {
    if (!ctx.tenantId) {
      throw new Error('Tenant context is required for search.get_record_context')
    }
    const input = getRecordContextInput.parse(rawInput)
    const subject: SearchEntityAccessSubject = {
      grantedFeatures: ctx.userFeatures,
      isSuperAdmin: ctx.isSuperAdmin,
    }

    const lookup = resolveSearchIndexer(ctx)
    authorizeEntityAccess(input.entityId, lookup, subject)
    const viewer = buildSearchViewer(ctx)
    const orgScope = viewer ? await resolveSearchReadScope(viewer, { selectedId: ctx.organizationId }) : null
    const plan = planScopedSearch(orgScope, lookup, [input.entityId], subject)
    if (!plan) {
      return {
        found: false as const,
        entityId: input.entityId,
        recordId: input.recordId,
      }
    }

    const service = ctx.container.resolve<SearchServiceLike>('searchService')
    const rawResults = await service.search(input.recordId, {
      tenantId: ctx.tenantId,
      organizationIds: plan.organizationIds,
      limit: 5,
      entityTypes: [input.entityId],
      viewer,
    })
    const results = plan.filterResults(rawResults)
    const match = results.find((result) => result.recordId === input.recordId)
    if (!match) {
      return {
        found: false as const,
        entityId: input.entityId,
        recordId: input.recordId,
      }
    }
    emitRecordCitations(ctx, [match])
    return {
      found: true as const,
      entityId: match.entityId,
      recordId: match.recordId,
      presenter: match.presenter,
      url: match.url,
      links: match.links,
      metadata: match.metadata,
      source: match.source,
      score: match.score,
    }
  },
})

export const searchAiTools: AiToolDefinition<any, any>[] = [hybridSearchTool, getRecordContextTool]

export default searchAiTools
