import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import seedDealLossReasons from './upgrades/0.10.0-seed-deal-loss-reasons'
import seedInteractionStatuses from './upgrades/0.6.5-seed-interaction-statuses'
import backfillCompanyIdentifiers from './upgrades/0.11.0-backfill-company-identifiers'
import seedCompanyRelationshipTypes from './upgrades/0.11.0-seed-company-relationship-types'
import seedDealTypes from './upgrades/0.11.0-seed-deal-types'
import seedEmailDomainHashEncryptionMap from './upgrades/0.11.0-seed-email-domain-hash-encryption-map'
import seedCompanyLinkTypes from './upgrades/0.12.0-seed-company-link-types'
import seedRelationshipHealth from './upgrades/0.12.0-seed-relationship-health'
import encryptLegacyRelationshipHealth from './upgrades/0.12.0-encrypt-legacy-relationship-health'

export const upgradeActions: ModuleUpgradeActions = [
  seedDealLossReasons,
  seedInteractionStatuses,
  seedEmailDomainHashEncryptionMap,
  seedCompanyRelationshipTypes,
  seedDealTypes,
  backfillCompanyIdentifiers,
  seedCompanyLinkTypes,
  seedRelationshipHealth,
  encryptLegacyRelationshipHealth,
]

export default upgradeActions
