import type { EntityManager } from '@mikro-orm/postgresql'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('messages').child({ component: 'upgrade-actions' })

/** Batches commit on a forked EntityManager, so a partial run resumes safely: rows already present are skipped. */
export default defineUpgradeAction({
  id: 'messages.backfill-external-participants',
  version: '0.11.0',
  messageKey: 'messages.upgradeActions.backfillExternalParticipants.message',
  ctaKey: 'messages.upgradeActions.backfillExternalParticipants.cta',
  successKey: 'messages.upgradeActions.backfillExternalParticipants.success',
  loadingKey: 'messages.upgradeActions.backfillExternalParticipants.loading',
  async run({ container, tenantId, organizationId }) {
    const { backfillExternalParticipants } = await import('../lib/externalParticipantsBackfill')
    const report = await backfillExternalParticipants(container.resolve<EntityManager>('em'), { tenantId, organizationId })
    logger.info('messages external participants backfill completed', { tenantId, organizationId, ...report })
  },
})
