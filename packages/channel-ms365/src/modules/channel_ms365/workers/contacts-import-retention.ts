import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CONTACTS_IMPORT_RETENTION_QUEUE,
  contactsImportRetentionJobPayloadSchema,
} from '../lib/contacts-import-queue'
import {
  CONTACT_IMPORT_RETENTION_MAX_BATCHES,
  runContactImportRetention,
  type ContactImportProgressPort,
} from '../lib/contact-import-reconciliation'

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

const logger = createLogger('channel_ms365').child({ component: 'contacts-import-retention' })

export const metadata: WorkerMeta = {
  queue: CONTACTS_IMPORT_RETENTION_QUEUE,
  id: 'channel_ms365:contacts-import-retention',
  concurrency: 1,
}

export default async function handle(job: QueuedJob<unknown>, ctx: HandlerContext): Promise<void> {
  const parsed = contactsImportRetentionJobPayloadSchema.safeParse(job.payload)
  if (!parsed.success) {
    logger.warn('Skipping contacts import retention without a valid tenant and organization scope')
    return
  }
  const scope = { tenantId: parsed.data.tenantId, organizationId: parsed.data.organizationId }
  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const progressService = tryResolve<ContactImportProgressPort>(ctx, 'progressService') ?? null
    const result = await runContactImportRetention(em, {
      scope,
      progressService,
      maxBatches: CONTACT_IMPORT_RETENTION_MAX_BATCHES,
    })
    if (result.failed.length || result.cancelled.length || result.importsDeleted || result.linksDeleted) {
      logger.info('Contacts import retention finished', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        abandoned: result.failed.length,
        cancelled: result.cancelled.length,
        importsDeleted: result.importsDeleted,
        linksDeleted: result.linksDeleted,
      })
    }
  } catch (error) {
    logger.error('Contacts import retention failed', {
      err: error,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_retention_failed',
    })
    throw error
  }
}
