import type { AwilixContainer } from 'awilix'

const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
  }
})

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string) => key,
  }),
}))

type RegisteredCommand = {
  execute: (input: unknown, ctx: unknown) => Promise<{ requestId: string; ruleIds: string[] }>
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const LEAVE_REQUEST_ID = '55555555-5555-4555-8555-555555555555'
const MEMBER_ID = '66666666-6666-4666-8666-666666666666'

function makePendingRequest(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: LEAVE_REQUEST_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    member: { id: MEMBER_ID },
    status: 'pending',
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    note: null,
    decisionComment: null,
    submittedByUserId: null,
    decidedByUserId: null,
    decidedAt: null,
    deletedAt: null,
    updatedAt: new Date('2027-01-02T00:00:00.000Z'),
    ...overrides,
  }
}

function createLeaveEm() {
  const trx = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const em = {
    fork: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(trx)),
  }
  em.fork.mockReturnValue(em)
  return { em, trx }
}

function createCtx(em: unknown) {
  return {
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: false },
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        return null
      },
    } as unknown as AwilixContainer,
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: [ORG_ID],
  }
}

async function acceptAndCollectRules(request: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../leave-requests')
  const accept = commandRegistry.get('staff.leave-requests.accept') as RegisteredCommand
  mockFindOneWithDecryption.mockResolvedValue(request)
  const { em, trx } = createLeaveEm()
  await accept.execute({ id: LEAVE_REQUEST_ID }, createCtx(em))
  return trx.create.mock.calls.map(([, data]) => data as Record<string, unknown>)
}

describe('staff.leave-requests.accept — unavailability rules follow the request timezone (#11149)', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
  })

  it('anchors each leave day at local midnight in the request timezone', async () => {
    const rules = await acceptAndCollectRules(makePendingRequest({
      startDate: new Date('2027-03-10T00:00:00.000Z'),
      endDate: new Date('2027-03-10T00:00:00.000Z'),
      timezone: 'America/New_York',
    }))

    expect(rules).toHaveLength(1)
    expect(rules[0].timezone).toBe('America/New_York')
    expect(rules[0].rrule).toBe('DTSTART:20270310T050000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1')
  })

  it('covers the 23-hour local day on a spring-forward DST transition', async () => {
    const rules = await acceptAndCollectRules(makePendingRequest({
      startDate: new Date('2027-03-13T00:00:00.000Z'),
      endDate: new Date('2027-03-15T00:00:00.000Z'),
      timezone: 'America/New_York',
    }))

    expect(rules.map((rule) => rule.rrule)).toEqual([
      'DTSTART:20270313T050000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1',
      'DTSTART:20270314T050000Z\nDURATION:PT23H\nRRULE:FREQ=DAILY;COUNT=1',
      'DTSTART:20270315T040000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1',
    ])
  })

  it('anchors east-of-UTC zones on the previous UTC day', async () => {
    const rules = await acceptAndCollectRules(makePendingRequest({
      startDate: new Date('2027-06-15T00:00:00.000Z'),
      endDate: new Date('2027-06-15T00:00:00.000Z'),
      timezone: 'Europe/Warsaw',
    }))

    expect(rules.map((rule) => rule.rrule)).toEqual([
      'DTSTART:20270614T220000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1',
    ])
  })

  it('falls back to the UTC day for an unresolvable timezone, like planner full-day blocks', async () => {
    const rules = await acceptAndCollectRules(makePendingRequest({
      startDate: new Date('2027-03-10T00:00:00.000Z'),
      endDate: new Date('2027-03-10T00:00:00.000Z'),
      timezone: 'Mars/Olympus_Mons',
    }))

    expect(rules).toHaveLength(1)
    expect(rules[0].timezone).toBe('Mars/Olympus_Mons')
    expect(rules[0].rrule).toBe('DTSTART:20270310T000000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1')
  })
})
