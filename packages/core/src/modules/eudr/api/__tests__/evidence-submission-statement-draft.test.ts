/** @jest-environment node */

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

type DetailContext = CrudCtx & { query: { id?: string } }
type AfterList = (payload: { items: Array<Record<string, unknown>> }, ctx: DetailContext) => Promise<void>

const mockCrudOptions: { current: { hooks: { afterList: AfterList } } | null } = { current: null }
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (options: { hooks: { afterList: AfterList } }) => {
    mockCrudOptions.current = options
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import '../evidence-submissions/route'
import { EudrDueDiligenceStatement, EudrEvidenceSubmission } from '../../data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const STATEMENT_ID = '44444444-4444-4444-8444-444444444444'

const detailContext = {
  auth: { tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
  organizationIds: [ORGANIZATION_ID, OTHER_ORGANIZATION_ID],
  selectedOrganizationId: ORGANIZATION_ID,
  container: { resolve: () => ({}) },
  query: { id: 'sub-1' },
} as unknown as DetailContext

function mockRows(statementId: string | null, draftStatements: Array<{ id: string; organizationId: string }>) {
  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === EudrEvidenceSubmission) return [{ id: 'sub-1', organizationId: ORGANIZATION_ID, statementId }]
    if (entity === EudrDueDiligenceStatement) return draftStatements
    return []
  })
}

async function runAfterList() {
  const item: Record<string, unknown> = { id: 'sub-1' }
  await mockCrudOptions.current?.hooks.afterList({ items: [item] }, detailContext)
  return item
}

describe('eudr evidence submission detail statementIsDraft', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
  })

  it('flags a linked draft statement read within the caller scope', async () => {
    mockRows(STATEMENT_ID, [{ id: STATEMENT_ID, organizationId: ORGANIZATION_ID }])

    expect((await runAfterList()).statementIsDraft).toBe(true)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      EudrDueDiligenceStatement,
      {
        id: { $in: [STATEMENT_ID] },
        status: 'draft',
        deletedAt: null,
        tenantId: TENANT_ID,
        organizationId: { $in: [ORGANIZATION_ID, OTHER_ORGANIZATION_ID] },
      },
      {},
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
  })

  it('does not flag a linked statement that is not a draft', async () => {
    mockRows(STATEMENT_ID, [])

    expect((await runAfterList()).statementIsDraft).toBe(false)
  })

  it('does not flag a draft statement from another organization than the evidence', async () => {
    mockRows(STATEMENT_ID, [{ id: STATEMENT_ID, organizationId: OTHER_ORGANIZATION_ID }])

    expect((await runAfterList()).statementIsDraft).toBe(false)
  })

  it('does not query statements for unlinked evidence', async () => {
    mockRows(null, [])

    expect((await runAfterList()).statementIsDraft).toBe(false)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('does not flag or query anything when no read scope can be resolved', async () => {
    mockRows(STATEMENT_ID, [{ id: STATEMENT_ID, organizationId: ORGANIZATION_ID }])
    const item: Record<string, unknown> = { id: 'sub-1' }
    const unscoped = { ...detailContext, auth: { tenantId: null, orgId: null } } as unknown as DetailContext

    await mockCrudOptions.current?.hooks.afterList({ items: [item] }, unscoped)

    expect(item.statementIsDraft).toBeUndefined()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
