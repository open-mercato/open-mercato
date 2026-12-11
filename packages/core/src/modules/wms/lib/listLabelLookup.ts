import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('wms')
const LOOKUP_BATCH_SIZE = 500

export type LookupRow = Record<string, unknown> & { id?: string | null }

/**
 * Internal: batch-load `entityId` rows by primary id through the QueryEngine
 * and return them keyed by id. Splits requests into chunks of 500. Errors are
 * logged (with a `source` tag for grep-ability) and degrade to an empty map so
 * the surrounding list response still goes through.
 */
export async function batchLoadById(
  ctx: CrudCtx,
  entityId: string,
  ids: string[],
  fields: string[],
  source: string,
): Promise<Map<string, LookupRow>> {
  if (ids.length === 0) return new Map()
  const tenantId = ctx.auth?.tenantId
  if (!tenantId) return new Map()
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const map = new Map<string, LookupRow>()
  for (let offset = 0; offset < ids.length; offset += LOOKUP_BATCH_SIZE) {
    const slice = ids.slice(offset, offset + LOOKUP_BATCH_SIZE)
    try {
      const result = await queryEngine.query<LookupRow>(entityId, {
        tenantId,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined,
        organizationIds: ctx.organizationIds ?? undefined,
        filters: { id: { $in: slice } },
        fields,
        page: { page: 1, pageSize: slice.length },
      })
      for (const row of result.items ?? []) {
        if (row?.id && typeof row.id === 'string') map.set(row.id, row)
      }
    } catch (err) {
      logger.warn('batch lookup failed', { source, entityId, err })
      getTelemetryRuntime()?.reportError(err, { module: 'wms', code: 'wms.list_label_lookup_failed' })
    }
  }
  return map
}
