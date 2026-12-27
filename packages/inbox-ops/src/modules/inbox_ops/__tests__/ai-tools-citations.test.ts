/** @jest-environment node */

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string, fn: () => Promise<unknown>) => fn(),
}))

import aiTools from '../ai-tools'
import { buildInboxProposalCitationLabel, buildInboxProposalHref } from '../lib/recordLinks'

const PROPOSAL_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_PROPOSAL_ID = '22222222-2222-4222-8222-222222222222'
const LONG_SUMMARY = 'Order request from ACME for 40 pallets of copy paper delivered to the Warsaw warehouse next Monday'

function buildProposal(id: string, summary: string) {
  return {
    id,
    summary,
    status: 'pending',
    category: 'order',
    confidence: '0.9',
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
  }
}

function buildContext() {
  const em = { fork: jest.fn(), count: jest.fn().mockResolvedValue(2) }
  em.fork.mockReturnValue(em)
  const register = jest.fn()
  const declare = jest.fn()
  return {
    register,
    ctx: {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      container: { resolve: jest.fn(() => em) } as never,
      userFeatures: ['inbox_ops.proposals.view'],
      isSuperAdmin: false,
      citationCandidates: { register, declare },
    },
  }
}

function tool(name: string) {
  const found = aiTools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function registered(register: jest.Mock): unknown[] {
  return register.mock.calls.flatMap((call) => call[0] as unknown[])
}

describe('inbox_ops record links', () => {
  it('builds the proposal href and the 80-character presenter label', () => {
    expect(buildInboxProposalHref(PROPOSAL_ID)).toBe(`/backend/inbox-ops/proposals/${PROPOSAL_ID}`)
    expect(buildInboxProposalHref(null)).toBeNull()
    expect(buildInboxProposalCitationLabel({ summary: LONG_SUMMARY })).toBe(LONG_SUMMARY.slice(0, 80))
    expect(buildInboxProposalCitationLabel({ summary: '' })).toBeNull()
  })
})

describe('inbox_ops citation candidates', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('inbox_ops_list_proposals registers every returned proposal', async () => {
    mockFindWithDecryption
      .mockResolvedValueOnce([buildProposal(PROPOSAL_ID, LONG_SUMMARY), buildProposal(OTHER_PROPOSAL_ID, 'Shipment delay')])
      .mockResolvedValueOnce([])
    const { ctx, register } = buildContext()
    await tool('inbox_ops_list_proposals').handler({ limit: 10 } as never, ctx)
    expect(mockFindWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: ctx.tenantId, organizationId: ctx.organizationId, deletedAt: null, isActive: true,
      proposalId: { $in: [PROPOSAL_ID, OTHER_PROPOSAL_ID] },
    })
    expect(registered(register)).toEqual([
      {
        kind: 'record',
        ref: `inbox_ops:inbox_proposal:${PROPOSAL_ID}`,
        label: LONG_SUMMARY.slice(0, 80),
        href: `/backend/inbox-ops/proposals/${PROPOSAL_ID}`,
      },
      {
        kind: 'record',
        ref: `inbox_ops:inbox_proposal:${OTHER_PROPOSAL_ID}`,
        label: 'Shipment delay',
        href: `/backend/inbox-ops/proposals/${OTHER_PROPOSAL_ID}`,
      },
    ])
  })

  it('emits no citations outside the chat collector', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([buildProposal(PROPOSAL_ID, 'Shipment delay')]).mockResolvedValueOnce([])
    const { ctx } = buildContext()
    const enqueue = jest.fn()
    await tool('inbox_ops_list_proposals').handler(
      { limit: 10 } as never,
      { ...ctx, citationCandidates: undefined, uiParts: { enqueue } } as never,
    )
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('inbox_ops_get_proposal registers the loaded proposal', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(buildProposal(PROPOSAL_ID, 'Shipment delay'))
    mockFindWithDecryption.mockResolvedValue([])
    const { ctx, register } = buildContext()
    await tool('inbox_ops_get_proposal').handler({ proposalId: PROPOSAL_ID } as never, ctx)
    expect(registered(register)).toEqual([
      {
        kind: 'record',
        ref: `inbox_ops:inbox_proposal:${PROPOSAL_ID}`,
        label: 'Shipment delay',
        href: `/backend/inbox-ops/proposals/${PROPOSAL_ID}`,
      },
    ])
  })

  it('inbox_ops_get_proposal registers nothing when the proposal is missing', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { ctx, register } = buildContext()
    await tool('inbox_ops_get_proposal').handler({ proposalId: PROPOSAL_ID } as never, ctx)
    expect(register).not.toHaveBeenCalled()
  })

  it('tags only the proposal read tools with citations', () => {
    const citing = aiTools.filter((candidate) => candidate.tags?.includes('citations')).map((candidate) => candidate.name)
    expect(citing.sort()).toEqual(['inbox_ops_get_proposal', 'inbox_ops_list_proposals'])
  })
})
