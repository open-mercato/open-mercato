import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { CalendarConnection } from './data/entities'
import { runHubReadCommittedTx } from './lib/lifecycle'
import { enqueueLifecycleReconcile } from './lib/queues'

const retryCleanup: ModuleCli = {
  command: 'retry-cleanup',
  async run(rest: string[]) {
    const opts = parseModuleCliOptions(rest, {
      tenant: 'string',
      connection: 'string',
    })
    const tenantId = typeof opts.tenant === 'string' ? opts.tenant.trim() : ''
    const connectionId = typeof opts.connection === 'string' ? opts.connection.trim() : ''
    if (!tenantId || !connectionId) {
      throw new Error('Usage: mercato calendar_sync retry-cleanup --tenant <tenantId> --connection <connectionId>')
    }
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()
    const result = await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: connectionId, tenantId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        return { ok: false as const, reason: 'not_found' }
      }
      if (conn.status !== 'paused' || conn.cleanupEpoch === conn.leaseEpoch) {
        return { ok: false as const, reason: 'not_pending_cleanup' }
      }
      conn.cleanupAttempts = 0
      if (conn.lastError === 'cleanup_failed') {
        conn.lastError = null
      }
      await trx.flush()
      return { ok: true as const, channelId: conn.channelId }
    })

    if (!result.ok) {
      console.error(`calendar_sync retry-cleanup skipped: ${result.reason}`)
      return
    }
    await enqueueLifecycleReconcile({ channelId: result.channelId, tenantId })
    console.log(`calendar_sync retry-cleanup queued for connection ${connectionId}`)
  },
}

export default [retryCleanup]
