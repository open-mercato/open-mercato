import { NextResponse } from 'next/server'
import { reportSearchError } from '../../../../lib/debug'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import type { SearchService } from '@open-mercato/search'
import type { FullTextSearchStrategy } from '@open-mercato/search/strategies'
import type {
  VectorStoreActiveDescriptor,
  VectorStoreResolver,
} from '../../../../vector/provider'

import type { EntityManager } from '@mikro-orm/postgresql'
import { canReadReindexProgress, resolveReindexOrganizationScope } from '../../lib/reindex-scope'
import { getReindexLockStatus } from '../../lib/reindex-lock'
import { settingsOpenApi } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
}

type StrategyStatus = {
  id: string
  name: string
  priority: number
  available: boolean
}

type FulltextStats = {
  numberOfDocuments: number
  isIndexing: boolean
  fieldDistribution: Record<string, number>
}

type ReindexLock = {
  type: 'fulltext' | 'vector'
  action: string
  startedAt: string
  elapsedMinutes: number
  processedCount?: number | null
  totalCount?: number | null
}

type SearchSettings = {
  strategies: StrategyStatus[]
  fulltextConfigured: boolean
  fulltextStats: FulltextStats | null
  vectorConfigured: boolean
  vectorAvailable?: boolean
  vectorStoreStatus?: VectorStoreActiveDescriptor | null
  tokensEnabled: boolean
  defaultStrategies: string[]
  /** @deprecated Use fulltextReindexLock or vectorReindexLock instead */
  reindexLock: ReindexLock | null
  fulltextReindexLock: ReindexLock | null
  vectorReindexLock: ReindexLock | null
}

type SettingsResponse = {
  settings: SearchSettings
}

const toJson = (payload: SettingsResponse, init?: ResponseInit) => NextResponse.json(payload, init)

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  const container = await createRequestContainer()
  try {
    const em = auth.tenantId ? container.resolve<EntityManager>('em') : null
    const scope = em && auth.tenantId
      ? await resolveReindexOrganizationScope(container, em, req, auth, auth.tenantId, metadata.GET.requireFeatures)
      : null
    const organizationIds = scope?.ok ? scope.organizationIds : []
    const strategies: StrategyStatus[] = []
    let defaultStrategies: string[] = []
    let fulltextStats: FulltextStats | null = null

    try {
      const searchService = container.resolve('searchService') as SearchService | undefined
      const searchStrategies = container.resolve('searchStrategies') as unknown[] | undefined

      if (searchStrategies) {
        for (const strategy of searchStrategies) {
          const s = strategy as { id?: string; name?: string; priority?: number; isAvailable?: () => Promise<boolean> }
          const available = await s.isAvailable?.() ?? true
          strategies.push({
            id: s.id ?? 'unknown',
            name: s.name ?? s.id ?? 'unknown',
            priority: s.priority ?? 0,
            available,
          })
        }

        if (auth.tenantId && organizationIds === null) {
          const fulltextStrategy = searchStrategies.find(
            (s: unknown) => (s as { id?: string })?.id === 'fulltext'
          ) as FullTextSearchStrategy | undefined

          if (fulltextStrategy) {
            try {
              const stats = await fulltextStrategy.getIndexStats(auth.tenantId)
              if (stats) {
                fulltextStats = stats
              }
            } catch {
              // Stats not available
            }
          }
        }
      }

      if (searchService) {
        defaultStrategies = searchService.getDefaultStrategies?.() ?? []
      }
    } catch {
      // Search service may not be available
    }

    const fulltextConfigured = Boolean(
      strategies.some((strategy) => strategy.id === 'fulltext') || process.env.MEILISEARCH_HOST?.trim()
    )

    const vectorConfigured = Boolean(
      process.env.OPENAI_API_KEY ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
      process.env.MISTRAL_API_KEY ||
      process.env.COHERE_API_KEY ||
      process.env.AWS_ACCESS_KEY_ID ||
      process.env.OLLAMA_BASE_URL
    )

    let vectorStoreStatus: VectorStoreActiveDescriptor | null = null
    try {
      const resolver = container.resolve<VectorStoreResolver>('vectorStoreResolver')
      if (resolver) {
        vectorStoreStatus = await resolver.getActiveStoreDescriptor()
      }
    } catch {
      reportSearchError('settings', new Error('[internal] Vector store status unavailable'), 'search.vector_store_status_failed')
      vectorStoreStatus = null
    }
    const vectorStrategyStatus = strategies.find((strategy) => strategy.id === 'vector')
    const vectorAvailable = vectorConfigured && (
      vectorStoreStatus
        ? vectorStoreStatus.status === 'ready'
        : (vectorStrategyStatus?.available ?? false)
    )

    const tokensEnabled = resolveSearchConfig().enabled

    // Check for active reindex locks with heartbeat-based stale detection
    let fulltextReindexLock: ReindexLock | null = null
    let vectorReindexLock: ReindexLock | null = null

    if (auth.tenantId && em && (organizationIds === null || organizationIds.length > 0)) {
      const db = em.getKysely()

      // Check fulltext lock (auto-cleans stale locks based on heartbeat)
      const fulltextLockStatus = await getReindexLockStatus(db, auth.tenantId, { type: 'fulltext' })
      if (fulltextLockStatus && canReadReindexProgress(organizationIds, fulltextLockStatus.organizationId)) {
        const startedAt = new Date(fulltextLockStatus.startedAt)
        fulltextReindexLock = {
          type: 'fulltext',
          action: fulltextLockStatus.action,
          startedAt: fulltextLockStatus.startedAt,
          elapsedMinutes: Math.round((Date.now() - startedAt.getTime()) / 60000),
          processedCount: fulltextLockStatus.processedCount,
          totalCount: fulltextLockStatus.totalCount,
        }
      }

      // Check vector lock (auto-cleans stale locks based on heartbeat)
      const vectorLockStatus = await getReindexLockStatus(db, auth.tenantId, { type: 'vector' })
      if (vectorLockStatus && canReadReindexProgress(organizationIds, vectorLockStatus.organizationId)) {
        const startedAt = new Date(vectorLockStatus.startedAt)
        vectorReindexLock = {
          type: 'vector',
          action: vectorLockStatus.action,
          startedAt: vectorLockStatus.startedAt,
          elapsedMinutes: Math.round((Date.now() - startedAt.getTime()) / 60000),
          processedCount: vectorLockStatus.processedCount,
          totalCount: vectorLockStatus.totalCount,
        }
      }
    }

    // Keep deprecated reindexLock for backwards compatibility (prefer fulltext if both are active)
    const reindexLock = fulltextReindexLock ?? vectorReindexLock

    return toJson({
      settings: {
        strategies,
        fulltextConfigured,
        fulltextStats,
        vectorConfigured,
        vectorAvailable,
        vectorStoreStatus,
        tokensEnabled,
        defaultStrategies,
        reindexLock,
        fulltextReindexLock,
        vectorReindexLock,
      },
    })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export const openApi = settingsOpenApi
