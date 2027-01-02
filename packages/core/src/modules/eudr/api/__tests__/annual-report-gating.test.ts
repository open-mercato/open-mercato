/** @jest-environment node */

const mockGrantedFeatures = new Set<string>()
let mockResolveFeatureOrganizationAccess:
  | ((subject: string, features: readonly string[], scope: { tenantId: string }) => Promise<{
      unrestricted: boolean
      filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) => string[]
    }>)
  | undefined
let mockOrganizations: Array<{ id: string; ancestorIds: string[] }> = []
const recordedWhereCalls: Array<{ table: string; args: unknown[] }> = []

function createKyselyChainMock(table = ''): unknown {
  const chain: Record<string, unknown> = {}
  chain.selectFrom = (source: unknown) => createKyselyChainMock(typeof source === 'string' ? source : 'subquery')
  chain.where = (...args: unknown[]) => {
    recordedWhereCalls.push({ table, args })
    return chain
  }
  const handler = () => chain
  for (const method of ['select', 'groupBy', 'orderBy', 'distinctOn', 'as', 'innerJoin', 'leftJoin', 'limit']) {
    chain[method] = handler
  }
  chain.execute = async () => []
  chain.executeTakeFirst = async () => undefined
  return chain
}

const mockEm = {
  getKysely: () => createKyselyChainMock(),
  find: jest.fn(async () => mockOrganizations),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'rbacService') {
        return {
          userHasAllFeatures: async (_userId: string, features: string[]) =>
            features.every((feature) => mockGrantedFeatures.has(feature)),
          ...(mockResolveFeatureOrganizationAccess
            ? { resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess }
            : {}),
        }
      }
      throw new Error(`[internal] unexpected container key: ${key}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: 'org-1', filterIds: ['org-1'] })),
}))

import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { GET } from '../reports/annual/route'

async function fetchAnnual(query = 'year=2026'): Promise<Response> {
  return await GET(new Request(`http://localhost/api/eudr/reports/annual?${query}`))
}

describe('eudr annual report per-block feature gating', () => {
  beforeEach(() => {
    mockGrantedFeatures.clear()
    mockResolveFeatureOrganizationAccess = undefined
    mockOrganizations = []
    recordedWhereCalls.length = 0
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: ['org-1'],
      tenantId: 'tenant-1',
    })
  })

  // The base `eudr.statements.view` gate is declarative route metadata enforced
  // by the API dispatcher (asserted at the HTTP level by TC-EUDR-014); this
  // suite covers the handler-internal per-block gating only.

  it('returns only the statements block for a statements-only caller', async () => {
    mockGrantedFeatures.add('eudr.statements.view')
    const response = await fetchAnnual()
    expect(response.status).toBe(200)
    const payload = await response.json() as Record<string, unknown>
    expect(payload.statements).toBeDefined()
    expect(payload).not.toHaveProperty('countries')
    expect(payload).not.toHaveProperty('risk')
    expect(payload).not.toHaveProperty('mitigation')
    expect(payload.disclosure).toMatchObject({
      kind: 'summary',
      omittedBlocks: ['countries', 'risk', 'mitigation'],
      narrativeRequiredWhereApplicable: expect.arrayContaining(['consultation', 'mitigationMeasures']),
    })
  })

  it('returns every block for a full-feature caller', async () => {
    mockGrantedFeatures.add('eudr.statements.view')
    mockGrantedFeatures.add('eudr.submissions.view')
    mockGrantedFeatures.add('eudr.risk.view')
    const response = await fetchAnnual()
    expect(response.status).toBe(200)
    const payload = await response.json() as Record<string, unknown>
    expect(payload.statements).toBeDefined()
    expect(payload).toHaveProperty('countries')
    expect(payload).toHaveProperty('risk')
    expect(payload).toHaveProperty('mitigation')
    expect(payload.disclosure).toMatchObject({ omittedBlocks: [], legacyStatements: 0 })
  })

  it('rejects an out-of-range year', async () => {
    mockGrantedFeatures.add('eudr.statements.view')
    const response = await fetchAnnual('year=1999')
    expect(response.status).toBe(400)
  })

  it('scopes country and risk aggregates only to organizations granting those features under All organizations (#13913)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    mockOrganizations = [
      { id: 'org-a', ancestorIds: [] },
      { id: 'org-b', ancestorIds: [] },
    ]
    mockResolveFeatureOrganizationAccess = async (_subject, features) => {
      if (features.includes('eudr.submissions.view')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-b'] }
      }
      if (features.includes('eudr.risk.view')) {
        return { unrestricted: false, filterOrganizationIds: () => [] }
      }
      return { unrestricted: false, filterOrganizationIds: () => [] }
    }

    const response = await fetchAnnual()

    expect(response.status).toBe(200)
    const payload = await response.json() as Record<string, unknown>
    expect(payload).toHaveProperty('countries')
    expect(payload).not.toHaveProperty('risk')
    expect(payload).not.toHaveProperty('mitigation')
    expect(payload.disclosure).toMatchObject({ omittedBlocks: ['risk', 'mitigation'] })

    const submissionOrgWheres = recordedWhereCalls.filter(
      (call) => call.table === 'eudr_evidence_submissions' && call.args[0] === 'organization_id',
    )
    expect(submissionOrgWheres).toEqual([
      { table: 'eudr_evidence_submissions', args: ['organization_id', 'in', ['org-b']] },
    ])
  })

  it('rejects an explicitly empty organization scope with 403', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
    })

    const response = await fetchAnnual()
    expect(response.status).toBe(403)
  })

  it('evaluates per-organization features when selectedId has descendant filterIds (#13913)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: 'org-parent',
      filterIds: ['org-parent', 'org-child'],
      allowedIds: ['org-parent', 'org-child'],
      tenantId: 'tenant-1',
    })
    mockOrganizations = [
      { id: 'org-parent', ancestorIds: [] },
      { id: 'org-child', ancestorIds: ['org-parent'] },
    ]
    mockResolveFeatureOrganizationAccess = async (_subject, features) => {
      if (features.includes('eudr.submissions.view')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-parent'] }
      }
      if (features.includes('eudr.risk.view')) {
        return { unrestricted: false, filterOrganizationIds: () => ['org-child'] }
      }
      return { unrestricted: false, filterOrganizationIds: () => [] }
    }

    const response = await fetchAnnual()

    expect(response.status).toBe(200)
    const payload = await response.json() as Record<string, unknown>
    expect(payload).toHaveProperty('countries')
    expect(payload).toHaveProperty('risk')
    expect(payload).toHaveProperty('mitigation')

    const submissionOrgWheres = recordedWhereCalls.filter(
      (call) => call.table === 'eudr_evidence_submissions' && call.args[0] === 'organization_id',
    )
    expect(submissionOrgWheres).toEqual([
      { table: 'eudr_evidence_submissions', args: ['organization_id', 'in', ['org-parent']] },
    ])
    const riskOrgWheres = recordedWhereCalls.filter(
      (call) => call.table === 'eudr_risk_assessments' && call.args[0] === 'organization_id',
    )
    expect(riskOrgWheres.length).toBeGreaterThan(0)
    expect(riskOrgWheres.every((call) => JSON.stringify(call.args) === JSON.stringify(['organization_id', 'in', ['org-child']]))).toBe(true)
  })
})
