import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'
import { tryResolve } from '../lib/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'proposal-notifier' })

export const metadata = {
  event: 'inbox_ops.proposal.created',
  persistent: true,
  id: 'inbox_ops:proposal-notifier',
}

interface ProposalCreatedPayload {
  proposalId: string
  emailId: string
  tenantId: string
  organizationId: string | null
  actionCount: number
  discrepancyCount: number
  confidence: string
  summary: string
}

interface ResolverContext {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: ProposalCreatedPayload, ctx: ResolverContext) {
  const notificationService = tryResolve<NotificationService>(ctx, 'notificationService')
  if (!notificationService) {
    logger.debug('Notifications module not available, skipping proposal notification', {
      proposalId: payload.proposalId,
    })
    return
  }
  try {
    const typeDef = notificationTypes.find((t) => t.type === 'inbox_ops.proposal.created')
    if (!typeDef) return

    const notificationInput = buildFeatureNotificationFromType(typeDef, {
      requiredFeature: 'inbox_ops.proposals.view',
      bodyVariables: {
        actionCount: String(payload.actionCount),
      },
      sourceEntityType: 'inbox_ops:proposal',
      sourceEntityId: payload.proposalId,
      linkHref: `/backend/inbox-ops/proposals/${payload.proposalId}`,
    })

    await notificationService.createForFeature(notificationInput, {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    })
  } catch (err) {
    logger.error('Failed to create notification', { err })
    throw err
  }
}
