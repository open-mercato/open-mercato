import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'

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

  let touched = 0
  for (const channel of channels) {
    // Already disconnected → idempotent skip.
    if (channel.status === 'disconnected' && channel.isActive === false) continue
    channel.status = 'disconnected'
    channel.isActive = false
    channel.credentialsRef = null
    channel.lastError = 'user-deleted'
    channel.isPrimary = false
    channel.lastPolledAt = new Date()
    touched += 1
  }
  if (touched > 0) {
    await em.flush()
  }

  if (integrationCredentialsService?.deleteForUser) {
    await integrationCredentialsService.deleteForUser({
      tenantId: parsed.tenantId,
      userId: parsed.id,
    })
  }
}
