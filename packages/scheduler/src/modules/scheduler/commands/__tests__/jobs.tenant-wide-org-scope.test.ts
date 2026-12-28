/** @jest-environment node */
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ScheduleUpdateInput } from '../../data/validators.js'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const JOB_ID = '44444444-4444-4444-8444-444444444444'

function loadCommands() {
  let update: CommandHandler<ScheduleUpdateInput, { ok: boolean }> | undefined
  let del: CommandHandler<{ id: string }, { ok: boolean }> | undefined
  jest.isolateModules(() => {
    require('../jobs')
    update = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.update')?.[0]
    del = registerCommand.mock.calls.find(([cmd]) => cmd.id === 'scheduler.jobs.delete')?.[0]
  })
  if (!update || !del) throw new Error('[internal] Scheduler commands were not registered')
  return { update, del }
}

function makeSchedule(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    name: 'Tenant cleanup',
    scopeType: 'tenant',
    tenantId: TENANT_A,
    organizationId: null,
    scheduleType: 'interval',
    scheduleValue: '15m',
    timezone: 'UTC',
    targetType: 'command',
    targetQueue: null,
    targetCommand: 'scheduler.test.echo',
    targetPayload: null,
    requireFeature: null,
    isEnabled: true,
    sourceType: 'user',
    sourceModule: null,
    deletedAt: null,
    triggerRevision: 1,
    ...overrides,
  }
}

function makeEm(schedule: Record<string, unknown> | null) {
  return {
    fork: jest.fn().mockReturnThis(),
    findOne: jest.fn().mockResolvedValue(schedule),
    count: jest.fn().mockResolvedValue(0),
    flush: jest.fn().mockResolvedValue(undefined),
    isInTransaction: jest.fn().mockReturnValue(false),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getTransactionContext: jest.fn().mockReturnValue(undefined),
    getConnection: jest.fn().mockReturnValue({ execute: jest.fn().mockResolvedValue([]) }),
  }
}

function makeCtx(
  em: ReturnType<typeof makeEm>,
  options: {
    auth?: Record<string, unknown> | null
    organizationScope?: {
      tenantId: string | null
      selectedId: string | null
      filterIds: string[] | null
      allowedIds: string[] | null
    } | null
    selectedOrganizationId?: string | null
    organizationIds?: string[] | null
    featureAccessUnrestricted?: boolean
  } = {},
): CommandRuntimeContext {
  const rbacService = options.featureAccessUnrestricted !== undefined
    ? {
        resolveFeatureOrganizationAccess: jest.fn().mockResolvedValue({
          unrestricted: options.featureAccessUnrestricted,
        }),
      }
    : null
  return {
    auth: options.auth === undefined
      ? { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A }
      : options.auth,
    organizationScope: options.organizationScope,
    selectedOrganizationId: options.selectedOrganizationId ?? null,
    organizationIds: options.organizationIds ?? null,
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'rbacService' && rbacService) return rbacService
        throw new Error(`[internal] unexpected token ${token}`)
      }),
    },
  } as unknown as CommandRuntimeContext
}

describe('scheduler.jobs tenant-wide organization scope authorization (issue #13945)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('rejects an org-limited admin with 403 when disabling/updating a tenant-wide schedule and performs no write', async () => {
    const { update } = loadCommands()
    const schedule = makeSchedule({ isEnabled: true })
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      organizationScope: {
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(schedule.isEnabled).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects an org-limited admin with 403 when deleting a tenant-wide schedule and performs no write', async () => {
    const { del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      organizationScope: {
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    })

    await expect(del.execute({ id: JOB_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(schedule.deletedAt).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a multi-org restricted admin (subset of orgs, not all) with 403 on update and delete', async () => {
    const { update, del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      organizationScope: {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: null,
        allowedIds: [ORG_A, ORG_B],
      },
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).rejects.toMatchObject({ status: 403 })
    await expect(del.execute({ id: JOB_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('still rejects an org-limited admin with 403 on an Org B schedule (control)', async () => {
    const { update, del } = loadCommands()
    const orgBSchedule = makeSchedule({ scopeType: 'organization', organizationId: ORG_B })
    const em = makeEm(orgBSchedule)
    const ctx = makeCtx(em, {
      organizationScope: {
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).rejects.toMatchObject({ status: 403 })
    await expect(del.execute({ id: JOB_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('still allows an org-limited admin to update and delete an Org A schedule (control)', async () => {
    const { update, del } = loadCommands()
    const orgASchedule = makeSchedule({ scopeType: 'organization', organizationId: ORG_A })
    const em = makeEm(orgASchedule)
    const ctx = makeCtx(em, {
      organizationScope: {
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
      },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).resolves.toEqual({ ok: true })
    expect(orgASchedule.isEnabled).toBe(false)
    await expect(del.execute({ id: JOB_ID }, ctx)).resolves.toEqual({ ok: true })
    expect(orgASchedule.deletedAt).toBeInstanceOf(Date)
  })

  it.each([
    {
      label: 'home org selected',
      organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
      selectedOrganizationId: ORG_A,
    },
    {
      label: 'All organizations selected',
      organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
      selectedOrganizationId: null,
    },
  ])('allows an all-organizations admin ($label) to update and delete a tenant-wide schedule', async ({
    organizationScope,
    selectedOrganizationId,
  }) => {
    const { update, del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      organizationScope,
      selectedOrganizationId,
      featureAccessUnrestricted: true,
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).resolves.toEqual({ ok: true })
    expect(schedule.isEnabled).toBe(false)
    await expect(del.execute({ id: JOB_ID }, ctx)).resolves.toEqual({ ok: true })
    expect(schedule.deletedAt).toBeInstanceOf(Date)
  })

  it('allows a super admin to update and delete a tenant-wide schedule', async () => {
    const { update, del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      auth: { sub: 'super-1', isSuperAdmin: true, tenantId: TENANT_A, orgId: ORG_A },
      organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).resolves.toEqual({ ok: true })
    await expect(del.execute({ id: JOB_ID }, ctx)).resolves.toEqual({ ok: true })
  })

  it('rejects with 403 when rbacService.resolveFeatureOrganizationAccess reports scheduler.jobs.manage is org-restricted', async () => {
    const { update, del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)
    const ctx = makeCtx(em, {
      organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
      featureAccessUnrestricted: false,
    })

    await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).rejects.toMatchObject({ status: 403 })
    await expect(del.execute({ id: JOB_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when organizationScope is omitted for an org-bound actor or explicit organizationIds', async () => {
    const { update, del } = loadCommands()
    const schedule = makeSchedule()
    const em = makeEm(schedule)

    const orgBoundCtx = makeCtx(em, {
      auth: { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: ORG_A },
      organizationScope: null,
    })
    await expect(update.execute({ id: JOB_ID, isEnabled: false }, orgBoundCtx)).rejects.toMatchObject({ status: 403 })
    await expect(del.execute({ id: JOB_ID }, orgBoundCtx)).rejects.toMatchObject({ status: 403 })

    const explicitOrgIdsCtx = makeCtx(em, {
      auth: { sub: 'admin-1', isSuperAdmin: false, tenantId: TENANT_A, orgId: null },
      organizationScope: null,
      organizationIds: [ORG_A],
    })
    await expect(update.execute({ id: JOB_ID, isEnabled: false }, explicitOrgIdsCtx)).rejects.toMatchObject({ status: 403 })
    await expect(del.execute({ id: JOB_ID }, explicitOrgIdsCtx)).rejects.toMatchObject({ status: 403 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('also protects a non-system row with null or blank organizationId even when scopeType is not tenant (fail-closed)', async () => {
    const { update, del } = loadCommands()
    for (const orgId of [null, '', '   ']) {
      const inconsistentRow = makeSchedule({ scopeType: 'organization', organizationId: orgId })
      const em = makeEm(inconsistentRow)
      const ctx = makeCtx(em, {
        organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
      })

      await expect(update.execute({ id: JOB_ID, isEnabled: false }, ctx)).rejects.toMatchObject({ status: 403 })
      await expect(del.execute({ id: JOB_ID }, ctx)).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    }
  })
})
