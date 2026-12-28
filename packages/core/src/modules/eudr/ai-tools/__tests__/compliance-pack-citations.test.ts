/** @jest-environment node */

const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}))

import type { AwilixContainer } from 'awilix'
import { eudrComplianceAiTools } from '../compliance-pack'
import aiAgents from '../../ai-agents'
import type { EudrToolContext } from '../types'

const STATEMENT_ID = '11111111-1111-4111-8111-111111111111'
const SUBMISSION_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_SUBMISSION_ID = '33333333-3333-4333-8333-333333333333'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'

function buildContext(options: { statements?: unknown[]; products?: unknown[] } = {}) {
  const register = jest.fn()
  const declare = jest.fn()
  const em = {
    fork: jest.fn(),
    find: jest.fn(async (entity: { name?: string }) => {
      if (entity?.name === 'EudrDueDiligenceStatement') return options.statements ?? []
      return []
    }),
    count: jest.fn().mockResolvedValue(0),
  }
  em.fork.mockReturnValue(em)
  if (options.statements) mockFindWithDecryption.mockResolvedValueOnce(options.statements)
  const queryEngine = { query: jest.fn().mockResolvedValue({ items: options.products ?? [], total: 0 }) }
  const container = {
    resolve: (name: string) => (name === 'queryEngine' ? queryEngine : em),
  } as unknown as AwilixContainer
  const ctx: EudrToolContext = {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container,
    userFeatures: ['eudr.*'],
    isSuperAdmin: false,
    citationCandidates: { register, declare },
  }
  return { ctx, register }
}

function tool(name: string) {
  const found = eudrComplianceAiTools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function registered(register: jest.Mock): unknown[] {
  return register.mock.calls.flatMap((call) => call[0] as unknown[])
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockFindWithDecryption.mockResolvedValue([])
})

describe('eudr compliance tools citation candidates', () => {
  it('batches 50 live decisions and only assigns each statement its own current assessment', async () => {
    const statements = Array.from({ length: 50 }, (_, index) => ({
      id: 'statement-' + index, title: 'Coffee ' + index, status: 'draft', commodity: 'coffee',
      tenantId: 'tenant-1', organizationId: 'org-1',
    }))
    const { ctx } = buildContext({ statements })
    mockFindWithDecryption.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { statementId: statements[49].id, id: 'current', conclusion: 'non_negligible', countryRisks: [] },
      { statementId: statements[49].id, id: 'previous', conclusion: 'negligible', countryRisks: [] },
    ]).mockResolvedValueOnce([{ id: 'action', riskAssessmentId: 'current', status: 'open' }])
    const result = await tool('eudr.list_statement_readiness').handler({ limit: 50 }, ctx) as {
      items: Array<{ latestRisk: { conclusion: string } | null; gateReasons: string[] }>
    }
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(4)
    expect(result.items[0].latestRisk).toBeNull()
    expect(result.items[0].gateReasons).not.toContain('eudr.gate.mitigationIncomplete')
    expect(result.items[49].latestRisk?.conclusion).toBe('non_negligible')
    expect(result.items[49].gateReasons).toContain('eudr.gate.mitigationIncomplete')
  })

  it('list_statement_readiness registers every returned statement', async () => {
    const { ctx, register } = buildContext({
      statements: [
        { id: STATEMENT_ID, title: 'Cocoa Q4 statement', status: 'draft', commodity: 'cocoa', actorRole: null, referencedStatements: [] },
      ],
    })
    await tool('eudr.list_statement_readiness').handler({}, ctx)
    expect(registered(register)).toEqual([
      {
        kind: 'record',
        ref: `eudr:eudr_due_diligence_statement:${STATEMENT_ID}`,
        label: 'Cocoa Q4 statement',
        href: `/backend/eudr/statements/${STATEMENT_ID}`,
      },
    ])
  })

  it('emits no citations outside the chat collector', async () => {
    const { ctx } = buildContext({
      statements: [{ id: STATEMENT_ID, title: 'Cocoa Q4 statement', status: 'draft', commodity: 'cocoa', actorRole: null, referencedStatements: [] }],
    })
    const enqueue = jest.fn()
    const legacyCtx = { ...ctx, citationCandidates: undefined, uiParts: { enqueue } }
    await tool('eudr.list_statement_readiness').handler({}, legacyCtx)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('list_evidence_gaps registers every returned evidence submission', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { id: SUBMISSION_ID, batchNumber: 'B-7', supplierSnapshot: { displayName: 'Acme Farms' }, commodity: 'cocoa', status: 'draft', completenessScore: 40, missingFields: [], originCountry: 'BR' },
      { id: OTHER_SUBMISSION_ID, batchNumber: null, supplierSnapshot: { displayName: 'Beta Coop' }, commodity: 'cocoa', status: 'draft', completenessScore: 10, missingFields: [], originCountry: null },
    ])
    const { ctx, register } = buildContext()
    await tool('eudr.list_evidence_gaps').handler({}, ctx)
    expect(registered(register)).toEqual([
      {
        kind: 'record',
        ref: `eudr:eudr_evidence_submission:${SUBMISSION_ID}`,
        label: 'Evidence submission B-7',
        href: `/backend/eudr/evidence-submissions/${SUBMISSION_ID}`,
      },
      {
        kind: 'record',
        ref: `eudr:eudr_evidence_submission:${OTHER_SUBMISSION_ID}`,
        label: 'Beta Coop',
        href: `/backend/eudr/evidence-submissions/${OTHER_SUBMISSION_ID}`,
      },
    ])
  })

  it('check_product_scope registers the catalog product it read', async () => {
    const { ctx, register } = buildContext({
      products: [{ id: PRODUCT_ID, title: 'Cocoa beans', sku: 'CB-1', hs_code: '1801' }],
    })
    await tool('eudr.check_product_scope').handler({ productId: PRODUCT_ID }, ctx)
    expect(registered(register)).toEqual([
      {
        kind: 'record',
        ref: `catalog:catalog_product:${PRODUCT_ID}`,
        label: 'Cocoa beans',
        href: `/backend/catalog/products/${PRODUCT_ID}`,
      },
    ])
  })

  it('check_product_scope registers nothing for an HS-code-only check', async () => {
    const { ctx, register } = buildContext()
    await tool('eudr.check_product_scope').handler({ hsCode: '1801' }, ctx)
    expect(register).not.toHaveBeenCalled()
  })

  it('tags only the record-returning tools and allows the agent to declare sources', () => {
    const citing = eudrComplianceAiTools
      .filter((candidate) => candidate.tags?.includes('citations'))
      .map((candidate) => candidate.name)
    expect(citing.sort()).toEqual([
      'eudr.check_product_scope',
      'eudr.list_evidence_gaps',
      'eudr.list_statement_readiness',
    ])
    expect(aiAgents[0].allowedTools).toContain('meta.cite_sources')
  })
})
