import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { CommunicationChannel } from '../data/entities'
import { emitCommunicationChannelsEvent } from '../events'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'

/**
 * Subscriber: cascade-disconnect a user's communication channels when the user
 * is deleted (`auth.user.deleted` event).
 *
 * Uses the shared `readAuthUserDeletedPayload` parser so both the canonical
 * `{ id, tenantId, organizationId }` payload emitted by `auth.users.delete`
 * and legacy `{ userId, tenantId }` payloads are handled safely and fail-closed.
 */
export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'communication_channels:user-deleted-cascade',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

type IntegrationCredentialsDeleter = {
  deleteForUser?: (input: { tenantId: string; userId: string }) => Promise<number>
}

export default async function handler(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = readAuthUserDeletedPayload(payload)
  if (!parsed) {
    return
  }

  const em = (ctx.resolve('em') as EntityManager).fork()
  let integrationCredentialsService: IntegrationCredentialsDeleter | null = null
  try {
    integrationCredentialsService = ctx.resolve<IntegrationCredentialsDeleter>('integrationCredentialsService') ?? null
  } catch {
    integrationCredentialsService = null
  }

  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      userId: parsed.id,
      tenantId: parsed.tenantId,
      ...(parsed.organizationId
        ? { organizationId: parsed.organizationId }
        : {}),
      deletedAt: null,
    },
    undefined,
    {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    },
  )

  const disconnectedChannels: CommunicationChannel[] = []
  for (const channel of channels) {
    // Already disconnected → idempotent skip.
    if (channel.status === 'disconnected' && channel.isActive === false) continue
    channel.lastError = 'user-deleted'
    channel.isPrimary = false
    channel.lastPolledAt = new Date()
    bumpChannelLifecycleGeneration(channel, {
      status: 'disconnected',
      isActive: false,
      credentialsRef: null,
    })
    disconnectedChannels.push(channel)
  }
  if (disconnectedChannels.length > 0) {
    await em.flush()
    const trustedTenantId =
      !hasDatabaseInferredTenant(ctx) &&
      typeof ctx.tenantId === 'string' &&
      ctx.tenantId.trim().length > 0 &&
      ctx.tenantId === parsed.tenantId
        ? ctx.tenantId
        : null
    for (const channel of disconnectedChannels) {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.disconnected',
        {
          channelId: channel.id,
          userId: parsed.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          tenantId: parsed.tenantId,
          organizationId: channel.organizationId ?? null,
        },
        {
          persistent: true,
          tenantId: trustedTenantId,
          organizationId: trustedTenantId ? (channel.organizationId ?? null) : null,
        },
      )
    }
  }

  if (integrationCredentialsService?.deleteForUser) {
    await integrationCredentialsService.deleteForUser({
      tenantId: parsed.tenantId,
      userId: parsed.id,
    })
  }
}
