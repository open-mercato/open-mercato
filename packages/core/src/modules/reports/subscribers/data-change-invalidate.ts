import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { Report } from '../data/entities'
import { listAllDatasets } from '../lib/datasets-registry'
import { createDebouncer, datasetsAffectedByEvent, parseDataChangeEvent } from '../lib/data-invalidation'
import { datasetDataTag, invalidateReportCache, resolveReportsCache } from '../lib/result-cache'
import { markOnChangeMaterializationsDue } from '../lib/materialize'

const logger = createLogger('reports').child({ component: 'subscribers/data-change-invalidate' })

export const metadata = {
  event: '*',
  persistent: false,
  id: 'reports:data-change-invalidate',
}

const DEBOUNCE_MS = 30_000
const debouncer = createDebouncer(DEBOUNCE_MS)

type Ctx = {
  resolve: <T = unknown>(name: string) => T
  eventName?: string
  tenantId?: string | null
}

/**
 * Data changed → drop cached report results of every dataset reading the
 * changed entity (tag `reports:data:<tenant>:<dataset>`) and mark `on_change`
 * materialisations due. Debounced 30 s per tenant + dataset set, so a bulk
 * import costs one invalidation per window.
 */
export default async function handle(payload: unknown, ctx: Ctx): Promise<void> {
  const eventName = ctx.eventName
  if (!eventName || !parseDataChangeEvent(eventName)) return
  const record = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const tenantId =
    (typeof ctx.tenantId === 'string' && ctx.tenantId) ||
    (typeof record.tenantId === 'string' && record.tenantId) ||
    null
  if (!tenantId) return
  const affected = datasetsAffectedByEvent(eventName, await listAllDatasets())
  if (!affected.length) return
  const datasetIds = affected.map((dataset) => dataset.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  debouncer.trigger(`${tenantId}|${datasetIds.join(',')}`, async () => {
    try {
      const cache = resolveReportsCache(ctx)
      await invalidateReportCache(cache, datasetIds.map((id) => datasetDataTag(tenantId, id)))
      const em = (ctx.resolve('em') as EntityManager).fork()
      const reports = await em.find(
        Report,
        { tenantId, datasetId: { $in: datasetIds }, deletedAt: null, materializationJson: { $ne: null } } as Record<string, unknown>,
        { fields: ['id'] as never },
      )
      await markOnChangeMaterializationsDue(em, tenantId, reports.map((report) => report.id))
    } catch (err) {
      logger.warn('Report data invalidation failed', { eventName, err })
    }
  })
}
