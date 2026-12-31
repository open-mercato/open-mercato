/** @jest-environment node */

import { RawQueryFragment } from '@mikro-orm/core'

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (
    _em: unknown,
    phases: Array<() => unknown | Promise<unknown>>,
  ) => {
    for (const phase of phases) await phase()
  },
}))

jest.mock('@open-mercato/core/modules/directory/lib/hierarchy', () => ({
  findOrganizationParentCycle: jest.requireActual('@open-mercato/core/modules/directory/lib/hierarchy').findOrganizationParentCycle,
  lockOrganizationHierarchyForTenant: jest.fn(async () => []),
  rebuildHierarchyForTenant: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots')
  return {
    ...actual,
    loadCustomFieldSnapshot: jest.fn(async () => ({})),
  }
})

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => {}),
    setCustomFieldsIfAny: jest.fn(async () => {}),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import '@open-mercato/core/modules/directory/commands/organizations'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CommandBus, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  lockOrganizationHierarchyForTenant,
  rebuildHierarchyForTenant,
} from '@open-mercato/core/modules/directory/lib/hierarchy'
import { loadCustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'

const ACTOR_TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PARENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHILD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NEW_ORG_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ROOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type TestOrganization = Organization & {
  tenant: { id: string }
}

type OrganizationCreateHandler = CommandHandler<Record<string, unknown>, Organization>
type OrganizationUpdateHandler = CommandHandler<Record<string, unknown>, Organization>
type OrganizationDeleteInput = { body: { id: string }; query: Record<string, string> }
type OrganizationDeleteHandler = CommandHandler<OrganizationDeleteInput, Organization>

function makeOrganization(
  id: string,
  tenantId: string,
  overrides: Partial<TestOrganization> = {},
): TestOrganization {
  return {
    id,
    tenant: { id: tenantId },
    name: `Organization ${id}`,
    slug: null,
    logoUrl: null,
    logoPreserveAspectRatio: false,
    isActive: true,
    parentId: null,
    ancestorIds: [],
    childIds: [],
    descendantIds: [],
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as TestOrganization
}

function tenantIdOf(organization: TestOrganization): string {
  return String(organization.tenant.id)
}

function matchesFilter(organization: TestOrganization, filter: Record<PropertyKey, unknown>): boolean {
  if (filter.id && typeof filter.id === 'string' && String(organization.id) !== filter.id) return false
  const idFilter = filter.id
  if (idFilter && typeof idFilter === 'object' && '$in' in idFilter) {
    const ids = (idFilter as { $in: string[] }).$in.map(String)
    if (!ids.includes(String(organization.id))) return false
  }
  if (idFilter && typeof idFilter === 'object' && '$ne' in idFilter && organization.id === idFilter.$ne) return false
  if (Array.isArray(filter.$or) && !filter.$or.some((part) => matchesFilter(organization, part))) return false
  for (const key of Object.getOwnPropertySymbols(filter)) {
    if (RawQueryFragment.getKnownFragment(key)?.sql.endsWith('.slug)') && organization.slug?.toLowerCase() !== filter[key]) {
      return false
    }
  }
  if (typeof filter.tenant === 'string' && tenantIdOf(organization) !== filter.tenant) return false
  if (typeof filter.parentId === 'string' && organization.parentId !== filter.parentId) return false
  if (typeof filter.slug === 'string' && organization.slug !== filter.slug) return false
  if (filter.deletedAt === null && organization.deletedAt !== null) return false
  return true
}

function makeHarness(organizations: TestOrganization[], generatedIds: readonly string[] = [NEW_ORG_ID]) {
  const records = [...organizations]
  const logs: Array<Record<string, unknown>> = []
  let generatedIdIndex = 0
  const em = {
    count: jest.fn(async (_entity: unknown, filter: Record<PropertyKey, unknown>) => (
      records.filter((organization) => matchesFilter(organization, filter)).length
    )),
    findOne: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) => {
      return records.find((organization) => matchesFilter(organization, filter)) ?? null
    }),
    find: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) => {
      return records.filter((organization) => matchesFilter(organization, filter))
    }),
    persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
    flush: jest.fn(async () => {}),
    fork: jest.fn(),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
  }
  em.fork.mockReturnValue(em)

  const updateOrmEntity = jest.fn(async ({
    where,
    apply,
  }: {
    where: Record<string, unknown>
    apply: (organization: TestOrganization) => void
  }) => {
    const organization = records.find((candidate) => matchesFilter(candidate, where)) ?? null
    if (!organization) return null
    apply(organization)
    return organization
  })
  const deleteOrmEntity = jest.fn(async ({
    where,
    soft,
  }: {
    where: Record<string, unknown>
    soft?: boolean
    softDeleteField?: string
  }) => {
    const organization = records.find((candidate) => matchesFilter(candidate, where)) ?? null
    if (!organization) return null
    if (soft === false) {
      records.splice(records.indexOf(organization), 1)
    } else {
      organization.deletedAt = new Date('2026-10-04T00:00:00.000Z')
    }
    return organization
  })
  const createOrmEntity = jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const tenantRef = data.tenant as { id: string }
    const organization = makeOrganization(
      typeof data.id === 'string' ? data.id : generatedIds[generatedIdIndex++] ?? NEW_ORG_ID,
      tenantRef.id,
      { ...data, tenant: tenantRef } as Partial<TestOrganization>,
    )
    records.push(organization)
    return organization
  })
  const dataEngine = {
    createOrmEntity,
    updateOrmEntity,
    deleteOrmEntity,
    setCustomFields: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => {}),
  }

  const actionLogService = {
    log: jest.fn(async (payload: Record<string, unknown>) => {
      const entry = {
        id: `log-${logs.length + 1}`,
        executionState: 'done',
        changesJson: payload.changes ?? null,
        contextJson: payload.context ?? null,
        ...payload,
      }
      logs.push(entry)
      return entry
    }),
    findByUndoToken: jest.fn(async (undoToken: string) => (
      logs.find((entry) => entry.undoToken === undoToken) ?? null
    )),
    claimForUndo: jest.fn(async () => true),
    releaseUndoClaim: jest.fn(async () => true),
    markUndone: jest.fn(async () => null),
  }

  return { actionLogService, createOrmEntity, dataEngine, deleteOrmEntity, em, logs, records, updateOrmEntity }
}

function makeContext(
  harness: ReturnType<typeof makeHarness>,
  options: { isSuperAdmin?: boolean; systemActor?: boolean; tenantId?: string | null; allowedIds?: string[] | null; aclOrganizations?: string[] | null } = {},
) {
  const isSuperAdmin = options.isSuperAdmin ?? false
  const auth = options.systemActor
    ? null
    : {
        sub: 'user-1',
        tenantId: options.tenantId === undefined ? ACTOR_TENANT_ID : options.tenantId,
        orgId: null,
        isSuperAdmin,
      }
  return {
    container: {
      hasRegistration: (token: string) => ['em', 'dataEngine', 'actionLogService', 'rbacService', 'tenantEncryptionService'].includes(token),
      resolve: (token: string) => {
        if (token === 'em') return harness.em
        if (token === 'dataEngine') return harness.dataEngine
        if (token === 'actionLogService') return harness.actionLogService
        if (token === 'rbacService') {
          const resolveAcl = (scope?: { organizationId?: string | null }) => {
            const baseOrgs = options.aclOrganizations ? [...options.aclOrganizations] : null
            const requestedOrgId = scope?.organizationId ?? null
            if (baseOrgs && requestedOrgId && !baseOrgs.includes(requestedOrgId)) {
              const allowedViaAncestor = harness.records.some(
                (record) => record.deletedAt === null
                  && baseOrgs.includes(record.id)
                  && Array.isArray(record.descendantIds)
                  && record.descendantIds.includes(requestedOrgId),
              )
              if (allowedViaAncestor) baseOrgs.push(requestedOrgId)
            }
            return { isSuperAdmin, organizations: baseOrgs, features: ['directory.organizations.manage'] }
          }
          return {
            loadAcl: async (_userId: string, scope?: { organizationId?: string | null }) => resolveAcl(scope),
            loadAclWithEntityManager: async (_em: unknown, _userId: string, scope?: { organizationId?: string | null }) => resolveAcl(scope),
          }
        }
        if (token === 'tenantEncryptionService') return undefined
        throw new Error(`[internal] Unexpected DI token: ${token}`)
      },
    },
    auth,
    organizationScope: options.allowedIds !== undefined ? {
      tenantId: options.tenantId ?? ACTOR_TENANT_ID,
      selectedId: null,
      allowedIds: options.allowedIds,
      filterIds: options.allowedIds,
    } : null,
    selectedOrganizationId: null,
    organizationIds: null,
    systemActor: options.systemActor ?? false,
  } as unknown as Parameters<CommandHandler['execute']>[1]
}

type CommandScenario = {
  commandId: 'directory.organizations.update' | 'directory.organizations.delete'
  input: Record<string, unknown> | OrganizationDeleteInput
  label: 'update' | 'delete'
}

const commandScenarios: CommandScenario[] = [
  {
    commandId: 'directory.organizations.update',
    input: { id: TARGET_ID, name: 'Updated by global actor' },
    label: 'update',
  },
  {
    commandId: 'directory.organizations.delete',
    input: { body: { id: TARGET_ID }, query: {} },
    label: 'delete',
  },
]

type GlobalActorScenario = CommandScenario & {
  actorLabel: 'superadmin' | 'system actor'
  actorOptions: { isSuperAdmin?: boolean; systemActor?: boolean }
}

const globalActorScenarios: GlobalActorScenario[] = [
  ...commandScenarios.map((scenario) => ({
    ...scenario,
    actorLabel: 'superadmin' as const,
    actorOptions: { isSuperAdmin: true },
  })),
  ...commandScenarios.map((scenario) => ({
    ...scenario,
    actorLabel: 'system actor' as const,
    actorOptions: { systemActor: true },
  })),
]

function expectTenantQualifiedUndoTarget(
  scenario: CommandScenario,
  harness: ReturnType<typeof makeHarness>,
) {
  if (scenario.label === 'update') {
    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID },
    }))
    return
  }
  expect(harness.em.findOne).toHaveBeenCalledWith(Organization, {
    id: TARGET_ID,
    tenant: FOREIGN_TENANT_ID,
  })
}

function expectTenantQualifiedFinalMutation(
  scenario: CommandScenario,
  harness: ReturnType<typeof makeHarness>,
) {
  const expectedWhere = { id: TARGET_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID }
  if (scenario.label === 'update') {
    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({ where: expectedWhere }))
    return
  }
  expect(harness.deleteOrmEntity).toHaveBeenCalledWith(expect.objectContaining({ where: expectedWhere }))
}

function expectNotFound(error: unknown) {
  expect(error).toBeInstanceOf(CrudHttpError)
  expect((error as CrudHttpError).status).toBe(404)
}

function primeChangedCustomFieldSnapshots() {
  jest.mocked(loadCustomFieldSnapshot)
    .mockResolvedValueOnce({ status: 'before' })
    .mockResolvedValueOnce({ status: 'after' })
    .mockResolvedValueOnce({ status: 'after' })
}

function clearUndoObservationMocks(harness: ReturnType<typeof makeHarness>) {
  harness.updateOrmEntity.mockClear()
  harness.dataEngine.setCustomFields.mockClear()
  harness.dataEngine.markOrmEntityChange.mockClear()
  harness.dataEngine.flushOrmEntityChanges.mockClear()
  harness.em.find.mockClear()
  harness.em.persist.mockClear()
  jest.mocked(rebuildHierarchyForTenant).mockClear()
}

function expectFailedUndoReleasedClaim(
  harness: ReturnType<typeof makeHarness>,
  logEntry: NonNullable<Awaited<ReturnType<CommandBus['execute']>>['logEntry']>,
) {
  expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
  expect(harness.em.find).not.toHaveBeenCalled()
  expect(harness.em.persist).not.toHaveBeenCalled()
  expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
  expect(harness.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  expect(harness.dataEngine.flushOrmEntityChanges).not.toHaveBeenCalled()
  expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
  expect(harness.actionLogService.releaseUndoClaim).toHaveBeenCalledWith(logEntry.id)
}

function firstCallOrder(mock: jest.Mock): number {
  return mock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
}

describe('directory organization command tenant ownership', () => {
  const createHandler = commandRegistry.get('directory.organizations.create') as OrganizationCreateHandler
  const updateHandler = commandRegistry.get('directory.organizations.update') as OrganizationUpdateHandler
  const deleteHandler = commandRegistry.get('directory.organizations.delete') as OrganizationDeleteHandler

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects a forged caller tenant before update prepare snapshots a foreign target', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID, { childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, FOREIGN_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([target, child])
    const ctx = makeContext(harness)

    let captured: unknown
    try {
      await updateHandler.prepare?.({ id: TARGET_ID, tenantId: ACTOR_TENANT_ID, name: 'Forged' }, ctx)
    } catch (error) {
      captured = error
    }

    expectNotFound(captured)
    expect(harness.em.findOne).toHaveBeenCalledWith(Organization, {
      id: TARGET_ID,
      deletedAt: null,
      tenant: ACTOR_TENANT_ID,
    })
    expect(harness.em.find).not.toHaveBeenCalled()
    expect(loadCustomFieldSnapshot).not.toHaveBeenCalled()
  })

  it('rejects forged-tenant update before the final mutation', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
    const harness = makeHarness([target])
    const ctx = makeContext(harness)

    await expect(
      updateHandler.execute({ id: TARGET_ID, tenantId: ACTOR_TENANT_ID, name: 'Forged' }, ctx),
    ).rejects.toMatchObject({ status: 404 })

    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
  })

  it.each([
    ['parent', { parentId: PARENT_ID }],
    ['child', { childIds: [CHILD_ID] }],
  ])('rejects a forged-tenant %s move before hierarchy reads or writes', async (_label, hierarchyInput) => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, parent, child])
    const ctx = makeContext(harness)

    await expect(
      updateHandler.execute({
        id: TARGET_ID,
        tenantId: ACTOR_TENANT_ID,
        ...hierarchyInput,
      }, ctx),
    ).rejects.toMatchObject({ status: 404 })

    expect(harness.em.find).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
  })

  it('rejects foreign delete prepare before snapshots and rejects the final delete', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID, { childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, FOREIGN_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([target, child])
    const ctx = makeContext(harness)
    const input = { body: { id: TARGET_ID }, query: {} }

    await expect(deleteHandler.prepare?.(input, ctx)).rejects.toMatchObject({ status: 404 })
    expect(harness.em.find).not.toHaveBeenCalled()
    expect(loadCustomFieldSnapshot).not.toHaveBeenCalled()

    await expect(deleteHandler.execute(input, ctx)).rejects.toMatchObject({ status: 404 })
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it('keeps same-tenant updates and parent/child moves tenant-qualified', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, parent, child])
    const ctx = makeContext(harness)

    await updateHandler.execute({
      id: TARGET_ID,
      tenantId: ACTOR_TENANT_ID,
      name: 'Updated',
      parentId: PARENT_ID,
      childIds: [CHILD_ID],
    }, ctx)

    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: ACTOR_TENANT_ID },
    }))
    expect(target.name).toBe('Updated')
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    expect(rebuildHierarchyForTenant).toHaveBeenCalledWith(harness.em, ACTOR_TENANT_ID)
  })

  it('keeps same-tenant deletes tenant-qualified', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const ctx = makeContext(harness)

    await deleteHandler.execute({ body: { id: TARGET_ID }, query: {} }, ctx)

    expect(harness.deleteOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: ACTOR_TENANT_ID },
    }))
    expect(rebuildHierarchyForTenant).toHaveBeenCalledWith(harness.em, ACTOR_TENANT_ID)
  })

  it('lets a superadmin update and move a foreign target using the target tenant', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
    const parent = makeOrganization(PARENT_ID, FOREIGN_TENANT_ID)
    const child = makeOrganization(CHILD_ID, FOREIGN_TENANT_ID)
    const harness = makeHarness([target, parent, child])
    const ctx = makeContext(harness, { isSuperAdmin: true })

    await updateHandler.execute({
      id: TARGET_ID,
      tenantId: ACTOR_TENANT_ID,
      parentId: PARENT_ID,
      childIds: [CHILD_ID],
    }, ctx)

    expect(harness.em.findOne).toHaveBeenCalledWith(Organization, { id: TARGET_ID, deletedAt: null })
    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID },
    }))
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    expect(rebuildHierarchyForTenant).toHaveBeenCalledWith(harness.em, FOREIGN_TENANT_ID)
  })

  it('lets a superadmin delete a foreign target using the target tenant', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
    const harness = makeHarness([target])
    const ctx = makeContext(harness, { isSuperAdmin: true })

    await deleteHandler.execute({ body: { id: TARGET_ID }, query: {} }, ctx)

    expect(harness.deleteOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID },
    }))
    expect(rebuildHierarchyForTenant).toHaveBeenCalledWith(harness.em, FOREIGN_TENANT_ID)
  })

  it('keeps explicit system-actor access global while deriving target tenant scope', async () => {
    const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
    const harness = makeHarness([target])
    const ctx = makeContext(harness, { systemActor: true })

    await updateHandler.execute({ id: TARGET_ID, tenantId: ACTOR_TENANT_ID, name: 'System update' }, ctx)

    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID },
    }))
    expect(target.name).toBe('System update')
    expect(rebuildHierarchyForTenant).toHaveBeenCalledWith(harness.em, FOREIGN_TENANT_ID)
  })

  it.each(commandScenarios)(
    'persists a superadmin foreign-target $label log only in the target tenant',
    async (scenario) => {
      const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
      const harness = makeHarness([target])
      const ctx = makeContext(harness, { isSuperAdmin: true })

      const { logEntry } = await new CommandBus().execute(scenario.commandId, {
        input: scenario.input,
        ctx,
      })

      expect(logEntry).toMatchObject({
        actorUserId: 'user-1',
        commandId: scenario.commandId,
        resourceId: TARGET_ID,
        tenantId: FOREIGN_TENANT_ID,
      })
      expect(harness.logs).toHaveLength(1)
      expect(harness.logs.some((entry) => entry.tenantId === ACTOR_TENANT_ID)).toBe(false)
    },
  )

  it.each(commandScenarios)(
    'rejects a direct forged tenant-A $label log carrying a tenant-B snapshot',
    async (scenario) => {
      const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
      const harness = makeHarness([target])
      const bus = new CommandBus()
      const { logEntry } = await bus.execute(scenario.commandId, {
        input: scenario.input,
        ctx: makeContext(harness, { isSuperAdmin: true }),
      })
      if (!logEntry) throw new Error('[internal] Expected an undoable action log')
      logEntry.tenantId = ACTOR_TENANT_ID
      const undoToken = String(logEntry.undoToken)
      harness.updateOrmEntity.mockClear()
      harness.deleteOrmEntity.mockClear()
      harness.em.findOne.mockClear()

      harness.actionLogService.claimForUndo.mockClear()

      await expect(
        bus.undo(undoToken, makeContext(harness)),
      ).rejects.toMatchObject({ status: 403 })

      expect(harness.updateOrmEntity).not.toHaveBeenCalled()
      expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
      expect(harness.em.findOne).not.toHaveBeenCalled()
      expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
      expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
    },
  )

  it.each(commandScenarios)(
    'allows a same-tenant command-bus undo and tenant-qualifies its $label target',
    async (scenario) => {
      const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
      const harness = makeHarness([target])
      const bus = new CommandBus()
      const ctx = makeContext(harness, { tenantId: FOREIGN_TENANT_ID })
      const { logEntry } = await bus.execute(scenario.commandId, {
        input: scenario.input,
        ctx,
      })
      expectTenantQualifiedFinalMutation(scenario, harness)
      harness.updateOrmEntity.mockClear()
      harness.em.findOne.mockClear()

      await bus.undo(String(logEntry?.undoToken), ctx)

      expectTenantQualifiedUndoTarget(scenario, harness)
      expect(harness.actionLogService.markUndone).toHaveBeenCalledWith(
        logEntry?.id,
        expect.objectContaining({ tenantId: FOREIGN_TENANT_ID }),
      )
    },
  )

  it.each(globalActorScenarios)(
    'keeps canonical $actorLabel foreign-target $label execute/log/undo behavior',
    async (scenario) => {
      const target = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)
      const harness = makeHarness([target])
      const bus = new CommandBus()
      const ctx = makeContext(harness, scenario.actorOptions)
      const { logEntry } = await bus.execute(scenario.commandId, {
        input: scenario.input,
        ctx,
      })
      expectTenantQualifiedFinalMutation(scenario, harness)
      harness.updateOrmEntity.mockClear()
      harness.deleteOrmEntity.mockClear()
      harness.em.findOne.mockClear()
      harness.actionLogService.claimForUndo.mockClear()
      harness.actionLogService.markUndone.mockClear()

      if (scenario.actorLabel === 'superadmin') {
        await expect(bus.undo(String(logEntry?.undoToken), ctx)).rejects.toMatchObject({ status: 403 })
        expect(harness.updateOrmEntity).not.toHaveBeenCalled()
        expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
        expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
        expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()

        harness.em.findOne.mockClear()
        const sameTenantSuperAdminCtx = makeContext(harness, {
          isSuperAdmin: true,
          tenantId: FOREIGN_TENANT_ID,
        })
        await bus.undo(String(logEntry?.undoToken), sameTenantSuperAdminCtx)
      } else {
        await bus.undo(String(logEntry?.undoToken), ctx)
      }

      expect(logEntry?.tenantId).toBe(FOREIGN_TENANT_ID)
      expectTenantQualifiedUndoTarget(scenario, harness)
      expect(harness.actionLogService.markUndone).toHaveBeenCalledWith(
        logEntry?.id,
        expect.objectContaining({ tenantId: FOREIGN_TENANT_ID }),
      )
    },
  )

  it('releases a real CommandBus undo claim when its tenant-qualified update target disappeared', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([target, child])
    const bus = new CommandBus()
    const ctx = makeContext(harness)
    primeChangedCustomFieldSnapshots()
    const { logEntry } = await bus.execute('directory.organizations.update', {
      input: { id: TARGET_ID, name: 'Updated before removal', childIds: [] },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    harness.records.splice(harness.records.indexOf(target), 1)
    clearUndoObservationMocks(harness)

    await expect(bus.undo(String(logEntry.undoToken), ctx)).rejects.toMatchObject({ status: 404 })

    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: ACTOR_TENANT_ID },
    }))
    expect(child.parentId).toBeNull()
    expectFailedUndoReleasedClaim(harness, logEntry)
  })

  it('does not mutate a colliding same-id foreign record when real CommandBus undo misses its tenant target', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { name: 'Actor target' })
    const foreignCollision = makeOrganization(TARGET_ID, FOREIGN_TENANT_ID, { name: 'Foreign collision' })
    const harness = makeHarness([target, foreignCollision])
    const bus = new CommandBus()
    const ctx = makeContext(harness)
    primeChangedCustomFieldSnapshots()
    const { logEntry } = await bus.execute('directory.organizations.update', {
      input: { id: TARGET_ID, name: 'Updated actor target' },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    harness.records.splice(harness.records.indexOf(target), 1)
    clearUndoObservationMocks(harness)

    await expect(bus.undo(String(logEntry.undoToken), ctx)).rejects.toMatchObject({ status: 404 })

    expect(harness.updateOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TARGET_ID, deletedAt: null, tenant: ACTOR_TENANT_ID },
    }))
    expect(foreignCollision.name).toBe('Foreign collision')
    expect(foreignCollision.parentId).toBeNull()
    expectFailedUndoReleasedClaim(harness, logEntry)
  })

  it('persists a superadmin foreign-tenant create log only in the target tenant', async () => {
    const harness = makeHarness([])
    const ctx = makeContext(harness, { isSuperAdmin: true })

    const { logEntry } = await new CommandBus().execute('directory.organizations.create', {
      input: { name: 'Created in tenant B', tenantId: FOREIGN_TENANT_ID },
      ctx,
    })

    expect(logEntry).toMatchObject({
      commandId: 'directory.organizations.create',
      resourceId: NEW_ORG_ID,
      tenantId: FOREIGN_TENANT_ID,
    })
    expect(harness.logs).toHaveLength(1)
    expect(harness.logs.some((entry) => entry.tenantId === ACTOR_TENANT_ID)).toBe(false)
  })

  it('rejects a tenant-A undo of a superadmin create in tenant B without deleting it', async () => {
    const harness = makeHarness([])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Created in tenant B', tenantId: FOREIGN_TENANT_ID },
      ctx: makeContext(harness, { isSuperAdmin: true }),
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    logEntry.tenantId = ACTOR_TENANT_ID
    harness.em.find.mockClear()
    harness.em.findOne.mockClear()
    jest.mocked(lockOrganizationHierarchyForTenant).mockClear()
    harness.actionLogService.claimForUndo.mockClear()

    await expect(
      bus.undo(String(logEntry.undoToken), makeContext(harness)),
    ).rejects.toMatchObject({ status: 403 })

    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.em.find).not.toHaveBeenCalled()
    expect(lockOrganizationHierarchyForTenant).not.toHaveBeenCalled()
    expect(harness.records.find((record) => record.id === NEW_ORG_ID)?.deletedAt).toBeNull()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
  })

  it('rejects a tenant-A redo of a superadmin create in tenant B before any read or write', async () => {
    const harness = makeHarness([])
    const { logEntry } = await new CommandBus().execute('directory.organizations.create', {
      input: { name: 'Created in tenant B', tenantId: FOREIGN_TENANT_ID },
      ctx: makeContext(harness, { isSuperAdmin: true }),
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    harness.em.findOne.mockClear()
    harness.createOrmEntity.mockClear()
    jest.mocked(lockOrganizationHierarchyForTenant).mockClear()

    await expect(
      createHandler.redo?.({ input: {}, ctx: makeContext(harness), logEntry }),
    ).rejects.toMatchObject({ status: 404 })

    expect(harness.em.findOne).not.toHaveBeenCalled()
    expect(harness.createOrmEntity).not.toHaveBeenCalled()
    expect(lockOrganizationHierarchyForTenant).not.toHaveBeenCalled()
  })

  it.each([
    ['superadmin', { isSuperAdmin: true, tenantId: FOREIGN_TENANT_ID }],
    ['same-tenant admin', { tenantId: FOREIGN_TENANT_ID }],
  ] as const)('tenant-qualifies the create undo and redo target for a %s', async (label, actorOptions) => {
    const harness = makeHarness([])
    const bus = new CommandBus()
    const ctx = makeContext(harness, actorOptions)
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Created in tenant B', tenantId: FOREIGN_TENANT_ID },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')

    if (label === 'superadmin') {
      harness.deleteOrmEntity.mockClear()
      harness.actionLogService.claimForUndo.mockClear()
      await expect(
        bus.undo(String(logEntry.undoToken), makeContext(harness, { isSuperAdmin: true, tenantId: ACTOR_TENANT_ID })),
      ).rejects.toMatchObject({ status: 403 })
      expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
      expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
      expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
    }

    await bus.undo(String(logEntry.undoToken), ctx)

    expect(harness.deleteOrmEntity).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: NEW_ORG_ID, deletedAt: null, tenant: FOREIGN_TENANT_ID },
      soft: true,
      softDeleteField: 'deletedAt',
    }))
    expect(harness.actionLogService.markUndone).toHaveBeenCalledWith(
      logEntry.id,
      expect.objectContaining({ tenantId: FOREIGN_TENANT_ID }),
    )

    harness.em.findOne.mockClear()
    await createHandler.redo?.({ input: {}, ctx, logEntry })

    expect(harness.em.findOne).toHaveBeenCalledWith(Organization, {
      id: NEW_ORG_ID,
      tenant: FOREIGN_TENANT_ID,
    })
  })

  it('captures the original creation time in the organization create undo and view snapshots', async () => {
    const harness = makeHarness([])
    const { result, logEntry } = await new CommandBus().execute('directory.organizations.create', {
      input: { name: 'Creation timestamp' },
      ctx: makeContext(harness),
    })
    const created = result as Organization

    expect(logEntry?.snapshotAfter).toMatchObject({ createdAt: created.createdAt.toISOString() })
    expect(extractUndoPayload(logEntry)).toMatchObject({
      after: { createdAt: created.createdAt.toISOString() },
    })
  })

  it('retains a detached inactive create-undo tombstone and revives the same row with its hierarchy and custom fields', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID })
    const harness = makeHarness([parent, child])
    const ctx = makeContext(harness)
    const bus = new CommandBus()
    jest.mocked(loadCustomFieldSnapshot)
      .mockResolvedValueOnce({ lifecycle_marker: 'original' })
      .mockResolvedValueOnce({ lifecycle_marker: 'original' })
    const { result, logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Restorable organization', parentId: PARENT_ID, childIds: [CHILD_ID] },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    const created = result as Organization
    const createdAt = created.createdAt
    expect(child.parentId).toBe(NEW_ORG_ID)

    await bus.undo(String(logEntry.undoToken), ctx)

    expect(harness.records).toContain(created)
    expect(created.deletedAt).toBeInstanceOf(Date)
    expect(created.isActive).toBe(false)
    expect(created.parentId).toBeNull()
    expect(created.createdAt).toBe(createdAt)
    expect(child.parentId).toBe(PARENT_ID)
    expect(harness.dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deleted',
      entity: created,
      identifiers: { id: NEW_ORG_ID, tenantId: ACTOR_TENANT_ID, organizationId: NEW_ORG_ID },
    }))
    expect(harness.dataEngine.setCustomFields).toHaveBeenLastCalledWith(expect.objectContaining({
      recordId: NEW_ORG_ID,
      tenantId: ACTOR_TENANT_ID,
      organizationId: NEW_ORG_ID,
      values: { lifecycle_marker: null },
    }))

    const restored = await createHandler.redo?.({ input: {}, ctx, logEntry })

    expect(restored).toBe(created)
    expect(created.deletedAt).toBeNull()
    expect(created.isActive).toBe(true)
    expect(created.parentId).toBe(PARENT_ID)
    expect(created.createdAt).toBe(createdAt)
    expect(child.parentId).toBe(NEW_ORG_ID)
    expect(harness.createOrmEntity).toHaveBeenCalledTimes(1)
    expect(harness.dataEngine.setCustomFields).toHaveBeenLastCalledWith(expect.objectContaining({
      recordId: NEW_ORG_ID,
      tenantId: ACTOR_TENANT_ID,
      organizationId: NEW_ORG_ID,
      values: { lifecycle_marker: 'original' },
    }))
  })

  it.each([
    {
      label: 'the new undo snapshot',
      afterCreatedAt: '2024-02-03T04:05:06.000Z',
      viewCreatedAt: '2025-03-04T05:06:07.000Z',
      expectedCreatedAt: '2024-02-03T04:05:06.000Z',
    },
    {
      label: 'the legacy view snapshot',
      afterCreatedAt: undefined,
      viewCreatedAt: '2024-02-03T04:05:06.000Z',
      expectedCreatedAt: '2024-02-03T04:05:06.000Z',
    },
  ])('recreates a missing organization using the creation time from $label', async (scenario) => {
    const harness = makeHarness([])
    const after = {
      id: TARGET_ID,
      tenantId: ACTOR_TENANT_ID,
      name: 'Historical organization',
      slug: 'historical-organization',
      isActive: true,
      parentId: null,
      childParents: [],
      ...(scenario.afterCreatedAt ? { createdAt: scenario.afterCreatedAt } : {}),
    }
    const logEntry = {
      commandPayload: { undo: { after } },
      snapshotAfter: { ...after, createdAt: scenario.viewCreatedAt },
    }

    const restored = await createHandler.redo?.({ input: {}, ctx: makeContext(harness), logEntry })

    expect(restored).toBe(harness.records[0])
    expect(harness.records[0]).toMatchObject({
      id: TARGET_ID,
      createdAt: new Date(scenario.expectedCreatedAt),
      deletedAt: null,
    })
  })

  it('replays a legacy creation without a recorded timestamp and preserves a retained row timestamp', async () => {
    const harness = makeHarness([])
    const after = {
      id: TARGET_ID,
      tenantId: ACTOR_TENANT_ID,
      name: 'Legacy organization',
      isActive: true,
      parentId: null,
      childParents: [],
    }
    const logEntry = { commandPayload: { undo: { after } } }
    const ctx = makeContext(harness)

    await createHandler.redo?.({ input: {}, ctx, logEntry })

    const restored = harness.records[0]
    expect(restored.id).toBe(TARGET_ID)
    expect(restored.createdAt).toBeInstanceOf(Date)
    const originalCreatedAt = new Date('2024-02-03T04:05:06.000Z')
    restored.createdAt = originalCreatedAt
    restored.deletedAt = new Date('2026-10-04T00:00:00.000Z')
    restored.isActive = false

    const revived = await createHandler.redo?.({ input: {}, ctx, logEntry })

    expect(revived).toBe(restored)
    expect(restored.deletedAt).toBeNull()
    expect(restored.createdAt).toBe(originalCreatedAt)
    expect(harness.createOrmEntity).toHaveBeenCalledTimes(1)
  })

  it('reserves a create-undo tombstone slug when a same-name organization is created before redo', async () => {
    const harness = makeHarness([], [NEW_ORG_ID, TARGET_ID])
    const ctx = makeContext(harness)
    const bus = new CommandBus()
    const { result, logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Repeated organization' },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable action log')
    const created = result as Organization

    await bus.undo(String(logEntry.undoToken), ctx)
    const replacement = await createHandler.execute({ name: 'Repeated organization' }, ctx)

    expect(replacement.slug).toBe('repeated-organization-1')
    expect(created.slug).toBe('repeated-organization')

    const restored = await createHandler.redo?.({ input: {}, ctx, logEntry })

    expect(restored).toBe(created)
    expect(created.deletedAt).toBeNull()
    expect(harness.records).toContain(replacement)
    expect(replacement.slug).toBe('repeated-organization-1')
  })

  it('validates the create parent and resolves the slug only under the hierarchy lock', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent])
    const ctx = makeContext(harness)
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      harness.records.push(makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { slug: 'acme' }))
      return []
    })

    const created = await createHandler.execute({ name: 'Acme', parentId: PARENT_ID }, ctx)

    const lockOrder = firstCallOrder(jest.mocked(lockOrganizationHierarchyForTenant))
    expect(lockOrder).toBeLessThan(firstCallOrder(harness.em.findOne))
    expect(lockOrder).toBeLessThan(firstCallOrder(harness.em.find))
    expect(lockOrder).toBeLessThan(firstCallOrder(harness.em.count))
    expect(created.slug).toBe('acme-1')
    expect(created.parentId).toBe(PARENT_ID)
  })

  it('allocates the next available slug across live organizations and same-tenant reservations', async () => {
    const harness = makeHarness([
      makeOrganization(PARENT_ID, FOREIGN_TENANT_ID, { slug: 'Acme' }),
      makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { slug: 'acme-1', deletedAt: new Date() }),
      makeOrganization(CHILD_ID, FOREIGN_TENANT_ID, { slug: 'acme-2', deletedAt: new Date() }),
    ])

    const created = await createHandler.execute({ name: 'Acme' }, makeContext(harness))

    expect(created.slug).toBe('acme-2')
  })

  it.each([
    { label: 'finite', allowedIds: [PARENT_ID] },
    { label: 'empty', allowedIds: [] },
  ])('rejects a parentless create for a $label organization scope before side effects', async ({ allowedIds }) => {
    const harness = makeHarness([makeOrganization(PARENT_ID, ACTOR_TENANT_ID)])

    await expect(new CommandBus().execute('directory.organizations.create', {
      input: { name: 'Unauthorized root' },
      ctx: makeContext(harness, { allowedIds }),
    })).rejects.toMatchObject({ status: 404, body: { error: 'Not found' } })

    expect(lockOrganizationHierarchyForTenant).not.toHaveBeenCalled()
    expect(harness.em.findOne).not.toHaveBeenCalled()
    expect(harness.createOrmEntity).not.toHaveBeenCalled()
    expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it('allows a finite-scope actor to create below an allowed parent', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent])

    const created = await createHandler.execute(
      { name: 'Allowed child', parentId: PARENT_ID },
      makeContext(harness, { allowedIds: [PARENT_ID] }),
    )

    expect(created.parentId).toBe(PARENT_ID)
    expect(harness.createOrmEntity).toHaveBeenCalledTimes(1)
  })

  it('re-reads the update target and validates the hierarchy only under the lock', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, parent, child])
    const ctx = makeContext(harness)
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      target.descendantIds = [PARENT_ID]
      return []
    })

    await expect(
      updateHandler.execute({ id: TARGET_ID, parentId: PARENT_ID, childIds: [CHILD_ID] }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'Cannot assign descendant as parent' } })

    const lockOrder = firstCallOrder(jest.mocked(lockOrganizationHierarchyForTenant))
    const findOneOrders = harness.em.findOne.mock.invocationCallOrder
    expect(findOneOrders.filter((order) => order < lockOrder)).toHaveLength(1)
    expect(harness.em.findOne).toHaveBeenNthCalledWith(
      2,
      Organization,
      { id: TARGET_ID, deletedAt: null, tenant: ACTOR_TENANT_ID },
      { refresh: true },
    )
    expect(harness.em.find).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(target.parentId).toBeNull()
  })

  it('takes the update hierarchy lock before child validation, snapshots and slug resolution', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, child])
    const ctx = makeContext(harness)

    await updateHandler.execute({ id: TARGET_ID, slug: 'renamed', childIds: [CHILD_ID] }, ctx)

    const lockOrder = firstCallOrder(jest.mocked(lockOrganizationHierarchyForTenant))
    expect(harness.em.findOne.mock.invocationCallOrder.filter((order) => order < lockOrder)).toHaveLength(1)
    expect(firstCallOrder(harness.em.find)).toBeGreaterThan(lockOrder)
    expect(firstCallOrder(harness.em.count)).toBeGreaterThan(lockOrder)
    expect(target.slug).toBe('renamed')
    expect(child.parentId).toBe(TARGET_ID)
  })

  it('preserves the updating organization’s own slug', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { slug: 'acme' })
    const harness = makeHarness([target])

    await updateHandler.execute({ id: TARGET_ID, slug: 'acme' }, makeContext(harness))

    expect(target.slug).toBe('acme')
  })

  it.each(commandScenarios)('rejects an out-of-scope same-tenant $label through CommandBus before snapshots or writes', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const original = { ...target }
    await expect(new CommandBus().execute(scenario.commandId, {
      input: scenario.input,
      ctx: makeContext(harness, { allowedIds: [PARENT_ID] }),
    })).rejects.toMatchObject({ status: 404, body: { error: 'Not found' } })
    expect(target).toEqual(original)
    expect(harness.em.findOne).not.toHaveBeenCalled()
    expect(loadCustomFieldSnapshot).not.toHaveBeenCalled()
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it.each(commandScenarios)('allows an in-scope same-tenant $label through CommandBus', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const { logEntry } = await new CommandBus().execute(scenario.commandId, {
      input: scenario.input,
      ctx: makeContext(harness, { allowedIds: [TARGET_ID] }),
    })
    expect(logEntry?.resourceId).toBe(TARGET_ID)
    expect(harness.logs).toHaveLength(1)
  })

  it.each(commandScenarios)('preserves deny-all for an empty organization scope on $label', async (scenario) => {
    const harness = makeHarness([makeOrganization(TARGET_ID, ACTOR_TENANT_ID)])
    await expect(new CommandBus().execute(scenario.commandId, {
      input: scenario.input,
      ctx: makeContext(harness, { allowedIds: [] }),
    })).rejects.toMatchObject({ status: 404 })
    expect(harness.logs).toHaveLength(0)
  })

  it.each(commandScenarios)('resolves expanded ACL descendants for direct $label callers with no scope object', async (scenario) => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID, { descendantIds: [TARGET_ID] })
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent, target])
    await new CommandBus().execute(scenario.commandId, {
      input: scenario.input,
      ctx: makeContext(harness, { aclOrganizations: [PARENT_ID] }),
    })
    expect(harness.logs).toHaveLength(1)
  })

  it.each(commandScenarios)('rejects $label when the target leaves the actor’s scope while waiting for the lock', async (scenario) => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID, { descendantIds: [TARGET_ID] })
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent, target])
    const before = { ...target }
    const ctx = makeContext(harness, { allowedIds: [PARENT_ID, TARGET_ID], aclOrganizations: [PARENT_ID] })
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      parent.descendantIds = []
      return []
    })

    await expect(new CommandBus().execute(scenario.commandId, { input: scenario.input, ctx }))
      .rejects.toMatchObject({ status: 404 })
    expect(lockOrganizationHierarchyForTenant).toHaveBeenCalled()
    expect(target).toEqual(before)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it('rechecks the create parent when it leaves the actor’s scope while waiting for the lock', async () => {
    const ancestor = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { descendantIds: [PARENT_ID] })
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([ancestor, parent])
    const ctx = makeContext(harness, { allowedIds: [TARGET_ID, PARENT_ID], aclOrganizations: [TARGET_ID] })
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      ancestor.descendantIds = []
      return []
    })

    await expect(new CommandBus().execute('directory.organizations.create', {
      input: { name: 'Denied', parentId: PARENT_ID }, ctx,
    })).rejects.toMatchObject({ status: 404 })
    expect(harness.createOrmEntity).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it('rechecks the new update parent when it leaves the actor’s scope while waiting for the lock', async () => {
    const root = makeOrganization(ROOT_ID, ACTOR_TENANT_ID, { descendantIds: [PARENT_ID] })
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([root, parent, target])
    const targetBefore = { ...target }
    const parentBefore = { ...parent }
    const ctx = makeContext(harness, {
      allowedIds: [ROOT_ID, PARENT_ID, TARGET_ID],
      aclOrganizations: [ROOT_ID, TARGET_ID],
    })
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      root.descendantIds = []
      return []
    })

    await expect(new CommandBus().execute('directory.organizations.update', {
      input: { id: TARGET_ID, name: 'Denied', parentId: PARENT_ID }, ctx,
    })).rejects.toMatchObject({ status: 404 })
    expect(lockOrganizationHierarchyForTenant).toHaveBeenCalled()
    expect(target).toEqual(targetBefore)
    expect(parent).toEqual(parentBefore)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
    expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it('rechecks the delete reparent destination when it leaves the actor’s scope while waiting for the lock', async () => {
    const root = makeOrganization(ROOT_ID, ACTOR_TENANT_ID, { descendantIds: [PARENT_ID] })
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID, { childIds: [TARGET_ID] })
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, {
      parentId: PARENT_ID, childIds: [CHILD_ID], descendantIds: [CHILD_ID],
    })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([root, parent, target, child])
    const ctx = makeContext(harness, {
      allowedIds: [ROOT_ID, PARENT_ID, TARGET_ID, CHILD_ID],
      aclOrganizations: [ROOT_ID, TARGET_ID],
    })
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      root.descendantIds = []
      return []
    })

    await expect(new CommandBus().execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} }, ctx,
    })).rejects.toMatchObject({ status: 404 })
    expect(lockOrganizationHierarchyForTenant).toHaveBeenCalled()
    expect(target.deletedAt).toBeNull()
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.logs).toHaveLength(0)
  })

  it('rechecks the update undo target when it leaves the actor’s scope while waiting for the lock', async () => {
    const root = makeOrganization(ROOT_ID, ACTOR_TENANT_ID, { descendantIds: [TARGET_ID] })
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([root, target])
    const ctx = makeContext(harness, { allowedIds: [ROOT_ID, TARGET_ID], aclOrganizations: [ROOT_ID] })
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.update', {
      input: { id: TARGET_ID, name: 'Renamed' }, ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    const before = { ...target }
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      root.descendantIds = []
      return []
    })
    harness.updateOrmEntity.mockClear()
    jest.mocked(rebuildHierarchyForTenant).mockClear()
    jest.mocked(emitCrudSideEffects).mockClear()

    await expect(bus.undo(String(logEntry.undoToken), ctx)).rejects.toMatchObject({ status: 404 })
    expect(target).toEqual(before)
    expect(target.name).toBe('Renamed')
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(rebuildHierarchyForTenant).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'new parent', input: { parentId: PARENT_ID }, target: {}, child: {} },
    { label: 'detached old parent', input: { parentId: null }, target: { parentId: PARENT_ID }, child: {} },
    { label: 'new child', input: { childIds: [CHILD_ID] }, target: {}, child: {} },
    { label: 'removed child', input: { childIds: [] }, target: { childIds: [CHILD_ID] }, child: { parentId: TARGET_ID } },
    { label: 'previous parent of an allowed child', input: { childIds: [CHILD_ID] }, target: {}, child: { parentId: PARENT_ID }, allowedIds: [TARGET_ID, CHILD_ID] },
  ])('rejects an out-of-scope $label without hierarchy, custom-field, or domain writes', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, scenario.target)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, scenario.child)
    const harness = makeHarness([target, child, makeOrganization(PARENT_ID, ACTOR_TENANT_ID)])
    const original = harness.records.map((record) => ({ ...record }))
    await expect(updateHandler.execute({ id: TARGET_ID, name: 'Forbidden', ...scenario.input },
      makeContext(harness, { allowedIds: scenario.allowedIds ?? [TARGET_ID] })))
      .rejects.toMatchObject({ status: 404 })
    expect(harness.records).toEqual(original)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
    expect(harness.em.persist).not.toHaveBeenCalled()
  })

  it('allows in-scope hierarchy reassignment and removal', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, parent, child])
    const ctx = makeContext(harness, { allowedIds: [TARGET_ID, PARENT_ID, CHILD_ID] })
    await updateHandler.execute({ id: TARGET_ID, parentId: PARENT_ID, childIds: [CHILD_ID] }, ctx)
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    await updateHandler.execute({ id: TARGET_ID, parentId: null, childIds: [] }, ctx)
    expect(target.parentId).toBeNull()
    expect(child.parentId).toBeNull()
  })

  it.each([
    { label: 'child', allowedIds: [TARGET_ID, PARENT_ID] },
    { label: 'reparent destination', allowedIds: [TARGET_ID, CHILD_ID] },
  ])('rejects deletion with an out-of-scope $label before deleting anything', async ({ allowedIds }) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID, childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([target, child, makeOrganization(PARENT_ID, ACTOR_TENANT_ID)])
    await expect(deleteHandler.execute({ body: { id: TARGET_ID }, query: {} }, makeContext(harness, { allowedIds })))
      .rejects.toMatchObject({ status: 404 })
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(target.deletedAt).toBeNull()
    expect(child.parentId).toBe(TARGET_ID)
  })

  it('rechecks delete reparenting under the hierarchy lock after a concurrent move', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target, makeOrganization(PARENT_ID, ACTOR_TENANT_ID)])
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      target.parentId = PARENT_ID
      return []
    })
    await expect(deleteHandler.execute({ body: { id: TARGET_ID }, query: {} }, makeContext(harness, { allowedIds: [TARGET_ID] })))
      .rejects.toMatchObject({ status: 404 })
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(target.parentId).toBe(PARENT_ID)
  })

  it.each(commandScenarios)('refuses $label undo when the actor loses target organization access and releases the replay claim', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute(scenario.commandId, {
      input: scenario.input, ctx: makeContext(harness, { allowedIds: [TARGET_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable log')
    clearUndoObservationMocks(harness)
    harness.deleteOrmEntity.mockClear()
    harness.actionLogService.claimForUndo.mockClear()
    const original = { ...target }
    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [] })))
      .rejects.toMatchObject({ status: 403 })
    expect(target).toEqual(original)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
  })

  it.each(commandScenarios)('refuses $label undo restoring an out-of-scope hierarchy endpoint before writes', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([target, child])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute(scenario.commandId, {
      input: scenario.label === 'update' ? { id: TARGET_ID, childIds: [] } : scenario.input,
      ctx: makeContext(harness),
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable log')
    clearUndoObservationMocks(harness)
    harness.actionLogService.claimForUndo.mockClear()
    const original = harness.records.map((record) => ({ ...record }))
    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [TARGET_ID] })))
      .rejects.toMatchObject({ status: 403 })
    expect(harness.records).toEqual(original)
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
    expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
  })

  it('refuses create redo outside actor scope and refuses an out-of-scope saved parent', async () => {
    const harness = makeHarness([makeOrganization(PARENT_ID, ACTOR_TENANT_ID)])
    const bus = new CommandBus()
    const ctx = makeContext(harness)
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Replayed', parentId: PARENT_ID }, ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected an undoable log')
    await bus.undo(String(logEntry.undoToken), ctx)
    harness.createOrmEntity.mockClear()
    const original = harness.records.map((record) => ({ ...record }))
    for (const allowedIds of [[], [NEW_ORG_ID]]) {
      await expect(createHandler.redo?.({ input: {}, logEntry, ctx: makeContext(harness, { allowedIds }) }))
        .rejects.toMatchObject({ status: 404 })
      expect(harness.records).toEqual(original)
    }
    expect(harness.createOrmEntity).not.toHaveBeenCalled()
  })


  it('fails closed when a direct caller has no resolved scope and its ACL omits organization authority', async () => {
    const harness = makeHarness([makeOrganization(TARGET_ID, ACTOR_TENANT_ID)])
    const ctx = makeContext(harness)
    const resolve = ctx.container.resolve.bind(ctx.container)
    ctx.container.resolve = ((token: string) => token === 'rbacService'
      ? { loadAcl: async () => ({ isSuperAdmin: false }) }
      : resolve(token)) as typeof ctx.container.resolve
    await expect(updateHandler.execute({ id: TARGET_ID, name: 'Denied' }, ctx)).rejects.toMatchObject({ status: 404 })
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('uses the full entitlement set instead of narrowing it to the active organization selection', async () => {
    const harness = makeHarness([makeOrganization(TARGET_ID, ACTOR_TENANT_ID)])
    const ctx = makeContext(harness, { allowedIds: [PARENT_ID, TARGET_ID] })
    if (!ctx.organizationScope) throw new Error('[internal] Expected scope')
    ctx.organizationScope.filterIds = [PARENT_ID]
    ctx.organizationScope.selectedId = PARENT_ID
    await updateHandler.execute({ id: TARGET_ID, name: 'Authorized elsewhere' }, ctx)
    expect(harness.records[0].name).toBe('Authorized elsewhere')
  })

  it.each(globalActorScenarios)('preserves $actorLabel global authority for $label even with an empty local organization scope', async (scenario) => {
    const harness = makeHarness([makeOrganization(TARGET_ID, FOREIGN_TENANT_ID)])
    await new CommandBus().execute(scenario.commandId, {
      input: scenario.input,
      ctx: makeContext(harness, { ...scenario.actorOptions, allowedIds: [] }),
    })
    expect(harness.logs[0].tenantId).toBe(FOREIGN_TENANT_ID)
  })

  it.each(commandScenarios)('permits an in-scope $label undo', async (scenario) => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const ctx = makeContext(harness, { allowedIds: [TARGET_ID] })
    const bus = new CommandBus()
    const { logEntry } = await bus.execute(scenario.commandId, { input: scenario.input, ctx })
    await bus.undo(String(logEntry?.undoToken), ctx)
    expect(target.name).toBe(`Organization ${TARGET_ID}`)
    expect(target.deletedAt).toBeNull()
    expect(harness.actionLogService.markUndone).toHaveBeenCalled()
  })

  it('refuses create undo when a restored child parent is outside actor scope', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID })
    const harness = makeHarness([parent, child])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Created', childIds: [CHILD_ID] }, ctx: makeContext(harness),
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    const original = harness.records.map((record) => ({ ...record }))
    harness.actionLogService.claimForUndo.mockClear()
    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [NEW_ORG_ID, CHILD_ID] })))
      .rejects.toMatchObject({ status: 403 })
    expect(harness.records).toEqual(original)
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
  })


  it.each(['acl', 'context'] as const)('preserves an empty %s organization list for callers without a resolved scope', async (source) => {
    const harness = makeHarness([makeOrganization(TARGET_ID, ACTOR_TENANT_ID)])
    const ctx = makeContext(harness, source === 'acl' ? { aclOrganizations: [] } : {})
    if (source === 'context') ctx.organizationIds = []
    await expect(updateHandler.execute({ id: TARGET_ID, name: 'Denied' }, ctx)).rejects.toMatchObject({ status: 404 })
    expect(harness.updateOrmEntity).not.toHaveBeenCalled()
  })


  it('refuses create undo when an out-of-scope child was attached after the recorded creation', async () => {
    const harness = makeHarness([])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Created' }, ctx: makeContext(harness),
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    harness.records.push(makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: NEW_ORG_ID }))
    harness.actionLogService.claimForUndo.mockClear()
    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [NEW_ORG_ID] })))
      .rejects.toMatchObject({ status: 403 })
    expect(harness.records[0].deletedAt).toBeNull()
    expect(harness.records[1].parentId).toBe(NEW_ORG_ID)
    expect(harness.deleteOrmEntity).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()
  })

  it('restores a deleted in-scope organization on undo even though the tombstone left the live scope', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID, childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([parent, target, child])
    const bus = new CommandBus()
    const ctx = makeContext(harness, { allowedIds: [PARENT_ID, TARGET_ID, CHILD_ID] })
    const { logEntry } = await bus.execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} },
      ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    expect(target.deletedAt).not.toBeNull()
    expect(child.parentId).toBe(PARENT_ID)

    await bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [PARENT_ID, CHILD_ID] }))

    expect(target.deletedAt).toBeNull()
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    expect(harness.actionLogService.markUndone).toHaveBeenCalled()
  })

  it('replays a create after undo while the restored parent stays in the live scope', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Replayed', parentId: PARENT_ID },
      ctx: makeContext(harness, { allowedIds: [PARENT_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    const created = harness.records.find((record) => record.id === NEW_ORG_ID)
    if (!created) throw new Error('[internal] Expected created organization')
    await bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [PARENT_ID, NEW_ORG_ID] }))
    expect(created.deletedAt).not.toBeNull()

    await createHandler.redo?.({ input: {}, logEntry, ctx: makeContext(harness, { allowedIds: [PARENT_ID] }) })

    expect(created.deletedAt).toBeNull()
    expect(created.parentId).toBe(PARENT_ID)
  })

  it('denies and re-allows create replay when the parent grant is revoked and later restored', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([parent])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.create', {
      input: { name: 'Replayed', parentId: PARENT_ID },
      ctx: makeContext(harness, { allowedIds: [PARENT_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    const created = harness.records.find((record) => record.id === NEW_ORG_ID)
    if (!created) throw new Error('[internal] Expected created organization')
    await bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [PARENT_ID, NEW_ORG_ID] }))

    await expect(createHandler.redo?.({ input: {}, logEntry, ctx: makeContext(harness, { allowedIds: [] }) }))
      .rejects.toMatchObject({ status: 404 })
    expect(created.deletedAt).not.toBeNull()

    await createHandler.redo?.({ input: {}, logEntry, ctx: makeContext(harness, { allowedIds: [PARENT_ID] }) })
    expect(created.deletedAt).toBeNull()
  })

  it('denies tombstone replay when the direct grant is revoked while waiting for the lock', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const grants = [TARGET_ID]
    const ctx = makeContext(harness, { allowedIds: [TARGET_ID], aclOrganizations: grants })
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} }, ctx,
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    const before = { ...target }
    jest.mocked(lockOrganizationHierarchyForTenant).mockImplementationOnce(async () => {
      grants.pop()
      return []
    })
    jest.mocked(emitCrudSideEffects).mockClear()

    await expect(bus.undo(String(logEntry.undoToken), ctx)).rejects.toMatchObject({ status: 404 })
    expect(target).toEqual(before)
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
  })

  it('restores a deleted granted root organization whose grant is no longer live-expanded', async () => {
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([target])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} },
      ctx: makeContext(harness, { aclOrganizations: [TARGET_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected log')
    expect(target.deletedAt).not.toBeNull()

    await bus.undo(String(logEntry.undoToken), makeContext(harness, { aclOrganizations: [TARGET_ID] }))

    expect(target.deletedAt).toBeNull()
    expect(target.parentId).toBeNull()
    expect(harness.actionLogService.markUndone).toHaveBeenCalled()
  })

  it('denies delete undo after the covering grant is revoked and restores once it is granted again', async () => {
    const parent = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID, childIds: [CHILD_ID] })
    const child = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
    const harness = makeHarness([parent, target, child])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} },
      ctx: makeContext(harness, { allowedIds: [PARENT_ID, TARGET_ID, CHILD_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected log')

    harness.actionLogService.claimForUndo.mockClear()
    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [NEW_ORG_ID] })))
      .rejects.toMatchObject({ status: 403 })
    expect(target.deletedAt).not.toBeNull()
    expect(target.parentId).toBeNull()
    expect(child.parentId).toBe(PARENT_ID)
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()
    expect(harness.actionLogService.claimForUndo).not.toHaveBeenCalled()

    await bus.undo(String(logEntry.undoToken), makeContext(harness, { allowedIds: [PARENT_ID, CHILD_ID] }))
    expect(target.deletedAt).toBeNull()
    expect(target.parentId).toBe(PARENT_ID)
    expect(child.parentId).toBe(TARGET_ID)
    expect(harness.actionLogService.markUndone).toHaveBeenCalled()
  })

  it('denies restoring a deleted root organization after its direct grant is revoked', async () => {
    const unrelated = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
    const target = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
    const harness = makeHarness([unrelated, target])
    const bus = new CommandBus()
    const { logEntry } = await bus.execute('directory.organizations.delete', {
      input: { body: { id: TARGET_ID }, query: {} },
      ctx: makeContext(harness, { aclOrganizations: [TARGET_ID] }),
    })
    if (!logEntry) throw new Error('[internal] Expected log')

    await expect(bus.undo(String(logEntry.undoToken), makeContext(harness, { aclOrganizations: [PARENT_ID] })))
      .rejects.toMatchObject({ status: 403 })
    expect(target.deletedAt).not.toBeNull()
    expect(harness.actionLogService.markUndone).not.toHaveBeenCalled()

    await bus.undo(String(logEntry.undoToken), makeContext(harness, { aclOrganizations: [TARGET_ID] }))
    expect(target.deletedAt).toBeNull()
    expect(harness.actionLogService.markUndone).toHaveBeenCalled()
  })

  describe('feature-scoped organization management and permission cache invalidation (#13872)', () => {
    function makeFeatureScopedContext(
      harness: ReturnType<typeof makeHarness>,
      options: { managedOrganizationIds: string[] | null; invalidateTenantCache?: jest.Mock },
    ) {
      const invalidateTenantCache = options.invalidateTenantCache ?? jest.fn(async () => undefined)
      const resolveAccess = jest.fn(async () => {
        if (options.managedOrganizationIds === null) {
          return { unrestricted: true, filterOrganizationIds: (c: Array<{ id: string }>) => c.map((x) => x.id) }
        }
        const allowed = new Set(options.managedOrganizationIds)
        return {
          unrestricted: false,
          filterOrganizationIds: (candidates: Array<{ id: string; ancestorIds?: string[] }>) =>
            candidates
              .filter((c) => allowed.has(c.id) || (c.ancestorIds ?? []).some((anc) => allowed.has(anc)))
              .map((c) => c.id),
        }
      })
      const loadAcl = jest.fn(async () => ({
        isSuperAdmin: false,
        organizations: null,
        features: ['dashboards.view', 'directory.organizations.manage'],
      }))
      return {
        invalidateTenantCache,
        ctx: {
          container: {
            hasRegistration: () => false,
            resolve: (token: string) => {
              if (token === 'em') return harness.em
              if (token === 'dataEngine') return harness.dataEngine
              if (token === 'actionLogService') return harness.actionLogService
              if (token === 'rbacService') {
                return {
                  loadAcl,
                  loadAclWithEntityManager: loadAcl,
                  resolveFeatureOrganizationAccess: resolveAccess,
                  resolveFeatureOrganizationAccessWithEntityManager: resolveAccess,
                  invalidateTenantCache,
                }
              }
              if (token === 'tenantEncryptionService') return undefined
              throw new Error(`[internal] Unexpected DI token: ${token}`)
            },
          },
          auth: { sub: 'user-1', tenantId: ACTOR_TENANT_ID, orgId: PARENT_ID, isSuperAdmin: false },
          // Simulate an unnarrowed/broad scope (e.g., direct command call or broad employee role).
          organizationScope: {
            tenantId: ACTOR_TENANT_ID,
            selectedId: PARENT_ID,
            allowedIds: null,
            filterIds: [PARENT_ID],
          },
          selectedOrganizationId: PARENT_ID,
          organizationIds: [PARENT_ID],
          systemActor: false,
        } as unknown as Parameters<CommandHandler['execute']>[1],
      }
    }

    it('blocks renaming or moving an unmanaged org via parentId or childIds even with a broad non-manage role', async () => {
      const orgA = makeOrganization(TARGET_ID, ACTOR_TENANT_ID)
      const orgB = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
      const harness = makeHarness([orgA, orgB])
      const { ctx, invalidateTenantCache } = makeFeatureScopedContext(harness, { managedOrganizationIds: [PARENT_ID] })

      await expect(updateHandler.execute({ id: TARGET_ID, name: 'Renamed A' }, ctx)).rejects.toMatchObject({ status: 404 })
      await expect(updateHandler.execute({ id: TARGET_ID, parentId: PARENT_ID }, ctx)).rejects.toMatchObject({ status: 404 })
      await expect(updateHandler.execute({ id: PARENT_ID, childIds: [TARGET_ID] }, ctx)).rejects.toMatchObject({ status: 404 })
      await expect(createHandler.execute({ name: 'Child of B', parentId: PARENT_ID, childIds: [TARGET_ID] }, ctx))
        .rejects.toMatchObject({ status: 404 })
      await expect(createHandler.execute({ name: 'New Root', parentId: null }, ctx))
        .rejects.toMatchObject({ status: 404 })

      expect(orgA.name).toBe(`Organization ${TARGET_ID}`)
      expect(orgA.parentId).toBeNull()
      expect(invalidateTenantCache).not.toHaveBeenCalled()
    })

    it('blocks reparenting a child whose current parent lacks directory.organizations.manage for both parentId and childIds', async () => {
      const orgA = makeOrganization(TARGET_ID, ACTOR_TENANT_ID, { childIds: [CHILD_ID] })
      const orgB = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
      const childOfA = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: TARGET_ID })
      const harness = makeHarness([orgA, orgB, childOfA])
      const { ctx } = makeFeatureScopedContext(harness, { managedOrganizationIds: [PARENT_ID, CHILD_ID] })

      await expect(updateHandler.execute({ id: CHILD_ID, parentId: PARENT_ID }, ctx)).rejects.toMatchObject({ status: 404 })
      await expect(updateHandler.execute({ id: PARENT_ID, childIds: [CHILD_ID] }, ctx)).rejects.toMatchObject({ status: 404 })
      await expect(createHandler.execute({ name: 'Child of B', parentId: PARENT_ID, childIds: [CHILD_ID] }, ctx))
        .rejects.toMatchObject({ status: 404 })
      expect(childOfA.parentId).toBe(TARGET_ID)
    })

    it('clears the tenant permission cache immediately after create, update, delete, and undo mutations', async () => {
      const orgB = makeOrganization(PARENT_ID, ACTOR_TENANT_ID)
      const childB = makeOrganization(CHILD_ID, ACTOR_TENANT_ID, { parentId: PARENT_ID, ancestorIds: [PARENT_ID] })
      const harness = makeHarness([orgB, childB])
      const { ctx, invalidateTenantCache } = makeFeatureScopedContext(harness, { managedOrganizationIds: [PARENT_ID] })
      const bus = new CommandBus()

      await bus.execute('directory.organizations.create', {
        input: { name: 'Created under B', parentId: PARENT_ID },
        ctx,
      })
      expect(invalidateTenantCache).toHaveBeenCalledWith(ACTOR_TENANT_ID)

      invalidateTenantCache.mockClear()
      const { logEntry } = await bus.execute('directory.organizations.update', {
        input: { id: CHILD_ID, name: 'Renamed child' },
        ctx,
      })
      expect(invalidateTenantCache).toHaveBeenCalledWith(ACTOR_TENANT_ID)

      invalidateTenantCache.mockClear()
      await bus.undo(String(logEntry?.undoToken), ctx)
      expect(invalidateTenantCache).toHaveBeenCalledWith(ACTOR_TENANT_ID)

      invalidateTenantCache.mockClear()
      await bus.execute('directory.organizations.delete', {
        input: { body: { id: CHILD_ID }, query: {} },
        ctx,
      })
      expect(invalidateTenantCache).toHaveBeenCalledWith(ACTOR_TENANT_ID)
    })
  })

})
