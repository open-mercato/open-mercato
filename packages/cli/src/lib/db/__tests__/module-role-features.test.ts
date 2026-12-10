import { grantNewModuleRoleFeaturesAfterMigrate, isAutoGrantModuleRoleFeaturesEnabled } from '../module-role-features'

const enabledModuleIds = ['auth', 'configs', 'directory', 'customers']

function buildDeps(overrides: Partial<Parameters<typeof grantNewModuleRoleFeaturesAfterMigrate>[0]> = {}) {
  return {
    enabledModuleIds,
    countTenants: jest.fn().mockResolvedValue(2),
    applyForAllTenants: jest.fn().mockResolvedValue({ tenants: 2, grants: 1, failedTenants: [] }),
    onInfo: jest.fn(),
    onWarn: jest.fn(),
    env: {},
    ...overrides,
  }
}

describe('grantNewModuleRoleFeaturesAfterMigrate', () => {
  test('is on by default and can be turned off', () => {
    expect(isAutoGrantModuleRoleFeaturesEnabled({})).toBe(true)
    expect(isAutoGrantModuleRoleFeaturesEnabled({ OM_AUTO_GRANT_MODULE_ROLE_FEATURES: 'false' })).toBe(false)
  })

  test('applies the ledger for every tenant', async () => {
    const deps = buildDeps()
    await expect(grantNewModuleRoleFeaturesAfterMigrate(deps)).resolves.toBe('applied')
    expect(deps.applyForAllTenants).toHaveBeenCalledTimes(1)
    expect(deps.onInfo).toHaveBeenCalled()
  })

  test('the opt-out flag skips the step', async () => {
    const deps = buildDeps({ env: { OM_AUTO_GRANT_MODULE_ROLE_FEATURES: 'false' } })
    await expect(grantNewModuleRoleFeaturesAfterMigrate(deps)).resolves.toBe('disabled')
    expect(deps.countTenants).not.toHaveBeenCalled()
    expect(deps.applyForAllTenants).not.toHaveBeenCalled()
  })

  test('does nothing on a database without tenants', async () => {
    const deps = buildDeps({ countTenants: jest.fn().mockResolvedValue(0) })
    await expect(grantNewModuleRoleFeaturesAfterMigrate(deps)).resolves.toBe('no-tenants')
    expect(deps.applyForAllTenants).not.toHaveBeenCalled()
  })

  test('skips when the auth or configs module is disabled', async () => {
    const deps = buildDeps({ enabledModuleIds: ['auth', 'directory'] })
    await expect(grantNewModuleRoleFeaturesAfterMigrate(deps)).resolves.toBe('modules-missing')
    expect(deps.countTenants).not.toHaveBeenCalled()
  })

  test('never throws, so a migration run is not reported as failed', async () => {
    const deps = buildDeps({ applyForAllTenants: jest.fn().mockRejectedValue(new Error('boom')) })
    await expect(grantNewModuleRoleFeaturesAfterMigrate(deps)).resolves.toBe('failed')
    expect(deps.onWarn).toHaveBeenCalledWith(expect.stringContaining('boom'))
  })
})
