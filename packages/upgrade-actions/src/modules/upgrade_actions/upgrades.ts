import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import testReversibleFixture from './upgrades/0.0.1-test-reversible-fixture'

function isEnabled(flag: string | undefined): boolean {
  return parseBooleanToken(flag ?? '') === true
}

export const upgradeActions: ModuleUpgradeActions = [
  ...(isEnabled(process.env.OM_UPGRADE_ACTION_TEST_FIXTURES) ? [testReversibleFixture] : []),
]

export default upgradeActions
