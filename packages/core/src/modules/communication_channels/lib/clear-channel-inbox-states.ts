import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { MessagesClearChannelInboxStatesService } from '../../messages/lib/channelInboxRecipient'
import { ChannelThreadMapping } from '../data/entities'

const logger = createLogger('communication_channels').child({ component: 'clear-channel-inbox-states' })

export async function clearChannelInboxStatesForChannel(
  ctx: Pick<CommandRuntimeContext, 'container'>,
  em: EntityManager,
  params: {
    channelId: string
    tenantId: string
    organizationId: string | null
    channelOrganizationId: string | null
  },
): Promise<void> {
  const dscope = {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
  }
  try {
    const clearChannelInboxStates = tryResolve<MessagesClearChannelInboxStatesService>(
      ctx.container,
      'messagesClearChannelInboxStates',
    )
    if (!clearChannelInboxStates) return

    const mappings = await findWithDecryption(
      em,
      ChannelThreadMapping,
      {
        channelId: params.channelId,
        tenantId: params.tenantId,
        ...(params.channelOrganizationId != null ? { organizationId: params.channelOrganizationId } : {}),
      },
      { fields: ['messageThreadId', 'organizationId'] },
      dscope,
    )
    const threadIdsByOrg = new Map<string | null, Set<string>>()
    for (const mapping of mappings) {
      const orgId = mapping.organizationId ?? null
      const set = threadIdsByOrg.get(orgId) ?? new Set<string>()
      set.add(mapping.messageThreadId)
      threadIdsByOrg.set(orgId, set)
    }
    for (const [orgId, threadIdSet] of threadIdsByOrg.entries()) {
      const threadIds = Array.from(threadIdSet)
      if (threadIds.length === 0) continue
      const scope = { tenantId: params.tenantId, organizationId: orgId }
      if (typeof clearChannelInboxStates.clearForThreads === 'function') {
        await clearChannelInboxStates.clearForThreads(em, scope, threadIds)
      } else {
        for (const threadId of threadIds) {
          await clearChannelInboxStates.clearForThread(em, scope, threadId)
        }
      }
    }
  } catch (err) {
    logger.warn('Failed to clear channel inbox states for deleted channel', {
      channelId: params.channelId,
      tenantId: params.tenantId,
      err,
    })
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'communication_channels',
        code: 'communication_channels.channel_inbox_state_clear_failed',
        attributes: {
          channelId: params.channelId,
          tenantId: params.tenantId,
          organizationId: params.organizationId ?? undefined,
        },
      })
    } catch (reportErr) {
      logger.warn('Failed to report channel inbox state cleanup error', { err: reportErr })
    }
  }
}
