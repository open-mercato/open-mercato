/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { createOptimisticLockGuardService } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  AccessScopeDimension,
  AccessScopeFieldPolicy,
  AccessScopeGrant,
  AccessScopeRecordAssignment,
  AccessScopeRecordShare,
  AccessScopeReportingLine,
  AccessScopeVisibilityPolicy,
} from '../data/entities'
import { defineDimension, defineFieldBinding, defineRelationshipBinding } from '../lib/declarations'
import { registerAccessScopeDeclarationEntries } from '../lib/registry'
import { ACCESS_SCOPE_ALL } from '../data/validators'

const TENANT_A = '10000000-0000-4000-8000-000000000001'
const TENANT_B = '10000000-0000-4000-8000-000000000002'
const ORG_A = '20000000-0000-4000-8000-00000000000a'
const ORG_B = '20000000-0000-4000-8000-00000000000b'
const USER_ALICE = '30000000-0000-4000-8000-000000000001'
const USER_BOB = '30000000-0000-4000-8000-000000000002'
const DEAL_A = '60000000-0000-4000-8000-000000000001'
const DEAL_B = '60000000-0000-4000-8000-000000000002'
const GRANT_A = '70000000-0000-4000-8000-000000000001'
const DIM_A = '80000000-0000-4000-8000-000000000001'
const SHARE_A = '90000000-0000-4000-8000-000000000001'
const SHARE_B = '90000000-0000-4000-8000-000000000002'
const ASSIGN_A = '91000000-0000-4000-8000-000000000001'
const ASSIGN_B = '91000000-0000-4000-8000-000000000002'
const DEAL_ENTITY = 'customers:customer_deal'

type AuthStub = { sub: string; userId: string; tenantId: string | null; orgId: string | null; roles?: string[] }

let currentAuth: AuthStub = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_A, orgId: ORG_A }
let currentContainer: Record<string, unknown> = {}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) => (key === 'sales.region' ? 'Sales Region' : key === 'EMEA Region' ? 'EMEA Region' : fallback),
  })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => currentContainer),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => ORG_A),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId: currentAuth.tenantId,
    selectedId: currentAuth.orgId,
    filterIds: currentAuth.orgId ? [currentAuth.orgId] : null,
    allowedIds: currentAuth.orgId ? [currentAuth.orgId] : null,
  })),
}))

import { GET as getRecordShares } from '../api/record-shares/route'
import { GET as getRecordAssignments } from '../api/record-assignments/route'
import { GET as getGrants, PUT as putGrant, DELETE as deleteGrant } from '../api/grants/route'
import { GET as getSubjects } from '../api/subjects/route'
import { GET as getDimensions, PUT as putDimension, DELETE as deleteDimension } from '../api/dimensions/route'
import { GET as getFieldPolicies } from '../api/field-policies/route'
import { GET as getFieldPolicyWarnings } from '../api/field-policies/warnings/route'
import { registerEventModuleConfigs } from '@open-mercato/shared/modules/events'
import { ACCESS_SCOPE_FIELD_HOOK_DI_KEY } from '@open-mercato/shared/lib/access'
import { createAccessScopeFieldHook } from '../services/accessScopeFieldHook'
import { createFieldPolicyLoader } from '../services/fieldPolicies'
import { POST as postFieldReveal } from '../api/fields/reveal/route'
import { GET as getVisibilityPolicies } from '../api/visibility-policies/route'
import { GET as getReportingLines } from '../api/reporting-lines/route'

function makeContainer(services: Record<string, unknown>) {
  return {
    resolve: (key: string, options?: { allowUnregistered?: boolean }) => {
      if (key in services) return services[key]
      if (options?.allowUnregistered) return undefined
      const error = new Error(`Could not resolve '${key}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
    hasRegistration: (key: string) => key in services,
    registrations: services,
  }
}

function makeFakeEm(tables: {
  shares?: Array<Record<string, unknown>>
  assignments?: Array<Record<string, unknown>>
  grants?: Array<Record<string, unknown>>
  dimensions?: Array<Record<string, unknown>>
  fieldPolicies?: Array<Record<string, unknown>>
  visibilityPolicies?: Array<Record<string, unknown>>
  reportingLines?: Array<Record<string, unknown>>
  users?: Array<Record<string, unknown>>
}) {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
    for (const [key, expected] of Object.entries(where)) {
      if (expected === undefined) continue
      if (key === '$and' && Array.isArray(expected)) {
        if (!expected.every((branch) => matches(row, branch as Record<string, unknown>))) return false
        continue
      }
      if (key === '$or' && Array.isArray(expected)) {
        if (!expected.some((branch) => matches(row, branch as Record<string, unknown>))) return false
        continue
      }
      const actual = row[key]
      if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
        if (!((expected as { $in: unknown[] }).$in).includes(actual)) return false
      } else if (expected !== actual) {
        return false
      }
    }
    return true
  }

  const pickTable = (entity: unknown): Array<Record<string, unknown>> => {
    if (entity === AccessScopeRecordShare) return tables.shares ?? []
    if (entity === AccessScopeRecordAssignment) return tables.assignments ?? []
    if (entity === AccessScopeGrant) return tables.grants ?? []
    if (entity === AccessScopeDimension) return tables.dimensions ?? []
    if (entity === AccessScopeFieldPolicy) return tables.fieldPolicies ?? []
    if (entity === AccessScopeVisibilityPolicy) return tables.visibilityPolicies ?? []
    if (entity === AccessScopeReportingLine) return tables.reportingLines ?? []
    if ((entity as { name?: string })?.name === 'User') return tables.users ?? []
    return []
  }

  const em: Record<string, unknown> = {
    find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      pickTable(entity).filter((row) => matches(row, where)),
    ),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      pickTable(entity).find((row) => matches(row, where)) ?? null,
    ),
    count: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      pickTable(entity).filter((row) => matches(row, where)).length,
    ),
  }
  em.fork = () => em
  return em
}

beforeEach(() => {
  jest.clearAllMocks()
  currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_A, orgId: ORG_A }
  registerAccessScopeDeclarationEntries([
    {
      moduleId: 'access_scopes',
      declarations: {
        dimensions: [
          defineDimension({
            code: 'sales_region',
            labelKey: 'sales.region',
            valueSource: {
              kind: 'static',
              values: [
                { value: 'emea', labelKey: 'EMEA Region' },
                { value: 'apac', labelKey: 'APAC Region' },
              ],
            },
          }),
        ],
        bindings: [
          defineRelationshipBinding({
            entityId: DEAL_ENTITY,
            owner: ['owner_user_id'],
            recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' },
            sharing: true,
            assignments: ['owner', 'assignee'],
          }),
          defineFieldBinding({
            entityId: DEAL_ENTITY,
            readFeature: 'customers.deals.view',
            fields: ['value_amount'],
          }),
        ],
      },
    },
  ])
})

describe('H6 & H10c — record-shares and record-assignments route org scoping, label enrichment, and cross-tenant isolation', () => {
  it('GET /record-shares enforces organization scoping, MANAGE_FEATURE for other grantees, server-side granteeLabel enrichment, and tenant isolation', async () => {
    const em = makeFakeEm({
      shares: [
        {
          id: SHARE_A,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          entityId: DEAL_ENTITY,
          recordId: DEAL_A,
          granteeKind: 'user',
          granteeId: USER_ALICE,
          access: 'read',
          sharedByUserId: USER_BOB,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
        {
          id: SHARE_B,
          tenantId: TENANT_A,
          organizationId: ORG_B,
          entityId: DEAL_ENTITY,
          recordId: DEAL_B,
          granteeKind: 'user',
          granteeId: USER_ALICE,
          access: 'read',
          sharedByUserId: USER_BOB,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
        {
          id: '90000000-0000-4000-8000-000000000099',
          tenantId: TENANT_B,
          organizationId: ORG_A,
          entityId: DEAL_ENTITY,
          recordId: DEAL_A,
          granteeKind: 'user',
          granteeId: USER_ALICE,
          access: 'read',
          sharedByUserId: USER_BOB,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      users: [
        { id: USER_ALICE, tenantId: TENANT_A, organizationId: ORG_A, email: 'alice@example.test', name: 'Alice Smith', deletedAt: null },
        { id: USER_BOB, tenantId: TENANT_A, organizationId: ORG_B, email: 'bob@example.test', name: 'Bob Outside', deletedAt: null },
        { id: '30000000-0000-4000-8000-000000000009', tenantId: TENANT_A, organizationId: ORG_A, email: 'noname@example.test', name: null, deletedAt: null },
      ],
    })
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_u: string, features: string[]) => !features.includes('access_scopes.record_shares.manage')),
      resolveFeatureOrganizationScope: jest.fn(async () => ({ organizations: [ORG_A] })),
    }
    currentContainer = makeContainer({ em, rbacService })

    // 1. Listing another grantee's shares without MANAGE_FEATURE -> 403
    const denied = await getRecordShares(
      new Request(`http://localhost/api/access_scopes/record-shares?granteeKind=user&granteeId=${USER_BOB}`),
    )
    expect(denied.status).toBe(403)

    // 2. Listing own shares filters out ORG_B and TENANT_B and enriches granteeLabel server-side
    const own = await getRecordShares(
      new Request(`http://localhost/api/access_scopes/record-shares?granteeKind=user&granteeId=${USER_ALICE}`),
    )
    expect(own.status).toBe(200)
    const ownBody = await own.json() as { items: Array<{ id: string; organizationId: string; granteeLabel?: string | null }> }
    expect(ownBody.items).toHaveLength(1)
    expect(ownBody.items[0]).toMatchObject({
      id: SHARE_A,
      organizationId: ORG_A,
      granteeLabel: 'Alice Smith',
    })

    // 3. Cross-tenant caller in TENANT_B sees only TENANT_B rows, never TENANT_A
    currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_B, orgId: ORG_A }
    const otherTenant = await getRecordShares(
      new Request(`http://localhost/api/access_scopes/record-shares?granteeKind=user&granteeId=${USER_ALICE}`),
    )
    expect(otherTenant.status).toBe(200)
    const otherBody = await otherTenant.json() as { items: Array<{ id: string }> }
    expect(otherBody.items.map((item) => item.id)).toEqual(['90000000-0000-4000-8000-000000000099'])
  })

  it('m4: GET /record-shares scopes granteeLabel to caller orgs and never falls back to email', async () => {
    const NO_NAME_USER = '30000000-0000-4000-8000-000000000009'
    const em = makeFakeEm({
      shares: [
        {
          id: SHARE_A,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          entityId: DEAL_ENTITY,
          recordId: DEAL_A,
          granteeKind: 'user',
          granteeId: USER_BOB,
          access: 'read',
          sharedByUserId: USER_ALICE,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
        {
          id: SHARE_B,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          entityId: DEAL_ENTITY,
          recordId: DEAL_A,
          granteeKind: 'user',
          granteeId: NO_NAME_USER,
          access: 'read',
          sharedByUserId: USER_ALICE,
          createdAt: new Date('2026-12-01T00:00:01Z'),
          updatedAt: new Date('2026-12-01T00:00:01Z'),
          deletedAt: null,
        },
      ],
      users: [
        { id: USER_BOB, tenantId: TENANT_A, organizationId: ORG_B, email: 'bob@example.test', name: 'Bob Outside', deletedAt: null },
        { id: NO_NAME_USER, tenantId: TENANT_A, organizationId: ORG_A, email: 'noname@example.test', name: null, deletedAt: null },
      ],
    })
    const rbacService = {
      userHasAllFeatures: jest.fn(async () => true),
      resolveFeatureOrganizationScope: jest.fn(async () => ({ organizations: [ORG_A] })),
    }
    currentContainer = makeContainer({ em, rbacService })

    // Record share listing for DEAL_A (mocking loadRecord via Kysely is covered in recordShares.test; here use grantee list with manage feature)
    const outsideResp = await getRecordShares(
      new Request(`http://localhost/api/access_scopes/record-shares?granteeKind=user&granteeId=${USER_BOB}`),
    )
    expect(outsideResp.status).toBe(200)
    const outsideBody = await outsideResp.json() as { items: Array<{ granteeId: string; granteeLabel: string | null }> }
    expect(outsideBody.items).toEqual([expect.objectContaining({ granteeId: USER_BOB, granteeLabel: null })])

    const noNameResp = await getRecordShares(
      new Request(`http://localhost/api/access_scopes/record-shares?granteeKind=user&granteeId=${NO_NAME_USER}`),
    )
    expect(noNameResp.status).toBe(200)
    const noNameBody = await noNameResp.json() as { items: Array<{ granteeId: string; granteeLabel: string | null }> }
    expect(noNameBody.items).toEqual([expect.objectContaining({ granteeId: NO_NAME_USER, granteeLabel: null })])
  })

  it('GET /record-assignments scopes listing by allowed orgs + binding read feature and enforces tenant isolation', async () => {
    const em = makeFakeEm({
      assignments: [
        {
          id: ASSIGN_A,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          entityId: DEAL_ENTITY,
          recordId: DEAL_A,
          userId: USER_ALICE,
          teamId: null,
          relation: 'assignee',
          assignedByUserId: USER_BOB,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
        {
          id: ASSIGN_B,
          tenantId: TENANT_A,
          organizationId: ORG_B,
          entityId: DEAL_ENTITY,
          recordId: DEAL_B,
          userId: USER_ALICE,
          teamId: null,
          relation: 'assignee',
          assignedByUserId: USER_BOB,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
    })
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_u: string, features: string[]) => !features.includes('access_scopes.record_assignments.manage')),
      resolveFeatureOrganizationScope: jest.fn(async (_u: string, features: string[]) => (
        features.includes('customers.deals.view') ? { organizations: [ORG_A] } : { organizations: null }
      )),
    }
    currentContainer = makeContainer({ em, rbacService })

    // Admin listing without MANAGE_FEATURE -> 403
    const denied = await getRecordAssignments(
      new Request(`http://localhost/api/access_scopes/record-assignments?userId=${USER_BOB}`),
    )
    expect(denied.status).toBe(403)

    // Own assignments filtered by binding.recordFeatures.read org scope (ORG_A only)
    const own = await getRecordAssignments(
      new Request(`http://localhost/api/access_scopes/record-assignments?userId=${USER_ALICE}`),
    )
    expect(own.status).toBe(200)
    const ownBody = await own.json() as { items: Array<{ id: string }> }
    expect(ownBody.items.map((item) => item.id)).toEqual([ASSIGN_A])

    // Tenant B sees zero assignments from Tenant A
    currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_B, orgId: ORG_A }
    const crossTenant = await getRecordAssignments(
      new Request(`http://localhost/api/access_scopes/record-assignments?userId=${USER_ALICE}`),
    )
    expect(crossTenant.status).toBe(200)
    expect((await crossTenant.json() as { items: unknown[] }).items).toEqual([])
  })
})

describe('H10c & Cross-Tenant Isolation — grants, dimensions, field-policies, visibility-policies, reporting-lines', () => {
  it('GET /grants enriches dimensionLabels & restrictionValueLabels server-side and isolates tenants', async () => {
    const em = makeFakeEm({
      grants: [
        {
          id: GRANT_A,
          tenantId: TENANT_A,
          subjectKind: 'user',
          subjectId: USER_ALICE,
          roleId: null,
          featurePatterns: ['customers.deals.view'],
          organizationIds: [ORG_A],
          includeDescendants: false,
          replacesGeneral: false,
          restrictions: { sales_region: ['emea', ACCESS_SCOPE_ALL] },
          source: 'manual',
          note: null,
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      users: [{ id: USER_ALICE, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null }],
    })
    const rbacService = { loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })) }
    currentContainer = makeContainer({ em, rbacService })

    const resA = await getGrants(
      new Request(`http://localhost/api/access_scopes/grants?subjectKind=user&subjectId=${USER_ALICE}`),
    )
    expect(resA.status).toBe(200)
    const bodyA = await resA.json() as {
      items: Array<{ id: string }>
      dimensionLabels: Record<string, string>
      restrictionValueLabels: Record<string, Record<string, string>>
    }
    expect(bodyA.items.map((item) => item.id)).toEqual([GRANT_A])
    expect(bodyA.dimensionLabels).toEqual({ sales_region: 'Sales Region' })
    expect(bodyA.restrictionValueLabels).toEqual({ sales_region: { emea: 'EMEA Region' } })

    currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_B, orgId: ORG_A }
    const resB = await getGrants(
      new Request(`http://localhost/api/access_scopes/grants?subjectKind=user&subjectId=${USER_ALICE}`),
    )
    expect(resB.status).toBe(404)
  })

  it('isolates tenants on GET /dimensions, /field-policies, /visibility-policies, and /reporting-lines', async () => {
    const em = makeFakeEm({
      dimensions: [
        {
          id: DIM_A,
          tenantId: TENANT_A,
          code: 'custom.region',
          label: 'Tenant A Region',
          valueSource: 'text',
          dictionaryId: null,
          multiValue: true,
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      fieldPolicies: [
        {
          id: '92000000-0000-4000-8000-000000000001',
          tenantId: TENANT_A,
          entityId: DEAL_ENTITY,
          field: 'value_amount',
          defaultAccess: 'masked',
          maskRule: null,
          revealFeatures: [],
          editFeatures: [],
          revealRequiresAction: false,
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      visibilityPolicies: [
        {
          id: '93000000-0000-4000-8000-000000000001',
          tenantId: TENANT_A,
          entityId: DEAL_ENTITY,
          readRule: 'restricted',
          readIncludeTeam: false,
          readIncludeSubordinates: false,
          writeRule: 'restricted',
          writeIncludeTeam: false,
          writeIncludeSubordinates: false,
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      reportingLines: [
        {
          id: '94000000-0000-4000-8000-000000000001',
          tenantId: TENANT_A,
          userId: USER_ALICE,
          managerUserId: USER_BOB,
          source: 'manual',
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
    })
    const fieldHook = createAccessScopeFieldHook({
      resolveRbac: () => ({
        resolveFeatureOrganizationScope: async () => ({ subjectId: USER_ALICE, organizations: [] }),
      }),
      loadPolicies: createFieldPolicyLoader({ resolveEm: () => em as never }),
    })
    currentContainer = makeContainer({
      em,
      [ACCESS_SCOPE_FIELD_HOOK_DI_KEY]: fieldHook,
      accessScopeQueryHook: {
        governs: () => true,
        decide: async () => ({ kind: 'deny', reason: 'not-readable' }),
      },
    })

    // Positive controls for TENANT_A prove the seeded visibility & field policies are actually active
    currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_A, orgId: ORG_A }
    const visA = await (await getVisibilityPolicies(new Request('http://localhost/api/access_scopes/visibility-policies'))).json() as {
      items: Array<{ entityId: string; readPreset: string; configured: boolean }>
    }
    expect(visA.items.find((item) => item.entityId === DEAL_ENTITY)).toMatchObject({ readPreset: 'own', configured: true })
    const revealA = await postFieldReveal(
      new Request('http://localhost/api/access_scopes/fields/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityId: DEAL_ENTITY, recordId: DEAL_A, field: 'value_amount' }),
      }),
    )
    expect(revealA.status).toBe(404)

    // Switch to TENANT_B — none of TENANT_A's policies may leak
    currentAuth = { sub: USER_ALICE, userId: USER_ALICE, tenantId: TENANT_B, orgId: ORG_A }

    const dimsB = await (await getDimensions(new Request('http://localhost/api/access_scopes/dimensions'))).json() as {
      items: Array<{ code: string }>
    }
    expect(dimsB.items.some((item) => item.code === 'custom.region')).toBe(false)

    const fieldsB = await (await getFieldPolicies(new Request('http://localhost/api/access_scopes/field-policies'))).json() as {
      items: Array<{ defaultAccess: string | null }>
    }
    expect(fieldsB.items.every((item) => item.defaultAccess === null)).toBe(true)

    const visB = await (await getVisibilityPolicies(new Request('http://localhost/api/access_scopes/visibility-policies'))).json() as {
      items: Array<{ entityId: string; readPreset: string; configured: boolean }>
    }
    expect(visB.items.find((item) => item.entityId === DEAL_ENTITY)).toMatchObject({ readPreset: 'open', configured: false })

    const linesB = await (await getReportingLines(new Request('http://localhost/api/access_scopes/reporting-lines'))).json() as {
      items: unknown[]
    }
    expect(linesB.items).toEqual([])

    // POST /fields/reveal from TENANT_B cannot see TENANT_A field policy -> 422 ACCESS_SCOPE_FIELD_NOT_PROTECTED
    const revealB = await postFieldReveal(
      new Request('http://localhost/api/access_scopes/fields/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityId: DEAL_ENTITY, recordId: DEAL_A, field: 'value_amount' }),
      }),
    )
    expect(revealB.status).toBe(422)
    expect(await revealB.json()).toMatchObject({ code: 'ACCESS_SCOPE_FIELD_NOT_PROTECTED' })
  })
})

describe('409 Optimistic Locking on grants and dimensions PUT/DELETE', () => {
  it('returns 409 on stale PUT and DELETE for /grants and /dimensions without invoking commandBus', async () => {
    const freshUpdatedAt = new Date('2026-12-15T12:00:00.000Z')
    const staleHeader = '2026-12-01T00:00:00.000Z'
    const em = makeFakeEm({
      grants: [
        {
          id: GRANT_A,
          tenantId: TENANT_A,
          updatedAt: freshUpdatedAt,
          deletedAt: null,
        },
      ],
      dimensions: [
        {
          id: DIM_A,
          tenantId: TENANT_A,
          updatedAt: freshUpdatedAt,
          deletedAt: null,
        },
      ],
    })
    const commandBus = { execute: jest.fn() }
    const crudMutationGuardService = createOptimisticLockGuardService({
      getEm: () => em as unknown as EntityManager,
    })
    currentContainer = makeContainer({ em, commandBus, crudMutationGuardService })

    const grantPut = await putGrant(
      new Request('http://localhost/api/access_scopes/grants', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: staleHeader },
        body: JSON.stringify({ id: GRANT_A, note: 'stale' }),
      }),
    )
    expect(grantPut.status).toBe(409)

    const grantDel = await deleteGrant(
      new Request(`http://localhost/api/access_scopes/grants?id=${GRANT_A}`, {
        method: 'DELETE',
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: staleHeader },
      }),
    )
    expect(grantDel.status).toBe(409)

    const dimPut = await putDimension(
      new Request('http://localhost/api/access_scopes/dimensions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: staleHeader },
        body: JSON.stringify({ id: DIM_A, label: 'Stale', valueSource: 'text', multiValue: true }),
      }),
    )
    expect(dimPut.status).toBe(409)

    const dimDel = await deleteDimension(
      new Request(`http://localhost/api/access_scopes/dimensions?id=${DIM_A}`, {
        method: 'DELETE',
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: staleHeader },
      }),
    )
    expect(dimDel.status).toBe(409)

    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('field policy warnings company scope', () => {
  function warningsContainer(organizations: string[] | null) {
    const rows = [
      { id: 'wh-a', name: 'North', organization_id: ORG_A, subscribed_events: ['customers.deal.*'] },
      { id: 'wh-b', name: 'South', organization_id: ORG_B, subscribed_events: ['customers.deal.*'] },
      { id: 'wh-t', name: 'Tenant', organization_id: null, subscribed_events: ['customers.deal.*'] },
    ]
    const query: Record<string, unknown> = { execute: async () => rows }
    for (const method of ['selectFrom', 'select', 'where']) query[method] = () => query
    const em = makeFakeEm({ fieldPolicies: [{ id: 'p-1', tenantId: TENANT_A, entityId: DEAL_ENTITY, field: 'value_amount', deletedAt: null }] })
    em.getKysely = () => query
    const resolveFeatureOrganizationScope = jest.fn(async () => ({ subjectId: USER_ALICE, organizations }))
    return { container: makeContainer({ em, rbacService: { resolveFeatureOrganizationScope } }), resolveFeatureOrganizationScope }
  }

  const webhookIds = async (response: Response) => ((await response.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id).sort()

  beforeEach(() => {
    registerEventModuleConfigs([{ moduleId: 'customers', events: [{ id: 'customers.deal.updated', label: 'Deal updated', entity: 'deal', module: 'customers' }] }])
  })

  afterEach(() => registerEventModuleConfigs([]))

  it('lists only tenant-wide webhooks and webhooks of the caller companies', async () => {
    const limited = warningsContainer([ORG_A])
    currentContainer = limited.container
    expect(await webhookIds(await getFieldPolicyWarnings(new Request('http://localhost/api/access_scopes/field-policies/warnings')))).toEqual(['wh-a', 'wh-t'])
    expect(limited.resolveFeatureOrganizationScope).toHaveBeenCalledWith(USER_ALICE, ['access_scopes.fields.view'], { tenantId: TENANT_A })
    currentContainer = warningsContainer(null).container
    expect(await webhookIds(await getFieldPolicyWarnings(new Request('http://localhost/api/access_scopes/field-policies/warnings')))).toEqual(['wh-a', 'wh-b', 'wh-t'])
  })

  it('answers 403 when the feature reaches no company', async () => {
    currentContainer = warningsContainer([]).container
    expect((await getFieldPolicyWarnings(new Request('http://localhost/api/access_scopes/field-policies/warnings'))).status).toBe(403)
  })
})

describe('delete id validation', () => {
  it('answers 400 to a delete id that is not a uuid', async () => {
    const commandBus = { execute: jest.fn() }
    currentContainer = makeContainer({ em: makeFakeEm({}), commandBus })
    expect((await deleteGrant(new Request('http://localhost/api/access_scopes/grants?id=abc', { method: 'DELETE' }))).status).toBe(400)
    expect((await deleteDimension(new Request('http://localhost/api/access_scopes/dimensions?id=abc', { method: 'DELETE' }))).status).toBe(400)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('grant and subject reads of a company-limited administrator', () => {
  const ROLE_A = '50000000-0000-4000-8000-00000000000a'
  const grantOf = (id: string, subjectKind: string, subjectId: string) => ({
    id, tenantId: TENANT_A, subjectKind, subjectId, roleId: null, featurePatterns: ['customers.deals.view'],
    organizationIds: [ORG_B], includeDescendants: false, replacesGeneral: false, restrictions: {}, source: 'manual',
    note: 'secret note', updatedAt: new Date('2026-12-01T00:00:00Z'), deletedAt: null,
  })
  const readGrants = (kind: string, id: string) => getGrants(
    new Request(`http://localhost/api/access_scopes/grants?subjectKind=${kind}&subjectId=${id}`),
  )
  const readSubjects = (query: string) => getSubjects(new Request(`http://localhost/api/access_scopes/subjects?${query}`))

  beforeEach(() => {
    const em = makeFakeEm({
      grants: [grantOf(GRANT_A, 'user', USER_BOB), grantOf(DIM_A, 'role', ROLE_A), grantOf(SHARE_A, 'user', USER_ALICE)],
      users: [
        { id: USER_ALICE, tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null },
        { id: USER_BOB, tenantId: TENANT_A, organizationId: ORG_B, deletedAt: null },
      ],
    })
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['access_scopes.grants.view'], organizations: [ORG_A] })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false, filterOrganizationIds: () => [ORG_A] })),
    }
    currentContainer = makeContainer({ em, rbacService })
  })

  it('returns users of the administrator company only', async () => {
    expect((await readGrants('user', USER_ALICE)).status).toBe(200)
    expect((await readSubjects(`userId=${USER_ALICE}`)).status).toBe(200)
    for (const response of [await readGrants('user', USER_BOB), await readGrants('role_assignment', `${USER_BOB}&roleId=${ROLE_A}`), await readSubjects(`userId=${USER_BOB}`)]) {
      expect([403, 404]).toContain(response.status)
      expect(JSON.stringify(await response.json())).not.toContain('secret note')
    }
  })

  it('needs tenant-wide reach for a role and a live user', async () => {
    expect((await readGrants('role', ROLE_A)).status).toBe(403)
    expect((await readSubjects(`roleId=${ROLE_A}`)).status).toBe(403)
    expect((await readGrants('user', DEAL_A)).status).toBe(404)
    expect((await readSubjects(`userId=${DEAL_A}`)).status).toBe(404)
  })
})
