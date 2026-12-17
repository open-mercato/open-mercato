import { describeActiveFulltextProvider, type ActiveFulltextProvider } from '../../fulltext/provider'
import { getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { createProgressBar } from '@open-mercato/shared/lib/cli/progress'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  reindexEntity,
  isTenantlessReindexTarget,
  DEFAULT_REINDEX_PARTITIONS,
  type ReindexJobResult,
} from '@open-mercato/core/modules/query_index/lib/reindexer'
import { writeCoverageCounts } from '@open-mercato/core/modules/query_index/lib/coverage'
import { flattenSystemEntityIds } from '@open-mercato/shared/lib/entities/system-entities'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { SearchService } from '../../service'
import type { SearchIndexer } from '../../indexer/search-indexer'
import type { VectorStoreResolver } from '../../vector/provider'
import { VECTOR_INDEXING_QUEUE_NAME, type VectorIndexJobPayload } from '../../queue/vector-indexing'
import { FULLTEXT_INDEXING_QUEUE_NAME, type FulltextIndexJobPayload } from '../../queue/fulltext-indexing'
import { createSearchWorkerHandler } from './lib/worker-database'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { searchIndexAccessSubject } from '../../lib/search-access'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

type CliProgressBar = {
  update(completed: number): void
  complete(): void
}

type ParsedArgs = Record<string, string | boolean>

type PartitionProgressInfo = { processed: number; total: number }

const logger = createLogger('search:cli')

async function disposeCliContainer(container: Awaited<ReturnType<typeof createRequestContainer>>): Promise<void> {
  try {
    await container.dispose()
  } catch (error) {
    logger.warn('Failed to dispose the CLI request container', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'search', code: 'search.cli_container_dispose_failed' })
  }
}

function isIndexerVerbose(): boolean {
  const parsed = parseBooleanToken(process.env.OM_INDEXER_VERBOSE ?? '')
  return parsed === true
}

function createGroupedProgress(label: string, partitionTargets: number[]) {
  const totals = new Map<number, number>()
  const processed = new Map<number, number>()
  let bar: CliProgressBar | null = null

  const getTotals = () => {
    let total = 0
    let done = 0
    for (const value of totals.values()) total += value
    for (const value of processed.values()) done += value
    return { total, done }
  }

  const tryInitBar = () => {
    if (bar) return
    if (totals.size < partitionTargets.length) return
    const { total } = getTotals()
    if (total <= 0) return
    bar = createProgressBar(label, total)
  }

  return {
    onProgress(partition: number, info: PartitionProgressInfo) {
      processed.set(partition, info.processed)
      if (!totals.has(partition)) totals.set(partition, info.total)
      tryInitBar()
      if (!bar) return
      const { done } = getTotals()
      bar.update(done)
    },
    complete() {
      if (bar) bar.complete()
    },
    getTotals,
  }
}

function parseArgs(rest: string[]): ParsedArgs {
  return parseModuleCliOptions(rest, { skipEmptyKeys: true, consumeEmptyValues: true })
}

function stringOpt(args: ParsedArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

function numberOpt(args: ParsedArgs, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw === 'number') return raw
    if (typeof raw === 'string') {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function flagOpt(args: ParsedArgs, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const raw = args[key]
    if (raw === undefined) continue
    if (raw === true) return true
    if (raw === false) return false
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return true
      const parsed = parseBooleanToken(trimmed)
      return parsed === null ? true : parsed
    }
  }
  return undefined
}

function toPositiveInt(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  const n = Math.floor(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n
}

function toNonNegativeInt(value: number | undefined, fallback = 0): number {
  if (value === undefined) return fallback
  const n = Math.floor(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

/**
 * Test search functionality with a query
 */
async function searchCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest)
  const query = stringOpt(args, 'query', 'q')
  const tenantId = stringOpt(args, 'tenant', 'tenantId')
  const organizationId = stringOpt(args, 'org', 'organizationId')
  const entityTypes = stringOpt(args, 'entity', 'entities')
  const strategies = stringOpt(args, 'strategy', 'strategies')
  const limit = numberOpt(args, 'limit') ?? 20

  if (!query) {
    console.error('Usage: yarn mercato search query --query "search terms" --tenant <id> [options]')
    console.error('  --query, -q       Search query (required)')
    console.error('  --tenant          Tenant ID (required)')
    console.error('  --org             Organization ID (optional)')
    console.error('  --entity          Entity types to search (comma-separated)')
    console.error('  --strategy        Strategies to use (comma-separated: meilisearch,vector,tokens)')
    console.error('  --limit           Max results (default: 20)')
    return
  }

  if (!tenantId) {
    console.error('Error: --tenant is required')
    return
  }

  const container = await createRequestContainer()

  try {
    const searchService = container.resolve('searchService') as SearchService | undefined

    if (!searchService) {
      console.error('Error: SearchService not available. Make sure the search module is registered.')
      return
    }

    console.log(`\nSearching for: "${query}"`)
    console.log(`Tenant: ${tenantId}`)
    if (organizationId) console.log(`Organization: ${organizationId}`)
    console.log('---')

    const results = await searchService.search(query, {
      tenantId,
      organizationId,
      entityTypes: entityTypes?.split(',').map(s => s.trim()),
      strategies: strategies?.split(',').map(s => s.trim()) as any,
      limit,
    })

    if (results.length === 0) {
      console.log('No results found.')
      return
    }

    console.log(`\nFound ${results.length} result(s):\n`)

    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      console.log(`${i + 1}. [${result.source}] ${result.entityId}`)
      console.log(`   Record ID: ${result.recordId}`)
      console.log(`   Score: ${result.score.toFixed(4)}`)
      if (result.presenter) {
        console.log(`   Title: ${result.presenter.title}`)
        if (result.presenter.subtitle) console.log(`   Subtitle: ${result.presenter.subtitle}`)
      }
      if (result.url) console.log(`   URL: ${result.url}`)
      console.log('')
    }
  } finally {
    await disposeCliContainer(container)
  }
}

/**
 * Show status of search strategies
 */
async function statusCommand(): Promise<void> {
  const container = await createRequestContainer()

  try {
    const searchService = container.resolve('searchService') as SearchService | undefined
    const strategies = container.resolve('searchStrategies') as any[] | undefined

    console.log('\n=== Search Module Status ===\n')

    if (!searchService) {
      console.log('SearchService: NOT REGISTERED')
      return
    }

    console.log('SearchService: ACTIVE')
    console.log('')

    if (!strategies || strategies.length === 0) {
      console.log('Strategies: NONE CONFIGURED')
      return
    }

    console.log('Strategies:')
    console.log('-----------')

    for (const strategy of strategies) {
      const available = await strategy.isAvailable?.() ?? true
      const status = available ? 'AVAILABLE' : 'UNAVAILABLE'
      const icon = available ? '✓' : '✗'
      console.log(`  ${icon} ${strategy.name ?? strategy.id} (${strategy.id})`)
      console.log(`    Status: ${status}`)
      console.log(`    Priority: ${strategy.priority ?? 'N/A'}`)
      console.log('')
    }

    // Vector Store section
    try {
      const vectorStoreResolver = container.resolve<VectorStoreResolver>('vectorStoreResolver')
      if (vectorStoreResolver) {
        const activeStore = await vectorStoreResolver.getActiveStoreDescriptor()
        const enabledCapabilities = Object.entries(activeStore.capabilities)
          .filter(([, supported]) => supported)
          .map(([name]) => name)
        console.log('Vector Store:')
        console.log('-------------')
        console.log(`  Provider: ${activeStore.id}`)
        console.log(`  Label: ${activeStore.label}`)
        console.log(`  Status: ${activeStore.status.toUpperCase()}`)
        if (activeStore.reasonCode) {
          console.log(`  Reason: ${activeStore.reasonCode}`)
        }
        console.log(`  Capabilities: ${enabledCapabilities.length > 0 ? enabledCapabilities.join(', ') : '(none)'}`)
        console.log('')
      }
    } catch {
      // Vector store resolver not registered in this container
    }

    // Check environment variables
    console.log('Environment:')
    console.log('------------')
    console.log(`  FULLTEXT_DRIVER: ${process.env.FULLTEXT_DRIVER?.trim() || '(unset)'}`)
    console.log(`  MEILISEARCH_HOST: ${process.env.MEILISEARCH_HOST ? '(set)' : '(not set)'}`)
    if (container.hasRegistration('activeFulltextProvider')) {
      const active = container.resolve<ActiveFulltextProvider>('activeFulltextProvider')
      const { activeDriver, selection } = await describeActiveFulltextProvider(active)
      const enabledCapabilities = Object.entries(activeDriver.capabilities)
        .filter(([, supported]) => supported === true)
        .map(([name]) => name)
      console.log(`  Full-text provider: ${activeDriver.id} (${selection.source}, ${activeDriver.reasonCode ?? activeDriver.status})`)
      console.log(`  Full-text capabilities: ${enabledCapabilities.length > 0 ? enabledCapabilities.join(', ') : '(none)'}`)
    }
    console.log(`  VECTOR_STORE_PROVIDER: ${process.env.VECTOR_STORE_PROVIDER ?? 'open-mercato/pgvector (default)'}`)
    console.log(`  MEILISEARCH_API_KEY: ${process.env.MEILISEARCH_API_KEY ? '(set)' : '(not set)'}`)
    console.log(`  OPENAI_API_KEY: ${process.env.OPENAI_API_KEY ? '(set)' : '(not set)'}`)
    console.log(`  OM_SEARCH_ENABLED: ${process.env.OM_SEARCH_ENABLED ?? 'true (default)'}`)
    console.log('')
  } finally {
    await disposeCliContainer(container)
  }
}

/**
 * Index a specific record for testing
 */
async function indexCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest)
  const entityId = stringOpt(args, 'entity', 'entityId')
  const recordId = stringOpt(args, 'record', 'recordId')
  const tenantId = stringOpt(args, 'tenant', 'tenantId')
  const organizationId = stringOpt(args, 'org', 'organizationId')

  if (!entityId || !recordId || !tenantId) {
    console.error('Usage: yarn mercato search index --entity <entityId> --record <recordId> --tenant <tenantId>')
    console.error('  --entity          Entity ID (e.g., customers:customer_person_profile)')
    console.error('  --record          Record ID')
    console.error('  --tenant          Tenant ID')
    console.error('  --org             Organization ID (optional)')
    return
  }

  const container = await createRequestContainer()

  try {
    const searchIndexer = container.resolve('searchIndexer') as SearchIndexer | undefined

    if (!searchIndexer) {
      console.error('Error: SearchIndexer not available.')
      return
    }

    // Load record from query engine
    const queryEngine = container.resolve('queryEngine') as any

    console.log(`\nLoading record: ${entityId} / ${recordId}`)

    const result = await queryEngine.query(entityId, {
      tenantId,
      organizationId,
      filters: { id: recordId },
      includeCustomFields: true,
      page: { page: 1, pageSize: 1 },
      accessSubject: searchIndexAccessSubject(tenantId),
    })

    const record = result.items[0]

    if (!record) {
      console.error('Error: Record not found')
      return
    }

    console.log('Record loaded, indexing...')

    // Extract custom fields
    const customFields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (key.startsWith('cf:') || key.startsWith('cf_')) {
        const cfKey = key.slice(3) // Remove 'cf:' or 'cf_' prefix (both are 3 chars)
        customFields[cfKey] = value
      }
    }

    await searchIndexer.indexRecord({
      entityId,
      recordId,
      tenantId,
      organizationId,
      record,
      customFields,
    })

    console.log('Record indexed successfully!')
  } finally {
    await disposeCliContainer(container)
  }
}

/**
 * Test Meilisearch connection directly
 */
async function testMeilisearchCommand(): Promise<void> {
  const host = process.env.MEILISEARCH_HOST
  const apiKey = process.env.MEILISEARCH_API_KEY

  console.log('\n=== Meilisearch Connection Test ===\n')

  if (!host) {
    console.log('MEILISEARCH_HOST: NOT SET')
    console.log('\nMeilisearch is not configured. Set MEILISEARCH_HOST in your .env file.')
    return
  }

  console.log('Host: (configured)')
  console.log(`API Key: ${apiKey ? '(configured)' : '(not set)'}`)
  console.log('')

  try {
    const { testMeilisearchConnection } = await import('@open-mercato/fulltext-meilisearch')
    const result = await testMeilisearchConnection({ host, apiKey })
    console.log(`Health: ${result.health}`)
    console.log(`Found ${result.indexes.length} index(es):`)
    for (const index of result.indexes) {
      console.log(`  - ${index.uid}: ${index.numberOfDocuments} documents`)
    }

    console.log('\nMeilisearch connection successful!')
  } catch (error: unknown) {
    const status = typeof error === 'object' && error
      ? (Reflect.get(error, 'statusCode') ?? Reflect.get(error, 'httpStatus'))
      : undefined
    const name = error instanceof Error ? error.name : ''
    const category = status === 401 || status === 403
      ? 'auth_failed'
      : name === 'AbortError' || name === 'TimeoutError'
        ? 'timeout'
        : 'unavailable'
    console.error(`Connection failed (${category}).`)
  }
}

const searchCli: ModuleCli = {
  command: 'query',
  databaseAccess: 'tenant-or-maintenance',
  async run(rest) {
    await searchCommand(rest)
  },
}

const statusCli: ModuleCli = {
  command: 'status',
  async run() {
    await statusCommand()
  },
}

const indexCli: ModuleCli = {
  command: 'index',
  databaseAccess: 'tenant-or-maintenance',
  async run(rest) {
    await indexCommand(rest)
  },
}

const testMeilisearchCli: ModuleCli = {
  command: 'test-meilisearch',
  databaseAccess: 'tenant-or-maintenance',
  async run() {
    await testMeilisearchCommand()
  },
}

function warnIfReindexRefused(entityType: string, result: ReindexJobResult): void {
  if (!result.refused) return
  const detail = result.refused === 'no-tenant-column'
    ? 'the source table has no tenant_id column and the entity type is not declared tenant-global'
    : result.refused === 'declared-global-but-org-scoped'
      ? 'the entity type is declared tenant-global but its table carries an organization_id column'
      : "the source table's columns could not be read, so no scope could be proven (usually transient)"
  console.warn(`  -> ${entityType}: reindex REFUSED, nothing was indexed - ${detail}`)
}

async function resetVectorCoverageAfterPurge(
  em: EntityManager | null,
  entityId: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<void> {
  if (!em || !entityId) return
  try {
    const scopes = new Set<string>()
    scopes.add('__null__')
    if (organizationId) scopes.add(organizationId)
    for (const scope of scopes) {
      const orgValue = scope === '__null__' ? null : scope
      await writeCoverageCounts(
        em,
        {
          entityType: entityId,
          tenantId,
          organizationId: orgValue,
          withDeleted: false,
        },
        { vectorCount: 0 },
      )
    }
  } catch (error) {
    console.warn('[search.cli] Failed to reset vector coverage after purge', error instanceof Error ? error.message : error)
  }
}

async function reindexCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest)
  const tenantId = stringOpt(args, 'tenant', 'tenantId')
  const organizationId = stringOpt(args, 'org', 'orgId', 'organizationId')
  const entityId = stringOpt(args, 'entity', 'entityId')
  const force = flagOpt(args, 'force', 'full') === true
  const batchSize = toPositiveInt(numberOpt(args, 'batch', 'chunk', 'size'))
  const partitionsOption = toPositiveInt(numberOpt(args, 'partitions', 'partitionCount', 'parallel'))
  const partitionIndexRaw = numberOpt(args, 'partition', 'partitionIndex')
  const partitionIndexOption = partitionIndexRaw === undefined ? undefined : toNonNegativeInt(partitionIndexRaw, 0)
  const resetCoverageFlag = flagOpt(args, 'resetCoverage') === true
  const skipResetCoverageFlag = flagOpt(args, 'skipResetCoverage', 'noResetCoverage') === true
  const skipPurgeFlag = flagOpt(args, 'skipPurge', 'noPurge') === true
  const purgeFlag = flagOpt(args, 'purge', 'purgeFirst')

  const container = await createRequestContainer()
  let baseEm: EntityManager | null = null
  try {
    baseEm = (container.resolve('em') as EntityManager)
  } catch {
    baseEm = null
  }

  const disposeContainer = async () => {
    if (typeof (container as any)?.dispose === 'function') {
      await (container as any).dispose()
    }
  }

  let activeEntityType: string | null = entityId ?? null
  let activeLogSource: 'vector' | 'query_index' = 'vector'

  const recordError = async (error: Error) => {
    await recordIndexerLog(
      { em: baseEm ?? undefined },
      {
        source: activeLogSource,
        handler: 'cli:search.reindex',
        level: 'warn',
        message: `Reindex failed${activeEntityType ? ` for ${activeEntityType}` : ''}`,
        entityType: activeEntityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        details: { error: error.message },
      },
    ).catch(() => undefined)
    await recordIndexerError(
      { em: baseEm ?? undefined },
      {
        source: activeLogSource,
        handler: 'cli:search.reindex',
        error,
        entityType: activeEntityType,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
        payload: {
          args,
          force,
          batchSize,
          partitionsOption,
          partitionIndexOption,
          resetCoverageFlag,
          skipResetCoverageFlag,
          skipPurgeFlag,
          purgeFlag,
        },
      },
    )
  }

  try {
    const searchIndexer = container.resolve<SearchIndexer>('searchIndexer')
    const enabledEntities = new Set<string>(searchIndexer.listEnabledEntities())
    const registeredEntityIds = flattenSystemEntityIds(getEntityIds() as Record<string, Record<string, string>>)
    const allEntityIds = Array.from(new Set<string>([...registeredEntityIds, ...enabledEntities]))
    const allEntitySet = new Set<string>(allEntityIds)
    const baseEventBus = (() => {
      try {
        return container.resolve('eventBus') as {
          emitEvent(event: string, payload: any, options?: any): Promise<void>
        }
      } catch {
        return null
      }
    })()
    if (!baseEventBus) {
      console.warn('[search.cli] eventBus unavailable; vector embeddings may not be refreshed. Run bootstrap or ensure event bus configuration.')
    }

    const partitionCount = Math.max(1, partitionsOption ?? DEFAULT_REINDEX_PARTITIONS)
    if (partitionIndexOption !== undefined && partitionIndexOption >= partitionCount) {
      console.error(`partitionIndex (${partitionIndexOption}) must be < partitionCount (${partitionCount})`)
      return
    }
    const partitionTargets =
      partitionIndexOption !== undefined
        ? [partitionIndexOption]
        : Array.from({ length: partitionCount }, (_, idx) => idx)

    const shouldResetCoverage = (partition: number): boolean => {
      if (resetCoverageFlag) return true
      if (skipResetCoverageFlag) return false
      if (partitionIndexOption !== undefined) return partitionIndexOption === 0
      return partition === partitionTargets[0]
    }

    const runReindex = async (entityType: string, purgeFirst: boolean, isVectorEnabled: boolean) => {
      const shouldPurgeVectors = purgeFirst && isVectorEnabled
      const logSource: 'vector' | 'query_index' = isVectorEnabled ? 'vector' : 'query_index'
      activeEntityType = entityType
      activeLogSource = logSource
      const scopeLabel = tenantId
        ? `tenant=${tenantId}${organizationId ? `, org=${organizationId}` : ''}`
        : 'all tenants'
      console.log(
        `Reindexing ${isVectorEnabled ? 'query index + vectors' : 'query index'} for ${entityType} (${scopeLabel})${shouldPurgeVectors ? ' [purge]' : ''}`,
      )
      await recordIndexerLog(
        { em: baseEm ?? undefined },
        {
          source: logSource,
          handler: 'cli:search.reindex',
          message: `Reindex started for ${entityType}`,
          entityType,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          details: {
            purgeFirst: shouldPurgeVectors,
            emitVectorizeEvents: isVectorEnabled,
            partitions: partitionTargets.length,
            partitionCount,
            partitionIndex: partitionIndexOption ?? null,
            batchSize,
          },
        },
      ).catch(() => undefined)

      if (shouldPurgeVectors && tenantId) {
        try {
          console.log('  -> purging existing vector index rows...')
          await searchIndexer.purgeEntity({ entityId: entityType as EntityId, tenantId, organizationId })
          await resetVectorCoverageAfterPurge(baseEm, entityType, tenantId ?? null, organizationId ?? null)
          if (baseEventBus) {
            const scopes = new Set<string>()
            scopes.add('__null__')
            if (organizationId) scopes.add(organizationId)
            await Promise.all(
              Array.from(scopes).map((scope) => {
                const orgValue = scope === '__null__' ? null : scope
                return baseEventBus!
                  .emitEvent(
                    'query_index.coverage.refresh',
                    {
                      entityType,
                      tenantId: tenantId ?? null,
                      organizationId: orgValue,
                      delayMs: 0,
                    },
                  )
                  .catch(() => undefined)
              }),
            )
          }
        } catch (err) {
          console.warn('  -> purge failed, continuing with reindex', err instanceof Error ? err.message : err)
        }
      } else if (shouldPurgeVectors && !tenantId) {
        console.warn('  -> skipping purge: tenant scope not provided')
      }

      const verbose = isIndexerVerbose()
      const progressState = verbose ? new Map<number, { last: number }>() : null
      const groupedProgress =
        !verbose && partitionTargets.length > 1
          ? createGroupedProgress(`Reindexing ${entityType}`, partitionTargets)
          : null
      const renderProgress = (part: number, info: PartitionProgressInfo) => {
        if (!progressState) return
        const state = progressState.get(part) ?? { last: 0 }
        const now = Date.now()
        if (now - state.last < 1000 && info.processed < info.total) return
        state.last = now
        progressState.set(part, state)
        const percent = info.total > 0 ? ((info.processed / info.total) * 100).toFixed(2) : '0.00'
        console.log(
          `     [${entityType}] partition ${part + 1}/${partitionCount}: ${info.processed.toLocaleString()} / ${info.total.toLocaleString()} (${percent}%)`,
        )
      }

      const processed = await Promise.all(
        partitionTargets.map(async (part, idx) => {
          const label = partitionTargets.length > 1 ? ` [partition ${part + 1}/${partitionCount}]` : ''
          if (partitionTargets.length === 1) {
            console.log(`  -> processing${label}`)
          } else if (verbose && idx === 0) {
            console.log(`  -> processing partitions in parallel (count=${partitionTargets.length})`)
          }

          const partitionContainer = await createRequestContainer()
          const partitionEm = partitionContainer.resolve<EntityManager>('em')
          try {
            let progressBar: CliProgressBar | null = null
            const useBar = partitionTargets.length === 1
            const stats = await reindexEntity(partitionEm, {
              entityType,
              tenantId: tenantId ?? undefined,
              organizationId: organizationId ?? undefined,
              force,
              batchSize,
              eventBus: isVectorEnabled ? (baseEventBus ?? undefined) : undefined,
              emitVectorizeEvents: isVectorEnabled,
              skipVectorOrphanPrune: !isVectorEnabled,
              partitionCount,
              partitionIndex: part,
              resetCoverage: shouldResetCoverage(part),
              onProgress(info) {
                if (useBar) {
                  if (info.total > 0 && !progressBar) {
                    progressBar = createProgressBar(`Reindexing ${entityType}${label}`, info.total)
                  }
                  progressBar?.update(info.processed)
                } else if (groupedProgress) {
                  groupedProgress.onProgress(part, info)
                } else {
                  renderProgress(part, info)
                }
              },
            })
            if (progressBar) (progressBar as CliProgressBar).complete()
            warnIfReindexRefused(entityType, stats)
            if (!useBar && groupedProgress) {
              groupedProgress.onProgress(part, { processed: stats.processed, total: stats.total })
            } else if (!useBar) {
              renderProgress(part, { processed: stats.processed, total: stats.total })
            } else {
              console.log(
                `     processed ${stats.processed} row(s)${stats.total ? ` (base ${stats.total})` : ''}`,
              )
            }
            return { processed: stats.processed, refused: stats.refused ?? null }
          } finally {
            if (typeof (partitionContainer as any)?.dispose === 'function') {
              await (partitionContainer as any).dispose()
            }
          }
        }),
      )

      groupedProgress?.complete()
      const totalProcessed = processed.reduce((acc, value) => acc + value.processed, 0)
      const refusedReasons = Array.from(
        new Set(processed.map((value) => value.refused).filter((reason): reason is NonNullable<typeof reason> => reason !== null)),
      )
      console.log(`Finished ${entityType}: processed ${totalProcessed} row(s) across ${partitionTargets.length} partition(s)`)
      await recordIndexerLog(
        { em: baseEm ?? undefined },
        {
          source: logSource,
          handler: 'cli:search.reindex',
          level: refusedReasons.length > 0 ? 'warn' : 'info',
          message: refusedReasons.length > 0
            ? `Reindex refused for ${entityType} (${refusedReasons.join(', ')})`
            : `Reindex completed for ${entityType}`,
          entityType,
          tenantId: tenantId ?? null,
          organizationId: organizationId ?? null,
          details: {
            processed: totalProcessed,
            emitVectorizeEvents: isVectorEnabled,
            ...(refusedReasons.length > 0 ? { refused: refusedReasons } : {}),
            partitions: partitionTargets.length,
            partitionCount,
            partitionIndex: partitionIndexOption ?? null,
            batchSize,
          },
        },
      ).catch((logError) => {
        logger.warn('Failed to record search reindex completion log', { entityType, err: logError })
        getTelemetryRuntime()?.reportError(logError, { module: 'search', code: 'search.reindex_completion_log_failed' })
      })
      return totalProcessed
    }

    const defaultPurge = purgeFlag === true && !skipPurgeFlag

    if (entityId) {
      if (!allEntitySet.has(entityId)) {
        console.error(`Entity ${entityId} is not registered for search reindexing.`)
        return
      }
      await runReindex(entityId, defaultPurge, enabledEntities.has(entityId))
      console.log('Search reindex completed.')
      return
    }

    if (!allEntityIds.length) {
      console.log('No entity definitions registered for search reindexing.')
      return
    }
    console.log(`Reindexing ${allEntityIds.length} entities (${enabledEntities.size} vector-enabled)...`)
    let processedOverall = 0
    for (let idx = 0; idx < allEntityIds.length; idx += 1) {
      const id = allEntityIds[idx]!
      if (
        tenantId
        && baseEm
        && typeof isTenantlessReindexTarget === 'function'
        && await isTenantlessReindexTarget(baseEm, id)
      ) {
        console.log(`[${idx + 1}/${allEntityIds.length}] Skipping ${id}: its table has no tenant_id column, so it is not tenant-scoped`)
        await recordIndexerLog(
          { em: baseEm },
          {
            source: 'query_index',
            handler: 'cli:search.reindex',
            message: `Reindex skipped for ${id}: not tenant-scoped`,
            entityType: id,
            tenantId,
            organizationId: organizationId ?? null,
            details: { skipped: 'no-tenant-column' },
          },
        ).catch((logError) => {
          logger.warn('Failed to record search reindex skip log', { entityType: id, err: logError })
          getTelemetryRuntime()?.reportError(logError, { module: 'search', code: 'search.reindex_skip_log_failed' })
        })
        continue
      }
      console.log(`[${idx + 1}/${allEntityIds.length}] Preparing ${id}...`)
      processedOverall += await runReindex(id, defaultPurge, enabledEntities.has(id))
    }
    console.log(`Search reindex completed. Total processed rows: ${processedOverall.toLocaleString()}`)
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    console.error('[search.cli] Reindex failed:', err.stack ?? err.message)
    await recordError(err)
    throw err
  } finally {
    await disposeContainer()
  }
}

const reindexCli: ModuleCli = {
  command: 'reindex',
  databaseAccess: 'tenant-or-maintenance',
  async run(rest) {
    await reindexCommand(rest)
  },
}

const reindexHelpCli: ModuleCli = {
  command: 'reindex-help',
  async run() {
    console.log('Usage: yarn mercato search reindex [options]')
    console.log('')
    console.log('  Rebuilds the query_index projection (entity_indexes) + the Postgres search_tokens')
    console.log('  index for all registered entities, and enqueues vector embedding jobs for entities')
    console.log('  enabled in search.ts.')
    console.log('  It does NOT populate the fulltext (Meilisearch) index — to rebuild fulltext use')
    console.log('  POST /api/search/reindex (feature search.reindex) with a running')
    console.log('  `yarn mercato search worker fulltext-indexing`.')
    console.log('')
    console.log('  --tenant <id>           Optional tenant scope (required for purge & coverage).')
    console.log('  --org <id>              Optional organization scope (requires tenant).')
    console.log('  --entity <module:entity> Reindex a single entity (defaults to all registered entities).')
    console.log('  --partitions <n>        Number of partitions to process in parallel (default from query index).')
    console.log('  --partition <idx>       Restrict to a specific partition index.')
    console.log('  --batch <n>             Override batch size per chunk.')
    console.log('  --force                 Force reindex even if another job is running.')
    console.log('  --purgeFirst            Purge vector rows for vector-enabled entities before reindexing (defaults to skip).')
    console.log('  --skipPurge             Explicitly skip purging vector rows.')
    console.log('  --skipResetCoverage     Keep existing coverage snapshots.')
  },
}

/**
 * Start a queue worker for processing search indexing jobs.
 */
async function workerCommand(rest: string[]): Promise<void> {
  const queueName = rest[0]
  const args = parseArgs(rest)
  const concurrency = toPositiveInt(numberOpt(args, 'concurrency')) ?? 1

  const validQueues = [VECTOR_INDEXING_QUEUE_NAME, FULLTEXT_INDEXING_QUEUE_NAME]

  if (!queueName || !validQueues.includes(queueName)) {
    console.error('\nUsage: yarn mercato search worker <queue-name> [options]\n')
    console.error('Available queues:')
    console.error(`  ${VECTOR_INDEXING_QUEUE_NAME}        Process vector embedding indexing jobs`)
    console.error(`  ${FULLTEXT_INDEXING_QUEUE_NAME}   Process fulltext indexing jobs`)
    console.error('\nOptions:')
    console.error('  --concurrency <n>   Number of concurrent jobs to process (default: 1)')
    console.error('\nExamples:')
    console.error(`  yarn mercato search worker ${VECTOR_INDEXING_QUEUE_NAME} --concurrency=10`)
    console.error(`  yarn mercato search worker ${FULLTEXT_INDEXING_QUEUE_NAME} --concurrency=5`)
    return
  }

  // Check if Redis is configured for async queue
  const queueStrategy = resolveQueueStrategySetting()
  if (queueStrategy !== 'async') {
    console.error('\nError: Queue workers require QUEUE_STRATEGY=async')
    console.error('Set QUEUE_STRATEGY=async and configure REDIS_URL in your environment.\n')
    return
  }

  const connection = getQueueRedisConnectionOptions()

  // Dynamically import runWorker to avoid loading BullMQ unless needed
  const { runWorker } = await import('@open-mercato/queue/worker')

  console.log(`\nStarting ${queueName} worker...`)
  console.log(`  Concurrency: ${concurrency}`)
  console.log('  Redis connection configured')
  console.log('')

  if (queueName === VECTOR_INDEXING_QUEUE_NAME) {
    const { handleVectorIndexJob } = await import('./workers/vector-index.worker')
    await runWorker<VectorIndexJobPayload>({
      queueName: VECTOR_INDEXING_QUEUE_NAME,
      handler: createSearchWorkerHandler(handleVectorIndexJob),
      connection,
      concurrency,
    })
  } else if (queueName === FULLTEXT_INDEXING_QUEUE_NAME) {
    const { handleFulltextIndexJob } = await import('./workers/fulltext-index.worker')
    await runWorker<FulltextIndexJobPayload>({
      queueName: FULLTEXT_INDEXING_QUEUE_NAME,
      handler: createSearchWorkerHandler(handleFulltextIndexJob),
      connection,
      concurrency,
    })
  }
}

const workerCli: ModuleCli = {
  command: 'worker',
  async run(rest) {
    await workerCommand(rest)
  },
}

const helpCli: ModuleCli = {
  command: 'help',
  async run() {
    console.log('\nUsage: yarn mercato search <command> [options]\n')
    console.log('Commands:')
    console.log('  status              Show search module status and available strategies')
    console.log('  query               Execute a search query')
    console.log('  index               Index a specific record')
    console.log('  reindex             Rebuild query_index projections + search_tokens for all registered entities and')
    console.log('                      enqueue vector embeddings for search.ts-enabled entities (does NOT populate the')
    console.log('                      fulltext/Meilisearch index — use POST /api/search/reindex)')
    console.log('  reindex-help        Show reindex command options')
    console.log('  test-meilisearch    Test Meilisearch connection')
    console.log('  worker              Start a queue worker for search indexing')
    console.log('  help                Show this help message')
    console.log('\nExamples:')
    console.log('  yarn mercato search status')
    console.log('  yarn mercato search query --query "john doe" --tenant tenant-123')
    console.log('  yarn mercato search index --entity customers:customer_person_profile --record abc123 --tenant tenant-123')
    console.log('  yarn mercato search reindex --tenant tenant-123 --entity customers:customer_person_profile')
    console.log('  yarn mercato search test-meilisearch')
    console.log(`  yarn mercato search worker ${VECTOR_INDEXING_QUEUE_NAME} --concurrency=10`)
    console.log(`  yarn mercato search worker ${FULLTEXT_INDEXING_QUEUE_NAME} --concurrency=5`)
  },
}

export default [searchCli, statusCli, indexCli, reindexCli, reindexHelpCli, testMeilisearchCli, workerCli, helpCli]
