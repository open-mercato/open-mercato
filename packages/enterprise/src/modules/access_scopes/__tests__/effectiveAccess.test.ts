/** @jest-environment node */

import { describe, it, expect } from '@jest/globals'
import { createMemoryStrategy } from '@open-mercato/cache'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { buildEffectiveAccessReport, isEffectiveAccessExplainer } from '../lib/effectiveAccess'
import { accessScopeEffectiveAccessQuerySchema, accessScopeEffectiveAccessResponseSchema } from '../data/validators'
import { compareCodeUnits } from '../lib/resolution'
import {
  ORG_A,
  ORG_A_CHILD,
  ORG_B,
  ORG_C,
  TENANT,
  candidates,
  createEm,
  createHierarchy,
  inertDataset,
  organizationMatrix,
  transportDataset,
  type Dataset,
} from './support/rbacFixture'

const OTHER_TENANT = '10000000-0000-4000-8000-000000000002'
const OTHER_ORG = '20000000-0000-4000-8000-0000000000ff'

function withGrantIds(data: Dataset): Dataset {
  return { ...data, grants: data.grants.map((row, index) => ({ ...row, id: `grant-${index}` })) }
}

function setup(data: Dataset) {
  const em = createEm(data)
  const service = new EnterpriseRbacService(em, createMemoryStrategy(), createHierarchy(data))
  const report = async (userId: string, feature: string, organizationId: string | null) => {
    const result = await buildEffectiveAccessReport({
      em,
      explainer: service,
      tenantId: TENANT,
      query: { userId, feature, ...(organizationId ? { organizationId } : {}) },
    })
    if (!result.ok) throw new Error(`[internal] ${result.reason}`)
    return accessScopeEffectiveAccessResponseSchema.parse(result.report)
  }
  return { em, service, report }
}

const sortIds = (ids: readonly string[]) => [...ids].sort(compareCodeUnits)

function restrictedTransportDataset(): Dataset {
  const data = withGrantIds(transportDataset())
  const restrictions: Array<Record<string, string[]>> = [
    { 'catalog.supplier': ['s-1'] },
    { 'catalog.supplier': ['s-2'], 'custom.region': ['__all__'] },
    { 'custom.region': ['north'] },
    { 'catalog.supplier': ['s-3'] },
    { 'custom.region': ['south', 'east'] },
    { 'catalog.supplier': ['__all__'] },
  ]
  return { ...data, grants: data.grants.map((row, index) => ({ ...row, restrictions: restrictions[index] ?? {} })) }
}

function restrictionScopeOf(layer: { dimensions: Array<{ code: string; unrestricted: boolean; values: string[] }> }) {
  const scope: Record<string, string[]> = {}
  for (const dimension of layer.dimensions) {
    if (!dimension.unrestricted) scope[dimension.code] = sortIds(dimension.values)
  }
  return scope
}

function sortScope(scope: Record<string, string[]>) {
  return Object.fromEntries(Object.entries(scope).map(([code, values]) => [code, sortIds(values)]))
}

const contractMatrix: Array<{ name: string; dataset: () => Dataset; users: string[]; features: string[] }> = [
  {
    name: 'grants',
    dataset: transportDataset,
    users: ['u-coord', 'u-catalog', 'u-key-owner'],
    features: ['transport.tours.view', 'transport.tours.edit', 'sales.view', 'catalog.products.view', 'catalog.products.edit', 'inventory.edit'],
  },
  {
    name: 'no grants',
    dataset: inertDataset,
    users: ['u-global', 'u-restricted', 'u-two-roles', 'u-acl', 'u-super', 'u-empty', 'u-none', 'u-other'],
    features: ['sales.view', 'catalog.view', 'catalog.products.edit', 'inventory.edit'],
  },
]

describe('effective access report', () => {
  it.each(contractMatrix)('matches the EnterpriseRbacService gate and list on the matrix ($name)', async ({ dataset, users, features }) => {
    const { service, report } = setup(withGrantIds(dataset()))
    for (const userId of users) {
      for (const feature of features) {
        const access = await service.resolveFeatureOrganizationAccess(userId, [feature], { tenantId: TENANT })
        for (const organizationId of organizationMatrix) {
          const result = await report(userId, feature, organizationId)
          const gate = await service.userHasAllFeatures(userId, [feature], { tenantId: TENANT, organizationId })
          expect({ userId, feature, organizationId, decision: result.decision })
            .toEqual({ userId, feature, organizationId, decision: gate ? 'allowed' : 'denied' })
          const companies = result.layers.companies
          if (companies.organizationIds === null) {
            expect(access.unrestricted).toBe(true)
          } else {
            expect(sortIds(companies.organizationIds)).toEqual(sortIds(access.filterOrganizationIds(candidates)))
          }
          if (organizationId && result.decision === 'allowed') {
            expect(companies.organizationIds === null || companies.organizationIds.includes(organizationId)).toBe(true)
          }
        }
      }
    }
  })

  it.each([
    { name: 'restricted grants', dataset: restrictedTransportDataset, users: ['u-coord', 'u-catalog', 'u-key-owner'] },
    { name: 'no grants', dataset: inertDataset, users: ['u-global', 'u-restricted', 'u-super', 'u-acl', 'u-none'] },
  ])('restrictions layer matches the rbac service restriction scope on the matrix ($name)', async ({ dataset, users }) => {
    const { service, report } = setup(dataset())
    const features = ['transport.tours.view', 'transport.tours.edit', 'sales.view', 'catalog.products.view', 'catalog.products.edit', 'inventory.edit']
    for (const userId of users) {
      for (const feature of features) {
        const result = await report(userId, feature, null)
        const expected = await service.resolveFeatureRestrictionScope(userId, [feature], { tenantId: TENANT })
        const layer = result.layers.restrictions
        if (result.layers.feature.status === 'denied') {
          expect(layer).toEqual({ status: 'not_applicable', dimensions: [] })
          continue
        }
        expect({ userId, feature, scope: restrictionScopeOf(layer) }).toEqual({ userId, feature, scope: sortScope(expected) })
        expect(layer.status).toBe(Object.keys(expected).length > 0 ? 'restricted' : 'unrestricted')
      }
    }
  })

  it('names the grants that contribute restriction values', async () => {
    const { report } = setup(restrictedTransportDataset())
    const result = await report('u-coord', 'transport.tours.view', ORG_C)

    expect(result.layers.restrictions.status).toBe('restricted')
    expect(result.layers.restrictions.dimensions).toEqual([
      {
        code: 'catalog.supplier',
        label: null,
        labelKey: null,
        unrestricted: false,
        values: ['s-1', 's-2'],
        grants: [
          { grantId: 'grant-0', origin: 'role_assignment', subjectId: 'r-transport', subjectLabel: 'Role r-transport', values: ['s-1'] },
          { grantId: 'grant-1', origin: 'role_assignment', subjectId: 'r-transport', subjectLabel: 'Role r-transport', values: ['s-2'] },
        ],
      },
      {
        code: 'custom.region',
        label: null,
        labelKey: null,
        unrestricted: true,
        values: [],
        grants: [
          { grantId: 'grant-1', origin: 'role_assignment', subjectId: 'r-transport', subjectLabel: 'Role r-transport', values: ['__all__'] },
        ],
      },
    ])
  })

  it('names the replacing grant that decides a company', async () => {
    const { report } = setup(withGrantIds(transportDataset()))
    const result = await report('u-coord', 'transport.tours.view', ORG_C)

    expect(result.decision).toBe('allowed')
    expect(result.layers.feature.status).toBe('allowed')
    expect(result.layers.companies).toMatchObject({ status: 'allowed', source: 'grants', replacingApplied: true })
    expect(sortIds(result.layers.companies.organizationIds ?? [])).toEqual(sortIds([ORG_A, ORG_B, ORG_C]))
    const deciding = result.layers.companies.grants.filter((grant) => grant.decides)
    expect(deciding).toEqual([
      expect.objectContaining({
        grantId: 'grant-1',
        origin: 'role_assignment',
        subjectId: 'r-transport',
        subjectLabel: 'Role r-transport',
        organizationIds: [ORG_C],
        replacesGeneral: true,
        coversOrganization: true,
      }),
    ])
    const replaced = result.layers.companies.grants.find((grant) => grant.grantId === 'grant-2')
    expect(replaced).toMatchObject({ applies: false, decides: false })
    expect(result.layers.restrictions).toEqual({ status: 'unrestricted', dimensions: [] })
    expect(result.layers.relationship).toEqual({ status: 'not_evaluated' })
    expect(result.layers.fields).toEqual({ status: 'not_evaluated' })
    expect(result.complete).toBe(false)
  })

  it('explains a company outside the feature scope', async () => {
    const { report } = setup(withGrantIds(transportDataset()))
    const result = await report('u-coord', 'transport.tours.edit', ORG_C)

    expect(result.decision).toBe('denied')
    expect(result.layers.feature.status).toBe('allowed')
    expect(result.layers.companies.status).toBe('denied')
    expect(result.layers.companies.organizations.map((organization) => organization.name)).toEqual(['North', 'South'])
    expect(result.layers.companies.grants.some((grant) => grant.decides)).toBe(false)
  })

  it('reports a missing feature without a companies decision', async () => {
    const { report } = setup(withGrantIds(transportDataset()))
    const result = await report('u-coord', 'inventory.edit', ORG_A)

    expect(result.decision).toBe('denied')
    expect(result.layers.feature.status).toBe('denied')
    expect(result.layers.companies.status).toBe('not_applicable')
  })

  it('falls back to the OSS scope without grants', async () => {
    const { report } = setup(inertDataset())
    const result = await report('u-restricted', 'sales.view', ORG_B)

    expect(result.decision).toBe('denied')
    expect(result.layers.companies.source).toBe('oss')
    expect(result.layers.companies.grants).toEqual([])
    expect(result.notes).toContain('oss_scope')
    const superAdmin = await report('u-super', 'sales.view', ORG_B)
    expect(superAdmin.decision).toBe('allowed')
    expect(superAdmin.notes).toContain('super_admin')
  })

  it('answers not found for a user or organization of another tenant', async () => {
    const data = withGrantIds(transportDataset())
    data.users.push({ id: 'u-foreign', tenantId: OTHER_TENANT, organizationId: OTHER_ORG, deletedAt: null, email: 'foreign@example.test' })
    data.organizations = [...data.organizations, { id: OTHER_ORG, name: 'Foreign', tenant: OTHER_TENANT, ancestorIds: [] }]
    const { em, service } = setup(data)
    const run = (userId: string, organizationId?: string) => buildEffectiveAccessReport({
      em,
      explainer: service,
      tenantId: TENANT,
      query: { userId, feature: 'transport.tours.view', ...(organizationId ? { organizationId } : {}) },
    })

    await expect(run('u-foreign')).resolves.toEqual({ ok: false, reason: 'user_not_found' })
    await expect(run('u-missing')).resolves.toEqual({ ok: false, reason: 'user_not_found' })
    await expect(run('u-coord', OTHER_ORG)).resolves.toEqual({ ok: false, reason: 'organization_not_found' })
  })

  it('recognizes only services that can explain access', () => {
    const { service } = setup(inertDataset())
    expect(isEffectiveAccessExplainer(service)).toBe(true)
    expect(isEffectiveAccessExplainer({ userHasAllFeatures: () => true })).toBe(false)
    expect(isEffectiveAccessExplainer(null)).toBe(false)
  })

  it('validates the query', () => {
    const userId = '30000000-0000-4000-8000-000000000001'
    expect(accessScopeEffectiveAccessQuerySchema.safeParse({ userId, feature: 'sales.orders.view', organizationId: '' }).success).toBe(true)
    expect(accessScopeEffectiveAccessQuerySchema.safeParse({ userId, feature: '' }).success).toBe(false)
    expect(accessScopeEffectiveAccessQuerySchema.safeParse({ userId: 'not-a-uuid', feature: 'sales.view' }).success).toBe(false)
    expect(accessScopeEffectiveAccessQuerySchema.safeParse({ userId, feature: 'sales view; drop' }).success).toBe(false)
  })
})

describe('effective access report for a company-limited caller', () => {
  it('conceals companies outside the caller scope and grants that only target them', async () => {
    const data = withGrantIds(transportDataset())
    const em = createEm(data)
    const result = await buildEffectiveAccessReport({
      em,
      explainer: new EnterpriseRbacService(em, createMemoryStrategy(), createHierarchy(data)),
      tenantId: TENANT,
      callerOrganizationIds: [ORG_A],
      query: { userId: 'u-coord', feature: 'transport.tours.view' },
    })
    if (!result.ok) throw new Error(`[internal] ${result.reason}`)
    const grants = result.report.layers.companies.grants
    expect(grants.find((entry) => entry.grantId === 'grant-0')?.organizationIds).toEqual([ORG_A])
    expect(grants.some((entry) => entry.grantId === 'grant-1')).toBe(false)
    expect(JSON.stringify(result.report)).not.toContain(ORG_B)
    expect(JSON.stringify(result.report)).not.toContain(ORG_C)
  })

  it('reports the visible descendants of a concealed parent company', async () => {
    const data = withGrantIds(transportDataset())
    data.grants[0] = { ...data.grants[0], organizationIds: [ORG_A], includeDescendants: true }
    const em = createEm(data)
    const result = await buildEffectiveAccessReport({
      em,
      explainer: new EnterpriseRbacService(em, createMemoryStrategy(), createHierarchy(data)),
      tenantId: TENANT,
      callerOrganizationIds: [ORG_A_CHILD],
      query: { userId: 'u-coord', feature: 'transport.tours.view' },
    })
    if (!result.ok) throw new Error(`[internal] ${result.reason}`)
    expect(result.report.layers.companies.grants.find((entry) => entry.grantId === 'grant-0')?.organizationIds).toEqual([ORG_A_CHILD])
  })
})
