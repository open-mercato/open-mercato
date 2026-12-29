import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import seedCallEncryptionMaps from './upgrades/0.7.1-seed-call-encryption-maps'
import seedTranscriptEncryptionMap from './upgrades/0.11.0-seed-transcript-encryption-map'

export const upgradeActions: ModuleUpgradeActions = [seedCallEncryptionMaps, seedTranscriptEncryptionMap]

export default upgradeActions
