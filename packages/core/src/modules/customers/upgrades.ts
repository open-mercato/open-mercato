import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import seedDealLossReasons from './upgrades/0.10.0-seed-deal-loss-reasons'
import seedInteractionStatuses from './upgrades/0.6.5-seed-interaction-statuses'
import seedCompanyRelationshipTypes from './upgrades/0.11.0-seed-company-relationship-types'
import seedDealTypes from './upgrades/0.11.0-seed-deal-types'
import seedEmailDomainHashEncryptionMap from './upgrades/0.11.0-seed-email-domain-hash-encryption-map'

export const upgradeActions: ModuleUpgradeActions = [
  seedDealLossReasons,
  seedInteractionStatuses,
  seedEmailDomainHashEncryptionMap,
  seedCompanyRelationshipTypes,
  seedDealTypes,
]

export default upgradeActions
