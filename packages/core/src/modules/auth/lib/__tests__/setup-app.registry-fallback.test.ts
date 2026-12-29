/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { ensureCustomRoleAcls } from '@open-mercato/core/modules/auth/lib/setup-app'
import { Role } from '@open-mercato/core/modules/auth/data/entities'

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/modules/registry'),
  tryGetModules: jest.fn(),
}))

const mockedTryGetModules = jest.mocked(tryGetModules)
const tenantId = '44444444-4444-4444-4444-444444444444'

const registeredModules: Module[] = [
  { id: 'example_app', setup: { defaultRoleFeatures: { warehouse_operator: ['example_app.view'] } } } as Module,
]

function makeEm(): { em: EntityManager; findOne: jest.Mock } {
  const findOne = jest.fn(async () => null)
  const em = { findOne } as unknown as EntityManager
  return { em, findOne }
}

/**
 * Callers outside core (app module CLIs, setup hooks) call ensureCustomRoleAcls(em, tenantId)
 * without a module list. The fallback must read the populated module registry; core is ESM, so
 * a lazy `require()` there is undefined in CLI and worker processes and the call did nothing.
 */
describe('ensureCustomRoleAcls registry fallback', () => {
  beforeEach(() => {
    mockedTryGetModules.mockReset()
  })

  it('looks up custom roles from the registered modules when no list is passed', async () => {
    mockedTryGetModules.mockReturnValue(registeredModules)
    const { em, findOne } = makeEm()

    await ensureCustomRoleAcls(em, tenantId)

    expect(mockedTryGetModules).toHaveBeenCalled()
    expect(findOne).toHaveBeenCalledWith(
      Role,
      expect.objectContaining({ seededKey: 'warehouse_operator', tenantId, deletedAt: null }),
      expect.anything(),
    )
  })

  it('does nothing when the registry is not populated and no list is passed', async () => {
    mockedTryGetModules.mockReturnValue(null)
    const { em, findOne } = makeEm()

    await expect(ensureCustomRoleAcls(em, tenantId)).resolves.toBeUndefined()

    expect(findOne).not.toHaveBeenCalled()
  })

  it('prefers an explicit module list over the registry', async () => {
    mockedTryGetModules.mockReturnValue([])
    const { em, findOne } = makeEm()

    await ensureCustomRoleAcls(em, tenantId, registeredModules)

    expect(mockedTryGetModules).not.toHaveBeenCalled()
    expect(findOne).toHaveBeenCalledWith(
      Role,
      expect.objectContaining({ seededKey: 'warehouse_operator', deletedAt: null }),
      expect.anything(),
    )
  })
})
