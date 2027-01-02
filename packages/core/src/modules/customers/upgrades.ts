import { defineUpgradeAction, type ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import seedDealLossReasons from './upgrades/0.10.0-seed-deal-loss-reasons'
import seedInteractionStatuses from './upgrades/0.6.5-seed-interaction-statuses'
import backfillCompanyIdentifiers from './upgrades/0.11.0-backfill-company-identifiers'
import seedCompanyRelationshipTypes from './upgrades/0.11.0-seed-company-relationship-types'
import seedDealTypes from './upgrades/0.11.0-seed-deal-types'
import seedEmailDomainHashEncryptionMap from './upgrades/0.11.0-seed-email-domain-hash-encryption-map'
import seedRelationshipHealth from './upgrades/0.12.0-seed-relationship-health'
import encryptLegacyRelationshipHealth from './upgrades/0.12.0-encrypt-legacy-relationship-health'

const seedStaffRoleTypes = defineUpgradeAction({
  id: 'customers.seed-staff-role-types',
  version: '0.12.0',
  messageKey: 'customers.config.upgradeActions.staffRoleTypes.message',
  ctaKey: 'customers.config.upgradeActions.staffRoleTypes.cta',
  successKey: 'customers.config.upgradeActions.staffRoleTypes.success',
  loadingKey: 'customers.config.upgradeActions.staffRoleTypes.loading',
  async run({ em, tenantId, organizationId }) {
    const roleTypes = await import('./lib/roleTypeUsage')
    await roleTypes.seedStaffRoleTypes(em, { tenantId, organizationId })
  },
})

export const upgradeActions: ModuleUpgradeActions = [
  seedDealLossReasons,
  seedInteractionStatuses,
  seedEmailDomainHashEncryptionMap,
  seedCompanyRelationshipTypes,
  seedDealTypes,
  backfillCompanyIdentifiers,
  seedRelationshipHealth,
  encryptLegacyRelationshipHealth,
  seedStaffRoleTypes,
]

export default upgradeActions
