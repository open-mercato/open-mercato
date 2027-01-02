/** @jest-environment node */

import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { EudrDueDiligenceStatement, EudrRiskAssessment } from '../../../data/entities'

const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((configuration) => ({
    metadata: configuration.metadata,
    GET: jest.fn(),
    POST: jest.fn(),
    PUT: jest.fn(),
    DELETE: jest.fn(),
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_HOME = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const STMT_A = '10000000-0000-4000-8000-000000000001'
const STMT_A_NO_RISK = '10000000-0000-4000-8000-000000000002'
const STMT_B = '20000000-0000-4000-8000-000000000001'

type StatementRowFixture = { id: string; organizationId: string }
type RiskAssessmentFixture = {
  id: string
  statementId: string
  organizationId: string
  conclusion: string
  overallTier: string
  reviewDueAt: Date | null
  assessedAt: Date
  createdAt: Date
}

type OrgAclFixture = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

const afterList = jest.mocked(makeCrudRoute).mock.calls[0][0].hooks?.afterList

function createRiskAssessment(
  statementId: string,
  organizationId: string,
  overrides: Partial<RiskAssessmentFixture> = {},
): RiskAssessmentFixture {
  return {
    id: `risk-${statementId}`,
    statementId,
    organizationId,
    conclusion: 'non_negligible',
    overallTier: 'high',
    reviewDueAt: new Date('2027-01-15T00:00:00.000Z'),
    assessedAt: new Date('2026-06-01T10:00:00.000Z'),
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
    ...overrides,
  }
}

function createHookContext(options: {
  authOrgId?: string | null
  selectedOrganizationId?: string | null
  organizationIds?: string[] | null
  organizationScope?: CrudCtx['organizationScope']
  statementRows?: StatementRowFixture[]
  riskAssessments?: RiskAssessmentFixture[]
  aclsByOrg?: Record<string, OrgAclFixture>
  useBatchAcls?: boolean
  rbacError?: Error
}) {
  const {
    authOrgId = ORG_HOME,
    selectedOrganizationId = null,
    organizationIds = [ORG_A, ORG_B],
    organizationScope = {
      selectedId: selectedOrganizationId,
      filterIds: organizationIds,
      allowedIds: organizationIds,
      tenantId: TENANT_ID,
    },
    statementRows = [
      { id: STMT_A, organizationId: ORG_A },
      { id: STMT_B, organizationId: ORG_B },
    ],
    riskAssessments = [
      createRiskAssessment(STMT_A, ORG_A, { conclusion: 'negligible', overallTier: 'low' }),
      createRiskAssessment(STMT_B, ORG_B, { conclusion: 'non_negligible', overallTier: 'high' }),
    ],
    aclsByOrg = {},
    useBatchAcls = true,
    rbacError,
  } = options

  const emFind = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === EudrDueDiligenceStatement) {
      const idFilter = (where.id as { $in?: string[] } | undefined)?.$in
      const orgFilter = where.organizationId
      const allowedOrgs = typeof orgFilter === 'string'
        ? [orgFilter]
        : (orgFilter as { $in?: string[] } | undefined)?.$in
      return statementRows.filter((row) => (
        (!idFilter || idFilter.includes(row.id))
        && (!allowedOrgs || allowedOrgs.includes(row.organizationId))
      ))
    }
    if (entity === EudrRiskAssessment) {
      const statementFilter = (where.statementId as { $in?: string[] } | undefined)?.$in
      const orgFilter = where.organizationId
      const allowedOrgs = typeof orgFilter === 'string'
        ? [orgFilter]
        : (orgFilter as { $in?: string[] } | undefined)?.$in
      return riskAssessments.filter((assessment) => (
        (!statementFilter || statementFilter.includes(assessment.statementId))
        && (!allowedOrgs || allowedOrgs.includes(assessment.organizationId))
      ))
    }
    throw new Error(`Unexpected entity lookup: ${String(entity)}`)
  })

  const userHasAllFeatures = jest.fn(async (
    _userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => {
    if (rbacError) throw rbacError
    if (!scope.organizationId) return false
    const acl = aclsByOrg[scope.organizationId]
    if (!acl) return false
    if (acl.isSuperAdmin) return true
    return required.every((feature) => acl.features.includes(feature) || acl.features.includes('*'))
  })

  const loadOrganizationAcls = jest.fn(async (
    _userId: string,
    _tenantId: string,
    orgIds: readonly string[],
  ) => {
    if (rbacError) throw rbacError
    const result = new Map<string | null, OrgAclFixture>()
    for (const orgId of orgIds) {
      const acl = aclsByOrg[orgId]
      if (acl) result.set(orgId, acl)
    }
    return result
  })

  const rbacService = useBatchAcls
    ? { userHasAllFeatures, loadOrganizationAcls }
    : { userHasAllFeatures }

  const ctx = {
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: authOrgId },
    selectedOrganizationId,
    organizationIds,
    organizationScope,
    query: { page: 1, pageSize: 50 },
    container: {
      resolve: (token: string) => {
        if (token === 'em') return { find: emFind }
        if (token === 'rbacService') return rbacService
        throw new Error(`Unexpected container token: ${token}`)
      },
    },
  } as unknown as CrudCtx & { query: { page: number; pageSize: number } }

  return { ctx, emFind, userHasAllFeatures, loadOrganizationAcls }
}

describe('eudr statements afterList per-organization risk scoping (#14961)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    {
      name: 'permitted organization first',
      organizationIds: [ORG_A, ORG_B],
      itemOrder: [STMT_A, STMT_B],
      authOrgId: ORG_A,
    },
    {
      name: 'permitted organization second',
      organizationIds: [ORG_B, ORG_A],
      itemOrder: [STMT_B, STMT_A],
      authOrgId: ORG_B,
    },
    {
      name: 'home organization outside granted organizations',
      organizationIds: [ORG_B, ORG_A],
      itemOrder: [STMT_B, STMT_A],
      authOrgId: ORG_HOME,
    },
  ])('attaches latestRisk only for organizations with eudr.risk.view ($name)', async ({
    organizationIds,
    itemOrder,
    authOrgId,
  }) => {
    const { ctx, emFind, loadOrganizationAcls } = createHookContext({
      authOrgId,
      organizationIds,
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: false, features: ['eudr.statements.view', 'eudr.risk.view'], organizations: null },
        [ORG_B]: { isSuperAdmin: false, features: ['eudr.statements.view'], organizations: null },
      },
    })
    const payload = {
      items: itemOrder.map((id) => ({ id, title: `Statement ${id}` })) as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    const byId = new Map(payload.items.map((item) => [item.id, item]))
    expect(byId.get(STMT_A)?.latestRisk).toEqual({
      conclusion: 'negligible',
      overallTier: 'low',
      reviewDueAt: '2027-01-15T00:00:00.000Z',
    })
    expect(byId.get(STMT_B)).not.toHaveProperty('latestRisk')

    expect(loadOrganizationAcls).toHaveBeenCalledWith(USER_ID, TENANT_ID, expect.arrayContaining([ORG_A, ORG_B]))
    const riskCalls = emFind.mock.calls.filter(([entity]) => entity === EudrRiskAssessment)
    expect(riskCalls).toHaveLength(1)
    expect(riskCalls[0][1]).toEqual({
      statementId: { $in: [STMT_A] },
      deletedAt: null,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
  })

  it('sets latestRisk to null for permitted org rows without assessments while omitting it for denied org rows', async () => {
    const { ctx } = createHookContext({
      organizationIds: [ORG_A, ORG_B],
      statementRows: [
        { id: STMT_A_NO_RISK, organizationId: ORG_A },
        { id: STMT_B, organizationId: ORG_B },
      ],
      riskAssessments: [
        createRiskAssessment(STMT_B, ORG_B),
      ],
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: false, features: ['eudr.statements.view', 'eudr.risk.view'], organizations: [ORG_A] },
        [ORG_B]: { isSuperAdmin: false, features: ['eudr.statements.view'], organizations: [ORG_B] },
      },
    })
    const payload = {
      items: [
        { id: STMT_A_NO_RISK, title: 'No risk yet' },
        { id: STMT_B, title: 'Denied org with risk' },
      ] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]).toHaveProperty('latestRisk', null)
    expect(payload.items[1]).not.toHaveProperty('latestRisk')
  })

  it('omits latestRisk and skips querying risk assessments when caller lacks eudr.risk.view in every org', async () => {
    const { ctx, emFind } = createHookContext({
      organizationIds: [ORG_A, ORG_B],
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: false, features: ['eudr.statements.view'], organizations: null },
        [ORG_B]: { isSuperAdmin: false, features: ['eudr.statements.view'], organizations: null },
      },
    })
    const payload = {
      items: [
        { id: STMT_A, latestRisk: { conclusion: 'stale' } },
        { id: STMT_B, latestRisk: { conclusion: 'stale' } },
      ] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]).not.toHaveProperty('latestRisk')
    expect(payload.items[1]).not.toHaveProperty('latestRisk')
    expect(emFind.mock.calls.filter(([entity]) => entity === EudrRiskAssessment)).toHaveLength(0)
  })

  it('attaches latestRisk for all permitted organizations under unrestricted tenant-wide scope', async () => {
    const { ctx } = createHookContext({
      authOrgId: ORG_A,
      selectedOrganizationId: null,
      organizationIds: null,
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      },
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: true, features: ['*'], organizations: null },
        [ORG_B]: { isSuperAdmin: true, features: ['*'], organizations: null },
      },
    })
    const payload = {
      items: [
        { id: STMT_A },
        { id: STMT_B },
      ] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]?.latestRisk).toMatchObject({ conclusion: 'negligible', overallTier: 'low' })
    expect(payload.items[1]?.latestRisk).toMatchObject({ conclusion: 'non_negligible', overallTier: 'high' })
  })

  it('avoids extra statement lookup query for single-organization scope', async () => {
    const { ctx, emFind, userHasAllFeatures, loadOrganizationAcls } = createHookContext({
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A],
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: false, features: ['eudr.statements.view', 'eudr.risk.view'], organizations: [ORG_A] },
      },
    })
    const payload = { items: [{ id: STMT_A }] as Array<Record<string, unknown>> }

    await afterList?.(payload, ctx)

    expect(payload.items[0]?.latestRisk).toMatchObject({ conclusion: 'negligible', overallTier: 'low' })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['eudr.risk.view'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
    expect(loadOrganizationAcls).not.toHaveBeenCalled()
    expect(emFind.mock.calls.filter(([entity]) => entity === EudrDueDiligenceStatement)).toHaveLength(0)
  })

  it('falls back to per-org userHasAllFeatures when loadOrganizationAcls is absent', async () => {
    const { ctx, userHasAllFeatures } = createHookContext({
      useBatchAcls: false,
      organizationIds: [ORG_B, ORG_A],
      aclsByOrg: {
        [ORG_A]: { isSuperAdmin: false, features: ['eudr.risk.view'], organizations: [ORG_A] },
        [ORG_B]: { isSuperAdmin: false, features: ['eudr.statements.view'], organizations: [ORG_B] },
      },
    })
    const payload = {
      items: [{ id: STMT_B }, { id: STMT_A }] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]).not.toHaveProperty('latestRisk')
    expect(payload.items[1]?.latestRisk).toMatchObject({ conclusion: 'negligible', overallTier: 'low' })
    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
  })

  it('strips pre-existing latestRisk and reports telemetry error when RBAC lookup throws', async () => {
    const failure = new Error('rbac unavailable')
    const { ctx, emFind } = createHookContext({
      organizationIds: [ORG_A, ORG_B],
      rbacError: failure,
    })
    const payload = {
      items: [{ id: STMT_A, latestRisk: { conclusion: 'cached' } }] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]).not.toHaveProperty('latestRisk')
    expect(emFind.mock.calls.filter(([entity]) => entity === EudrRiskAssessment)).toHaveLength(0)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'eudr',
      code: 'eudr.statements_risk_rbac_failed',
    })
  })

  it('fails closed when organizationScope is rejected or empty', async () => {
    const { ctx, emFind } = createHookContext({
      organizationIds: [],
      organizationScope: {
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: TENANT_ID,
        selectionRejected: true,
      },
    })
    const payload = {
      items: [{ id: STMT_A, latestRisk: { conclusion: 'cached' } }] as Array<Record<string, unknown>>,
    }

    await afterList?.(payload, ctx)

    expect(payload.items[0]).not.toHaveProperty('latestRisk')
    expect(emFind).not.toHaveBeenCalled()
  })
})
