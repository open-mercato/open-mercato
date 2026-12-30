/** @jest-environment node */

jest.mock('@open-mercato/core/modules/directory/lib/hierarchy', () => ({
  findOrganizationParentCycle: jest.requireActual('@open-mercato/core/modules/directory/lib/hierarchy').findOrganizationParentCycle,
  lockOrganizationHierarchyForTenant: jest.fn(async () => []),
  rebuildHierarchyForTenant: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import '@open-mercato/core/modules/directory/commands/organizations'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { evaluateCommandReplayAuthorization, resolveEffectiveReplayScope } from '@open-mercato/shared/lib/commands/replay-authorization'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  isDeletedOrganizationTargetInScope,
  isOrganizationTargetAuthorizedByFeatureAccess,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { lockOrganizationHierarchyForTenant } from '@open-mercato/core/modules/directory/lib/hierarchy'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ROOT_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PARENT_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHILD_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_ORG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ACTOR_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type MockOrg = {
  id: string
  tenant: { id: string }
  name: string
  parentId: string | null
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  deletedAt: Date | null
  isActive: boolean
}

function makeOrg(id: string, overrides: Partial<MockOrg> = {}): MockOrg {
  return {
    id,
    tenant: { id: TENANT_A },
    name: `Org ${id}`,
    parentId: null,
    ancestorIds: [],
    childIds: [],
    descendantIds: [],
    deletedAt: null,
    isActive: true,
    ...overrides,
  }
}

function makeEm(orgs: MockOrg[]) {
  const matches = (org: MockOrg, filter: Record<string, unknown>): boolean => {
    if (typeof filter.id === 'string' && org.id !== filter.id) return false
    if (filter.id && typeof filter.id === 'object' && '$in' in filter.id) {
      const ids = (filter.id as { $in: string[] }).$in
      if (!ids.includes(org.id)) return false
    }
    if (typeof filter.tenant === 'string' && org.tenant.id !== filter.tenant) return false
    if (typeof filter.parentId === 'string' && org.parentId !== filter.parentId) return false
    if (filter.deletedAt === null && org.deletedAt !== null) return false
    return true
  }
  const em = {
    findOne: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) =>
      orgs.find((org) => matches(org, filter)) ?? null,
    ),
    find: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) =>
      orgs.filter((org) => matches(org, filter)),
    ),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeContext(params: {
  orgs: MockOrg[]
  isSuperAdmin?: boolean
  tenantId?: string | null
  selectedOrganizationId?: string | null
  allowedIds?: string[] | null
  aclOrganizations?: string[] | null
  managedOrganizationIds?: string[] | null
  hasManageFeature?: boolean
}) {
  const em = makeEm(params.orgs)
  const isSuperAdmin = params.isSuperAdmin === true
  const hasManage = params.hasManageFeature ?? true
  const tenantId = params.tenantId === undefined ? TENANT_A : params.tenantId
  const aclOrganizations = params.aclOrganizations === undefined
    ? (params.allowedIds ?? null)
    : params.aclOrganizations

  const loadAcl = jest.fn(async () => ({
    isSuperAdmin,
    features: isSuperAdmin ? ['*'] : (hasManage ? ['directory.organizations.manage'] : []),
    organizations: isSuperAdmin ? null : aclOrganizations,
  }))

  const resolveFeatureOrganizationAccess = jest.fn(async () => {
    if (isSuperAdmin || (hasManage && params.managedOrganizationIds === undefined && aclOrganizations === null)) {
      return {
        unrestricted: true,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((c) => c.id),
      }
    }
    if (!hasManage) {
      return {
        unrestricted: false,
        filterOrganizationIds: () => [],
      }
    }
    const granted = new Set(params.managedOrganizationIds ?? aclOrganizations ?? [])
    return {
      unrestricted: false,
      filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
        candidates
          .filter((c) => granted.has(c.id) || (c.ancestorIds ?? []).some((anc) => granted.has(anc)))
          .map((c) => c.id),
    }
  })

  const rbacService = {
    loadAcl,
    loadAclWithEntityManager: loadAcl,
    resolveFeatureOrganizationAccess,
    resolveFeatureOrganizationAccessWithEntityManager: resolveFeatureOrganizationAccess,
  }

  const ctx = {
    container: {
      hasRegistration: (key: string) => key === 'em' || key === 'rbacService',
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return rbacService
        throw new Error(`Unexpected token: ${key}`)
      },
    },
    auth: {
      sub: ACTOR_ID,
      tenantId,
      orgId: params.selectedOrganizationId ?? null,
      isSuperAdmin,
    },
    selectedOrganizationId: params.selectedOrganizationId ?? null,
    organizationIds: params.allowedIds ?? null,
    organizationScope: tenantId
      ? {
          tenantId,
          selectedId: params.selectedOrganizationId ?? null,
          filterIds: params.selectedOrganizationId ? [params.selectedOrganizationId] : params.allowedIds ?? null,
          allowedIds: params.allowedIds === undefined ? null : params.allowedIds,
        }
      : null,
  } as unknown as CommandRuntimeContext

  return { ctx, em, rbacService }
}

describe('isDeletedOrganizationTargetInScope', () => {
  it('allows a soft-deleted child organization when recordedParentOrganizationId is allowed and covered by feature access', async () => {
    const deletedChild = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [PARENT_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const em = makeEm([deletedChild])

    const allowed = await isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      recordedParentOrganizationId: PARENT_ORG,
      access: {
        filterOrganizationIds: (candidates) =>
          candidates.filter((c) => c.id === PARENT_ORG || c.ancestorIds?.includes(PARENT_ORG)).map((c) => c.id),
      },
      isParentAllowed: (parentId) => parentId === PARENT_ORG,
    })

    expect(allowed).toBe(true)
    expect(em.findOne).toHaveBeenCalledWith(Organization, { id: CHILD_ORG, tenant: TENANT_A })

    // Org-pinned API key (matches PARENT_ORG only, no descendant access) must be denied
    const pinnedApiKeyDenied = await isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      recordedParentOrganizationId: PARENT_ORG,
      access: {
        filterOrganizationIds: (candidates) => candidates.filter((c) => c.id === PARENT_ORG).map((c) => c.id),
      },
      isParentAllowed: (parentId) => parentId === PARENT_ORG,
    })
    expect(pinnedApiKeyDenied).toBe(false)

    // Stale recordedParentOrganizationId after org moved to OTHER_ORG branch must be denied
    const movedDeletedChild = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [OTHER_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const movedEm = makeEm([movedDeletedChild])
    const staleParentDenied = await isDeletedOrganizationTargetInScope(movedEm as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      recordedParentOrganizationId: PARENT_ORG,
      access: {
        filterOrganizationIds: (candidates) =>
          candidates.filter((c) => c.id === PARENT_ORG || c.ancestorIds?.includes(PARENT_ORG)).map((c) => c.id),
      },
      isParentAllowed: (parentId) => parentId === PARENT_ORG,
    })
    expect(staleParentDenied).toBe(false)

    const mixedRoleDenied = await isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      recordedParentOrganizationId: PARENT_ORG,
      access: { filterOrganizationIds: () => [] },
      isParentAllowed: (parentId) => parentId === PARENT_ORG,
    })
    expect(mixedRoleDenied).toBe(false)
  })

  it('allows a soft-deleted root organization via direct grant in access.filterOrganizationIds', async () => {
    const deletedRoot = makeOrg(ROOT_ORG, {
      parentId: null,
      ancestorIds: [],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const em = makeEm([deletedRoot])

    const allowed = await isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: ROOT_ORG,
      recordedParentOrganizationId: null,
      access: {
        filterOrganizationIds: (candidates) => candidates.filter((c) => c.id === ROOT_ORG).map((c) => c.id),
      },
      isParentAllowed: () => false,
    })

    expect(allowed).toBe(true)
  })

  it('denies a live (non-deleted) organization or an out-of-scope deleted organization', async () => {
    const liveOrg = makeOrg(CHILD_ORG, { deletedAt: null })
    const deletedOutside = makeOrg(OTHER_ORG, {
      ancestorIds: [ROOT_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const em = makeEm([liveOrg, deletedOutside])

    await expect(isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      recordedParentOrganizationId: PARENT_ORG,
      access: { filterOrganizationIds: (c) => c.map((x) => x.id) },
      isParentAllowed: () => true,
    })).resolves.toBe(false)

    await expect(isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: OTHER_ORG,
      recordedParentOrganizationId: ROOT_ORG,
      access: { filterOrganizationIds: () => [] },
      isParentAllowed: () => false,
    })).resolves.toBe(false)
  })

  it('rejects non-UUID inputs without querying the database and resolves ancestor grants in isOrganizationTargetAuthorizedByFeatureAccess', async () => {
    const childUnderParent = makeOrg(CHILD_ORG, { ancestorIds: [PARENT_ORG], deletedAt: null })
    const em = makeEm([childUnderParent])

    await expect(isDeletedOrganizationTargetInScope(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: '__all__',
      recordedParentOrganizationId: null,
      access: { filterOrganizationIds: (c) => c.map((x) => x.id) },
    })).resolves.toBe(false)
    await expect(isOrganizationTargetAuthorizedByFeatureAccess(em as never, {
      tenantId: 'not-a-uuid',
      targetOrganizationId: CHILD_ORG,
      access: { filterOrganizationIds: (c) => c.map((x) => x.id) },
    })).resolves.toBe(false)
    expect(em.findOne).not.toHaveBeenCalled()

    await expect(isOrganizationTargetAuthorizedByFeatureAccess(em as never, {
      tenantId: TENANT_A,
      targetOrganizationId: CHILD_ORG,
      access: {
        filterOrganizationIds: (candidates) =>
          candidates.filter((c) => c.ancestorIds?.includes(PARENT_ORG)).map((c) => c.id),
      },
    })).resolves.toBe(true)
    expect(em.findOne).toHaveBeenCalledWith(Organization, { id: CHILD_ORG, tenant: TENANT_A })
  })
})

describe('directory.organizations replay authorization', () => {
  const createHandler = commandRegistry.get('directory.organizations.create') as CommandHandler
  const updateHandler = commandRegistry.get('directory.organizations.update') as CommandHandler
  const deleteHandler = commandRegistry.get('directory.organizations.delete') as CommandHandler

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares replayAuthorization with directory.organizations.manage and resolveScope on all 3 commands', () => {
    for (const handler of [createHandler, updateHandler, deleteHandler]) {
      expect(handler.replayAuthorization).toBeDefined()
      expect(handler.replayAuthorization).toMatchObject({
        features: ['directory.organizations.manage'],
      })
      expect(typeof (handler.replayAuthorization as { resolveScope?: unknown }).resolveScope).toBe('function')
      expect(typeof handler.authorizeReplay).toBe('function')
    }
  })

  it('resolveScope sets tenantWide for root-org create and organizationId + recordedParentOrganizationId for child create & update/delete', async () => {
    const parent = makeOrg(PARENT_ORG)
    const deletedChild = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [PARENT_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const deletedRoot = makeOrg(ROOT_ORG, {
      parentId: null,
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const { ctx, em } = makeContext({ orgs: [parent, deletedChild, deletedRoot] })

    const rootCreateScope = await resolveEffectiveReplayScope({
      policy: createHandler.replayAuthorization,
      operation: 'redo',
      ctx,
      em,
      logEntry: {
        resourceId: ROOT_ORG,
        tenantId: TENANT_A,
        commandPayload: {
          undo: { after: { id: ROOT_ORG, tenantId: TENANT_A, name: 'Root', isActive: true, parentId: null, childParents: [] } },
        },
      },
    })
    expect(rootCreateScope).toMatchObject({
      tenantId: TENANT_A,
      organizationId: null,
      isTenantWide: true,
      includeDeletedOrganization: true,
    })

    const childCreateScope = await resolveEffectiveReplayScope({
      policy: createHandler.replayAuthorization,
      operation: 'redo',
      ctx,
      em,
      logEntry: {
        resourceId: CHILD_ORG,
        tenantId: TENANT_A,
        commandPayload: {
          undo: { after: { id: CHILD_ORG, tenantId: TENANT_A, name: 'Child', isActive: true, parentId: PARENT_ORG, childParents: [] } },
        },
      },
    })
    expect(childCreateScope).toMatchObject({
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      isTenantWide: false,
      includeDeletedOrganization: true,
      recordedParentOrganizationId: PARENT_ORG,
    })

    const rootDeleteScope = await resolveEffectiveReplayScope({
      policy: deleteHandler.replayAuthorization,
      operation: 'undo',
      ctx,
      em,
      logEntry: {
        resourceId: ROOT_ORG,
        tenantId: TENANT_A,
        commandPayload: {
          undo: { before: { id: ROOT_ORG, tenantId: TENANT_A, name: 'Root', isActive: true, parentId: null, childParents: [] } },
        },
      },
    })
    expect(rootDeleteScope).toMatchObject({
      tenantId: TENANT_A,
      organizationId: ROOT_ORG,
      isTenantWide: false,
      includeDeletedOrganization: true,
      recordedParentOrganizationId: null,
    })
  })

  it('covers all 4 required undo-delete and redo-create authorization cases consistently across evaluator and authorizeReplay', async () => {
    const parent = makeOrg(PARENT_ORG)
    const other = makeOrg(OTHER_ORG)
    const deletedChild = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [PARENT_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const orgs = [parent, other, deletedChild]

    const deleteLog: CommandUndoLogEntry = {
      id: 'log-del-child',
      commandId: 'directory.organizations.delete',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      commandPayload: {
        undo: {
          before: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: PARENT_ORG,
            childParents: [],
          },
        },
      },
    }
    const createLog: CommandUndoLogEntry = {
      id: 'log-create-child',
      commandId: 'directory.organizations.create',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      commandPayload: {
        undo: {
          after: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: PARENT_ORG,
            childParents: [],
          },
          childrenBefore: [],
        },
      },
    }

    const scenarios = [
      {
        label: '1. superadmin with concrete unrelated org selected (TC-UNDO-001)',
        ctxArgs: { orgs, isSuperAdmin: true, selectedOrganizationId: OTHER_ORG, allowedIds: null },
        expected: true,
      },
      {
        label: '2. unrestricted tenant admin with unrelated org selected (#2398)',
        ctxArgs: { orgs, isSuperAdmin: false, selectedOrganizationId: OTHER_ORG, allowedIds: null, aclOrganizations: null },
        expected: true,
      },
      {
        label: '3. org-restricted manager allowed via recorded parent grant',
        ctxArgs: {
          orgs,
          isSuperAdmin: false,
          selectedOrganizationId: PARENT_ORG,
          allowedIds: [PARENT_ORG],
          aclOrganizations: [PARENT_ORG],
          managedOrganizationIds: [PARENT_ORG],
        },
        expected: true,
      },
      {
        label: '4. org-restricted manager denied outside scope',
        ctxArgs: {
          orgs,
          isSuperAdmin: false,
          selectedOrganizationId: OTHER_ORG,
          allowedIds: [OTHER_ORG],
          aclOrganizations: [OTHER_ORG],
          managedOrganizationIds: [OTHER_ORG],
        },
        expected: false,
      },
    ]

    for (const scenario of scenarios) {
      for (const [handler, operation, logEntry] of [
        [deleteHandler, 'undo', deleteLog] as const,
        [createHandler, 'redo', createLog] as const,
      ]) {
        const { ctx, em, rbacService } = makeContext(scenario.ctxArgs)
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry,
          ctx,
          em,
          rbacService,
        })
        expect(evaluated.allowed).toBe(scenario.expected)
        expect(lockOrganizationHierarchyForTenant).not.toHaveBeenCalled()

        if (scenario.expected) {
          await expect(handler.authorizeReplay!({ operation, input: {}, ctx, logEntry })).resolves.toBeUndefined()
        } else {
          await expect(handler.authorizeReplay!({ operation, input: {}, ctx, logEntry })).rejects.toMatchObject({ status: 403 })
        }
      }
    }
  })

  it('allows directly granted org-restricted manager to undo-delete their own soft-deleted root org', async () => {
    const deletedRoot = makeOrg(ROOT_ORG, {
      parentId: null,
      ancestorIds: [],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const { ctx, em, rbacService } = makeContext({
      orgs: [deletedRoot],
      selectedOrganizationId: ROOT_ORG,
      allowedIds: [],
      aclOrganizations: [ROOT_ORG],
      managedOrganizationIds: [ROOT_ORG],
    })
    const logEntry: CommandUndoLogEntry = {
      id: 'log-del-root',
      commandId: 'directory.organizations.delete',
      resourceId: ROOT_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          before: {
            id: ROOT_ORG,
            tenantId: TENANT_A,
            name: 'Root',
            isActive: true,
            parentId: null,
            childParents: [],
          },
        },
      },
    }

    const evaluated = await evaluateCommandReplayAuthorization({
      handler: deleteHandler,
      operation: 'undo',
      logEntry,
      ctx,
      em,
      rbacService,
    })
    expect(evaluated.allowed).toBe(true)
    await expect(deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry })).resolves.toBeUndefined()
  })

  it('rejects pre-claim authorizeReplay with 403 when snapshot is missing for an unauthorized/restricted caller', async () => {
    const { ctx } = makeContext({
      orgs: [makeOrg(OTHER_ORG)],
      allowedIds: [OTHER_ORG],
      aclOrganizations: [OTHER_ORG],
      managedOrganizationIds: [OTHER_ORG],
    })
    const emptyLog: CommandUndoLogEntry = {
      id: 'log-empty',
      commandId: 'directory.organizations.delete',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      commandPayload: {},
    }

    await expect(
      deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: emptyLog }),
    ).rejects.toMatchObject({ status: 403 })

    const foreignLog: CommandUndoLogEntry = {
      id: 'log-foreign',
      commandId: 'directory.organizations.update',
      resourceId: CHILD_ORG,
      tenantId: TENANT_B,
      commandPayload: {},
    }
    await expect(
      updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: foreignLog }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('keeps tenantWide: true on root-org create resolveScope even when liveRow was later reparented', async () => {
    const reparentedRoot = makeOrg(ROOT_ORG, { parentId: PARENT_ORG })
    const { ctx, em } = makeContext({
      orgs: [reparentedRoot],
      allowedIds: null,
      aclOrganizations: null,
    })
    const createRootLog: CommandUndoLogEntry = {
      id: 'log-root-reparented',
      commandId: 'directory.organizations.create',
      resourceId: ROOT_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          after: {
            id: ROOT_ORG,
            tenantId: TENANT_A,
            name: 'Root Org',
            parentId: null,
            childParents: [],
          },
        },
      },
    }
    const resolved = await resolveEffectiveReplayScope({
      policy: createHandler.replayAuthorization,
      operation: 'undo',
      ctx,
      logEntry: createRootLog,
      em,
    })
    expect(resolved.isTenantWide).toBe(true)
    expect(resolved.organizationId).toBeNull()
    expect(resolved.targetDeleted).toBe(false)

    const forkSpy = em.fork as jest.Mock
    forkSpy.mockClear()
    const evaluated = await evaluateCommandReplayAuthorization({
      handler: createHandler,
      operation: 'undo',
      logEntry: createRootLog,
      ctx,
      em,
    })
    expect(evaluated.allowed).toBe(true)
    expect(forkSpy).not.toHaveBeenCalled()
  })

  it('handles create redo snapshotAfter fallback without childParents and checks parent scope on delete redo', async () => {
    const child = makeOrg(CHILD_ORG, { parentId: PARENT_ORG })
    const parent = makeOrg(PARENT_ORG)
    const { ctx: childOnlyCtx } = makeContext({
      orgs: [child, parent],
      allowedIds: [CHILD_ORG],
      aclOrganizations: [CHILD_ORG],
      managedOrganizationIds: [CHILD_ORG],
    })
    const deleteLog: CommandUndoLogEntry = {
      id: 'log-del-redo-parent',
      commandId: 'directory.organizations.delete',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          before: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            parentId: PARENT_ORG,
            childParents: [],
          },
        },
      },
    }
    await expect(
      deleteHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: childOnlyCtx, logEntry: deleteLog }),
    ).rejects.toMatchObject({ status: 403 })

    const { ctx: fullCtx } = makeContext({
      orgs: [child, parent],
      allowedIds: null,
      aclOrganizations: null,
    })
    const snapshotAfterOnlyLog: CommandUndoLogEntry = {
      id: 'log-create-redo-view-snap',
      commandId: 'directory.organizations.create',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      snapshotAfter: {
        id: CHILD_ORG,
        tenantId: TENANT_A,
        name: 'Child',
        parentId: PARENT_ORG,
        childIds: [],
      } as never,
      commandPayload: {},
    }
    await expect(
      createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx: fullCtx, logEntry: snapshotAfterOnlyLog }),
    ).resolves.toBeUndefined()
  })

  it('allows org-restricted manager to redo name-only update after a historical child is soft-deleted or moved out of scope', async () => {
    const parent = makeOrg(PARENT_ORG)
    const deletedHistoricalChild = makeOrg(CHILD_ORG, {
      parentId: null,
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const movedHistoricalChild = makeOrg(OTHER_ORG, {
      parentId: ROOT_ORG,
      deletedAt: null,
    })
    const { ctx } = makeContext({
      orgs: [parent, deletedHistoricalChild, movedHistoricalChild],
      allowedIds: [PARENT_ORG],
      aclOrganizations: [PARENT_ORG],
      managedOrganizationIds: [PARENT_ORG],
    })
    const nameOnlyUpdateLog: CommandUndoLogEntry = {
      id: 'log-update-name-only',
      commandId: 'directory.organizations.update',
      resourceId: PARENT_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        __redoInput: { id: PARENT_ORG, name: 'Renamed Parent' },
        undo: {
          before: {
            id: PARENT_ORG,
            tenantId: TENANT_A,
            name: 'Original Parent',
            parentId: null,
            childParents: [
              { childId: CHILD_ORG, parentId: PARENT_ORG },
              { childId: OTHER_ORG, parentId: PARENT_ORG },
            ],
          },
          after: {
            id: PARENT_ORG,
            tenantId: TENANT_A,
            name: 'Renamed Parent',
            parentId: null,
            childParents: [
              { childId: CHILD_ORG, parentId: PARENT_ORG },
              { childId: OTHER_ORG, parentId: PARENT_ORG },
            ],
          },
        },
      },
    }

    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: { id: PARENT_ORG, name: 'Renamed Parent' },
        ctx,
        logEntry: nameOnlyUpdateLog,
      }),
    ).resolves.toBeUndefined()

    // Also succeeds when input is omitted and resolved from commandPayload.__redoInput
    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: {},
        ctx,
        logEntry: nameOnlyUpdateLog,
      }),
    ).resolves.toBeUndefined()
  })

  it('allows org-restricted manager to redo delete after a historical child is soft-deleted or moved out of scope', async () => {
    const target = makeOrg(PARENT_ORG, { parentId: null })
    const deletedHistoricalChild = makeOrg(CHILD_ORG, {
      parentId: null,
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
    })
    const movedHistoricalChild = makeOrg(OTHER_ORG, {
      parentId: ROOT_ORG,
      deletedAt: null,
    })
    const { ctx } = makeContext({
      orgs: [target, deletedHistoricalChild, movedHistoricalChild],
      allowedIds: [PARENT_ORG],
      aclOrganizations: [PARENT_ORG],
      managedOrganizationIds: [PARENT_ORG],
    })
    const deleteLog: CommandUndoLogEntry = {
      id: 'log-delete-historical-children',
      commandId: 'directory.organizations.delete',
      resourceId: PARENT_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          before: {
            id: PARENT_ORG,
            tenantId: TENANT_A,
            name: 'Parent',
            parentId: null,
            childParents: [
              { childId: CHILD_ORG, parentId: PARENT_ORG },
              { childId: OTHER_ORG, parentId: PARENT_ORG },
            ],
          },
        },
      },
    }

    await expect(
      deleteHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx, logEntry: deleteLog }),
    ).resolves.toBeUndefined()
  })

  it('denies org-restricted manager redoing update that changes parentId or childIds to an out-of-scope organization', async () => {
    const parent = makeOrg(PARENT_ORG, { parentId: null })
    const child = makeOrg(CHILD_ORG, { parentId: PARENT_ORG })
    const outOfScopeOrg = makeOrg(OTHER_ORG, { parentId: null })
    const { ctx } = makeContext({
      orgs: [parent, child, outOfScopeOrg],
      allowedIds: [PARENT_ORG, CHILD_ORG],
      aclOrganizations: [PARENT_ORG, CHILD_ORG],
      managedOrganizationIds: [PARENT_ORG, CHILD_ORG],
    })
    const baseUpdateLog: CommandUndoLogEntry = {
      id: 'log-update-hierarchy-redo',
      commandId: 'directory.organizations.update',
      resourceId: PARENT_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          before: {
            id: PARENT_ORG,
            tenantId: TENANT_A,
            name: 'Parent',
            parentId: null,
            childParents: [{ childId: CHILD_ORG, parentId: PARENT_ORG }],
          },
          after: {
            id: PARENT_ORG,
            tenantId: TENANT_A,
            name: 'Parent',
            parentId: null,
            childParents: [{ childId: CHILD_ORG, parentId: PARENT_ORG }],
          },
        },
      },
    }

    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: { id: PARENT_ORG, parentId: OTHER_ORG },
        ctx,
        logEntry: baseUpdateLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      updateHandler.authorizeReplay!({
        operation: 'redo',
        input: { id: PARENT_ORG, childIds: [CHILD_ORG, OTHER_ORG] },
        ctx,
        logEntry: baseUpdateLog,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('does not bypass org-hierarchy or tenant checks when ctx.systemActor is true alongside non-null ctx.auth', async () => {
    const otherOrg = makeOrg(OTHER_ORG, { parentId: null })
    const foreignOrg = makeOrg(CHILD_ORG, { tenant: { id: TENANT_B }, parentId: null })
    const { ctx } = makeContext({
      orgs: [makeOrg(PARENT_ORG), otherOrg, foreignOrg],
      allowedIds: [PARENT_ORG],
      aclOrganizations: [PARENT_ORG],
      managedOrganizationIds: [PARENT_ORG],
    })
    ctx.systemActor = true

    const outOfScopeLog: CommandUndoLogEntry = {
      id: 'log-system-actor-with-auth-org',
      commandId: 'directory.organizations.update',
      resourceId: OTHER_ORG,
      tenantId: TENANT_A,
      commandPayload: {
        undo: {
          before: {
            id: OTHER_ORG,
            tenantId: TENANT_A,
            name: 'Other',
            parentId: null,
            childParents: [],
          },
          after: {
            id: OTHER_ORG,
            tenantId: TENANT_A,
            name: 'Other Renamed',
            parentId: null,
            childParents: [],
          },
        },
      },
    }
    const foreignTenantLog: CommandUndoLogEntry = {
      id: 'log-system-actor-with-auth-tenant',
      commandId: 'directory.organizations.delete',
      resourceId: CHILD_ORG,
      tenantId: TENANT_B,
      commandPayload: {
        undo: {
          before: {
            id: CHILD_ORG,
            tenantId: TENANT_B,
            name: 'Foreign',
            parentId: null,
            childParents: [],
          },
        },
      },
    }

    // resolveLockedOrganizationActorScope via authorizeReplay must NOT bypass checks
    await expect(
      updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: outOfScopeLog }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: foreignTenantLog }),
    ).rejects.toMatchObject({ status: 403 })

    // resolveOrganizationActorScope via prepare must NOT bypass org-hierarchy or tenant checks
    await expect(
      updateHandler.prepare!({ id: OTHER_ORG, name: 'Hijacked' }, ctx),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      deleteHandler.prepare!({ body: { id: CHILD_ORG }, query: {} }, ctx),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('denies stale recordedParentOrganizationId on update undo and create redo when a soft-deleted org moved to another branch', async () => {
    const branchA = makeOrg(PARENT_ORG)
    const branchB = makeOrg(OTHER_ORG)
    const movedDeletedOrg = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [OTHER_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
      isActive: false,
    })
    const { ctx, em, rbacService } = makeContext({
      orgs: [branchA, branchB, movedDeletedOrg],
      selectedOrganizationId: PARENT_ORG,
      allowedIds: [PARENT_ORG],
      aclOrganizations: [PARENT_ORG],
      managedOrganizationIds: [PARENT_ORG],
    })

    const moveUpdateLog: CommandUndoLogEntry = {
      id: 'log-moved-update',
      commandId: 'directory.organizations.update',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      commandPayload: {
        undo: {
          before: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: PARENT_ORG,
            childParents: [],
          },
          after: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: OTHER_ORG,
            childParents: [],
          },
        },
      },
    }
    const oldCreateLog: CommandUndoLogEntry = {
      id: 'log-old-create',
      commandId: 'directory.organizations.create',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      commandPayload: {
        undo: {
          after: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: PARENT_ORG,
            childParents: [],
          },
          childrenBefore: [],
        },
      },
    }

    const updateScope = await resolveEffectiveReplayScope({
      policy: updateHandler.replayAuthorization,
      operation: 'undo',
      ctx,
      em,
      logEntry: moveUpdateLog,
    })
    expect(updateScope.recordedParentOrganizationId).toBeNull()

    const createScope = await resolveEffectiveReplayScope({
      policy: createHandler.replayAuthorization,
      operation: 'redo',
      ctx,
      em,
      logEntry: oldCreateLog,
    })
    expect(createScope.recordedParentOrganizationId).toBeNull()

    expect((await evaluateCommandReplayAuthorization({
      handler: updateHandler,
      operation: 'undo',
      logEntry: moveUpdateLog,
      ctx,
      em,
      rbacService,
    })).allowed).toBe(false)
    await expect(
      updateHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: moveUpdateLog }),
    ).rejects.toMatchObject({ status: 403 })

    expect((await evaluateCommandReplayAuthorization({
      handler: createHandler,
      operation: 'redo',
      logEntry: oldCreateLog,
      ctx,
      em,
      rbacService,
    })).allowed).toBe(false)
    await expect(
      createHandler.authorizeReplay!({ operation: 'redo', input: {}, ctx, logEntry: oldCreateLog }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('denies org-pinned API key in authorizeReplay for soft-deleted child under its pinned parent organization', async () => {
    const parent = makeOrg(PARENT_ORG)
    const deletedChild = makeOrg(CHILD_ORG, {
      parentId: null,
      ancestorIds: [PARENT_ORG],
      deletedAt: new Date('2026-10-01T00:00:00.000Z'),
      isActive: false,
    })
    const { ctx, em, rbacService } = makeContext({
      orgs: [parent, deletedChild],
      selectedOrganizationId: PARENT_ORG,
      allowedIds: [PARENT_ORG],
      aclOrganizations: [PARENT_ORG],
      managedOrganizationIds: [PARENT_ORG],
    })
    // Simulate org-pinned API key: filterOrganizationIds matches ONLY PARENT_ORG (no descendant inheritance)
    rbacService.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (candidates: readonly { id: string }[]) =>
        candidates.filter((c) => c.id === PARENT_ORG).map((c) => c.id),
    })
    ctx.auth = {
      ...ctx.auth!,
      sub: 'api_key:99999999-9999-4999-8999-999999999999',
      orgId: PARENT_ORG,
      isApiKey: true,
    } as CommandRuntimeContext['auth']

    const deleteLog: CommandUndoLogEntry = {
      id: 'log-del-child-api-key',
      commandId: 'directory.organizations.delete',
      resourceId: CHILD_ORG,
      tenantId: TENANT_A,
      organizationId: CHILD_ORG,
      commandPayload: {
        undo: {
          before: {
            id: CHILD_ORG,
            tenantId: TENANT_A,
            name: 'Child',
            isActive: true,
            parentId: PARENT_ORG,
            childParents: [],
          },
        },
      },
    }

    expect((await evaluateCommandReplayAuthorization({
      handler: deleteHandler,
      operation: 'undo',
      logEntry: deleteLog,
      ctx,
      em,
      rbacService,
    })).allowed).toBe(false)
    await expect(
      deleteHandler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry: deleteLog }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
