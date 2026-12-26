import type { EntityManager } from '@mikro-orm/postgresql'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { isReadProjectionAlwaysConsistent } from '@open-mercato/shared/lib/data/consistency'
import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { refreshCoverageSnapshot, refreshCoverageSnapshotForRead } from '../lib/coverage'
import { takeCoverageReadHint } from '../lib/coverage-refresh-hint'
import { isQueryIndexEntityExcluded } from '../lib/entity-exclusions'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('query_index').child({ component: 'coverage-refresh' })

export const metadata = { event: 'query_index.coverage.refresh', persistent: false }

type Payload = {
  entityType?: string
  tenantId?: string | null
  organizationId?: string | null
  withDeleted?: boolean
  delayMs?: number
}

const DEFAULT_DELAY_MS = 0
type PendingRefresh = {
  timer?: NodeJS.Timeout
  completion: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

const pending = new Map<string, PendingRefresh>()

function forkRefreshEntityManager(em: EntityManager): EntityManager {
  const fork = (em as unknown as { fork?: (options?: Record<string, unknown>) => EntityManager }).fork
  if (typeof fork !== 'function') return em
  return fork.call(em, { clear: true, freshEventManager: true, useContext: false })
}

function scopeKey(input: Payload): string {
  const entity = String(input.entityType || '')
  const tenant = input.tenantId ?? '__null__'
  const org = input.organizationId ?? '__null__'
  const deleted = input.withDeleted ? '1' : '0'

  return `${entity}|${tenant}|${org}|${deleted}`
}

export default async function handle(payload: Payload, ctx: { resolve: <T = any>(name: string) => T }) {
  const entityType = String(payload?.entityType || '')
  if (!entityType) {
    return
  }
  if (isQueryIndexEntityExcluded(entityType) || isReservedSystemEntityType(entityType)) {
    return
  }

  const tenantId = payload?.tenantId ?? null
  const organizationId = payload?.organizationId ?? null
  const withDeleted = payload?.withDeleted === true
  const delayMs = typeof payload?.delayMs === 'number' && payload.delayMs >= 0 ? payload.delayMs : DEFAULT_DELAY_MS
  const readHint = delayMs === 0 ? takeCoverageReadHint(payload) : undefined

  const key = scopeKey({ entityType, tenantId, organizationId, withDeleted })

  const handleRefresh = async () => {
    const em = forkRefreshEntityManager(ctx.resolve<EntityManager>('em'))
    try {
      const scope = { entityType, tenantId, organizationId, withDeleted }
      if (readHint) await refreshCoverageSnapshotForRead(em, scope, readHint.readSequence, readHint.ttlMs, readHint.executor)
      else await refreshCoverageSnapshot(em, scope)
    } catch (err) {
      logger.warn('Failed to refresh coverage snapshot', {
        entityType,
        tenantId,
        organizationId,
        withDeleted,
        error: err instanceof Error ? err.message : err,
      })
      await recordIndexerError(
        { em },
        {
          source: 'query_index',
          handler: 'event:query_index.coverage.refresh',
          error: err,
          entityType,
          tenantId,
          organizationId,
          payload,
        },
      )
      if (isReadProjectionAlwaysConsistent()) {
        throw err
      }
    }
  }

  if (delayMs === 0) {
    await handleRefresh()
    return
  }

  let entry = pending.get(key)
  if (entry?.timer) clearTimeout(entry.timer)
  if (!entry) {
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const completion = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    entry = { completion, resolve, reject }
    pending.set(key, entry)
  }
  const scheduled = entry
  scheduled.timer = setTimeout(() => {
    pending.delete(key)
    handleRefresh().then(scheduled.resolve, scheduled.reject)
  }, delayMs)
  await scheduled.completion
}
