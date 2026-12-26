import { raw } from '@mikro-orm/core'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'
import { StaffTeamMemberAddress } from '../data/entities'
import { readAddressCoordinates } from '../lib/addressCoordinates'

export default defineUpgradeAction({
  id: 'staff.protect-address-coordinates',
  version: '0.12.0',
  scope: 'organization',
  requiredModules: ['entities'],
  messageKey: 'staff.config.upgradeActions.protectAddressCoordinates.message',
  ctaKey: 'staff.config.upgradeActions.protectAddressCoordinates.cta',
  successKey: 'staff.config.upgradeActions.protectAddressCoordinates.success',
  loadingKey: 'staff.config.upgradeActions.protectAddressCoordinates.loading',
  async run({ em, container, tenantId, organizationId }) {
    if (!em.isInTransaction() || !tenantId || !organizationId) {
      throw new Error('[internal] Coordinate protection requires an organization transaction')
    }
    const encryption = container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
    const scope = { tenantId, organizationId }
    const limit = 100
    let cursor: string | undefined
    for (;;) {
      const rows = await findWithDecryption<StaffTeamMemberAddress>(em, StaffTeamMemberAddress, {
        ...scope, coordinates: null,
        ...(cursor ? { id: { $gt: cursor } } : {}),
        $or: [{ latitude: { $ne: null } }, { longitude: { $ne: null } }],
      }, {
        fields: ['id', 'tenantId', 'organizationId', 'latitude', 'longitude'],
        orderBy: { id: 'asc' }, limit, disableIdentityMap: true,
      }, scope)
      for (const address of rows) {
        const coordinates = readAddressCoordinates(address)
        if (coordinates.latitude !== (address.latitude ?? null) || coordinates.longitude !== (address.longitude ?? null)) {
          throw new Error('[internal] Invalid stored staff coordinates')
        }
        const sealed = await encryption.encryptEntityPayload(
          'staff:staff_team_member_address', { coordinates }, tenantId, organizationId, { em },
        )
        if (!isEncryptedPayloadShape(sealed.coordinates)) {
          throw new Error('[internal] Staff coordinate protection requires an active encryption map and write key')
        }
        // nativeUpdate bypasses ORM hooks. Encode the sealed scalar as JSONB
        // once and clear the matching floats in the same compare-and-set.
        const updated = await em.nativeUpdate(StaffTeamMemberAddress, {
          ...scope, id: address.id, coordinates: null,
          latitude: coordinates.latitude, longitude: coordinates.longitude,
        }, {
          coordinates: raw('to_jsonb(?::text)', [sealed.coordinates]),
          latitude: null, longitude: null,
        })
        if (updated !== 1) throw new Error('[internal] Staff address changed during coordinate protection')
      }
      if (rows.length < limit) return
      cursor = rows[rows.length - 1].id
    }
  },
})
