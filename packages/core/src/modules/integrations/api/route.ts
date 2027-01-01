import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { type CredentialsService } from '../lib/credentials-service'
import type { IntegrationStateService } from '../lib/state-service'
import type { IntegrationLogService } from '../lib/log-service'
import { deriveIntegrationHealthStatus, getEffectiveHealthCheckConfig } from '../lib/health-service'
import type { IntegrationHealthDisplayStatus } from '../lib/health-service'
import { resolveCredentialsStatusFromError, type IntegrationCredentialsStatus } from '../lib/credentials-status'
import { getAllBundles, getAllIntegrations } from '@open-mercato/shared/modules/integrations/types'
import { listIntegrationsQuerySchema } from '../data/validators'
import { buildIntegrationsCrudOpenApi, integrationsListResponseSchema } from './openapi'
import {
  finalizeIntegrationsReadResponse,
  integrationApiRoutePaths,
  runIntegrationsReadBeforeInterceptors,
} from './umes-read'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['integrations.view'] },
}

export const openApi = buildIntegrationsCrudOpenApi({
  resourceName: 'Integration',
  pluralName: 'Integrations',
  listResponseSchema: integrationsListResponseSchema,
  querySchema: listIntegrationsQuerySchema,
})

const HEALTH_SORT_RANK: Record<IntegrationHealthDisplayStatus, number> = {
  healthy: 0,
  degraded: 1,
  unhealthy: 2,
  unconfigured: 3,
}

function matchesSearchQuery(
  integration: { title: string; description?: string; tags?: string[] },
  queryNormalized: string,
): boolean {
  if (!queryNormalized) return true
  if (integration.title.toLowerCase().includes(queryNormalized)) return true
  if (integration.description?.toLowerCase().includes(queryNormalized)) return true
  const tags = integration.tags ?? []
  return tags.some((tag) => tag.toLowerCase().includes(queryNormalized))
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const url = new URL(req.url)
  const parsedQuery = listIntegrationsQuerySchema.safeParse(Object.fromEntries(url.searchParams.entries()))
  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid query', details: parsedQuery.error.flatten() }, { status: 400 })
  }
  const query = parsedQuery.data

  const beforeInterceptors = await runIntegrationsReadBeforeInterceptors({
    routePath: integrationApiRoutePaths.list,
    request: req,
    auth,
    organizationId,
    container,
  })
  if (!beforeInterceptors.ok) {
    return NextResponse.json(beforeInterceptors.body, { status: beforeInterceptors.statusCode })
  }
  const credentialsService = container.resolve('integrationCredentialsService') as CredentialsService
  const stateService = container.resolve('integrationStateService') as IntegrationStateService
  const logService = container.resolve('integrationLogService') as IntegrationLogService

  const scope = { organizationId, tenantId: auth.tenantId as string }
  const searchNeedle = query.q?.trim().toLowerCase() ?? ''

  const definitions = getAllIntegrations().filter((definition) =>
    matchesSearchQuery(definition, searchNeedle)
    && (!query.category || definition.category === query.category)
    && (!query.bundleId || definition.bundleId === query.bundleId),
  )
  const states = stateService.resolveStates
    ? await stateService.resolveStates(definitions.map(({ id }) => id), scope)
    : new Map(await Promise.all(definitions.map(async ({ id }) => [id, await stateService.resolveState(id, scope)] as const)))
  const candidates = definitions.map((definition) => {
    const state = states.get(definition.id)!
    return {
      ...definition,
      isEnabled: state.isEnabled,
      state,
      sortEnabledAtMs: state.enabledAt?.getTime() ?? 0,
      sortTitle: definition.title.toLowerCase(),
      sortCategory: (definition.category ?? '').toLowerCase(),
    }
  }).filter((row) => query.isEnabled === undefined || row.isEnabled === query.isEnabled)

  type Candidate = typeof candidates[number]
  type Health = {
    hasCredentials: boolean
    credentialsStatus?: IntegrationCredentialsStatus
    healthStatus: IntegrationHealthDisplayStatus
  }

  async function loadHealth(rows: Candidate[]) {
    const credentials = await credentialsService.resolveForList?.(rows.map(({ id }) => id), scope)
    const details = new Map<string, Health>()
    await Promise.all(rows.map(async ({ id, state }) => {
      let credentialsStatus: IntegrationCredentialsStatus | undefined
<<<<<<< HEAD
      const [resolvedCredentials, state] = await Promise.all([
        credentialsService.resolve(integration.id, scope).catch((err) => {
          const status = resolveCredentialsStatusFromError(err)
          if (!status) throw err
          credentialsStatus = status
          return null
        }),
        stateService.resolveState(integration.id, scope),
      ])

      const hasCredentials =
        resolvedCredentials != null && Object.keys(resolvedCredentials).length > 0
      const healthConfig = getEffectiveHealthCheckConfig(integration.id)
      const hasHealthCheck = Boolean(healthConfig?.service)
      const healthStatus = deriveIntegrationHealthStatus({
        hasHealthCheck,
        hasCredentials,
        lastHealthStatus: state.lastHealthStatus,
        lastHealthCheckedAt: state.lastHealthCheckedAt,
=======
      const resolved = await (credentials?.get(id) ?? credentialsService.resolve(id, scope)).catch((error) => {
        credentialsStatus = resolveCredentialsStatusFromError(error) ?? undefined
        if (!credentialsStatus) throw error
        return null
>>>>>>> c559901d92 (fix(integrations): preserve customer identity, payments and prices on import retries (#14513) (#14514))
      })
      const config = getEffectiveHealthCheckConfig(id)
      details.set(id, {
        hasCredentials: resolved != null && Object.keys(resolved).length > 0,
        credentialsStatus,
        healthStatus: deriveIntegrationHealthStatus({
          hasHealthCheck: Boolean(config?.service),
          hasCredentials: await hasHealthCheckCredentials(container, config, scope, resolved),
          lastHealthStatus: state.lastHealthStatus,
          lastHealthCheckedAt: state.lastHealthCheckedAt,
        }),
      })
    }))
    return details
  }

  const sortKey = query.sort ?? 'title'
  const health = query.healthStatus || sortKey === 'healthStatus' ? await loadHealth(candidates) : null
  const filtered = query.healthStatus
    ? candidates.filter(({ id }) => health?.get(id)?.healthStatus === query.healthStatus)
    : candidates

  const orderSign = query.order === 'desc' ? -1 : 1

  const sorted = [...filtered].sort((rowA, rowB) => {
    let cmp = 0
    if (sortKey === 'title') {
      cmp = rowA.sortTitle.localeCompare(rowB.sortTitle)
    } else if (sortKey === 'category') {
      cmp = rowA.sortCategory.localeCompare(rowB.sortCategory)
      if (cmp === 0) cmp = rowA.sortTitle.localeCompare(rowB.sortTitle)
    } else if (sortKey === 'enabledAt') {
      cmp = rowA.sortEnabledAtMs - rowB.sortEnabledAtMs
      if (cmp === 0) cmp = rowA.sortTitle.localeCompare(rowB.sortTitle)
    } else if (sortKey === 'healthStatus' && health) {
      cmp = HEALTH_SORT_RANK[health.get(rowA.id)!.healthStatus] - HEALTH_SORT_RANK[health.get(rowB.id)!.healthStatus]
      if (cmp === 0) cmp = rowA.sortTitle.localeCompare(rowB.sortTitle)
    }
    return cmp * orderSign
  })

  const total = sorted.length
  const pageSize = query.pageSize
  const page = query.page
  const totalPages = Math.max(1, Math.ceil(total / pageSize) || 1)
  const safePage = Math.min(page, totalPages)
  const offset = (safePage - 1) * pageSize
  const pageSlice = sorted.slice(offset, offset + pageSize)

  const [analyticsMap, pageHealth] = await Promise.all([
    logService.aggregateAnalytics(pageSlice.map((row) => row.id), scope, 30),
    health ?? loadHealth(pageSlice),
  ])

  const items = pageSlice.map((row) => {
    const analytics = analyticsMap.get(row.id)
    const { state } = row
    return {
      id: row.id,
      title: row.title,
      description: row.description ?? null,
      category: row.category ?? null,
      tags: row.tags ?? [],
      hub: row.hub ?? null,
      providerKey: row.providerKey ?? null,
      bundleId: row.bundleId ?? null,
      author: row.author ?? null,
      company: row.company ?? null,
      version: row.version ?? null,
      ...pageHealth.get(row.id),
      isEnabled: row.isEnabled,
      apiVersion: state.apiVersion,
      lastHealthCheckedAt: state.lastHealthCheckedAt?.toISOString() ?? null,
      lastHealthLatencyMs: state.lastHealthLatencyMs,
      enabledAt: state.enabledAt?.toISOString() ?? null,
      stateUpdatedAt: state.updatedAt?.toISOString() ?? null,
      analytics: analytics ?? {
        lastActivityAt: null,
        totalCount: 0,
        errorCount: 0,
        errorRate: 0,
        dailyCounts: Array.from({ length: 30 }, () => 0),
      },
    }
  })

  const bundles = getAllBundles().map((bundle) => {
    const bundleIntegrations = filtered.filter((row) => row.bundleId === bundle.id)
    const enabledCount = bundleIntegrations.reduce((count, integration) => count + (integration.isEnabled ? 1 : 0), 0)

    return {
      id: bundle.id,
      title: bundle.title,
      description: bundle.description,
      icon: bundle.icon ?? null,
      integrationCount: bundleIntegrations.length,
      enabledCount,
    }
  })

  return finalizeIntegrationsReadResponse({
    routePath: integrationApiRoutePaths.list,
    request: req,
    auth,
    organizationId,
    container,
    interceptorRequest: beforeInterceptors.request,
    beforeMetadata: beforeInterceptors.metadataByInterceptor,
    enrich: {
      targetEntity: 'integrations.integration',
      listKeys: ['items'],
    },
    body: {
      items,
      bundles,
      total,
      page: safePage,
      pageSize,
      totalPages,
    },
  })
}
