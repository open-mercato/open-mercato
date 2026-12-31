/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import { createContainer, asValue } from 'awilix'
import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
import { buildEffectiveAccessReport } from '../lib/effectiveAccess'
import { explainRelationshipLayer } from '../services/relationshipExplainer'
import { explainFieldLayer } from '../services/fieldExplainer'
import { loadReportingCapsState, writeReportingCaps, type ReportingCapsStore } from '../services/reportingCaps'
import { restoreRecordShares } from '../services/recordShareStore'
import { createRecordAssignmentCommands } from '../commands/recordAssignments'
import { AccessScopeRecordAssignment, AccessScopeRecordShare } from '../data/entities'
import { createAccessScopeFieldHook } from '../services/accessScopeFieldHook'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'
import { createAccessScopeHelper } from '../services/accessScopeHelper'
import { assertOwnerChangeAllowed, type OwnerChangeEnvironment } from '../services/ownerChange'
import { defaultFieldRevealDeps, revealField } from '../services/fieldReveal'
import { defaultLoadFieldWriteTargets } from '../services/fieldWrites'
import { createActionLogFilterFieldBefore } from '../services/fieldResponseInterceptors'
import { maskChangeSet } from '../lib/fieldResponses'
import { ACCESS_SCOPE_DEFAULT_MASK } from '../lib/fieldMasks'
import {
  ACCESS_SCOPE_ERROR_CODES,
  createDeclaredCommandBefore,
  createDeclaredCommandBeforeUndo,
} from '../lib/recordInterceptors'
import {
  defineCommandBinding,
  defineFieldBinding,
  defineParentBinding,
  defineRelationshipBinding,
} from '../lib/declarations'
import { registerAccessScopeDeclarationEntries, type AccessScopeEntityBindings } from '../lib/registry'
import type { FieldPolicyRules } from '../lib/fieldAccess'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_k: string, fallback?: string) => fallback ?? _k }),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-000000000001'
const ORG_B = '20000000-0000-4000-8000-000000000002'
const ADMIN_USER = '30000000-0000-4000-8000-000000000001'
const API_KEY_ID = '50000000-0000-4000-8000-000000000001'
const DEAL_ID = '40000000-0000-4000-8000-000000000001'
const COMMENT_ID = '40000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const COMMENT = 'customers:customer_comment'

const tokenPrincipalSubject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: ADMIN_USER,
  apiKeyId: API_KEY_ID,
  tenantId: TENANT,
  requiredFeatures: ['customers.deals.view'],
  effectiveOrganizationId: ORG_A,
}

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [],
  relationship: {
    ...defineRelationshipBinding({
      entityId: DEAL,
      owner: [{ column: 'owner_user_id' }],
      recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
    }),
    moduleId: 'access_scopes',
  },
  parent: null,
  fields: [{
    ...defineFieldBinding({
      entityId: DEAL,
      fields: ['value_amount'],
    }),
    moduleId: 'access_scopes',
  }],
}

const commentBindings: AccessScopeEntityBindings = {
  entityId: COMMENT,
  restrictions: [],
  relationship: null,
  parent: {
    ...defineParentBinding({
      entityId: COMMENT,
      parent: { entityId: DEAL, column: 'deal_id' },
    }),
    moduleId: 'access_scopes',
  },
  fields: [],
}

describe('B1: API-key principal clamping across access_scopes hooks and services', () => {
  test('resolveAccessSubjectPrincipalId returns api_key:<keyId> when apiKeyId is present', () => {
    expect(resolveAccessSubjectPrincipalId({ userId: ADMIN_USER, apiKeyId: API_KEY_ID })).toBe(`api_key:${API_KEY_ID}`)
    expect(resolveAccessSubjectPrincipalId({ userId: ADMIN_USER, apiKeyId: `api_key:${API_KEY_ID}` })).toBe(`api_key:${API_KEY_ID}`)
    expect(resolveAccessSubjectPrincipalId({ userId: ADMIN_USER, apiKeyId: null })).toBe(ADMIN_USER)
  })

  test('fieldHook, queryHook, accessScopeHelper, ownerChange, and fieldReveal pass api_key:<id> to RBAC', async () => {
    const seenPrincipals: string[] = []
    const rbac = {
      resolveFeatureOrganizationScope: jest.fn(async (principalId: string) => {
        seenPrincipals.push(principalId)
        return { subjectId: null, organizations: principalId.startsWith('api_key:') ? [] : null }
      }),
      resolveRowAccessScope: jest.fn(async (principalId: string) => {
        seenPrincipals.push(principalId)
        return { subjectId: null, scope: { organizations: principalId.startsWith('api_key:') ? [] : null, restrictions: {} } }
      }),
      resolveRelationshipBroadScope: jest.fn(async (principalId: string) => {
        seenPrincipals.push(principalId)
        return { subjectId: null, organizations: [] }
      }),
      userHasAllFeatures: jest.fn(async (principalId: string) => {
        seenPrincipals.push(principalId)
        return !principalId.startsWith('api_key:')
      }),
      resolveFeatureRestrictionScope: jest.fn(async (principalId: string) => {
        seenPrincipals.push(principalId)
        return {}
      }),
    }

    const fieldPolicy: FieldPolicyRules = {
      field: 'value_amount',
      defaultAccess: 'masked',
      maskRule: null,
      revealFeatures: [],
      editFeatures: [],
      revealRequiresAction: false,
    }
    const fieldHook = createAccessScopeFieldHook({
      resolveRbac: () => rbac,
      loadPolicies: async () => [fieldPolicy],
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
    })
    const access = await fieldHook.resolveFieldAccess(DEAL, TENANT, tokenPrincipalSubject)
    expect(access?.canReveal('value_amount', ORG_A)).toBe(false)

    const queryHook = createAccessScopeQueryHook({
      resolveRbac: () => rbac,
      resolveTable: () => 'customer_deals',
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
    })
    const decision = await queryHook.decide(DEAL, tokenPrincipalSubject)
    expect(decision.kind).toBe('deny')

    const container = createContainer()
    container.register({ rbacService: asValue(rbac) })
    const helper = createAccessScopeHelper(container)
    expect(await helper.valuesOf('sales_pipeline', tokenPrincipalSubject)).toEqual({ unrestricted: false, values: [] })

    const ownerEnv: OwnerChangeEnvironment = {
      loadPolicy: async () => ({
        read: { restricted: true, team: false, subordinates: false },
        write: { restricted: true, team: false, subordinates: false },
      }),
      resolveCallerUserId: async (principalId) => {
        seenPrincipals.push(principalId)
        return null
      },
      loadStored: async () => ({ organizationId: ORG_A, values: { owner_user_id: null } }),
      hasReassignFeature: async (principalId) => {
        seenPrincipals.push(principalId)
        return false
      },
      broadWriteOrganizations: async (principalId) => {
        seenPrincipals.push(principalId)
        return []
      },
    }
    // Standalone API key cannot claim ownership as creator ADMIN_USER
    await expect(assertOwnerChangeAllowed(ownerEnv, {
      entityId: DEAL,
      binding: dealBindings.relationship!,
      changes: [{ column: 'owner_user_id', value: ADMIN_USER }],
      recordIds: [DEAL_ID],
      subject: tokenPrincipalSubject,
    })).rejects.toBeInstanceOf(CrudHttpError)

    const revealOutcome = await revealField(container, tokenPrincipalSubject, {
      entityId: DEAL,
      recordId: DEAL_ID,
      field: 'value_amount',
    }, {
      ...defaultFieldRevealDeps,
      resolveFieldAccess: async () => access,
      loadTargets: async () => new Map([[DEAL_ID, { organizationId: ORG_A, stored: { value_amount: 100 } }]]),
      canReadRecord: async () => true,
      readFeatureOf: () => 'customers.deals.view',
    })
    expect(revealOutcome).toEqual({ ok: false, status: 404, code: null })

    expect(seenPrincipals.length).toBeGreaterThan(0)
    expect(seenPrincipals.every((principal) => principal === `api_key:${API_KEY_ID}`)).toBe(true)
  })
})

describe('B4 & M4: per-feature org scope on undo/redo and parent-bound read features', () => {
  function mockDbContainer(rowOrgById: Record<string, string>, featureOrgs: Record<string, string[] | null>) {
    const queryBuilder = (ids: string[]) => ({
      where: () => queryBuilder(ids),
      execute: async () => ids
        .filter((id) => id in rowOrgById)
        .map((id) => ({ id, organization_id: rowOrgById[id] })),
    })
    const em = {
      getMetadata: () => ({
        getAll: () => new Map([
          ['CustomerDeal', {
            tableName: 'customer_deals',
            props: [
              { fieldNames: ['id'] },
              { fieldNames: ['organization_id'] },
              { fieldNames: ['tenant_id'] },
              { fieldNames: ['deleted_at'] },
            ],
          }],
        ]),
      }),
      getKysely: () => ({
        selectFrom: () => ({
          select: () => ({
            where: (_col: string, _op: string, val: unknown) => queryBuilder(Array.isArray(val) ? val : [String(val)]),
          }),
        }),
      }),
    }
    const rbacService = {
      resolveFeatureOrganizationScope: jest.fn(async (_principal: string, features: readonly string[]) => {
        const key = features[0] ?? ''
        return { subjectId: ADMIN_USER, organizations: key in featureOrgs ? featureOrgs[key]! : [] }
      }),
    }
    const container = createContainer()
    container.register({ em: asValue(em), rbacService: asValue(rbacService) })
    return { container, rbacService }
  }

  test('B4: undo and redo reject live records outside per-feature write org scope with 403 and outside read org scope with 404', async () => {
    const commands = new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'customers' }],
    ])
    const bindingsOf = (entityId: string) => (entityId === DEAL ? dealBindings : null)
    const { container } = mockDbContainer({ [DEAL_ID]: ORG_B }, {
      'customers.deals.view': [ORG_A, ORG_B],
      'customers.deals.manage': [ORG_A],
    })
    const activeGuard = { isActive: true, canRead: async () => true, filterIds: async (_e: string, ids: readonly string[]) => [...ids] }
    const deps = {
      commands: () => commands,
      bindingsOf,
      createGuard: () => activeGuard,
      createWriteGuard: () => activeGuard,
      createDeleteGuard: () => activeGuard,
      resolveScope: async () => ({ organizations: [ORG_A], restrictions: {} }),
    }
    const ctx = {
      commandId: 'customers.deals.update',
      container,
      auth: { sub: ADMIN_USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
    } as unknown as Parameters<ReturnType<typeof createDeclaredCommandBefore>>[1]

    // Undo of live ORG_B deal when caller only holds manage in ORG_A → 403 ACCESS_SCOPE_WRITE_DENIED
    const beforeUndo = createDeclaredCommandBeforeUndo(deps)
    const undoResult = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: { id: DEAL_ID, organizationId: ORG_B } },
    } as never, ctx)
    expect(undoResult).toMatchObject({ ok: false, status: 403, body: { code: ACCESS_SCOPE_ERROR_CODES.writeDenied } })

    // Redo (beforeExecute) of live ORG_B deal → 403 ACCESS_SCOPE_WRITE_DENIED
    const beforeExec = createDeclaredCommandBefore(deps)
    await expect(beforeExec({ id: DEAL_ID }, ctx)).rejects.toMatchObject({
      status: 403,
      body: { code: ACCESS_SCOPE_ERROR_CODES.writeDenied },
    })

    // When caller also lacks view in ORG_B → 404 anti-enumeration
    const { container: noReadContainer } = mockDbContainer({ [DEAL_ID]: ORG_B }, {
      'customers.deals.view': [ORG_A],
      'customers.deals.manage': [ORG_A],
    })
    const noReadUndo = await beforeUndo({
      input: { id: DEAL_ID },
      logEntry: { resourceId: DEAL_ID, snapshotBefore: { id: DEAL_ID, organizationId: ORG_B } },
    } as never, { ...ctx, container: noReadContainer })
    expect(noReadUndo).toMatchObject({ ok: false, status: 404 })
  })

  test('M4: parent-bound child entities inherit parent readFeatures in command guards', async () => {
    const commands = new Map([
      ['customers.comments.update', { ...defineCommandBinding({ entityId: COMMENT, commandIds: ['customers.comments.update'] }), moduleId: 'customers' }],
    ])
    const bindingsOf = (entityId: string) => {
      if (entityId === DEAL) return dealBindings
      if (entityId === COMMENT) return commentBindings
      return null
    }
    const readSubjects: unknown[] = []
    const activeGuard = { isActive: true, canRead: async () => true, filterIds: async (_e: string, ids: readonly string[]) => [...ids] }
    const beforeExec = createDeclaredCommandBefore({
      commands: () => commands,
      bindingsOf,
      createGuard: (_c, subject) => {
        readSubjects.push(subject)
        return activeGuard
      },
      createWriteGuard: () => activeGuard,
      resolveScope: async () => null,
    })
    await beforeExec({ id: COMMENT_ID }, {
      commandId: 'customers.comments.update',
      container: createContainer(),
      auth: { sub: ADMIN_USER, tenantId: TENANT, orgId: ORG_A },
      selectedOrganizationId: ORG_A,
    } as never)
    expect(readSubjects[0]).toMatchObject({ requiredFeatures: ['customers.deals.view'] })
  })
})

describe('M5, M18, m11: includeRelated parser parity, org-less field target select, fail-closed depth mask', () => {
  test('M5: includeRelated=yes is treated as true so fieldName filter is blocked across related entities', async () => {
    const before = createActionLogFilterFieldBefore({
      routes: () => [],
      fieldBoundEntities: () => [DEAL],
      resourceKindsOf: () => ['customers.deal'],
      resolveFieldAccess: async () => ({
        entityId: DEAL,
        governed: new Map([['value_amount', [{
          field: 'value_amount',
          defaultAccess: 'masked',
          maskRule: null,
          revealFeatures: [],
          editFeatures: [],
          revealRequiresAction: false,
        }]]]),
        derived: new Set(),
        cell: () => ({ level: 'masked', mask: null }),
        policyCell: () => ({ level: 'masked', mask: null }),
        canWrite: () => false,
        canReveal: () => false,
        unlockScopes: () => ({ reveal: [], edit: [] }),
      }),
    })

    const result = await before(
      {
        method: 'GET',
        url: 'http://localhost/api/audit-logs/actions?resourceKind=customers.company&includeRelated=yes&fieldName=value_amount',
      } as never,
      {
        container: createContainer(),
        userId: ADMIN_USER,
        tenantId: TENANT,
        organizationId: ORG_A,
      } as never,
    )
    expect(result).toMatchObject({ ok: false, statusCode: 403 })
  })

  test('M18: defaultLoadFieldWriteTargets omits organization_id when table lacks that column', async () => {
    const selectedCols: string[][] = []
    const em = {
      getMetadata: () => ({
        getAll: () => new Map([
          ['TenantOnlyEntity', {
            tableName: 'tenant_only_records',
            props: [
              { fieldNames: ['id'] },
              { fieldNames: ['tenant_id'] },
              { fieldNames: ['secret'] },
            ],
          }],
        ]),
      }),
      getKysely: () => ({
        selectFrom: () => ({
          select: (cols: string[]) => {
            selectedCols.push(cols)
            return {
              where: () => ({
                where: () => ({
                  execute: async () => [{ id: DEAL_ID, secret: 'top-secret' }],
                }),
              }),
            }
          },
        }),
      }),
    }
    const container = createContainer()
    container.register({ em: asValue(em) })
    const targets = await defaultLoadFieldWriteTargets(container, {
      entityId: 'example:tenant_only_record',
      ids: [DEAL_ID],
      tenantId: TENANT,
      fields: ['secret'],
    })
    expect(selectedCols[0]).toEqual(['id', 'secret'])
    expect(targets.get(DEAL_ID)).toEqual({ organizationId: null, stored: { secret: 'top-secret' } })
  })

  test('m11: maskChangeSet fails closed when nested objects exceed MAX_CHANGE_SET_DEPTH', () => {
    let nested: Record<string, unknown> = { valueAmount: 99999 }
    for (let i = 0; i < 10; i += 1) nested = { child: nested }
    const access = {
      governed: new Map([['value_amount', [{
        field: 'value_amount',
        defaultAccess: 'masked' as const,
        maskRule: null,
        revealFeatures: [],
        editFeatures: [],
        revealRequiresAction: false,
      }]]]),
      cell: () => ({ level: 'masked' as const, mask: null }),
    }
    const masked = maskChangeSet(nested, access, ORG_A)
    expect(JSON.stringify(masked)).not.toContain('99999')
    expect(JSON.stringify(masked)).toContain(ACCESS_SCOPE_DEFAULT_MASK)
  })
})

describe('M2, M14, M16, m6: effective-access org scope, 2-phase share restore, atomic reporting caps, team-owner share revocation', () => {
  test('M2: buildEffectiveAccessReport and explainers enforce callerOrganizationIds', async () => {
    const em = {
      findOne: jest.fn(async () => ({ id: ADMIN_USER, tenantId: TENANT, name: 'Alice', email: 'alice@test' })),
      find: jest.fn(async (entity: { name?: string }) => {
        if (entity.name === 'Organization') {
          return [
            { id: ORG_A, name: 'Org Alpha', ancestorIds: [] },
            { id: ORG_B, name: 'Org Beta', ancestorIds: [] },
          ]
        }
        return []
      }),
    }
    const explainer = {
      explainFeatureAccess: jest.fn(async () => ({
        allowed: true,
        featureGranted: true,
        isSuperAdmin: false,
        source: 'oss' as const,
        replacingApplied: false,
        organizationIds: [ORG_A, ORG_B],
        grants: [],
        restrictions: null,
      })),
    }

    // Out-of-scope requested organizationId returns organization_not_found
    const blocked = await buildEffectiveAccessReport({
      em: em as never,
      explainer,
      tenantId: TENANT,
      callerOrganizationIds: [ORG_A],
      query: { userId: ADMIN_USER, feature: 'customers.deals.view', organizationId: ORG_B },
    })
    expect(blocked).toEqual({ ok: false, reason: 'organization_not_found' })

    // Listed organizations omit out-of-scope ORG_B
    const scoped = await buildEffectiveAccessReport({
      em: em as never,
      explainer,
      tenantId: TENANT,
      callerOrganizationIds: [ORG_A],
      query: { userId: ADMIN_USER, feature: 'customers.deals.view' },
    })
    expect(scoped.ok).toBe(true)
    if (scoped.ok) {
      expect(scoped.report.layers.companies.organizations).toEqual([{ id: ORG_A, name: 'Org Alpha' }])
      expect(scoped.report.layers.companies.organizationIds).toEqual([ORG_A])
    }

    // Relationship and field explainers hide cross-org records as found: false without loading shares
    const loadRecordShares = jest.fn(async () => [])
    const relLayer = await explainRelationshipLayer({
      tenantId: TENANT,
      userId: ADMIN_USER,
      entityId: DEAL,
      recordId: DEAL_ID,
      callerOrganizationIds: [ORG_A],
    }, {
      bindingsOf: () => dealBindings,
      tableOf: () => 'customer_deals',
      loadPolicy: async () => null,
      resolveBroadScope: async () => null,
      readCaps: async () => ({ depth: 5, reach: 100 }),
      loadReach: async () => ({ subordinateIds: [], depthCap: 5, reachCap: 100, truncated: false }),
      countTeamMembers: async () => 0,
      countSubordinates: async () => 0,
      loadRecordShares,
      matchRecord: async () => ({ found: true, organizationId: ORG_B, matches: ['own'] }),
    })
    expect(relLayer.status).toBe('open')
    if (relLayer.status !== 'not_evaluated') {
      expect(relLayer.record?.found).toBe(false)
    }
    expect(loadRecordShares).not.toHaveBeenCalled()

    const canWriteRecord = jest.fn(async () => true)
    const fieldLayer = await explainFieldLayer({
      tenantId: TENANT,
      userId: ADMIN_USER,
      entityId: DEAL,
      recordId: DEAL_ID,
      organizationId: null,
      field: null,
      callerOrganizationIds: [ORG_A],
    }, {
      bindingsOf: () => dealBindings,
      resolveFieldAccess: async () => ({
        entityId: DEAL,
        governed: new Map([['value_amount', [{
          field: 'value_amount',
          defaultAccess: 'masked',
          maskRule: null,
          revealFeatures: [],
          editFeatures: [],
          revealRequiresAction: false,
        }]]]),
        derived: new Set(),
        cell: () => ({ level: 'masked', mask: null }),
        policyCell: () => ({ level: 'masked', mask: null }),
        canWrite: () => false,
        canReveal: () => false,
        unlockScopes: () => ({ reveal: [], edit: [] }),
      }),
      loadOrganization: async () => ({ found: true, organizationId: ORG_B }),
      canWriteRecord,
    })
    expect(fieldLayer.status).toBe('restricted')
    if (fieldLayer.status !== 'not_evaluated') {
      expect(fieldLayer.recordFound).toBe(false)
    }
    expect(canWriteRecord).not.toHaveBeenCalled()
  })

  test('M14: restoreRecordShares finishes all ORM reads before mutating deletedAt across multiple shares', async () => {
    const share1 = {
      id: 'share-1', tenantId: TENANT, organizationId: ORG_A, entityId: DEAL, recordId: DEAL_ID,
      granteeKind: 'user', granteeId: 'u1', access: 'read', deletedAt: new Date(),
    }
    const share2 = {
      id: 'share-2', tenantId: TENANT, organizationId: ORG_A, entityId: DEAL, recordId: DEAL_ID,
      granteeKind: 'user', granteeId: 'u2', access: 'read', deletedAt: new Date(),
    }
    let mutatedBeforeRead = false
    const em = {
      fork: () => em,
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      findOne: jest.fn(async (_e: unknown, filter: { id?: string }) => {
        if (share1.deletedAt === null || share2.deletedAt === null) mutatedBeforeRead = true
        return filter.id === 'share-1' ? share1 : filter.id === 'share-2' ? share2 : null
      }),
      find: jest.fn(async () => {
        if (share1.deletedAt === null || share2.deletedAt === null) mutatedBeforeRead = true
        return []
      }),
    }
    const container = createContainer()
    container.register({ em: asValue(em) })
    await restoreRecordShares(container, TENANT, ['share-1', 'share-2'])
    expect(mutatedBeforeRead).toBe(false)
    expect(share1.deletedAt).toBeNull()
    expect(share2.deletedAt).toBeNull()
  })

  test('M16: reportingCaps uses getTenantRecords and updateTenantRecordsAtomic when available', async () => {
    const getTenantRecords = jest.fn(async () => [
      { moduleId: 'access_scopes', name: 'reporting_depth_cap', value: 7, tenantId: TENANT, organizationId: null, source: 'tenant' as const, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      { moduleId: 'access_scopes', name: 'reporting_reach_cap', value: 250, tenantId: TENANT, organizationId: null, source: 'tenant' as const, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    ])
    const updateTenantRecordsAtomic = jest.fn(async (input: { beforeWrite?: (c: { records: unknown[]; maxUpdatedAt: string | null }) => Promise<void> | void }) => {
      if (input.beforeWrite) await input.beforeWrite({ records: await getTenantRecords(), maxUpdatedAt: '2026-12-01T00:00:00.000Z' })
      return {
        records: [
          { moduleId: 'access_scopes', name: 'reporting_depth_cap', value: 8, tenantId: TENANT, organizationId: null, source: 'tenant' as const, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
          { moduleId: 'access_scopes', name: 'reporting_reach_cap', value: 300, tenantId: TENANT, organizationId: null, source: 'tenant' as const, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
        ],
        maxUpdatedAt: '2026-12-02T00:00:00.000Z',
      }
    })
    const store: ReportingCapsStore = {
      getRecord: jest.fn(async () => null),
      setValue: jest.fn(async () => null),
      getTenantRecords,
      updateTenantRecordsAtomic: updateTenantRecordsAtomic as never,
    }
    const loaded = await loadReportingCapsState(store, TENANT)
    expect(loaded).toMatchObject({ depthCap: 7, reachCap: 250 })
    expect(store.getRecord).not.toHaveBeenCalled()

    const beforeWrite = jest.fn()
    const saved = await writeReportingCaps(store, TENANT, { depthCap: 8, reachCap: 300 }, { beforeWrite })
    expect(saved).toMatchObject({ depthCap: 8, reachCap: 300, updatedAt: '2026-12-02T00:00:00.000Z' })
    expect(updateTenantRecordsAtomic).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT,
      lockKey: `access_scopes:reporting_caps:${TENANT}`,
    }))
    expect(beforeWrite).toHaveBeenCalledTimes(1)
    expect(store.setValue).not.toHaveBeenCalled()
  })

  test('m6 & M9: transferring away from a team owner revokes manual shares and undo replay authorizes share restoration', async () => {
    const teamOwnerRow = {
      id: 'assign-team',
      tenantId: TENANT,
      organizationId: ORG_A,
      entityId: DEAL,
      recordId: DEAL_ID,
      userId: null,
      teamId: '60000000-0000-4000-8000-000000000001',
      relation: 'owner' as const,
      assignedByUserId: ADMIN_USER,
      deletedAt: null as Date | null,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    }
    const manualShare = {
      id: '70000000-0000-4000-8000-000000000001',
      tenantId: TENANT,
      organizationId: ORG_A,
      entityId: DEAL,
      recordId: DEAL_ID,
      granteeKind: 'user' as const,
      granteeId: '80000000-0000-4000-8000-000000000001',
      access: 'edit' as const,
      source: 'manual' as const,
      deletedAt: null as Date | null,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    }
    const em = {
      fork: () => em,
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      persist: jest.fn(),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
        id: 'assign-user',
        deletedAt: null,
        updatedAt: new Date('2026-12-02T00:00:00.000Z'),
        ...data,
      })),
      find: jest.fn(async (entity: unknown) => {
        if (entity === AccessScopeRecordAssignment) return teamOwnerRow.deletedAt ? [] : [teamOwnerRow]
        if (entity === AccessScopeRecordShare) return manualShare.deletedAt ? [] : [manualShare]
        return []
      }),
      findOne: jest.fn(async (entity: unknown, filter: { id?: string }) => {
        if (entity === AccessScopeRecordAssignment && filter.id === 'assign-team') return teamOwnerRow
        if (entity === AccessScopeRecordShare && filter.id === manualShare.id) return manualShare
        return null
      }),
    }
    const rbacService = {
      userHasAllFeatures: jest.fn(async () => false),
      resolveRelationshipBroadScope: jest.fn(async () => ({ subjectId: ADMIN_USER, organizations: [] })),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
      invalidateAccessScopeCache: jest.fn(async () => undefined),
    }
    const container = createContainer()
    container.register({ em: asValue(em), rbacService: asValue(rbacService) })
    registerAccessScopeDeclarationEntries([{
      moduleId: 'access_scopes',
      declarations: {
        bindings: [defineRelationshipBinding({
          entityId: DEAL,
          owner: ['owner_user_id'],
          team: { kind: 'assignments' },
          sharing: true,
          recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
        })],
      },
    }])
    const { assign } = createRecordAssignmentCommands(() => ({
      loadRecord: async () => ({
        id: DEAL_ID,
        organizationId: ORG_A,
        columnOwnerUserIds: [],
      }),
      resolveCallerUserId: async () => ADMIN_USER,
      hasFeatures: async () => true,
      hasBroadWrite: async () => true,
      canRead: async () => true,
      canWrite: async () => true,
      userExists: async () => true,
      teamExists: async () => true,
    }))
    const ctx = {
      container,
      auth: { sub: ADMIN_USER, tenantId: TENANT, orgId: ORG_A },
    } as never

    // m6: transferring from team owner to user owner must revoke manualShare
    const res = await assign.execute({
      entityId: DEAL,
      recordId: DEAL_ID,
      userId: '80000000-0000-4000-8000-000000000002',
      relation: 'owner',
    }, ctx)
    expect(res.revokedShareIds).toEqual([manualShare.id])
    expect(manualShare.deletedAt).not.toBeNull()

    // M9: undoing the transfer without record_shares.share permission is rejected with 403
    await expect(assign.authorizeReplay!({
      operation: 'undo',
      input: {},
      ctx,
      logEntry: {
        snapshotAfter: {
          id: 'assign-user',
          tenantId: TENANT,
          organizationId: ORG_A,
          entityId: DEAL,
          recordId: DEAL_ID,
          userId: '80000000-0000-4000-8000-000000000002',
          teamId: null,
          relation: 'owner',
          assignedByUserId: ADMIN_USER,
          deletedAt: null,
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        commandPayload: {
          undo: {
            created: null,
            displaced: ['assign-team'],
            revokedShares: [manualShare.id],
          },
        },
      } as never,
    })).rejects.toMatchObject({ status: 403 })
  })
})
