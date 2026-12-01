import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import rollbackFixture from './upgrades/0.0.1-test-schedule-rollback-fixture'

export const upgradeActions: ModuleUpgradeActions =
  parseBooleanToken(process.env.OM_UPGRADE_ACTION_ROLLBACK_FIXTURE ?? '') === true ? [rollbackFixture] : []
