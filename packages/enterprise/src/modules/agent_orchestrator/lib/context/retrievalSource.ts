import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { SearchViewer } from '@open-mercato/shared/modules/search'
import {
  filterSearchResultsByEntityAccess,
  resolveReadableEntityTypes,
  type SearchEntityAccessSubject,
  type SearchEntityConfigLookup,
} from '@open-mercato/shared/lib/search/entityAccess'
import { z } from 'zod'
import type { ContextSourceDecl, ContextSourceHit } from './registry'

const logger = createLogger('agent_orchestrator').child({ component: 'retrieval-source' })

/**
 * Retrieval source (context overlay, Phase 2).
 *
 * Wraps the platform `searchService` (`packages/search`, RRF-fused vector /
 * fulltext / token strategies) as a retrieval-ranked OPTIONAL fill for the TDCR
 * resolver, and powers the standalone `retrieve()` grounding contract that the
 * Wave 3 guardrails cite-or-abstain check consumes.
 *
 * Hard contract (the grounding check depends on it): EVERY hit this source emits
 * is citable — it carries `sourceRef` + `locator` + `score`. No hit may lack a
 * locator or score; a malformed `searchService` row is dropped rather than
 * emitted uncited.
 *
 * Tenancy: reads are ALWAYS org+tenant scoped via `SearchOptions` — cross-tenant
 * retrieval is structurally impossible (the org filter is passed on every call
 * and never taken from anywhere but the run scope).
 *
 * Decoupling: `@open-mercato/search` is not a direct dependency of
 * `@open-mercato/enterprise`. We consume the service structurally through the DI
 * container (the same pattern the resolver uses for `queryEngine`) so the search
 * package's contract surface is consumed, never imported/modified, and retrieval
 * degrades to an empty fill when search is not registered.
 */

/** The minimal structural shape of a `searchService.search` hit we consume. */
const searchHitSchema = z
  .object({
    entityId: z.string().min(1),
    recordId: z.string().min(1),
    score: z.number(),
    source: z.string().optional(),
    presenter: z
      .object({
        title: z.string().optional(),
        subtitle: z.string().optional(),
      })
      .passthrough()
      .optional(),
    url: z.string().optional(),
  })
  .passthrough()
export type SearchHit = z.infer<typeof searchHitSchema>

/** The structural `searchService` contract we depend on (consumed via DI, never imported). */
export type SearchServiceLike = {
  search(
    query: string,
    options: {
      tenantId: string
      organizationId?: string | null
      entityTypes?: string[]
      limit?: number
      viewer?: SearchViewer
    },
  ): Promise<unknown[]>
}

export type RetrievalScope = {
  tenantId: string
  organizationId: string
  /**
   * Optional authenticated viewer for per-record search visibility (`SearchEntityConfig.filterResults`).
   * Omit when no caller identity exists so visibility-gated entities (e.g. document sections) stay fail-closed.
   */
  viewer?: SearchViewer
}

type ContainerLike = {
  resolve<T = unknown>(name: string): T
  hasRegistration?: (name: string) => boolean
}

type RbacAclReader = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin?: boolean; features?: string[]; organizations?: string[] | null }>
}

/** A conservative default cap on hits pulled before the packer trims to budget. */
export const DEFAULT_RETRIEVAL_LIMIT = 20

/**
 * Read a `retrieval` source via `searchService` (RRF), org+tenant scoped, and
 * map each row to a citable `ContextSourceHit` (`ref` + `locator` + `score`).
 *
 * Returns `[]` (never throws) when `searchService` is unregistered or the query
 * is empty — retrieval is optional fill, so its absence must not break assembly.
 */
export async function readRetrievalSource(
  container: AwilixContainer,
  source: ContextSourceDecl,
  query: string,
  scope: RetrievalScope,
): Promise<ContextSourceHit[]> {
  if (source.kind !== 'retrieval') return []
  const trimmedQuery = query.trim()
  if (!trimmedQuery) return []

  const searchService = resolveSearchService(container)
  if (!searchService) return []

  const requestedEntityTypes = (source.entityTypes ?? []).filter((value) => value.length > 0)
  const viewer = scope.viewer
    ? (scope.viewer.container !== undefined ? scope.viewer : { ...scope.viewer, container })
    : undefined

  let effectiveEntityTypes: string[] | undefined = requestedEntityTypes.length ? requestedEntityTypes : undefined
  let entityAccess: { indexer: SearchEntityConfigLookup; subject: SearchEntityAccessSubject } | null = null

  if (viewer) {
    const searchIndexer = resolveSearchIndexer(container)
    if (searchIndexer) {
      const subject = await resolveViewerEntityAccessSubject(viewer, container, scope)
      const readableEntityTypes = resolveReadableEntityTypes(searchIndexer, subject, effectiveEntityTypes)
      if (readableEntityTypes && readableEntityTypes.length === 0) return []
      effectiveEntityTypes = readableEntityTypes
      entityAccess = { indexer: searchIndexer, subject }
    }
  }

  const rawHits = await searchService.search(trimmedQuery, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    ...(effectiveEntityTypes?.length ? { entityTypes: effectiveEntityTypes } : {}),
    limit: source.limit ?? DEFAULT_RETRIEVAL_LIMIT,
    ...(viewer ? { viewer } : {}),
  })

  if (!Array.isArray(rawHits)) return []

  const parsedHits: SearchHit[] = []
  for (const raw of rawHits) {
    const parsed = searchHitSchema.safeParse(raw)
    // Drop malformed rows: an uncitable hit (no entity/record/score) MUST NOT be
    // emitted — the grounding check requires every hit to carry locator + score.
    if (!parsed.success) continue
    parsedHits.push(parsed.data)
  }

  const authorizedHits = entityAccess
    ? filterSearchResultsByEntityAccess(parsedHits, entityAccess.indexer, entityAccess.subject)
    : parsedHits

  const hits: ContextSourceHit[] = []
  for (const hit of authorizedHits) {
    const locator = `${hit.entityId}:${hit.recordId}`
    const snippet = buildSnippet(hit)
    hits.push({
      ref: locator,
      locator,
      score: hit.score,
      record: {
        entityType: hit.entityId,
        recordId: hit.recordId,
        snippet,
        ...(hit.url ? { url: hit.url } : {}),
      },
    })
  }
  return hits
}

function isContainerLike(value: unknown): value is ContainerLike {
  return typeof value === 'object' && value !== null && typeof (value as { resolve?: unknown }).resolve === 'function'
}

/**
 * Resolve `searchService` from the container, returning null when it is not
 * registered (search module disabled / standalone app without search).
 */
function resolveSearchService(container: AwilixContainer): SearchServiceLike | null {
  const hasRegistration =
    typeof container.hasRegistration === 'function' ? container.hasRegistration.bind(container) : null
  if (hasRegistration && !hasRegistration('searchService')) return null
  try {
    const resolved = container.resolve('searchService') as SearchServiceLike
    return typeof resolved?.search === 'function' ? resolved : null
  } catch {
    return null
  }
}

function resolveSearchIndexer(container: AwilixContainer): SearchEntityConfigLookup | null {
  const hasRegistration =
    typeof container.hasRegistration === 'function' ? container.hasRegistration.bind(container) : null
  if (hasRegistration && !hasRegistration('searchIndexer')) return null
  try {
    const resolved = container.resolve('searchIndexer') as SearchEntityConfigLookup
    return typeof resolved?.getEntityConfig === 'function' && typeof resolved?.getAllEntityConfigs === 'function'
      ? resolved
      : null
  } catch {
    return null
  }
}

function resolveRbacReader(container: ContainerLike): RbacAclReader | null {
  const hasRegistration =
    typeof container.hasRegistration === 'function' ? container.hasRegistration.bind(container) : null
  if (hasRegistration && !hasRegistration('rbacService')) return null
  try {
    const resolved = container.resolve('rbacService') as RbacAclReader
    return typeof resolved?.loadAcl === 'function' ? resolved : null
  } catch {
    return null
  }
}

async function resolveViewerEntityAccessSubject(
  viewer: SearchViewer,
  fallbackContainer: AwilixContainer,
  scope: Pick<RetrievalScope, 'tenantId' | 'organizationId'>,
): Promise<SearchEntityAccessSubject> {
  const auth = viewer.auth
  if (Array.isArray(auth.features)) {
    const grantedFeatures = auth.features.filter((value): value is string => typeof value === 'string')
    return { grantedFeatures, isSuperAdmin: auth.isSuperAdmin === true }
  }
  if (auth.isSuperAdmin === true) {
    return { grantedFeatures: [], isSuperAdmin: true }
  }
  const rbacContainer = isContainerLike(viewer.container) ? viewer.container : fallbackContainer
  const rbac = resolveRbacReader(rbacContainer)
  if (!rbac || typeof auth.sub !== 'string' || !auth.sub.trim()) {
    return { grantedFeatures: [], isSuperAdmin: false }
  }
  try {
    const loaded = await rbac.loadAcl(auth.sub, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const isSuperAdmin = loaded.isSuperAdmin === true
    if (
      !isSuperAdmin &&
      Array.isArray(loaded.organizations) &&
      !loaded.organizations.includes(scope.organizationId) &&
      !loaded.organizations.includes('__all__')
    ) {
      return { grantedFeatures: [], isSuperAdmin: false }
    }
    return {
      grantedFeatures: Array.isArray(loaded.features) ? loaded.features : [],
      isSuperAdmin,
    }
  } catch (error) {
    logger.warn('failed to load viewer ACL for retrieval entity gate; failing closed', {
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.retrieval_viewer_rbac_load_failed',
    })
    return { grantedFeatures: [], isSuperAdmin: false }
  }
}

/** Build the agent-visible snippet text from a hit's presenter (no raw record bodies). */
function buildSnippet(hit: SearchHit): string {
  const title = hit.presenter?.title?.trim()
  const subtitle = hit.presenter?.subtitle?.trim()
  const parts = [title, subtitle].filter((value): value is string => !!value && value.length > 0)
  if (parts.length) return parts.join(' — ')
  return `${hit.entityId}:${hit.recordId}`
}
