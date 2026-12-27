import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('communication_channels').child({ component: 'channel-credentials' })

type ChannelCredentialsScope = { tenantId: string; organizationId: string; userId?: string | null }

export type ChannelCredentialsService = {
  resolve: (integrationId: string, scope: ChannelCredentialsScope) => Promise<Record<string, unknown> | null>
  save?: (integrationId: string, credentials: Record<string, unknown>, scope: ChannelCredentialsScope) => Promise<void>
  resolveById?: (
    rowId: string,
    integrationId: string,
    scope: ChannelCredentialsScope,
  ) => Promise<Record<string, unknown> | null>
  saveById?: (
    rowId: string,
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: ChannelCredentialsScope,
  ) => Promise<boolean>
  hasInstance?: (
    rowId: string,
    integrationId: string,
    instanceKey: string,
    scope: ChannelCredentialsScope,
  ) => Promise<boolean>
  saveInstance?: (
    integrationId: string,
    instanceKey: string,
    credentials: Record<string, unknown>,
    scope: ChannelCredentialsScope,
  ) => Promise<string>
  deleteById?: (
    rowId: string,
    integrationId: string,
    scope: ChannelCredentialsScope,
  ) => Promise<boolean>
}

/**
 * A user-owned channel reads only the row its `credentialsRef` points to. A
 * tenant-wide channel (`userId = null`) has one shared row per provider.
 */
export async function resolveChannelCredentials(
  service: ChannelCredentialsService,
  channel: { providerKey: string; userId?: string | null; credentialsRef?: string | null },
  scope: ChannelCredentialsScope,
): Promise<Record<string, unknown> | null> {
  const integrationId = `channel_${channel.providerKey}`
  if (!channel.userId) return service.resolve(integrationId, { ...scope, userId: null })
  if (!channel.credentialsRef || !service.resolveById) return null
  return service.resolveById(channel.credentialsRef, integrationId, { ...scope, userId: channel.userId })
}

/** Stores the credentials of one user-owned channel and returns the row id, or `null` on failure. */
export async function persistChannelCredentials(
  service: Pick<ChannelCredentialsService, 'saveInstance'> | null,
  input: {
    providerKey: string
    channelId: string
    credentials: Record<string, unknown>
    scope: ChannelCredentialsScope
    /** The caller's open transaction: the write runs in a savepoint, so a failed statement does not abort it. */
    em?: Pick<EntityManager, 'transactional'>
  },
): Promise<string | null> {
  const saveInstance = service?.saveInstance?.bind(service)
  if (!saveInstance) return null
  const save = () => saveInstance(`channel_${input.providerKey}`, input.channelId, input.credentials, input.scope)
  try {
    return await (input.em ? input.em.transactional(save) : save())
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'communication_channels',
      code: 'communication_channels.credentials_persist_failed',
      attributes: { channelId: input.channelId, providerKey: input.providerKey },
    })
    logger.warn('credentials persist failed for provider', { providerKey: input.providerKey, err })
    return null
  }
}
