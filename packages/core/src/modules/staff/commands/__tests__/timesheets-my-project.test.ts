import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const mockFind = jest.fn()
const mockEmit = jest.fn()
const mockUndo = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFind(...args),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: (...args: unknown[]) => mockEmit(...args),
  emitCrudUndoSideEffects: (...args: unknown[]) => mockUndo(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('../../lib/time-tracking/projectAssignment', () => ({
  ...jest.requireActual('../../lib/time-tracking/projectAssignment'),
  resolveAssignmentGraceDaysFromContainer: jest.fn(async () => 0),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const actor = '33333333-3333-4333-8333-333333333333'
const member = '44444444-4444-4444-8444-444444444444'
const projectId = '55555555-5555-4555-8555-555555555555'
const membershipId = '66666666-6666-4666-8666-666666666666'
const input = { projectId, membershipId, showInGrid: true }
const tx = { flush: jest.fn() }
const em = {
  fork: jest.fn().mockReturnThis(),
  transactional: jest.fn(async (run: (trx: typeof tx) => Promise<unknown>) => run(tx)),
}
const ctx: CommandRuntimeContext = {
  auth: { sub: actor, tenantId, orgId: organizationId },
  selectedOrganizationId: organizationId,
  organizationScope: null,
  organizationIds: [organizationId],
  container: { resolve: (key: string) => key === 'em' ? em : {} } as unknown as CommandRuntimeContext['container'],
}

async function getVisibilityCommand() {
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  const { myProjectVisibilityCommandId } = await import('../timesheets-my-project')
  const command = commandRegistry.get(myProjectVisibilityCommandId)
  if (!command) throw new Error('Membership visibility command not registered')
  return command
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFind.mockReset()
})

it('locks the caller’s scoped active membership, updates the grid, and restores visibility on undo', async () => {
  const membership = {
    id: membershipId, tenantId, organizationId, showInGrid: false, assignedStartDate: new Date('2020-01-01'), assignedEndDate: null,
  }
  mockFind.mockResolvedValueOnce({ id: member }).mockResolvedValueOnce(membership)
  const command = await getVisibilityCommand()
  const result = await command.execute(input, ctx)
  expect(mockFind).toHaveBeenNthCalledWith(2, tx, expect.anything(), {
    tenantId, organizationId, id: membershipId, staffMemberId: member, timeProjectId: projectId, status: 'active', deletedAt: null,
  }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId, organizationId })
  expect(membership.showInGrid).toBe(true)
  expect(tx.flush).toHaveBeenCalledTimes(1)
  expect(mockEmit).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated', entity: membership }))
  const log = await command.buildLog!({ input, ctx, result, snapshots: {} })
  expect(log?.resourceId).toBe(membershipId)
  mockFind.mockResolvedValueOnce({ id: member }).mockResolvedValueOnce(membership)
  await command.undo!({ ctx, logEntry: { payload: log?.payload } } as Parameters<NonNullable<typeof command.undo>>[0])
  expect(membership.showInGrid).toBe(false)
  expect(mockUndo).toHaveBeenCalled()
})

it('refuses to mutate a membership that became unavailable between guard and command', async () => {
  mockFind.mockResolvedValueOnce({ id: member }).mockResolvedValueOnce(null)
  const command = await getVisibilityCommand()
  await expect(command.execute(input, ctx)).rejects.toMatchObject({ status: 404 })
  expect(tx.flush).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
})
