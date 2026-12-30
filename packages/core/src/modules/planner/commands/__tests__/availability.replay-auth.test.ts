/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (
    em: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
  findWithDecryption: async (
    em: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.find(entity, where, options),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => undefined),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

import '@open-mercato/core/modules/planner/commands/availability'
import '@open-mercato/core/modules/planner/commands/availability-date-specific'
import '@open-mercato/core/modules/planner/commands/availability-weekly'
import '@open-mercato/core/modules/planner/commands/availability-rule-sets'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
import type { AvailabilityWriteAccess } from '@open-mercato/core/modules/planner/api/access'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const ACTOR_ID = '55555555-5555-4555-8555-555555555555'
const SELF_MEMBER_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_MEMBER_ID = '77777777-7777-4777-8777-777777777777'
const RULE_ID = '88888888-8888-4888-8888-888888888888'
const RULE_SET_ID = '99999999-9999-4999-8999-999999999999'

const DATE_SPECIFIC_RRULE = 'DTSTART:20260615T090000Z\nDURATION:PT2H\nRRULE:FREQ=DAILY;COUNT=1'
const WEEKLY_RRULE = 'DTSTART:20260615T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=MO'

function makeRuleSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: RULE_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    subjectType: 'member' as const,
    subjectId: SELF_MEMBER_ID,
    timezone: 'UTC',
    rrule: DATE_SPECIFIC_RRULE,
    exdates: [],
    kind: 'availability' as const,
    note: null,
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    deletedAt: null,
    ...overrides,
  }
}

function makeHarness(options: {
  access?: AvailabilityWriteAccess | null
  resolveAccess?: (ctx: { organizationId?: string | null; selectedOrganizationId?: string | null }) => AvailabilityWriteAccess
  liveRule?: Record<string, unknown> | null
  liveRules?: Array<Record<string, unknown>>
  liveRuleSet?: Record<string, unknown> | null
  manageAvailability?: boolean
  allowedOrganizationIds?: string[]
} = {}) {
  const defaultAccess: AvailabilityWriteAccess = {
    canManageAll: false,
    canManageSelf: true,
    canManageUnavailability: false,
    memberId: SELF_MEMBER_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
  }
  const access = options.access === undefined ? defaultAccess : options.access
  const resolveAvailabilityWriteAccess = jest.fn(
    async (accessCtx: { organizationId?: string | null; selectedOrganizationId?: string | null }) =>
      options.resolveAccess ? options.resolveAccess(accessCtx) : access,
  )

  const matchesFilterValue = (recordValue: unknown, expected: unknown): boolean => {
    if (expected === undefined) return true
    if (expected && typeof expected === 'object' && '$in' in expected) {
      const values = (expected as { $in?: unknown[] }).$in
      return Array.isArray(values) ? values.includes(recordValue) : true
    }
    if (expected === null) return recordValue == null
    return recordValue === expected
  }
  const matchesWhere = (record: Record<string, unknown>, where?: Record<string, unknown>): boolean => {
    if (!where) return true
    for (const key of ['id', 'tenantId', 'organizationId', 'kind', 'subjectType', 'subjectId', 'deletedAt'] as const) {
      if (key in where && !matchesFilterValue(record[key], where[key])) {
        return false
      }
    }
    return true
  }

  const em = {
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where?.id === RULE_SET_ID) return options.liveRuleSet ?? null
      return options.liveRule ?? null
    }),
    find: jest.fn(async (_entity: unknown, where?: Record<string, unknown>) =>
      (options.liveRules ?? []).filter((rule) => matchesWhere(rule, where)),
    ),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em)),
  }
  em.fork.mockReturnValue(em)

  const rbacService = {
    userHasAllFeatures: jest.fn(
      async (_uid: string, features: string[]) =>
        features.includes('planner.manage_availability') ? (options.manageAvailability ?? false) : false,
    ),
    userHasAllFeaturesWithEntityManager: jest.fn(
      async (_em: unknown, _uid: string, features: string[]) =>
        features.includes('planner.manage_availability') ? (options.manageAvailability ?? false) : false,
    ),
  }

  const dataEngine = {
    createOrmEntity: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  }

  const allowedOrganizationIds = options.allowedOrganizationIds ?? [ORG_A]
  const ctx = {
    container: {
      hasRegistration: (key: string) =>
        key === 'em' || key === 'rbacService' || key === 'dataEngine' || (key === 'availabilityAccessResolver' && access !== null),
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (key === 'rbacService') return rbacService
        if (key === 'dataEngine') return dataEngine
        if (key === 'availabilityAccessResolver') {
          if (access === null) {
            if (opts?.allowUnregistered) return undefined
            throw new Error('Unregistered')
          }
          return { resolveAvailabilityWriteAccess }
        }
        throw new Error(`Unexpected token: ${key}`)
      },
    },
    auth: {
      sub: ACTOR_ID,
      tenantId: TENANT_A,
      orgId: ORG_A,
      isSuperAdmin: false,
    },
    selectedOrganizationId: ORG_A,
    organizationIds: allowedOrganizationIds,
    organizationScope: {
      tenantId: TENANT_A,
      selectedId: ORG_A,
      filterIds: allowedOrganizationIds,
      allowedIds: allowedOrganizationIds,
    },
  } as unknown as CommandRuntimeContext

  return { ctx, em, rbacService, dataEngine, resolveAvailabilityWriteAccess }
}

describe('planner availability replay authorization', () => {
  const createRule = commandRegistry.get('planner.availability.create') as CommandHandler
  const updateRule = commandRegistry.get('planner.availability.update') as CommandHandler
  const deleteRule = commandRegistry.get('planner.availability.delete') as CommandHandler
  const replaceDateSpecific = commandRegistry.get('planner.availability.date-specific.replace') as CommandHandler
  const replaceWeekly = commandRegistry.get('planner.availability.weekly.replace') as CommandHandler
  const createRuleSet = commandRegistry.get('planner.availability-rule-sets.create') as CommandHandler
  const updateRuleSet = commandRegistry.get('planner.availability-rule-sets.update') as CommandHandler
  const deleteRuleSet = commandRegistry.get('planner.availability-rule-sets.delete') as CommandHandler

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares custom on all 5 availability commands and planner.manage_availability on all 3 rule-set commands', () => {
    for (const handler of [createRule, updateRule, deleteRule, replaceDateSpecific, replaceWeekly]) {
      expect(handler.replayAuthorization).toEqual({ custom: true })
      expect(typeof handler.authorizeReplay).toBe('function')
    }
    for (const handler of [createRuleSet, updateRuleSet, deleteRuleSet]) {
      expect(handler.replayAuthorization).toEqual({
        features: ['planner.manage_availability'],
      })
    }
  })

  it.each([
    ['create', createRule],
    ['update', updateRule],
    ['delete', deleteRule],
  ] as const)('planner.availability.%s enforces write access and tenant/org scope on both undo and redo', async (_label, handler) => {
    const ownSnap = makeRuleSnapshot({ subjectId: SELF_MEMBER_ID })
    const otherSnap = makeRuleSnapshot({ subjectId: OTHER_MEMBER_ID })
    const foreignOrgSnap = makeRuleSnapshot({ subjectId: SELF_MEMBER_ID, organizationId: ORG_B })

    for (const operation of ['undo', 'redo'] as const) {
      const ownLog: CommandUndoLogEntry = {
        id: 'log-own',
        resourceId: RULE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: { undo: { before: ownSnap, after: ownSnap } },
      }
      const ownHarness = makeHarness({ liveRule: ownSnap })
      await expect(handler.authorizeReplay!({ operation, input: {}, ctx: ownHarness.ctx, logEntry: ownLog })).resolves.toBeUndefined()

      const otherLog: CommandUndoLogEntry = {
        id: 'log-other',
        resourceId: RULE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: { undo: { before: otherSnap, after: otherSnap } },
      }
      const otherHarness = makeHarness({ liveRule: otherSnap })
      await expect(handler.authorizeReplay!({ operation, input: {}, ctx: otherHarness.ctx, logEntry: otherLog })).rejects.toMatchObject({ status: 403 })

      const foreignOrgLog: CommandUndoLogEntry = {
        id: 'log-foreign-org',
        resourceId: RULE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        commandPayload: { undo: { before: foreignOrgSnap, after: foreignOrgSnap } },
      }
      const foreignHarness = makeHarness({ liveRule: foreignOrgSnap })
      await expect(handler.authorizeReplay!({ operation, input: {}, ctx: foreignHarness.ctx, logEntry: foreignOrgLog })).rejects.toMatchObject({ status: 403 })
    }
  })

  it('planner.availability.update forbids non-canManageAll subjectType/subjectId changes on both undo and redo', async () => {
    const before = makeRuleSnapshot({ subjectType: 'member', subjectId: SELF_MEMBER_ID })
    const after = makeRuleSnapshot({ subjectType: 'member', subjectId: OTHER_MEMBER_ID })
    const logEntry: CommandUndoLogEntry = {
      id: 'log-subject-change',
      resourceId: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: { id: RULE_ID, subjectId: OTHER_MEMBER_ID },
        undo: { before, after },
      },
    }

    for (const operation of ['undo', 'redo'] as const) {
      const selfOnly = makeHarness({ liveRule: before })
      await expect(updateRule.authorizeReplay!({
        operation,
        input: { id: RULE_ID, subjectId: OTHER_MEMBER_ID },
        ctx: selfOnly.ctx,
        logEntry,
      })).rejects.toMatchObject({ status: 403 })

      const manager = makeHarness({
        liveRule: before,
        access: {
          canManageAll: true,
          canManageSelf: true,
          canManageUnavailability: true,
          memberId: SELF_MEMBER_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
      })
      await expect(updateRule.authorizeReplay!({
        operation,
        input: { id: RULE_ID, subjectId: OTHER_MEMBER_ID },
        ctx: manager.ctx,
        logEntry,
      })).resolves.toBeUndefined()
    }
  })

  it('planner.availability.date-specific.replace enforces assertNoProtectedDates when !canManageAll && !canManageUnavailability on undo and redo', async () => {
    const beforeSnap = makeRuleSnapshot({ kind: 'availability', rrule: DATE_SPECIFIC_RRULE })
    const afterSnap = makeRuleSnapshot({ id: '99999999-1111-4111-8111-111111111111', kind: 'availability', rrule: DATE_SPECIFIC_RRULE })
    const protectedUnavailabilityRule = makeRuleSnapshot({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      kind: 'unavailability',
      rrule: DATE_SPECIFIC_RRULE,
    })
    const logEntry: CommandUndoLogEntry = {
      id: 'log-date-specific',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_A,
          organizationId: ORG_A,
          subjectType: 'member',
          subjectId: SELF_MEMBER_ID,
          date: '2026-06-15',
          timezone: 'UTC',
          windows: [{ start: '09:00', end: '11:00' }],
          isAvailable: true,
        },
        undo: { before: [beforeSnap], after: [afterSnap] },
      },
    }

    for (const operation of ['undo', 'redo'] as const) {
      // Blocked by protected unavailability date for self-only caller without canManageUnavailability
      const blockedHarness = makeHarness({ liveRules: [protectedUnavailabilityRule] })
      await expect(replaceDateSpecific.authorizeReplay!({
        operation,
        input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
        ctx: blockedHarness.ctx,
        logEntry,
      })).rejects.toMatchObject({ status: 403 })
      expect(blockedHarness.em.find).toHaveBeenCalledTimes(2)
      expect(blockedHarness.em.find).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({ id: { $in: [beforeSnap.id, afterSnap.id] } }),
      )
      await expect(blockedHarness.em.find.mock.results[0]?.value).resolves.toEqual([])
      expect(blockedHarness.em.find).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({ kind: 'unavailability' }),
        undefined,
      )

      // Allowed when caller has canManageUnavailability
      const unavailHarness = makeHarness({
        liveRules: [protectedUnavailabilityRule],
        access: {
          canManageAll: false,
          canManageSelf: true,
          canManageUnavailability: true,
          memberId: SELF_MEMBER_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
      })
      await expect(replaceDateSpecific.authorizeReplay!({
        operation,
        input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
        ctx: unavailHarness.ctx,
        logEntry,
      })).resolves.toBeUndefined()

      // Allowed when no protected unavailability rules exist on that date
      const clearHarness = makeHarness({ liveRules: [] })
      await expect(replaceDateSpecific.authorizeReplay!({
        operation,
        input: (logEntry.commandPayload as { __redoInput: unknown }).__redoInput,
        ctx: clearHarness.ctx,
        logEntry,
      })).resolves.toBeUndefined()
    }
  })

  it('planner.availability.weekly.replace enforces write access and scope on undo and redo', async () => {
    const ownWeekly = makeRuleSnapshot({ rrule: WEEKLY_RRULE, subjectType: 'member', subjectId: SELF_MEMBER_ID })
    const rulesetWeekly = makeRuleSnapshot({ rrule: WEEKLY_RRULE, subjectType: 'ruleset', subjectId: RULE_SET_ID })

    for (const operation of ['undo', 'redo'] as const) {
      const ownLog: CommandUndoLogEntry = {
        id: 'log-weekly-own',
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: { undo: { before: [ownWeekly], after: [ownWeekly] } },
      }
      const ownHarness = makeHarness()
      await expect(replaceWeekly.authorizeReplay!({ operation, input: {}, ctx: ownHarness.ctx, logEntry: ownLog })).resolves.toBeUndefined()

      const rulesetLog: CommandUndoLogEntry = {
        id: 'log-weekly-ruleset',
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: { undo: { before: [rulesetWeekly], after: [rulesetWeekly] } },
      }
      const restrictedHarness = makeHarness()
      await expect(replaceWeekly.authorizeReplay!({ operation, input: {}, ctx: restrictedHarness.ctx, logEntry: rulesetLog })).rejects.toMatchObject({ status: 403 })
    }
  })

  it('planner.availability-rule-sets.{create,update,delete} enforce planner.manage_availability and tenant/org scope in undo and create.redo', async () => {
    const snapshot = {
      id: RULE_SET_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      name: 'Standard Hours',
      description: null,
      timezone: 'UTC',
      deletedAt: null,
    }
    const logEntry: CommandUndoLogEntry = {
      id: 'log-ruleset',
      resourceId: RULE_SET_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: { undo: { before: snapshot, after: snapshot } },
    }

    const deniedHarness = makeHarness({ manageAvailability: false })
    const allowedHarness = makeHarness({ manageAvailability: true, liveRuleSet: { ...snapshot } })
    for (const handler of [createRuleSet, updateRuleSet, deleteRuleSet]) {
      await expect(evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: deniedHarness.ctx,
        em: deniedHarness.em,
        rbacService: deniedHarness.rbacService,
      })).resolves.toMatchObject({ allowed: false, reason: 'missing_features' })
      await expect(evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: allowedHarness.ctx,
        em: allowedHarness.em,
        rbacService: allowedHarness.rbacService,
      })).resolves.toMatchObject({ allowed: true })
    }

    // Foreign tenant/org rejected in undo and create.redo
    const foreignTenantSnap = { ...snapshot, tenantId: TENANT_B }
    const foreignOrgSnap = { ...snapshot, organizationId: ORG_B }
    for (const [badSnap, status] of [[foreignTenantSnap, 404], [foreignOrgSnap, 403]] as const) {
      const badLog: CommandUndoLogEntry = {
        id: 'log-ruleset-foreign',
        resourceId: RULE_SET_ID,
        tenantId: badSnap.tenantId,
        organizationId: badSnap.organizationId,
        commandPayload: { undo: { before: badSnap, after: badSnap } },
      }
      await expect(createRuleSet.undo!({ input: {}, ctx: allowedHarness.ctx, logEntry: badLog })).rejects.toMatchObject({ status })
      await expect(createRuleSet.redo!({ input: {}, ctx: allowedHarness.ctx, logEntry: badLog })).rejects.toMatchObject({ status })
      await expect(updateRuleSet.undo!({ input: {}, ctx: allowedHarness.ctx, logEntry: badLog })).rejects.toMatchObject({ status })
      await expect(deleteRuleSet.undo!({ input: {}, ctx: allowedHarness.ctx, logEntry: badLog })).rejects.toMatchObject({ status })
    }
  })

  it('planner.availability.{create,delete} deny self-only actor when liveRecord was reassigned to another member', async () => {
    const ownSnap = {
      id: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      kind: 'availability',
    }
    const reassignedLive = {
      ...ownSnap,
      subjectId: OTHER_MEMBER_ID,
    }
    const logEntry: CommandUndoLogEntry = {
      id: 'log-reassigned',
      resourceId: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: { undo: { before: ownSnap, after: ownSnap } },
    }
    const selfHarness = makeHarness({ manageAvailability: false, liveRule: reassignedLive })
    for (const handler of [createRule, deleteRule]) {
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: selfHarness.ctx,
        logEntry,
      })).rejects.toMatchObject({ status: 403 })
    }
  })

  it('denies self-only undo on weekly and date-specific replace when a live rule was reassigned or escalated to unavailability', async () => {
    const weeklyHandler = commandRegistry.get('planner.availability.weekly.replace')!
    const dateSpecificHandler = commandRegistry.get('planner.availability.date-specific.replace')!
    const ownSnap = {
      id: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      kind: 'availability',
      timezone: 'UTC',
      rrule: 'DTSTART:20261228T090000Z\nDURATION:PT8H',
    }
    const reassignedLive = {
      ...ownSnap,
      subjectId: OTHER_MEMBER_ID,
      kind: 'unavailability',
    }
    const logEntry: CommandUndoLogEntry = {
      id: 'log-replace-reassigned',
      resourceId: SELF_MEMBER_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: { undo: { before: [ownSnap], after: [ownSnap] } },
    }
    const selfHarness = makeHarness({ manageAvailability: false, liveRule: reassignedLive })
    ;(selfHarness.em as { find: jest.Mock }).find = jest.fn().mockResolvedValue([reassignedLive])

    for (const handler of [weeklyHandler, dateSpecificHandler]) {
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: selfHarness.ctx,
        logEntry,
      })).rejects.toMatchObject({ status: 403 })
    }
  })

  it('denies kind=unavailability without canManageUnavailability on availability.{create,update,delete} and weekly.replace, and fails closed when availabilityAccessResolver is unregistered', async () => {
    const createRule = commandRegistry.get('planner.availability.create')!
    const updateRule = commandRegistry.get('planner.availability.update')!
    const deleteRule = commandRegistry.get('planner.availability.delete')!
    const weeklyHandler = commandRegistry.get('planner.availability.weekly.replace')!
    const unavailSnap = {
      id: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      kind: 'unavailability',
      timezone: 'UTC',
      rrule: 'DTSTART:20261228T090000Z\nDURATION:PT8H',
    }
    const singleLog: CommandUndoLogEntry = {
      id: 'log-unavail-single',
      resourceId: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: { undo: { before: unavailSnap, after: unavailSnap } },
    }
    const weeklyLog: CommandUndoLogEntry = {
      id: 'log-unavail-weekly',
      resourceId: SELF_MEMBER_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: { undo: { before: [unavailSnap], after: [unavailSnap] } },
    }

    const noUnavailHarness = makeHarness({
      access: {
        canManageAll: false,
        canManageSelf: true,
        canManageUnavailability: false,
        memberId: SELF_MEMBER_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
      },
      liveRule: unavailSnap,
    })
    for (const handler of [createRule, updateRule, deleteRule]) {
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: noUnavailHarness.ctx,
        logEntry: singleLog,
      })).rejects.toMatchObject({ status: 403 })
    }
    await expect(weeklyHandler.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx: noUnavailHarness.ctx,
      logEntry: weeklyLog,
    })).rejects.toMatchObject({ status: 403 })

    // Positive control: same logs succeed when canManageUnavailability is true
    const withUnavailHarness = makeHarness({
      access: {
        canManageAll: false,
        canManageSelf: true,
        canManageUnavailability: true,
        memberId: SELF_MEMBER_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
      },
      liveRule: unavailSnap,
    })
    for (const handler of [createRule, updateRule, deleteRule]) {
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: withUnavailHarness.ctx,
        logEntry: singleLog,
      })).resolves.toBeUndefined()
    }
    await expect(weeklyHandler.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx: withUnavailHarness.ctx,
      logEntry: weeklyLog,
    })).resolves.toBeUndefined()

    const noResolverHarness = makeHarness({ access: null })
    for (const handler of [createRule, updateRule, deleteRule]) {
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: noResolverHarness.ctx,
        logEntry: singleLog,
      })).rejects.toMatchObject({ status: 403 })
    }
    await expect(weeklyHandler.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx: noResolverHarness.ctx,
      logEntry: weeklyLog,
    })).rejects.toMatchObject({ status: 403 })
  })

  it('checks write access for every organization when a date-specific or weekly replay spans two organizations for the same subject', async () => {
    const orgASnap = makeRuleSnapshot({
      id: RULE_ID,
      organizationId: ORG_A,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      rrule: DATE_SPECIFIC_RRULE,
    })
    const orgBSnap = makeRuleSnapshot({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      organizationId: ORG_B,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      rrule: DATE_SPECIFIC_RRULE,
    })
    const multiOrgLog: CommandUndoLogEntry = {
      id: 'log-multi-org-same-subject',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        undo: {
          before: [orgASnap],
          after: [orgBSnap],
        },
      },
    }

    for (const handler of [replaceDateSpecific, replaceWeekly]) {
      // Authorized in ORG_B but unauthorized in ORG_A -> must be denied (ORG_A check not overwritten by ORG_B)
      const orgADenied = makeHarness({
        allowedOrganizationIds: [ORG_A, ORG_B],
        resolveAccess: (accessCtx) => ({
          canManageAll: false,
          canManageSelf: accessCtx.organizationId === ORG_B,
          canManageUnavailability: false,
          memberId: accessCtx.organizationId === ORG_B ? SELF_MEMBER_ID : null,
          tenantId: TENANT_A,
          organizationId: accessCtx.organizationId ?? null,
        }),
      })
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: orgADenied.ctx,
        logEntry: multiOrgLog,
      })).rejects.toMatchObject({ status: 403 })

      // Authorized in ORG_A but unauthorized in ORG_B -> must also be denied
      const orgBDenied = makeHarness({
        allowedOrganizationIds: [ORG_A, ORG_B],
        resolveAccess: (accessCtx) => ({
          canManageAll: false,
          canManageSelf: accessCtx.organizationId === ORG_A,
          canManageUnavailability: false,
          memberId: accessCtx.organizationId === ORG_A ? SELF_MEMBER_ID : null,
          tenantId: TENANT_A,
          organizationId: accessCtx.organizationId ?? null,
        }),
      })
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: orgBDenied.ctx,
        logEntry: multiOrgLog,
      })).rejects.toMatchObject({ status: 403 })

      // Authorized in BOTH ORG_A and ORG_B -> succeeds and checks both orgs
      const bothAllowed = makeHarness({
        allowedOrganizationIds: [ORG_A, ORG_B],
        resolveAccess: (accessCtx) => ({
          canManageAll: false,
          canManageSelf: true,
          canManageUnavailability: false,
          memberId: SELF_MEMBER_ID,
          tenantId: TENANT_A,
          organizationId: accessCtx.organizationId ?? null,
        }),
      })
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: bothAllowed.ctx,
        logEntry: multiOrgLog,
      })).resolves.toBeUndefined()
      const checkedOrgs = bothAllowed.resolveAvailabilityWriteAccess.mock.calls.map(
        ([callCtx]) => callCtx.organizationId,
      )
      expect(checkedOrgs).toEqual(expect.arrayContaining([ORG_A, ORG_B]))
      expect(checkedOrgs).toHaveLength(2)
    }
  })

  it('allows authorized undo of empty before/after date-specific and weekly replace via __redoInput while still failing closed for unauthorized or missing-subject logs', async () => {
    const emptyDateSpecificLog: CommandUndoLogEntry = {
      id: 'log-empty-date-specific',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_A,
          organizationId: ORG_A,
          subjectType: 'member',
          subjectId: SELF_MEMBER_ID,
          date: '2026-06-15',
          timezone: 'UTC',
          windows: [],
          isAvailable: true,
        },
        undo: { before: [], after: [] },
      },
    }
    const emptyWeeklyLog: CommandUndoLogEntry = {
      id: 'log-empty-weekly',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_A,
          organizationId: ORG_A,
          subjectType: 'member',
          subjectId: SELF_MEMBER_ID,
          timezone: 'UTC',
          windows: [],
        },
        undo: { before: [], after: [] },
      },
    }
    const otherSubjectDateSpecificLog: CommandUndoLogEntry = {
      ...emptyDateSpecificLog,
      id: 'log-empty-date-specific-other',
      commandPayload: {
        __redoInput: {
          ...(emptyDateSpecificLog.commandPayload as { __redoInput: Record<string, unknown> }).__redoInput,
          subjectId: OTHER_MEMBER_ID,
        },
        undo: { before: [], after: [] },
      },
    }
    const otherSubjectWeeklyLog: CommandUndoLogEntry = {
      ...emptyWeeklyLog,
      id: 'log-empty-weekly-other',
      commandPayload: {
        __redoInput: {
          ...(emptyWeeklyLog.commandPayload as { __redoInput: Record<string, unknown> }).__redoInput,
          subjectId: OTHER_MEMBER_ID,
        },
        undo: { before: [], after: [] },
      },
    }
    const missingSubjectLog: CommandUndoLogEntry = {
      id: 'log-empty-missing-subject',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        undo: { before: [], after: [] },
      },
    }

    for (const [handler, ownLog, otherLog] of [
      [replaceDateSpecific, emptyDateSpecificLog, otherSubjectDateSpecificLog],
      [replaceWeekly, emptyWeeklyLog, otherSubjectWeeklyLog],
    ] as const) {
      // Self-service actor allowed for own empty replace undo
      const selfHarness = makeHarness()
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: selfHarness.ctx,
        logEntry: ownLog,
      })).resolves.toBeUndefined()

      // Manager allowed for another member's empty replace undo
      const managerHarness = makeHarness({
        access: {
          canManageAll: true,
          canManageSelf: true,
          canManageUnavailability: true,
          memberId: SELF_MEMBER_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
      })
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: managerHarness.ctx,
        logEntry: otherLog,
      })).resolves.toBeUndefined()

      // Unauthorized self-only actor denied 403 for another member's empty replace undo
      const unauthorizedHarness = makeHarness()
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: unauthorizedHarness.ctx,
        logEntry: otherLog,
      })).rejects.toMatchObject({ status: 403 })

      // Missing subject fails closed with 403 even if raw input supplies a subject on undo
      const missingSubjectHarness = makeHarness()
      await expect(handler.authorizeReplay!({
        operation: 'undo',
        input: { subjectType: 'member', subjectId: SELF_MEMBER_ID, tenantId: TENANT_A, organizationId: ORG_A },
        ctx: missingSubjectHarness.ctx,
        logEntry: missingSubjectLog,
      })).rejects.toMatchObject({ status: 403 })
    }
  })

  it('denies availability update/delete redo when live input.id differs from log rule id', async () => {
    const snap = makeRuleSnapshot({
      id: RULE_ID,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
    })
    const logEntry: CommandUndoLogEntry = {
      id: 'log-availability-mismatch-id',
      resourceId: RULE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        undo: { before: snap, after: snap },
        __redoInput: { id: RULE_ID, tenantId: TENANT_A, organizationId: ORG_A },
      },
    }
    const otherRuleId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    for (const handler of [updateRule, deleteRule]) {
      const harness = makeHarness({ liveRule: snap })
      await expect(handler.authorizeReplay!({
        operation: 'redo',
        input: { id: otherRuleId, tenantId: TENANT_A, organizationId: ORG_A },
        ctx: harness.ctx,
        logEntry,
      })).rejects.toMatchObject({ status: 403 })

      // Positive control: matching id still succeeds
      await expect(handler.authorizeReplay!({
        operation: 'redo',
        input: { id: RULE_ID, tenantId: TENANT_A, organizationId: ORG_A },
        ctx: harness.ctx,
        logEntry,
      })).resolves.toBeUndefined()
    }
  })

  it('authorizes live unwrapped redo input in weekly and date-specific replace even when commandPayload.__redoInput exists', async () => {
    const selfSnap = makeRuleSnapshot({
      id: RULE_ID,
      subjectType: 'member',
      subjectId: SELF_MEMBER_ID,
      rrule: DATE_SPECIFIC_RRULE,
    })
    const weeklyLog: CommandUndoLogEntry = {
      id: 'log-weekly-live-input',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_A,
          organizationId: ORG_A,
          subjectType: 'member',
          subjectId: SELF_MEMBER_ID,
          timezone: 'UTC',
          windows: [],
        },
        undo: { before: [selfSnap], after: [selfSnap] },
      },
    }
    const dateSpecificLog: CommandUndoLogEntry = {
      id: 'log-date-specific-live-input',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {
        __redoInput: {
          tenantId: TENANT_A,
          organizationId: ORG_A,
          subjectType: 'member',
          subjectId: SELF_MEMBER_ID,
          date: '2026-06-15',
          timezone: 'UTC',
          windows: [],
          isAvailable: true,
        },
        undo: { before: [selfSnap], after: [selfSnap] },
      },
    }

    // Live input targeting another member must be denied even though stored __redoInput targets self
    const weeklyHarness = makeHarness({ liveRule: selfSnap })
    await expect(replaceWeekly.authorizeReplay!({
      operation: 'redo',
      input: {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        subjectType: 'member',
        subjectId: OTHER_MEMBER_ID,
        timezone: 'UTC',
        windows: [],
      },
      ctx: weeklyHarness.ctx,
      logEntry: weeklyLog,
    })).rejects.toMatchObject({ status: 403 })

    const dateSubjectHarness = makeHarness({ liveRule: selfSnap })
    await expect(replaceDateSpecific.authorizeReplay!({
      operation: 'redo',
      input: {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        subjectType: 'member',
        subjectId: OTHER_MEMBER_ID,
        date: '2026-06-15',
        timezone: 'UTC',
        windows: [],
        isAvailable: true,
      },
      ctx: dateSubjectHarness.ctx,
      logEntry: dateSpecificLog,
    })).rejects.toMatchObject({ status: 403 })

    // Live date-specific input setting isAvailable: false (unavailability) must require canManageUnavailability
    const dateUnavailHarness = makeHarness({ liveRule: selfSnap })
    await expect(replaceDateSpecific.authorizeReplay!({
      operation: 'redo',
      input: {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        subjectType: 'member',
        subjectId: SELF_MEMBER_ID,
        date: '2026-06-15',
        timezone: 'UTC',
        windows: [],
        isAvailable: false,
      },
      ctx: dateUnavailHarness.ctx,
      logEntry: dateSpecificLog,
    })).rejects.toMatchObject({ status: 403 })
  })
})
