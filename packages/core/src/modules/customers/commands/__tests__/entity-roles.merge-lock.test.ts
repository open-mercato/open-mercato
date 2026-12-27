const mockLock = jest.fn()
const mockRead = jest.fn()
const mockEffects = jest.fn()
const mockRequireEntity = jest.fn()
jest.mock('../../lib/customerReferenceLocks', () => ({ lockCustomerReferences: (...args: unknown[]) => mockLock(...args) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: (...args: unknown[]) => mockRead(...args) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: (...args: unknown[]) => mockEffects(...args), emitCrudUndoSideEffects: (...args: unknown[]) => mockEffects(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))
jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  ensureTenantScope: jest.fn(), ensureOrganizationScope: jest.fn(), ensureSameScope: jest.fn(), ensureOrganizationBelongsToTenant: jest.fn(),
  requireCustomerEntity: (...args: unknown[]) => mockRequireEntity(...args),
}))
import '../entity-roles'
import { CustomerEntityRole } from '../../data/entities'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const entityId = '33333333-3333-4333-8333-333333333333'
const id = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'
const role = { ...scope, id, entityId, userId, entityType: 'person', roleType: 'owner' }

function harness() {
  let active = false
  const em = {
    fork: () => em,
    transactional: async <Result,>(run: (manager: typeof em) => Promise<Result>): Promise<Result> => {
      active = true
      try { return await run(em) } finally { active = false }
    },
    begin: async () => { active = true },
    commit: async () => { active = false },
    rollback: async () => { active = false },
    flush: jest.fn(async () => { expect(active).toBe(true) }),
    create: jest.fn((_entity: unknown, data: object) => ({ id, ...data })),
    persist: jest.fn(),
  }
  mockLock.mockImplementation(async () => { expect(active).toBe(true) })
  mockEffects.mockImplementation(async () => { expect(active).toBe(false) })
  return { em, ctx: { container: { resolve: () => em }, auth: { tenantId: scope.tenantId }, selectedOrganizationId: scope.organizationId } }
}

beforeEach(() => {
  jest.resetAllMocks()
  mockRequireEntity.mockResolvedValue({ id: entityId })
})

it('locks the customer before creating a role and publishes after commit', async () => {
  const { em, ctx } = harness()
  mockRead.mockImplementation(async (_em: unknown, entity: unknown) => (entity === CustomerEntityRole ? null : { id }))
  const command = commandRegistry.get('customers.entityRoles.create')!
  await command.execute(role, ctx as never)
  expect(mockLock).toHaveBeenCalledWith(em, expect.objectContaining(scope), [entityId])
  expect(mockLock.mock.invocationCallOrder[0]).toBeLessThan(mockRead.mock.invocationCallOrder[0])
  expect(em.flush).toHaveBeenCalledTimes(1)
  expect(mockEffects).toHaveBeenCalledTimes(1)
})

it.each(['create', 'update', 'delete'])('rejects %s when its parent was merged while waiting', async (action) => {
  const { em, ctx } = harness()
  mockRead.mockResolvedValue({ ...role })
  mockLock.mockRejectedValueOnce(Object.assign(new Error('merged parent'), { status: 404 }))
  await expect(commandRegistry.get(`customers.entityRoles.${action}`)!.execute(role, ctx as never)).rejects.toMatchObject({ status: 404 })
  expect(em.flush).not.toHaveBeenCalled()
  expect(mockEffects).not.toHaveBeenCalled()
})

it.each(['create', 'update', 'delete'])('does not undo %s onto a merged parent', async (action) => {
  const { em, ctx } = harness()
  mockLock.mockRejectedValueOnce(Object.assign(new Error('merged parent'), { status: 404 }))
  const snapshot = { role, entityKind: 'person' }
  const logEntry = { commandPayload: { undo: { before: snapshot, after: snapshot } } }
  await expect(commandRegistry.get(`customers.entityRoles.${action}`)!.undo!({ logEntry, ctx } as never)).rejects.toMatchObject({ status: 404 })
  expect(em.flush).not.toHaveBeenCalled()
  expect(mockEffects).not.toHaveBeenCalled()
})
