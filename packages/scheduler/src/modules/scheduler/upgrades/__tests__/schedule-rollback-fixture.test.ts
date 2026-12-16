import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'

describe('the schedule rollback upgrade fixture', () => {
  it.each([
    ['0', []],
    ['1', ['scheduler.test-schedule-rollback-fixture']],
  ])('only registers when the fixture flag is on (%s)', (flag, expected) => {
    const key = 'OM_UPGRADE_ACTION_ROLLBACK_FIXTURE'
    const previous = process.env[key]
    process.env[key] = flag
    try {
      jest.isolateModules(() => {
        const { upgradeActions } = require('../../upgrades') as { upgradeActions: ModuleUpgradeActions }
        expect(upgradeActions.map((action) => action.id)).toEqual(expected)
      })
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })
})
