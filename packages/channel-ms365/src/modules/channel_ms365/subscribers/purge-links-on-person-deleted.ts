import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { deleteContactImportLinksForPerson } from '../lib/contact-import-store'

export const metadata = {
  event: 'customers.person.deleted',
  persistent: true,
  id: 'channel_ms365:purge-links-on-person-deleted',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  eventName?: string
}

const logger = createLogger('channel_ms365').child({ component: 'purge-links-on-person-deleted' })

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  if (!payload || typeof payload !== 'object') return
  const data = payload as Record<string, unknown>
  const personEntityId = readString(data, 'entityId') ?? readString(data, 'id')
  const tenantId = readString(data, 'tenantId')
  const organizationId = readString(data, 'organizationId')
  if (!personEntityId || !tenantId || !organizationId) return

  const em = ctx.resolve<EntityManager>('em').fork()
  try {
    await deleteContactImportLinksForPerson(em, { tenantId, organizationId, personEntityId })
  } catch (error) {
    logger.error('Failed to purge contacts import links for a deleted person', {
      err: error,
      tenantId,
      organizationId,
      personEntityId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_link_purge_failed',
    })
    throw error
  }
}
