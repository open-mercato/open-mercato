import type { AwilixContainer } from 'awilix'

const mockHasEnabledModulesRegistry = jest.fn()
const mockIsModuleEnabled = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEmitCrudSideEffects = jest.fn()
const mockEmitCrudUndoSideEffects = jest.fn()

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockHasEnabledModulesRegistry(),
  isModuleEnabled: (moduleId: string) => mockIsModuleEnabled(moduleId),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn((...args: unknown[]) => mockEmitCrudSideEffects(...args)),
    emitCrudUndoSideEffects: jest.fn((...args: unknown[]) => mockEmitCrudUndoSideEffects(...args)),
  }
})

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: jest.fn(async (_em: unknown, phases: Array<() => unknown>) => {
    for (const phase of phases) await phase()
  }),
}))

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
  undo?: (args: { ctx: unknown; logEntry: unknown }) => Promise<void>
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const LEAVE_REQUEST_ID = '55555555-5555-4555-8555-555555555555'
const MEMBER_ID = '66666666-6666-4666-8666-666666666666'
const RULE_ID = '99999999-9999-4999-8999-999999999999'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }

function enableModules(enabled: string[] | null) {
  mockHasEnabledModulesRegistry.mockReturnValue(enabled !== null)
  mockIsModuleEnabled.mockImplementation((moduleId: string) => (enabled ?? []).includes(moduleId))
}

function makePendingRequest(): Record<string, unknown> {
  return {
    id: LEAVE_REQUEST_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    member: { id: MEMBER_ID },
    startDate: new Date('2026-01-10T00:00:00.000Z'),
    endDate: new Date('2026-01-11T00:00:00.000Z'),
    timezone: 'UTC',
    status: 'pending',
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    note: null,
    decisionComment: null,
    submittedByUserId: null,
    decidedByUserId: null,
    decidedAt: null,
    deletedAt: null,
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  }
}

function createLeaveEm(liveRequest: Record<string, unknown> | null = null) {
  const trx = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const em = {
    fork: jest.fn(),
    findOne: jest.fn().mockResolvedValue(liveRequest),
    find: jest.fn().mockResolvedValue([]),
    flush: jest.fn().mockResolvedValue(undefined),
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

async function loadAcceptCommand(): Promise<RegisteredCommand> {
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../commands/leave-requests')
  return commandRegistry.get('staff.leave-requests.accept') as RegisteredCommand
}

function plannerRuleEmits(mock: jest.Mock): unknown[] {
  return mock.mock.calls.filter(([args]) => (args as { events?: { module?: string } }).events?.module === 'planner')
}

describe('staff optional peer modules (planner, dictionaries)', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    mockEmitCrudSideEffects.mockResolvedValue(undefined)
    mockEmitCrudUndoSideEffects.mockResolvedValue(undefined)
  })

  describe('isStaffOptionalPeerEnabled', () => {
    it('treats peers as enabled when no module registry is bootstrapped', async () => {
      enableModules(null)
      const { isStaffOptionalPeerEnabled } = await import('../lib/optionalModules')
      expect(isStaffOptionalPeerEnabled('planner')).toBe(true)
      expect(isStaffOptionalPeerEnabled('dictionaries')).toBe(true)
    })

    it('follows the registry when one is bootstrapped', async () => {
      enableModules(['staff', 'planner'])
      const { isStaffOptionalPeerEnabled } = await import('../lib/optionalModules')
      expect(isStaffOptionalPeerEnabled('planner')).toBe(true)
      expect(isStaffOptionalPeerEnabled('dictionaries')).toBe(false)
    })
  })

  describe('support ticket category dictionary', () => {
    it('queries the dictionary when dictionaries is enabled', async () => {
      enableModules(['staff', 'dictionaries'])
      const { findSupportCategoryDictionary } = await import('../lib/support/dictionaries')
      const dictionary = { id: 'dict-1', isActive: true }
      const em = { findOne: jest.fn().mockResolvedValue(dictionary) }

      await expect(findSupportCategoryDictionary(em as never, SCOPE)).resolves.toBe(dictionary)
      expect(em.findOne).toHaveBeenCalledTimes(1)
    })

    it('returns no dictionary and no categories without touching the ORM when dictionaries is disabled', async () => {
      enableModules(['staff', 'planner'])
      const { findSupportCategoryDictionary, findSupportTicketCategory, loadSupportTicketCategories } = await import(
        '../lib/support/dictionaries'
      )
      const em = { findOne: jest.fn(), find: jest.fn() }

      await expect(findSupportCategoryDictionary(em as never, SCOPE)).resolves.toBeNull()
      await expect(loadSupportTicketCategories(em as never, SCOPE)).resolves.toEqual([])
      await expect(findSupportTicketCategory(em as never, SCOPE, 'billing')).resolves.toBeNull()
      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.find).not.toHaveBeenCalled()
    })

    it('skips seeding support categories when dictionaries is disabled', async () => {
      enableModules(['staff'])
      const { seedSupportTicketCategories } = await import('../lib/support/dictionaries')
      const em = { fork: jest.fn() }

      await expect(seedSupportTicketCategories(em as never, SCOPE)).resolves.toBe(false)
      expect(em.fork).not.toHaveBeenCalled()
    })

    it('still seeds support categories when dictionaries is enabled', async () => {
      enableModules(['staff', 'dictionaries'])
      const { seedSupportTicketCategories } = await import('../lib/support/dictionaries')
      const forked = {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
        persist: jest.fn(),
        flush: jest.fn().mockResolvedValue(undefined),
      }
      const em = { fork: jest.fn().mockReturnValue(forked) }

      await expect(seedSupportTicketCategories(em as never, SCOPE)).resolves.toBe(true)
      expect(forked.persist).toHaveBeenCalled()
      expect(forked.flush).toHaveBeenCalledTimes(1)
    })
  })

  describe('staff dictionary seeds', () => {
    it('skips address and activity type dictionaries when dictionaries is disabled', async () => {
      enableModules(['staff'])
      const { seedStaffAddressTypes, seedStaffActivityTypes } = await import('../lib/seeds')
      const em = { findOne: jest.fn(), find: jest.fn(), create: jest.fn(), persist: jest.fn(), flush: jest.fn() }

      await seedStaffAddressTypes(em as never, SCOPE)
      await seedStaffActivityTypes(em as never, SCOPE)

      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.find).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
    })

    it('seeds the address type dictionary when dictionaries is enabled', async () => {
      enableModules(['staff', 'dictionaries'])
      const { seedStaffAddressTypes } = await import('../lib/seeds')
      const em = {
        findOne: jest.fn().mockResolvedValue({ id: 'dict-1' }),
        find: jest.fn().mockResolvedValue([]),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
        persist: jest.fn(),
        flush: jest.fn().mockResolvedValue(undefined),
      }

      await seedStaffAddressTypes(em as never, SCOPE)

      expect(em.findOne).toHaveBeenCalled()
      expect(em.persist).toHaveBeenCalled()
    })
  })

  describe('leave request planner side effects', () => {
    it('imports without reading planner entity ids at module scope', async () => {
      enableModules(['staff'])
      jest.doMock('#generated/entities.ids.generated', () => ({
        E: { staff: { staff_leave_request: 'staff:staff_leave_request' } },
      }))
      await expect(loadAcceptCommand()).resolves.toBeDefined()
      jest.dontMock('#generated/entities.ids.generated')
    })

    it('creates planner unavailability rules on accept when planner is enabled', async () => {
      enableModules(['staff', 'planner', 'dictionaries'])
      const accept = await loadAcceptCommand()
      mockFindOneWithDecryption.mockResolvedValue(makePendingRequest())
      const { em, trx } = createLeaveEm()
      const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
      jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: RULE_ID, tenantId: TENANT_ID, organizationId: ORG_ID }])

      const result = await accept.execute({ id: LEAVE_REQUEST_ID }, createCtx(em))

      expect(result.ruleIds).toHaveLength(2)
      expect(trx.create).toHaveBeenCalledTimes(2)
      expect(plannerRuleEmits(mockEmitCrudSideEffects)).toHaveLength(1)
    })

    it('approves the request without planner rules when planner is disabled', async () => {
      enableModules(['staff', 'dictionaries'])
      const accept = await loadAcceptCommand()
      const request = makePendingRequest()
      mockFindOneWithDecryption.mockResolvedValue(request)
      const { em, trx } = createLeaveEm()

      const result = await accept.execute({ id: LEAVE_REQUEST_ID }, createCtx(em))

      expect(result).toEqual({ requestId: LEAVE_REQUEST_ID, ruleIds: [] })
      expect(request.status).toBe('approved')
      expect(trx.create).not.toHaveBeenCalled()
      expect(trx.flush).toHaveBeenCalledTimes(1)
      expect(em.find).not.toHaveBeenCalled()
      expect(plannerRuleEmits(mockEmitCrudSideEffects)).toHaveLength(0)
    })

    it('reverts the decision on undo without touching planner rules when planner is disabled', async () => {
      enableModules(['staff'])
      const accept = await loadAcceptCommand()
      const live = { ...makePendingRequest(), status: 'approved', decidedAt: new Date('2026-01-05T00:00:00.000Z') }
      mockFindOneWithDecryption.mockResolvedValueOnce(live)
      const { em } = createLeaveEm(live)
      const before = {
        id: LEAVE_REQUEST_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        status: 'pending',
        decisionComment: null,
        decidedByUserId: null,
        decidedAt: null,
      }

      await accept.undo!({
        ctx: createCtx(em),
        logEntry: { resourceId: LEAVE_REQUEST_ID, commandPayload: { undo: { before, availabilityRuleIds: [RULE_ID] } } },
      })

      expect(live.status).toBe('pending')
      expect(em.find).not.toHaveBeenCalled()
      expect(plannerRuleEmits(mockEmitCrudUndoSideEffects)).toHaveLength(0)
    })
  })
})
