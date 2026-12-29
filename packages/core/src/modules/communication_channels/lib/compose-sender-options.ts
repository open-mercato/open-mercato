import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  toComposeSenderOptions,
  type ComposeSenderOptionsProvider,
} from '@open-mercato/core/modules/messages/lib/composeSenderOptions'
import { CommunicationChannel } from '../data/entities'
import type { ChannelAdapterRegistry } from './registry'

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

/**
 * Provides the current user's connected email channels as compose sender options
 * through the `messages`-owned `messagesComposeSenderOptionsProvider` DI port.
 *
 * Enforces `communication_channels.connect_user_channel` so callers holding only
 * `messages.compose` receive an empty list without triggering a 403.
 */
export function createComposeSenderOptionsProvider(
  container: SoftResolver,
): ComposeSenderOptionsProvider {
  return async (scope) => {
    if (!scope.userId || !scope.tenantId) return []

    const rbac = tryResolve<RbacServiceLike>(container, 'rbacService')
    if (typeof rbac?.userHasAllFeatures !== 'function') return []
    const featureOrganizationId =
      scope.featureOrganizationId !== undefined ? scope.featureOrganizationId : scope.organizationId
    const canConnectUserChannel = await rbac.userHasAllFeatures(
      scope.userId,
      ['communication_channels.connect_user_channel'],
      { tenantId: scope.tenantId, organizationId: featureOrganizationId },
    )
    if (!canConnectUserChannel) return []

    const baseEm = tryResolve<EntityManager>(container, 'em')
    if (!baseEm) return []
    const em = baseEm.fork()

    const channels = await findWithDecryption(
      em,
      CommunicationChannel,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'desc' } },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )

    const adapterRegistry = tryResolve<ChannelAdapterRegistry>(container, 'channelAdapterRegistry') ?? null

    return toComposeSenderOptions(
      (channels as CommunicationChannel[]).map((channel) => {
        const adapter = adapterRegistry?.get(channel.providerKey)
        return {
          id: channel.id,
          channelType: channel.channelType,
          status: channel.status,
          displayName: channel.displayName,
          externalIdentifier: channel.externalIdentifier ?? null,
          isPrimary: channel.isPrimary,
          supportsAttachments: adapter?.capabilities?.fileSharing === true,
        }
      }),
    )
  }
}
