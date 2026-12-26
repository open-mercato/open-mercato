import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { CommunicationChannel } from '../data/entities'

export const DISABLED_PERSONAL_SES_CHANNEL_ERROR =
  'Disabled during security upgrade: Amazon SES channels are tenant-scoped and cannot be connected per user.'

export default defineUpgradeAction({
  id: 'communication_channels.disable-personal-ses-channels',
  version: '0.12.0',
  messageKey: 'communication_channels.upgrades.disablePersonalSesChannels.message',
  ctaKey: 'communication_channels.upgrades.disablePersonalSesChannels.cta',
  successKey: 'communication_channels.upgrades.disablePersonalSesChannels.success',
  scope: 'tenant',
  async run({ em, tenantId }) {
    await em.nativeUpdate(
      CommunicationChannel,
      {
        tenantId,
        providerKey: 'ses',
        userId: { $ne: null },
        deletedAt: null,
        $or: [
          { isActive: true },
          { isPrimary: true },
          { status: { $ne: 'disconnected' } },
        ],
      },
      {
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
        updatedAt: new Date(),
      },
    )
  },
})
