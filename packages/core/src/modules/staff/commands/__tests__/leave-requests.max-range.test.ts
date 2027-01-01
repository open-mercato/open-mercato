import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { staffLeaveRequestCreateSchema, staffLeaveRequestUpdateSchema } from '../../data/validators'

const mockFindOne = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const requestId = '33333333-3333-4333-8333-333333333333'
const memberId = '44444444-4444-4444-8444-444444444444'
const RANGE_ERROR = 'staff.leaveRequests.errors.dateRangeTooLong'

const em = {
  fork: jest.fn().mockReturnThis(),
  flush: jest.fn().mockResolvedValue(undefined),
  persist: jest.fn(),
  create: jest.fn((_entity, data: Record<string, unknown>) => data),
  find: jest.fn().mockResolvedValue([]),
  transactional: jest.fn(async (callback: (trx: unknown) => Promise<void>) => callback(em)),
}

function context(): CommandRuntimeContext {
  return {
    auth: { sub: memberId, tenantId, orgId: organizationId },
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return { userHasAllFeatures: async () => true }
        if (token === 'em') return em
        if (token === 'dataEngine') return { indexSync: jest.fn() }
        return null
      },
    } as unknown as CommandRuntimeContext['container'],
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

function pendingRequest(startDate: string, endDate: string) {
  return {
    id: requestId,
    tenantId,
    organizationId,
    member: memberId,
    status: 'pending',
    startDate: new Date(`${startDate}T00:00:00.000Z`),
    endDate: new Date(`${endDate}T00:00:00.000Z`),
    timezone: 'UTC',
    note: null,
    deletedAt: null,
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  }
}

async function command(id: string) {
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  await import('../leave-requests')
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`[internal] command ${id} not registered`)
  return handler
}

const createBase = {
  tenantId,
  organizationId,
  memberId,
  timezone: 'UTC',
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('leave request date range is capped', () => {
  it('AC-1: the create schema rejects a range longer than the maximum leave span', () => {
    const result = staffLeaveRequestCreateSchema.safeParse({ ...createBase, startDate: '1970-01-01', endDate: '2999-12-31' })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ['endDate'], params: expect.objectContaining({ i18nKey: RANGE_ERROR }) }),
    ]))
  })

  it('AC-1: the create schema accepts a full year of leave', () => {
    expect(staffLeaveRequestCreateSchema.safeParse({ ...createBase, startDate: '2028-01-01', endDate: '2028-12-31' }).success).toBe(true)
  })

  it('AC-1: the update schema rejects a range longer than the maximum leave span', () => {
    const result = staffLeaveRequestUpdateSchema.safeParse({ id: requestId, startDate: '2026-01-01', endDate: '2027-06-01' })
    expect(result.success).toBe(false)
  })

  it('AC-2: a single-date update cannot stretch the stored range past the maximum span', async () => {
    mockFindOne.mockResolvedValue(pendingRequest('2026-01-01', '2026-01-05'))
    const update = await command('staff.leave-requests.update')
    await expect(update.execute({ id: requestId, endDate: '2999-12-31' }, context()))
      .rejects.toMatchObject({ status: 400, body: expect.objectContaining({ error: RANGE_ERROR }) })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('AC-3: approving an over-long stored request creates no availability rules', async () => {
    const live = pendingRequest('1970-01-01', '2999-12-31')
    mockFindOne.mockResolvedValue(live)
    const accept = await command('staff.leave-requests.accept')
    await expect(accept.execute({ id: requestId }, context()))
      .rejects.toMatchObject({ status: 400, body: expect.objectContaining({ error: RANGE_ERROR }) })
    expect(em.create).not.toHaveBeenCalled()
    expect(live.status).toBe('pending')
  })
})
