/** @jest-environment node */

import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { hasFeature } from '@open-mercato/shared/security/features'

const mockEmitCrudSideEffects = jest.fn(async () => undefined)
const mockGetOwnStaffMemberIds = jest.fn(async () => [] as string[])
const mockResolveProjectAccess = jest.fn()

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers') as Record<string, unknown>
  return {
    ...actual,
    emitCrudSideEffects: (...args: unknown[]) => mockEmitCrudSideEffects(...args),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? 'error',
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: { find: (...args: unknown[]) => Promise<unknown[]> }, cls: unknown, where: unknown) =>
    em.find(cls, where),
  ),
  findOneWithDecryption: jest.fn(async (em: { findOne: (...args: unknown[]) => Promise<unknown> }, cls: unknown, where: unknown) =>
    em.findOne(cls, where),
  ),
}))

jest.mock('../../lib/staffMemberResolver', () => ({
  getOwnStaffMemberIds: (...args: unknown[]) => mockGetOwnStaffMemberIds(...args),
}))

jest.mock('../../lib/time-tracking/access', () => {
  const actual = jest.requireActual('../../lib/time-tracking/access') as Record<string, unknown>
  return {
    ...actual,
    resolveProjectAccess: (...args: unknown[]) => mockResolveProjectAccess(...args),
  }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-22222222222a'
const ORG_B = '22222222-2222-4222-8222-22222222222b'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SELF_A = '44444444-4444-4444-8444-44444444445a'
const PROJECT_ID = '55555555-5555-4555-8555-555555555555'
const ENTRY_ID = '88888888-8888-4888-8888-888888888888'
const COPY_ID = '99999999-9999-4999-8999-999999999999'

type RegisteredCommand = {
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
}

describe('staff time-entry commands — rateOverrideAmount ACL (#13984)', () => {
  let createCmd: RegisteredCommand
  let updateCmd: RegisteredCommand
  let duplicateCmd: RegisteredCommand
  let entities: { StaffTimeEntry: unknown; StaffTimeProject: unknown }
  let persistedEntries: Array<Record<string, unknown>>
  let userHasAllFeaturesMock: jest.Mock

  beforeEach(async () => {
    jest.resetModules()
    jest.clearAllMocks()
    persistedEntries = []
    mockGetOwnStaffMemberIds.mockResolvedValue([SELF_A])
    mockResolveProjectAccess.mockResolvedValue({
      canManageAll: false,
      projectIds: [PROJECT_ID],
      staffMemberId: SELF_A,
      staffMemberIds: [SELF_A],
    })

    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    commandRegistry.clear()
    await import('../timesheets-entries')
    const entityMod = await import('../../data/entities')
    entities = {
      StaffTimeEntry: entityMod.StaffTimeEntry,
      StaffTimeProject: entityMod.StaffTimeProject,
    }
    createCmd = commandRegistry.get('staff.timesheets.time_entries.create') as RegisteredCommand
    updateCmd = commandRegistry.get('staff.timesheets.time_entries.update') as RegisteredCommand
    duplicateCmd = commandRegistry.get('staff.timesheets.time_entries.duplicate') as RegisteredCommand
  })

  function buildCtx(options: {
    selectedOrgId?: string
    featuresByOrg?: Record<string, string[]>
    storedEntry?: Record<string, unknown> | null
    rbacThrows?: boolean
  } = {}) {
    const selectedOrg = options.selectedOrgId ?? ORG_A
    const featuresByOrg = options.featuresByOrg ?? {
      [ORG_A]: ['staff.timesheets.view', 'staff.timesheets.manage_own', 'staff.timesheets.projects.view'],
    }
    const busCalls: Array<{ commandId: string; input: Record<string, unknown> }> = []

    userHasAllFeaturesMock = jest.fn(async (
      _userId: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => {
      if (options.rbacThrows) throw new Error('rbac unavailable')
      const granted = scope.organizationId ? (featuresByOrg[scope.organizationId] ?? []) : []
      return required.every((feature) => hasFeature(granted, feature))
    })

    const getGrantedFeaturesMock = jest.fn(async (
      _userId: string,
      scope: { tenantId: string | null; organizationId: string | null },
    ) => (scope.organizationId ? (featuresByOrg[scope.organizationId] ?? []) : []))

    const em = {
      fork: () => em,
      transactional: jest.fn(async (run: (manager: unknown) => Promise<unknown>) => run(em)),
      findOne: jest.fn(async (cls: unknown) => {
        if (cls === entities.StaffTimeProject) {
          return {
            id: PROJECT_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            currencyCode: 'EUR',
            billableByDefault: true,
            deletedAt: null,
          }
        }
        if (cls === entities.StaffTimeEntry) {
          return options.storedEntry ?? null
        }
        return null
      }),
      find: jest.fn(async () => []),
      create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({
        id: COPY_ID,
        ...data,
      })),
      persist: jest.fn((row: Record<string, unknown>) => {
        persistedEntries.push(row)
      }),
      flush: jest.fn(async () => undefined),
    }

    const commandBus = {
      execute: jest.fn(async (commandId: string, opts: { input: Record<string, unknown>; ctx: unknown }) => {
        busCalls.push({ commandId, input: opts.input })
        if (commandId === 'staff.timesheets.time_entries.create') {
          return { result: await createCmd.execute(opts.input, opts.ctx), logEntry: null }
        }
        return { result: { tagIds: [] }, logEntry: null }
      }),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return {}
        if (token === 'commandBus') return commandBus
        if (token === 'moduleConfigService') return { getRecord: jest.fn(async () => null) }
        if (token === 'rbacService') {
          return {
            userHasAllFeatures: userHasAllFeaturesMock,
            getGrantedFeatures: getGrantedFeaturesMock,
          }
        }
        throw new Error(`Unexpected token: ${token}`)
      }),
    }

    return {
      em,
      busCalls,
      ctx: {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: selectedOrg },
        selectedOrganizationId: selectedOrg,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: selectedOrg,
          filterIds: [selectedOrg],
          allowedIds: [ORG_A, ORG_B],
        },
        organizationIds: [ORG_A, ORG_B],
      },
    }
  }

  function makeStoredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: ENTRY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      staffMemberId: SELF_A,
      date: new Date('2026-06-15T00:00:00.000Z'),
      durationMinutes: 60,
      roundedMinutes: 60,
      startedAt: null,
      endedAt: null,
      notes: 'Original note',
      timeProjectId: PROJECT_ID,
      taskId: null,
      customerId: null,
      dealId: null,
      orderId: null,
      isBillable: true,
      rateOverrideAmount: '150.0000',
      rateCurrencyCode: 'EUR',
      lockedReportId: null,
      lockedAt: null,
      source: 'manual',
      deletedAt: null,
      ...overrides,
    }
  }

  describe('createTimeEntryCommand', () => {
    it.each([
      ['numeric rateOverrideAmount', { rateOverrideAmount: 999 }],
      ['zero rateOverrideAmount', { rateOverrideAmount: 0 }],
      ['string rateOverrideAmount', { rateOverrideAmount: '250.5' }],
      ['null rateOverrideAmount', { rateOverrideAmount: null }],
      ['standalone rateOverrideAmountExact', { rateOverrideAmountExact: '999' }],
    ])('refuses %s with 403 without staff.timesheets.rates.view', async (_label, patch) => {
      const { ctx, em } = buildCtx()

      let thrown: unknown
      try {
        await createCmd.execute(
          {
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            staffMemberId: SELF_A,
            timeProjectId: PROJECT_ID,
            date: '2026-06-15',
            durationMinutes: 60,
            ...patch,
          },
          ctx,
        )
      } catch (err) {
        thrown = err
      }

      expect(isCrudHttpError(thrown)).toBe(true)
      expect((thrown as { status: number }).status).toBe(403)
      expect(persistedEntries).toHaveLength(0)
      expect(em.flush).not.toHaveBeenCalled()
      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
        USER_ID,
        ['staff.timesheets.rates.view'],
        { tenantId: TENANT_ID, organizationId: ORG_A },
      )
    })

    it('refuses rateOverrideAmount in org A when caller only holds staff.timesheets.rates.view in selected org B', async () => {
      const { ctx } = buildCtx({
        selectedOrgId: ORG_B,
        featuresByOrg: {
          [ORG_A]: ['staff.timesheets.view', 'staff.timesheets.manage_own'],
          [ORG_B]: ['staff.timesheets.view', 'staff.timesheets.manage_own', 'staff.timesheets.rates.view'],
        },
      })

      await expect(
        createCmd.execute(
          {
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            staffMemberId: SELF_A,
            timeProjectId: PROJECT_ID,
            date: '2026-06-15',
            durationMinutes: 60,
            rateOverrideAmount: 500,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(persistedEntries).toHaveLength(0)
    })

    it('fails closed with 403 when RBAC lookup throws', async () => {
      const { ctx } = buildCtx({ rbacThrows: true })

      await expect(
        createCmd.execute(
          {
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            staffMemberId: SELF_A,
            timeProjectId: PROJECT_ID,
            date: '2026-06-15',
            durationMinutes: 60,
            rateOverrideAmount: 500,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(persistedEntries).toHaveLength(0)
    })

    it('allows creating an entry without rateOverrideAmount (including isBillable) when lacking rates.view', async () => {
      const { ctx } = buildCtx()

      await expect(
        createCmd.execute(
          {
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            staffMemberId: SELF_A,
            timeProjectId: PROJECT_ID,
            date: '2026-06-15',
            durationMinutes: 60,
            isBillable: false,
          },
          ctx,
        ),
      ).resolves.toMatchObject({ timeEntryId: COPY_ID })

      expect(persistedEntries).toHaveLength(1)
      expect(persistedEntries[0]).toMatchObject({
        isBillable: false,
        rateOverrideAmount: null,
      })
    })

    it.each([
      ['exact grant', ['staff.timesheets.manage_own', 'staff.timesheets.rates.view']],
      ['module wildcard staff.*', ['staff.*']],
      ['super wildcard *', ['*']],
    ])('allows rateOverrideAmount with %s in target organization', async (_label, granted) => {
      const { ctx } = buildCtx({ featuresByOrg: { [ORG_A]: granted } })

      await expect(
        createCmd.execute(
          {
            tenantId: TENANT_ID,
            organizationId: ORG_A,
            staffMemberId: SELF_A,
            timeProjectId: PROJECT_ID,
            date: '2026-06-15',
            durationMinutes: 60,
            rateOverrideAmount: '275.25',
          },
          ctx,
        ),
      ).resolves.toMatchObject({ timeEntryId: COPY_ID })

      expect(persistedEntries[0]).toMatchObject({ rateOverrideAmount: '275.25' })
    })
  })

  describe('updateTimeEntryCommand', () => {
    it.each([
      ['setting numeric rateOverrideAmount', { rateOverrideAmount: 999 }],
      ['setting zero rateOverrideAmount', { rateOverrideAmount: 0 }],
      ['clearing rateOverrideAmount with null', { rateOverrideAmount: null }],
      ['sending standalone rateOverrideAmountExact', { rateOverrideAmountExact: '999' }],
    ])('refuses %s with 403 without staff.timesheets.rates.view and leaves entry untouched', async (_label, patch) => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: '150.0000' })
      const { ctx, em } = buildCtx({ storedEntry })

      await expect(updateCmd.execute({ id: ENTRY_ID, ...patch }, ctx)).rejects.toMatchObject({ status: 403 })
      expect(storedEntry.rateOverrideAmount).toBe('150.0000')
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('refuses rateOverrideAmount on an org A entry when caller only holds rates.view in selected org B', async () => {
      const storedEntry = makeStoredEntry({ organizationId: ORG_A, rateOverrideAmount: null })
      const { ctx, em } = buildCtx({
        selectedOrgId: ORG_B,
        storedEntry,
        featuresByOrg: {
          [ORG_A]: ['staff.timesheets.view', 'staff.timesheets.manage_own'],
          [ORG_B]: ['staff.timesheets.view', 'staff.timesheets.manage_own', 'staff.timesheets.rates.view'],
        },
      })

      await expect(
        updateCmd.execute({ id: ENTRY_ID, rateOverrideAmount: 999 }, ctx),
      ).rejects.toMatchObject({ status: 403 })
      expect(storedEntry.rateOverrideAmount).toBeNull()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('preserves normal edits (notes, durationMinutes, isBillable) when rateOverrideAmount is omitted', async () => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: '150.0000', isBillable: true })
      const { ctx, em } = buildCtx({ storedEntry })

      await expect(
        updateCmd.execute({ id: ENTRY_ID, notes: 'Updated note', durationMinutes: 90, isBillable: false }, ctx),
      ).resolves.toMatchObject({ timeEntryId: ENTRY_ID })

      expect(storedEntry.notes).toBe('Updated note')
      expect(storedEntry.durationMinutes).toBe(90)
      expect(storedEntry.isBillable).toBe(false)
      expect(storedEntry.rateOverrideAmount).toBe('150.0000')
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('allows setting and clearing rateOverrideAmount when caller holds staff.timesheets.rates.view', async () => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: '150.0000' })
      const { ctx } = buildCtx({
        storedEntry,
        featuresByOrg: { [ORG_A]: ['staff.timesheets.manage_own', 'staff.timesheets.rates.view'] },
      })

      await updateCmd.execute({ id: ENTRY_ID, rateOverrideAmount: 300 }, ctx)
      expect(storedEntry.rateOverrideAmount).toBe('300')

      await updateCmd.execute({ id: ENTRY_ID, rateOverrideAmount: null }, ctx)
      expect(storedEntry.rateOverrideAmount).toBeNull()
    })
  })

  describe('duplicateTimeEntryCommand', () => {
    it('allows duplicating an ordinary entry without rateOverrideAmount when lacking rates.view', async () => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: null })
      const { ctx, busCalls } = buildCtx({ storedEntry })

      await expect(duplicateCmd.execute({ id: ENTRY_ID, date: '2026-06-16' }, ctx)).resolves.toMatchObject({
        timeEntryId: COPY_ID,
      })
      expect(busCalls[0].input).not.toHaveProperty('rateOverrideAmount')
      expect(persistedEntries[0]).toMatchObject({ rateOverrideAmount: null })
    })

    it('omits manager-set rateOverrideAmount when duplicating without rates.view instead of leaking or copying it', async () => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: '260.0000' })
      const { ctx, busCalls } = buildCtx({ storedEntry })

      await expect(duplicateCmd.execute({ id: ENTRY_ID, date: '2026-06-16' }, ctx)).resolves.toMatchObject({
        timeEntryId: COPY_ID,
      })
      expect(busCalls[0].input).not.toHaveProperty('rateOverrideAmount')
      expect(persistedEntries[0]).toMatchObject({ rateOverrideAmount: null })
    })

    it('carries rateOverrideAmount across when caller holds rates.view', async () => {
      const storedEntry = makeStoredEntry({ rateOverrideAmount: '260.0000' })
      const { ctx, busCalls } = buildCtx({
        storedEntry,
        featuresByOrg: { [ORG_A]: ['staff.timesheets.manage_own', 'staff.timesheets.rates.view'] },
      })

      await expect(duplicateCmd.execute({ id: ENTRY_ID, date: '2026-06-16' }, ctx)).resolves.toMatchObject({
        timeEntryId: COPY_ID,
      })
      expect(busCalls[0].input).toMatchObject({ rateOverrideAmount: '260.0000' })
      expect(persistedEntries[0]).toMatchObject({ rateOverrideAmount: '260' })
    })
  })
})
