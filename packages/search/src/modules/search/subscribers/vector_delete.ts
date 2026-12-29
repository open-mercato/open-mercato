import { loadEntityRecordScope } from '@open-mercato/shared/lib/db/recordScope'
import type { Queue } from '@open-mercato/queue'
import type { VectorIndexJobPayload } from '../../../queue/vector-indexing'
import { resolveAutoIndexingEnabled } from '../lib/auto-indexing'
import { searchDebugWarn, searchError } from '../../../lib/debug'

export const metadata = { event: 'query_index.delete_one', persistent: false }

type Payload = {
  entityType?: string
  recordId?: string
  organizationId?: string | null
  tenantId?: string | null
  propagateSearchDeleteFailure?: boolean
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T }

export default async function handle(payload: Payload, ctx: HandlerContext) {
  if (payload?.propagateSearchDeleteFailure === true) return
  const entityType = String(payload?.entityType ?? '')
  const recordId = String(payload?.recordId ?? '')
  if (!entityType || !recordId) return

  let organizationId = payload?.organizationId ?? null
  let tenantId = payload?.tenantId ?? null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let em: any | null = null
  try {
    em = ctx.resolve('em')
  } catch {
    em = null
  }

  if ((organizationId == null || tenantId == null) && em) {
    try {
      const lookupEm = typeof em.fork === 'function' ? em.fork() : em
      const scope = await loadEntityRecordScope(lookupEm, entityType, recordId)
      if (organizationId == null) organizationId = scope?.organizationId ?? organizationId
      if (tenantId == null) tenantId = scope?.tenantId ?? tenantId
    } catch {
      // Ignore lookup errors
    }
  }

  if (!tenantId) return

  const autoIndexingEnabled = await resolveAutoIndexingEnabled(ctx, { defaultValue: true })
  if (!autoIndexingEnabled) return

  let queue: Queue<VectorIndexJobPayload>
  try {
    queue = ctx.resolve<Queue<VectorIndexJobPayload>>('vectorIndexQueue')
  } catch {
    searchDebugWarn('search.vector', 'vectorIndexQueue not available, skipping vector delete')
    return
  }

  try {
    await queue.enqueue({
      jobType: 'delete',
      entityType,
      recordId,
      tenantId: String(tenantId),
      organizationId: organizationId ? String(organizationId) : null,
    })
  } catch (error) {
    searchError('search.vector', 'Failed to enqueue vector delete job', {
      entityType,
      recordId,
      error: error instanceof Error ? error.message : error,
    })
    throw error // Propagate to caller so failure is visible
  }
}
