import type { AwilixContainer } from 'awilix'
import { aiTools, type WarrantyClaimsToolContext } from '../ai-tools'
import { aiAgents } from '../ai-agents'
import { buildWarrantyClaimCitationLabel, buildWarrantyClaimHref } from '../lib/recordLinks'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CLAIM_UUID = '33333333-3333-4333-8333-333333333333'
const OTHER_CLAIM_UUID = '44444444-4444-4444-8444-444444444444'
const LINE_UUID = '55555555-5555-4555-8555-555555555555'
const ATTACHMENT_UUID = '66666666-6666-4666-8666-666666666666'

const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const triageMock = jest.fn()
const replyDraftMock = jest.fn()
const summaryMock = jest.fn()
const assessMock = jest.fn()
const extractMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('../lib/triage', () => ({
  buildWarrantyClaimTriageSuggestion: (...args: unknown[]) => triageMock(...args),
}))

jest.mock('../lib/aiAssist', () => ({
  buildClaimReplyDraft: (...args: unknown[]) => replyDraftMock(...args),
  buildClaimSummary: (...args: unknown[]) => summaryMock(...args),
  assessDamagePhoto: (...args: unknown[]) => assessMock(...args),
  extractProofOfPurchase: (...args: unknown[]) => extractMock(...args),
  isWarrantyAiNotConfiguredError: () => false,
  isWarrantyAiUnavailableError: () => false,
}))

jest.mock('@open-mercato/core/modules/attachments', () => ({
  buildAttachmentAccessAuth: () => ({ sub: 'user-1' }),
}))

type LoadedClaimCallback = (claim: { id: string; claimNumber: string }) => void

function buildClaim(id = CLAIM_UUID, claimNumber = 'WTY-000005') {
  return {
    id,
    claimNumber,
    claimType: 'warranty',
    status: 'draft',
    priority: 'normal',
    customerId: null,
    customerName: null,
    orderId: null,
    assigneeUserId: null,
    updatedAt: null,
  }
}

function buildContext() {
  const register = jest.fn()
  const declare = jest.fn()
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return { count: jest.fn().mockResolvedValue(2) }
      if (name === 'attachmentTargetAccessService') return { canAccessLinkedTarget: jest.fn().mockResolvedValue(true) }
      return {}
    },
  } as unknown as AwilixContainer
  const ctx: WarrantyClaimsToolContext = {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: 'user-1',
    container,
    userFeatures: ['warranty_claims.claim.view', 'warranty_claims.claim.manage'],
    isSuperAdmin: false,
    citationCandidates: { register, declare },
  }
  return { ctx, register }
}

function expectedCandidate(id = CLAIM_UUID, claimNumber = 'WTY-000005') {
  return {
    kind: 'record',
    ref: `warranty_claims:warranty_claim:${id}`,
    label: claimNumber,
    href: `/backend/warranty_claims/${id}`,
    aliases: [claimNumber],
  }
}

function tool(name: string) {
  const found = aiTools.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function registered(register: jest.Mock): unknown[] {
  return register.mock.calls.flatMap((call) => call[0] as unknown[])
}

beforeEach(() => {
  jest.clearAllMocks()
  findWithDecryptionMock.mockResolvedValue([])
})

describe('warranty_claims record links', () => {
  it('builds the claim href and label used by search', () => {
    expect(buildWarrantyClaimHref(CLAIM_UUID)).toBe(`/backend/warranty_claims/${CLAIM_UUID}`)
    expect(buildWarrantyClaimHref('  ')).toBeNull()
    expect(buildWarrantyClaimCitationLabel({ claim_number: ' WTY-1 ' })).toBe('WTY-1')
    expect(buildWarrantyClaimCitationLabel({ claimNumber: 'WTY-2' })).toBe('WTY-2')
    expect(buildWarrantyClaimCitationLabel({})).toBeNull()
  })
})

describe('warranty_claims citation candidates', () => {
  it('list_claims registers every returned claim', async () => {
    findWithDecryptionMock.mockResolvedValue([buildClaim(), buildClaim(OTHER_CLAIM_UUID, 'WTY-000006')])
    const { ctx, register } = buildContext()
    await tool('warranty_claims.list_claims').handler({}, ctx)
    expect(registered(register)).toEqual([
      expectedCandidate(),
      expectedCandidate(OTHER_CLAIM_UUID, 'WTY-000006'),
    ])
  })

  it('emits no citations outside the chat collector', async () => {
    findWithDecryptionMock.mockResolvedValue([buildClaim()])
    const { ctx } = buildContext()
    const enqueue = jest.fn()
    const legacyCtx = { ...ctx, citationCandidates: undefined, uiParts: { enqueue } }
    await tool('warranty_claims.list_claims').handler({}, legacyCtx)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('get_claim registers the loaded claim', async () => {
    findOneWithDecryptionMock.mockResolvedValue(buildClaim())
    const { ctx, register } = buildContext()
    await tool('warranty_claims.get_claim').handler({ claimId: CLAIM_UUID }, ctx)
    expect(registered(register)).toEqual([expectedCandidate()])
  })

  it('get_claim registers nothing when the claim is not found', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const { ctx, register } = buildContext()
    await tool('warranty_claims.get_claim').handler({ claimId: CLAIM_UUID }, ctx)
    expect(register).not.toHaveBeenCalled()
  })

  it('suggest_triage registers the claim it triaged', async () => {
    triageMock.mockResolvedValue({ claim: { id: CLAIM_UUID, claimNumber: 'WTY-000005' }, lines: [] })
    const { ctx, register } = buildContext()
    await tool('warranty_claims.suggest_triage').handler({ claimId: CLAIM_UUID }, ctx)
    expect(registered(register)).toEqual([expectedCandidate()])
  })

  it.each([
    ['warranty_claims.draft_customer_reply', replyDraftMock, { draft: 'Hello' }],
    ['warranty_claims.summarize_claim', summaryMock, { summary: 'Summary' }],
  ])('%s registers the claim its loader read', async (name, mock, output) => {
    mock.mockImplementation(async (input: { onClaimLoaded?: LoadedClaimCallback }) => {
      input.onClaimLoaded?.({ id: CLAIM_UUID, claimNumber: 'WTY-000005' })
      return output
    })
    const { ctx, register } = buildContext()
    await expect(tool(name).handler({ claimId: CLAIM_UUID }, ctx)).resolves.toEqual(output)
    expect(registered(register)).toEqual([expectedCandidate()])
  })

  it('assess_damage_photo registers the claim its loader read', async () => {
    assessMock.mockImplementation(async (input: { onClaimLoaded?: LoadedClaimCallback }) => {
      input.onClaimLoaded?.({ id: CLAIM_UUID, claimNumber: 'WTY-000005' })
      return { severity: 'minor' }
    })
    const { ctx, register } = buildContext()
    await tool('warranty_claims.assess_damage_photo').handler(
      { claimId: CLAIM_UUID, lineId: LINE_UUID, attachmentId: ATTACHMENT_UUID },
      ctx,
    )
    expect(registered(register)).toEqual([expectedCandidate()])
  })

  it('extract_proof_of_purchase registers the claim it checked', async () => {
    findOneWithDecryptionMock.mockResolvedValue(buildClaim())
    extractMock.mockResolvedValue({ confidence: 0.9 })
    const { ctx, register } = buildContext()
    await tool('warranty_claims.extract_proof_of_purchase').handler(
      { claimId: CLAIM_UUID, attachmentId: ATTACHMENT_UUID },
      ctx,
    )
    expect(registered(register)).toEqual([expectedCandidate()])
  })

  it('tags every claim read tool with citations and leaves the mutation untagged', () => {
    const citing = aiTools.filter((entry) => entry.tags?.includes('citations')).map((entry) => entry.name)
    expect(citing.sort()).toEqual([
      'warranty_claims.assess_damage_photo',
      'warranty_claims.draft_customer_reply',
      'warranty_claims.extract_proof_of_purchase',
      'warranty_claims.get_claim',
      'warranty_claims.list_claims',
      'warranty_claims.suggest_triage',
      'warranty_claims.summarize_claim',
    ])
  })

  it('allows the claims assistant to declare sources', () => {
    for (const agent of aiAgents) {
      expect(agent.allowedTools).toContain('meta.cite_sources')
    }
  })
})
