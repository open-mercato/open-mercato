import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { SystemEmailDelivery } from '../data/entities'

export default defineUpgradeAction({
  id: 'communication_channels.purge-terminal-system-email-errors',
  version: '0.11.0',
  messageKey: 'communication_channels.upgrades.purgeTerminalErrors.message',
  ctaKey: 'communication_channels.upgrades.purgeTerminalErrors.cta',
  successKey: 'communication_channels.upgrades.purgeTerminalErrors.success',
  scope: 'tenant',
  async run({ em, tenantId }) {
    await em.nativeUpdate(SystemEmailDelivery, {
      tenantId,
      status: { $in: ['sent', 'failed'] },
      lastError: { $ne: null },
    }, { lastError: null })
  },
})
