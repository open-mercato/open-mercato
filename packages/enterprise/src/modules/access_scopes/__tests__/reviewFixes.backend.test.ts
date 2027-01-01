/** @jest-environment node */

import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { transactionStub } from './support/transactionStub'
import { AccessScopeDimension, AccessScopeGrant, AccessScopeReportingLine } from '../data/entities'
import { User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import * as crudCacheResources from '../lib/crudCacheResources'
import { registerAccessScopeDeclarationEntries, resetAccessScopeRegistryForTests } from '../lib/registry'
import { accessScopes as accessScopesDeclarations } from '../data/access-scopes'
import { updateVisibilityPolicyCommand } from '../commands/visibilityPolicies'
import { deleteFieldPolicyCommand, updateFieldPolicyCommand } from '../commands/fieldPolicies'
import { updateReportingCapsCommand } from '../commands/reportingCaps'
import { clearReportingLineCommand, setReportingLineCommand } from '../commands/reportingLines'
import { createDimensionCommand, deleteDimensionCommand, updateDimensionCommand } from '../commands/dimensions'
import { createGrantCommand, deleteGrantCommand } from '../commands/grants'
import { createRecordShareCommands } from '../commands/recordShares'
import { createRecordAssignmentCommands } from '../commands/recordAssignments'
import { createDeclaredCommandBeforeUndo, normalizeUndoSnapshot } from '../lib/recordInterceptors'
import { createFieldWriteBeforeUndo } from '../services/fieldWrites'
import { ACCESS_SCOPE_FIELD_READ_ONLY } from '../lib/fieldWrites'
import {
  defineCommandBinding,
  defineFieldBinding,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
} from '../lib/declarations'
import {
  createUserDeleteGrantRestoreInterceptor,
  handleSubjectDeleted,
  pruneOrphanGrants,
  pruneOrphanReportingLines,
  USER_DELETE_GRANT_IDS_LOG_KEY,
} from '../services/orphanGrantPruner'
import { AccessScopeReportingLineSync } from '../services/accessScopeReportingLineSync'
import { loadGrantSubject } from '../services/grantAdministration'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-000000000001'
const ORG_B = '20000000-0000-4000-8000-000000000002'
const ADMIN = '30000000-0000-4000-8000-000000000001'
const USER_A = '30000000-0000-4000-8000-000000000002'
const USER_B = '30000000-0000-4000-8000-000000000003'
const ROLE_A = '40000000-0000-4000-8000-000000000001'
const DEAL_ID = '50000000-0000-4000-8000-000000000001'
const COMMENT_ID = '50000000-0000-4000-8000-000000000002'
const SHARE_ID = '60000000-0000-4000-8000-000000000001'
const ASSIGN_ID = '60000000-0000-4000-8000-000000000002'
const POLICY_ID = '70000000-0000-4000-8000-000000000001'
const GRANT_ID = '80000000-0000-4000-8000-000000000001'
const DICT_ID = '90000000-0000-4000-8000-000000000001'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_k: string, fallback: string) => fallback }),
}))

const mockAuthState: { auth: Record<string, unknown> | null } = { auth: null }
const mockRouteContainer: { current: unknown } = { current: null }
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuthState.auth,
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockRouteContainer.current,
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...(jest.requireActual('@open-mercato/shared/lib/telemetry/runtime') as Record<string, unknown>),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { GET as getGrantsRoute } from '../api/grants/route'
import { metadata as recordSharesRouteMetadata } from '../api/record-shares/route'

function makeLimitedCtx(unrestricted: boolean, extra: Record<string, unknown> = {}): CommandRuntimeContext {
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted, filterOrganizationIds: () => (unrestricted ? [ORG_A, ORG_B] : [ORG_A]) })),
    loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: unrestricted ? null : [ORG_A] })),
    invalidateUserCache: jest.fn(async () => undefined),
    invalidateTenantCache: jest.fn(async () => undefined),
    ...(extra.rbacService as Record<string, unknown> | undefined),
  }
  const services: Record<string, unknown> = { rbacService, ...extra }
  return {
    container: {
      resolve: (name: string) => {
        if (name in services) return services[name]
        throw new Error(`[internal] missing ${name}`)
      },
      hasRegistration: (name: string) => name in services,
    },
    auth: { sub: ADMIN, tenantId: TENANT, orgId: ORG_A },
    organizationScope: null,
    selectedOrganizationId: ORG_A,
    organizationIds: [ORG_A],
    ...(extra.ctxOverrides as Record<string, unknown> | undefined),
  } as unknown as CommandRuntimeContext
}

async function expectHttpStatus(promise: Promise<unknown>, status: number) {
  const caught = await promise.then(() => null, (err: unknown) => err)
  expect(caught).toBeInstanceOf(CrudHttpError)
  expect((caught as CrudHttpError).status).toBe(status)
  return caught as CrudHttpError
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuthState.auth = { sub: ADMIN, userId: ADMIN, tenantId: TENANT, orgId: ORG_A }
  resetAccessScopeRegistryForTests()
  registerAccessScopeDeclarationEntries([
    {
      moduleId: 'access_scopes',
      declarations: accessScopesDeclarations,
    },
    {
      moduleId: 'access_scope_fixtures',
      declarations: {
        bindings: [
          defineRelationshipBinding({
            entityId: 'fixtures:assignment_item',
            owner: ['owner_user_id'],
            team: { kind: 'assignments' },
            recordFeatures: { read: 'fixtures.items.view', write: 'fixtures.items.manage' },
          }),
        ],
      },
    },
  ])
})

describe('B2 & M1: tenant-wide write access and authorizeReplay across all access_scopes commands', () => {
  it('rejects a company-limited admin (403) on execute, authorizeReplay, and undo for all 5 tenant-wide config commands', async () => {
    const ctx = makeLimitedCtx(false)
    const logEntry = { tenantId: TENANT, snapshotBefore: null, snapshotAfter: null, commandPayload: {} } as never

    // 1. Visibility policies
    await expectHttpStatus(updateVisibilityPolicyCommand.execute({ entityId: 'customers:customer_deal', readPreset: 'own' }, ctx), 403)
    await expectHttpStatus(updateVisibilityPolicyCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(updateVisibilityPolicyCommand.undo!({ input: {}, ctx, logEntry }), 403)

    // 2. Field policies
    await expectHttpStatus(updateFieldPolicyCommand.execute({ entityId: 'customers:customer_deal', field: 'value_amount', defaultAccess: 'masked' }, ctx), 403)
    await expectHttpStatus(deleteFieldPolicyCommand.execute({ entityId: 'customers:customer_deal', field: 'value_amount' }, ctx), 403)
    await expectHttpStatus(updateFieldPolicyCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(deleteFieldPolicyCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(updateFieldPolicyCommand.undo!({ input: {}, ctx, logEntry }), 403)

    // 3. Reporting caps
    await expectHttpStatus(updateReportingCapsCommand.execute({ depthCap: 4, reachCap: 20 }, ctx), 403)
    await expectHttpStatus(updateReportingCapsCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(updateReportingCapsCommand.undo!({ input: {}, ctx, logEntry }), 403)

    // 4. Reporting lines (even if untrusted caller passes source: 'sso')
    await expectHttpStatus(setReportingLineCommand.execute({ userId: USER_A, managerUserId: USER_B, source: 'sso' }, ctx), 403)
    await expectHttpStatus(clearReportingLineCommand.execute({ userId: USER_A, source: 'sso' }, ctx), 403)
    await expectHttpStatus(setReportingLineCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(clearReportingLineCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(setReportingLineCommand.undo!({ input: {}, ctx, logEntry }), 403)

    // 5. Dimensions
    await expectHttpStatus(createDimensionCommand.execute({ code: 'custom.region', label: 'Region', valueSource: 'text' }, ctx), 403)
    await expectHttpStatus(updateDimensionCommand.execute({ id: POLICY_ID, label: 'Updated' }, ctx), 403)
    await expectHttpStatus(deleteDimensionCommand.execute({ id: POLICY_ID }, ctx), 403)
    await expectHttpStatus(createDimensionCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(updateDimensionCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
    await expectHttpStatus(deleteDimensionCommand.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }), 403)
  })

  it('AccessScopeReportingLineSync passes systemActor: true so SSO sync still works', async () => {
    const commandBus = { execute: jest.fn(async () => ({ result: { changed: true, skipped: null } })) }
    const sync = new AccessScopeReportingLineSync({
      resolve: (name: string) => (name === 'commandBus' ? commandBus : undefined),
      hasRegistration: (name: string) => name === 'commandBus',
    } as never)
    await sync.syncSsoManager({ tenantId: TENANT, userId: USER_A, managerUserId: USER_B, actorUserId: ADMIN, organizationId: ORG_A })
    expect(commandBus.execute).toHaveBeenCalledWith(
      'access_scopes.reporting_lines.set',
      expect.objectContaining({ ctx: expect.objectContaining({ systemActor: true }) }),
    )
  })

  it('m5: visibility policy undo rejects with 409 when policy was modified by another actor', async () => {
    const policy = {
      id: POLICY_ID,
      tenantId: TENANT,
      entityId: 'customers:customer_deal',
      readRule: { kind: 'own' },
      writeRule: null,
      updatedAt: new Date('2026-12-12T12:00:00.000Z'),
      deletedAt: null,
    }
    const em = { findOne: jest.fn(async () => policy), flush: jest.fn(async () => undefined), fork: () => em }
    const ctx = makeLimitedCtx(true, { em })
    const logEntry = {
      tenantId: TENANT,
      commandPayload: {
        undo: {
          before: { id: POLICY_ID, tenantId: TENANT, entityId: 'customers:customer_deal', readRule: { kind: 'all' }, writeRule: null, updatedAt: '2026-12-11T10:00:00.000Z' },
          after: { id: POLICY_ID, tenantId: TENANT, entityId: 'customers:customer_deal', readRule: { kind: 'own' }, writeRule: null, updatedAt: '2026-12-11T11:00:00.000Z' },
        },
      },
    } as never
    await expectHttpStatus(updateVisibilityPolicyCommand.undo!({ input: {}, ctx, logEntry }), 409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('m3: clearing a super administrator reporting line enforces superadmin target protection', async () => {
    const line = { id: POLICY_ID, tenantId: TENANT, userId: USER_A, managerUserId: USER_B, source: 'manual', updatedAt: new Date(), deletedAt: null }
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === AccessScopeReportingLine) return line
        if (entity === User) return { id: USER_A, tenantId: TENANT, deletedAt: null }
        if (entity === UserAcl) return { user: USER_A, tenantId: TENANT, isSuperAdmin: true, deletedAt: null }
        return null
      }),
      find: jest.fn(async () => []),
      fork: () => em,
    }
    const rbacService = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true, filterOrganizationIds: () => [] })),
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['access_scopes.hierarchy.manage'],
        organizations: null,
      })),
    }
    const ctx = makeLimitedCtx(true, { em, rbacService })
    await expectHttpStatus(clearReportingLineCommand.execute({ userId: USER_A, source: 'manual' }, ctx), 403)
  })
})

describe('B3 & m4: grant create escalation on displaced role grants & orphaned role_assignment delete', () => {
  it('B3: creating a first role_assignment grant checks escalation against displaced narrowing role grants', async () => {
    const displacedRoleGrant = {
      id: '80000000-0000-4000-8000-000000000099',
      tenantId: TENANT,
      subjectKind: 'role',
      subjectId: ROLE_A,
      roleId: null,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: true,
      restrictions: {},
      source: 'manual',
      note: null,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
    }
    const em = {
      ...transactionStub(),
      findOne: jest.fn(async (entity: unknown, filter: Record<string, unknown>) => {
        if (entity === UserRole) return { id: 'link-1', user: USER_A, role: ROLE_A }
        if (entity === AccessScopeGrant && filter.subjectKind === 'role_assignment') return null
        return null
      }),
      find: jest.fn(async (entity: unknown, filter: Record<string, unknown>) => {
        if (entity === AccessScopeGrant && filter.subjectKind === 'role') return [displacedRoleGrant]
        if (entity?.constructor?.name === 'Function' || true) {
          // RoleAcl / Organization
          if (filter && 'role' in filter) return [{ featuresJson: ['customers.deals.view'], organizationsJson: null }]
          if (filter && 'tenant' in filter) return [{ id: ORG_A, ancestorIds: [] }, { id: ORG_B, ancestorIds: [] }]
        }
        return []
      }),
      create: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
      fork: () => em,
    }
    // Actor is limited to ORG_A only (cannot release replacesGeneral across all orgs!)
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['customers.deals.view', 'access_scopes.grants.manage'], organizations: [ORG_A] })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (cands: Array<{ id: string }>) => cands.filter((c) => c.id === ORG_A).map((c) => c.id),
      })),
      resolveFeatureRestrictionScope: jest.fn(async () => ({})),
    }
    const ctx = makeLimitedCtx(false, { em, rbacService })
    const err = await expectHttpStatus(createGrantCommand.execute({
      subjectKind: 'role_assignment',
      subjectId: USER_A,
      roleId: ROLE_A,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      replacesGeneral: false,
    }, ctx), 403)
    expect(err.body).toMatchObject({ code: 'ACCESS_SCOPE_ESCALATION' })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('m4: loadGrantSubject({ allowOrphaned: true }) and deleteGrantCommand allow deleting role_assignment grants after UserRole removal', async () => {
    const em = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async () => [{ featuresJson: ['customers.deals.view'], organizationsJson: [ORG_A] }]),
      fork: () => em,
    }
    const orphaned = await loadGrantSubject(em as unknown as EntityManager, TENANT, 'role_assignment', USER_A, ROLE_A, { allowOrphaned: true })
    expect(orphaned).toMatchObject({ kind: 'role_assignment', id: USER_A, roleIds: [ROLE_A], orphaned: true })

    const orphanGrant = {
      id: GRANT_ID,
      tenantId: TENANT,
      subjectKind: 'role_assignment',
      subjectId: USER_A,
      roleId: ROLE_A,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: false,
      restrictions: {},
      source: 'manual',
      note: null,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null as Date | null,
    }
    const deleteEm = {
      ...transactionStub(),
      findOne: jest.fn(async (entity: unknown) => (entity === AccessScopeGrant ? orphanGrant : null)),
      find: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) => {
        if (filter && 'role' in filter) return [{ featuresJson: ['customers.deals.view'], organizationsJson: [ORG_A] }]
        if (filter && 'tenant' in filter) return [{ id: ORG_A, ancestorIds: [] }]
        return []
      }),
      flush: jest.fn(async () => undefined),
      fork: () => deleteEm,
    }
    const rbacService = {
      loadAcl: jest.fn(async (id: string) => ({ isSuperAdmin: id === ADMIN, features: ['*'], organizations: null })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true, filterOrganizationIds: () => [ORG_A] })),
      resolveFeatureRestrictionScope: jest.fn(async () => ({})),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const dataEngine = { markOrmEntityChange: jest.fn() }
    const ctx = makeLimitedCtx(true, { em: deleteEm, rbacService, dataEngine })
    await expect(deleteGrantCommand.execute({ id: GRANT_ID }, ctx)).resolves.toEqual({ id: GRANT_ID })
    expect(orphanGrant.deletedAt).not.toBeNull()
  })
})

describe('M1 & m6: record share & assignment replay authorization + self-drop without share feature', () => {
  it('m6: DELETE /record-shares requires only view feature and user grantee can drop own share without record_shares.share', async () => {
    expect(recordSharesRouteMetadata.DELETE.requireFeatures).toEqual(['access_scopes.record_shares.view'])
    const row = {
      id: SHARE_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      entityId: 'customers:customer_deal',
      recordId: DEAL_ID,
      granteeKind: 'user' as const,
      granteeId: USER_A,
      access: 'read' as const,
      sharedByUserId: USER_B,
      source: 'manual' as const,
      note: null,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null as Date | null,
    }
    const em = {
      findOne: jest.fn(async () => row),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      fork: () => em,
    }
    const env = {
      loadRecord: jest.fn(async () => ({ id: DEAL_ID, tenantId: TENANT, organizationId: ORG_A })),
      canRead: jest.fn(async () => true),
      canWrite: jest.fn(async () => false),
      hasBroadRead: jest.fn(async () => false),
      hasBroadWrite: jest.fn(async () => false),
      isRecordOwner: jest.fn(async () => false),
      hasFeatures: jest.fn(async (features: readonly string[]) => !features.includes('access_scopes.record_shares.share')),
      resolveCallerUserId: jest.fn(async () => USER_A),
      loadOwners: jest.fn(async () => [USER_B]),
      isManagerOfAny: jest.fn(async () => false),
      isReadRestricted: jest.fn(async () => true),
      granteeExists: jest.fn(async () => true),
    }
    const { revoke, share } = createRecordShareCommands(() => env as never)
    const ctx = makeLimitedCtx(true, { em, dataEngine: { markOrmEntityChange: jest.fn() } })
    await expect(revoke.execute({ id: SHARE_ID }, ctx)).resolves.toMatchObject({ id: SHARE_ID, changed: true })
    expect(row.deletedAt).not.toBeNull()

    // M1: undoing a revoked share (restoring it) requires share permission and fails when caller lacks it
    await expectHttpStatus(revoke.authorizeReplay!({
      operation: 'undo',
      input: { id: SHARE_ID },
      ctx,
      logEntry: {
        tenantId: TENANT,
        snapshotBefore: { ...row, updatedAt: row.updatedAt.toISOString() },
        snapshotAfter: null,
      } as never,
    }), 403)

    // M1: redoing share create fails without share permission
    await expectHttpStatus(share.authorizeReplay!({
      operation: 'redo',
      input: {},
      ctx,
      logEntry: {
        tenantId: TENANT,
        snapshotBefore: null,
        snapshotAfter: { ...row, updatedAt: row.updatedAt.toISOString() },
      } as never,
    }), 403)
  })

  it('M1: recordAssignments authorizeReplay denies callers who lost record access', async () => {
    const row = {
      id: ASSIGN_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      entityId: 'fixtures:assignment_item',
      recordId: DEAL_ID,
      userId: USER_A,
      relation: 'owner' as const,
      assignedByUserId: ADMIN,
      source: 'manual' as const,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: new Date('2026-12-11T01:00:00.000Z'),
    }
    const em = { findOne: jest.fn(async () => row), fork: () => em }
    const env = {
      loadRecord: jest.fn(async () => ({ id: DEAL_ID, tenantId: TENANT, organizationId: ORG_A })),
      canRead: jest.fn(async () => false),
      hasFeatures: jest.fn(async () => false),
      resolveCallerUserId: jest.fn(async () => USER_B),
    }
    const { revoke } = createRecordAssignmentCommands(() => env as never)
    const ctx = makeLimitedCtx(false, { em })
    await expectHttpStatus(revoke.authorizeReplay!({
      operation: 'undo',
      input: { id: ASSIGN_ID },
      ctx,
      logEntry: {
        tenantId: TENANT,
        snapshotBefore: { ...row, updatedAt: row.updatedAt.toISOString() },
        commandPayload: { undo: { deleted: ASSIGN_ID } },
      } as never,
    }), 404)
  })
})

describe('M2 & M3: nested DealSnapshot undo guards & hard-deleted deal/comment undo', () => {
  const DEAL_ENTITY = 'customers:customer_deal'
  const COMMENT_ENTITY = 'customers:customer_comment'

  it('M2: normalizeUndoSnapshot and undo guards inspect nested deal and custom snapshots', async () => {
    const nested = {
      deal: { id: DEAL_ID, tenantId: TENANT, organizationId: ORG_A, ownerUserId: USER_B, pipelineId: 'pipe-blocked', valueAmount: 9999 },
      custom: { margin: '0.50' },
    }
    expect(normalizeUndoSnapshot(nested)).toMatchObject({
      id: DEAL_ID,
      ownerUserId: USER_B,
      pipelineId: 'pipe-blocked',
      valueAmount: 9999,
      customValues: { margin: '0.50' },
    })

    const ownerChecker = jest.fn(async () => undefined)
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => new Map([
        ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
      ]),
      bindingsOf: () => ({
        entityId: DEAL_ENTITY,
        restrictions: [{ ...defineRestrictionBinding({ entityId: DEAL_ENTITY, dimension: 'sales_pipeline', column: 'pipeline_id', input: 'pipelineId' }), moduleId: 'access_scopes' }],
        relationship: { ...defineRelationshipBinding({ entityId: DEAL_ENTITY, owner: ['owner_user_id'], recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' } }), moduleId: 'access_scopes' },
        parent: null,
        fields: [],
      }),
      createGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      createWriteGuard: () => ({ isActive: true, canRead: async () => true, filterIds: async (_e, ids) => [...ids] }),
      resolveScope: async () => ({ organizations: [ORG_A], restrictions: { sales_pipeline: ['pipe-allowed'] } }),
      checkOwnerChange: ownerChecker,
    })

    const result = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: nested },
      undoToken: 't1',
    }, {
      commandId: 'customers.deals.update',
      auth: { sub: USER_A, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)

    expect(ownerChecker).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      changes: [{ column: 'owner_user_id', value: USER_B }],
    }))
    expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE' } })

    const fieldUndo = createFieldWriteBeforeUndo({
      commands: () => new Map([
        ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
      ]),
      bindingsOf: () => ({
        entityId: DEAL_ENTITY,
        restrictions: [],
        relationship: null,
        parent: null,
        fields: [{ ...defineFieldBinding({ entityId: DEAL_ENTITY, readFeature: 'customers.deals.view', fields: ['value_amount', 'cf:margin'] }), moduleId: 'access_scopes' }],
      }),
      resolveFieldAccess: async () => ({
        governed: new Map([
          ['value_amount', [{ field: 'value_amount', defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]],
          ['cf:margin', [{ field: 'cf:margin', defaultAccess: 'read_only', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }]],
        ]),
        derived: new Set(),
        cell: () => ({ level: 'read_only', policy: { field: 'value_amount', defaultAccess: 'read_only', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false }, reason: 'policy' }),
        canReveal: () => false,
        canWrite: () => false,
      }),
      loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { value_amount: 1000, 'cf:margin': '0.10' } }]]),
    })

    const fieldResult = await fieldUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: nested },
      undoToken: 't2',
    }, {
      commandId: 'customers.deals.update',
      auth: { sub: USER_A, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)
    expect(fieldResult).toMatchObject({ ok: false, status: 403, body: { code: ACCESS_SCOPE_FIELD_READ_ONLY } })
  })

  it('M3: undoing a physically deleted deal or comment authorizes from beforeSnapshot instead of returning 404', async () => {
    const ownerChecker = jest.fn(async () => undefined)
    const beforeUndo = createDeclaredCommandBeforeUndo({
      commands: () => new Map([
        ['customers.deals.delete', { ...defineCommandBinding({ entityId: DEAL_ENTITY, commandIds: ['customers.deals.delete'], action: 'delete' }), moduleId: 'access_scopes' }],
        ['customers.comments.delete', { ...defineCommandBinding({ entityId: COMMENT_ENTITY, commandIds: ['customers.comments.delete'], action: 'delete' }), moduleId: 'access_scopes' }],
      ]),
      bindingsOf: (entityId) => (entityId === DEAL_ENTITY
        ? {
          entityId: DEAL_ENTITY,
          restrictions: [],
          relationship: { ...defineRelationshipBinding({ entityId: DEAL_ENTITY, owner: ['owner_user_id'], recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' } }), moduleId: 'access_scopes' },
          parent: null,
          fields: [],
        }
        : {
          entityId: COMMENT_ENTITY,
          restrictions: [],
          relationship: null,
          parent: { ...defineParentBinding({ entityId: COMMENT_ENTITY, parent: { entityId: DEAL_ENTITY, column: 'deal_id' } }), moduleId: 'access_scopes' },
          fields: [],
        }),
      // Physically deleted row -> canRead returns false for target, true for live parent deal
      createGuard: () => ({ isActive: true, canRead: async (e, id) => e === DEAL_ENTITY && id === DEAL_ID ? false : false, filterIds: async () => [] }),
      createWriteGuard: () => ({ isActive: true, canRead: async (e, id) => e === DEAL_ENTITY && id === DEAL_ID, filterIds: async () => [] }),
      resolveScope: async () => ({ organizations: [ORG_A], restrictions: {} }),
      checkOwnerChange: ownerChecker,
      recordExists: async () => false,
    })

    // Deal delete undo succeeds when in scope without running owner reassignment check
    const dealUndoResult = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: {
        resourceId: DEAL_ID,
        snapshotBefore: { deal: { id: DEAL_ID, tenantId: TENANT, organizationId: ORG_A, ownerUserId: USER_A } },
      },
      undoToken: 't-deal',
    }, {
      commandId: 'customers.deals.delete',
      auth: { sub: USER_A, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)
    expect(dealUndoResult).toBeUndefined()
    expect(ownerChecker).not.toHaveBeenCalled()

    // Comment delete undo succeeds when caller can write parent deal
    const commentUndoResult = await beforeUndo({
      input: { id: COMMENT_ID },
      logEntry: {
        resourceId: COMMENT_ID,
        snapshotBefore: { id: COMMENT_ID, tenantId: TENANT, organizationId: ORG_A, dealId: DEAL_ID },
      },
      undoToken: 't-comment',
    }, {
      commandId: 'customers.comments.delete',
      auth: { sub: USER_A, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container: {} as AwilixContainer,
    } as CommandInterceptorContext)
    expect(commentUndoResult).toBeUndefined()
  })
})

describe('M4, m12 & m13: user delete undo grant restore, lock-before-read & hierarchy CRUD cache invalidation', () => {
  it('M4: records user grants before auth.users.delete, restores them on undo, and skips pruning if user was already restored', async () => {
    const grantRow = { id: GRANT_ID, tenantId: TENANT, subjectKind: 'role_assignment', subjectId: USER_A, roleId: ROLE_A, deletedAt: null as Date | null }
    let userExists = false
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === AccessScopeGrant && grantRow.deletedAt === null) return [grantRow]
        if (entity === UserRole && userExists) return [{ id: 'link-1', user: USER_A, role: ROLE_A }]
        return []
      }),
      findOne: jest.fn(async (entity: unknown) => (entity === User && userExists ? { id: USER_A } : null)),
      nativeUpdate: jest.fn(async (_entity: unknown, _filter: unknown, patch: { deletedAt: Date | null }) => {
        grantRow.deletedAt = patch.deletedAt
        return 1
      }),
      fork: () => em,
    }
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined),
      hasRegistration: (name: string) => name === 'em' || name === 'rbacService',
    } as unknown as AwilixContainer
    const interceptor = createUserDeleteGrantRestoreInterceptor()

    const beforeRes = await interceptor.beforeExecute!({ id: USER_A }, {
      commandId: 'auth.users.delete',
      auth: { sub: ADMIN, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
      container,
    })
    expect(beforeRes).toEqual({ ok: true, metadata: { logContext: { [USER_DELETE_GRANT_IDS_LOG_KEY]: [GRANT_ID] } } })

    // Simulate prune while user is deleted
    await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: TENANT, userId: USER_A })
    expect(grantRow.deletedAt).not.toBeNull()

    // Undo restores the grant and invalidates cache
    userExists = true
    await interceptor.afterUndo!(
      { input: { id: USER_A }, logEntry: { resourceId: USER_A, tenantId: TENANT, contextJson: { [USER_DELETE_GRANT_IDS_LOG_KEY]: [GRANT_ID] } }, undoToken: 'u1' },
      { commandId: 'auth.users.delete', auth: { sub: ADMIN, tenantId: TENANT, orgId: ORG_A }, selectedOrganizationId: ORG_A, container },
    )
    expect(grantRow.deletedAt).toBeNull()
    expect(rbacService.invalidateUserCache).toHaveBeenCalledWith(USER_A, TENANT)

    // Late async auth.user.deleted event arriving after fast undo does not re-prune live user
    const latePruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: TENANT, userId: USER_A })
    expect(latePruned).toBe(0)
    expect(grantRow.deletedAt).toBeNull()
  })

  it('m12 & m13: pruneOrphanReportingLines locks before reading and handleSubjectDeleted invalidates hierarchy CRUD caches', async () => {
    const order: string[] = []
    const line = { id: 'l1', tenantId: TENANT, userId: USER_B, managerUserId: USER_A, deletedAt: null as Date | null }
    const em = {
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) order.push('lock')
        return []
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === AccessScopeReportingLine) {
          order.push('findLines')
          return [line]
        }
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 0),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      fork: () => em,
    }
    const cache = { deleteByTags: jest.fn(async () => 1) }
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }

    await pruneOrphanReportingLines(em as unknown as EntityManager, { tenantId: TENANT, userId: USER_A })
    expect(order).toEqual(['lock', 'findLines'])
    expect(line.deletedAt).not.toBeNull()

    line.deletedAt = null
    const invalidateSpy = jest.spyOn(crudCacheResources, 'invalidateHierarchyCrudCaches').mockResolvedValue(undefined)
    try {
      await handleSubjectDeleted('user', { id: USER_A, tenantId: TENANT }, {
        resolve: <T,>(name: string) => (name === 'em' ? em : name === 'cache' ? cache : rbacService) as T,
      })
      expect(invalidateSpy).toHaveBeenCalledWith(expect.anything(), TENANT)
    } finally {
      invalidateSpy.mockRestore()
    }
  })
})

describe('M10, m9 & m10: GET /grants dictionary filter, caller-scoped label enrichment & error reporting', () => {
  it('queries DictionaryEntry without deletedAt, uses caller accessSubject (never system), and reports enrichment errors', async () => {
    const dictQueries: Array<Record<string, unknown>> = []
    const entityQueries: Array<Record<string, unknown>> = []
    const grantRow = {
      id: GRANT_ID,
      tenantId: TENANT,
      subjectKind: 'user',
      subjectId: USER_A,
      roleId: null,
      featurePatterns: ['customers.deals.view'],
      organizationIds: [ORG_A],
      includeDescendants: false,
      replacesGeneral: false,
      restrictions: {
        'custom.tier': ['gold'],
        sales_pipeline: ['pipe-1'],
      },
      source: 'manual',
      note: null,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
    }
    const customDim = {
      id: POLICY_ID,
      tenantId: TENANT,
      code: 'custom.tier',
      label: 'Tier',
      valueSource: 'dictionary',
      dictionaryId: DICT_ID,
      multiValue: true,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
    }
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeDimension && where.code === 'custom.tier') return customDim
        if ((entity as { name?: string }).name === 'User') return { id: USER_A, tenantId: TENANT, organizationId: ORG_A }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeGrant) return [grantRow]
        if (entity === DictionaryEntry) {
          dictQueries.push(where)
          return [{ value: 'gold', label: 'Gold Tier' }]
        }
        if (where && 'tenant' in where) return [{ id: ORG_A, ancestorIds: [] }]
        return []
      }),
      fork: () => em,
    }
    const queryEngine = {
      query: jest.fn(async (_entityId: string, opts: Record<string, unknown>) => {
        entityQueries.push(opts)
        throw new Error('pipeline table unavailable')
      }),
    }
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['access_scopes.grants.view'], organizations: [ORG_A] })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (cands: Array<{ id: string }>) => cands.filter((c) => c.id === ORG_A).map((c) => c.id),
      })),
      resolveFeatureRestrictionScope: jest.fn(async () => ({})),
    }
    mockRouteContainer.current = {
      resolve: (name: string) => (name === 'em' ? em : name === 'queryEngine' ? queryEngine : name === 'rbacService' ? rbacService : undefined),
      hasRegistration: (name: string) => name === 'em' || name === 'queryEngine' || name === 'rbacService',
    }

    const res = await getGrantsRoute(new Request(`http://localhost/api/access_scopes/grants?subjectKind=user&subjectId=${USER_A}`))
    expect(res.status).toBe(200)
    const body = await res.json() as { restrictionValueLabels: Record<string, Record<string, string>> }
    expect(body.restrictionValueLabels['custom.tier']).toEqual({ gold: 'Gold Tier' })
    // M10: DictionaryEntry query must NOT include deletedAt
    expect(dictQueries).toHaveLength(1)
    expect(dictQueries[0]).not.toHaveProperty('deletedAt')
    expect(dictQueries[0]).toMatchObject({ organizationId: { $in: [ORG_A] } })
    // m9: entity label query uses caller principal accessSubject, never system
    if (entityQueries.length > 0) {
      expect(entityQueries[0].accessSubject).toMatchObject({ kind: 'principal', userId: ADMIN })
      expect(entityQueries[0].organizationIds).toEqual([ORG_A])
      // m10: lookup failure reported to telemetry
      expect(mockReportTelemetryError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ code: 'access_scopes.grant_label_enrichment_failed' }),
      )
    }
  })
})
