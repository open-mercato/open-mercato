/** @jest-environment node */

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockExecuteAction = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveOptionalEventBus = jest.fn()
const mockRunWithCacheTenant = jest.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn())
const mockResolveCache = jest.fn()
const mockInvalidateCountsCache = jest.fn()

jest.mock('@/.mercato/generated/inbox-actions.generated', () => ({
  getInboxAction: (type: string) => type === 'custom_action' ? { requiredFeature: 'example.custom.manage' } : undefined,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/executionEngine', () => ({
  ...jest.requireActual('../lib/executionEngine'),
  executeAction: (...args: unknown[]) => mockExecuteAction(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/eventBus', () => ({
  resolveOptionalEventBus: (...args: unknown[]) => mockResolveOptionalEventBus(...args),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: (...args: Parameters<typeof mockRunWithCacheTenant>) => mockRunWithCacheTenant(...args),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/cache', () => ({
  resolveCache: (...args: unknown[]) => mockResolveCache(...args),
  invalidateCountsCache: (...args: unknown[]) => mockInvalidateCountsCache(...args),
}))

import type { McpToolContext } from '@open-mercato/shared/lib/ai/tool-types'
import aiTools from '../ai-tools'
import { InboxDiscrepancy, InboxProposal, InboxProposalAction, type InboxActionType } from '../data/entities'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const input = {
  proposalId: '11111111-1111-4111-8111-111111111111',
  actionId: '22222222-2222-4222-8222-222222222222',
} as never
const updatedAt = new Date('2026-12-01T10:00:00Z')
const proposal = {
  id: '11111111-1111-4111-8111-111111111111', inboxEmailId: 'mail-1', summary: 'Request for a quote',
  status: 'pending', category: 'rfq', confidence: '0.97', possiblyIncomplete: false, updatedAt,
  participants: [{ name: 'Jane Doe', email: 'jane@example.org', role: 'buyer' }],
  metadata: { privateValue: 'internal' },
}
const action = {
  id: '22222222-2222-4222-8222-222222222222', proposalId: proposal.id, actionType: 'create_quote',
  description: 'Quote two boxes', confidence: '0.92', sortOrder: 1, status: 'pending', updatedAt,
  payload: { customerEmail: 'jane@example.org', currencyCode: 'EUR', lineItems: [{ productName: 'Box', quantity: '2', unitPrice: '1.2360' }] },
  sourceRefs: [{ kind: 'email_body', snippet: 'Please quote two boxes.' }],
  requiredFeature: 'sales.quotes.manage', matchedEntityId: 'person-1', matchedEntityType: 'person',
  metadata: { internal: 'private' },
}
const issue = {
  id: 'issue-1', actionId: action.id, type: 'quantity_mismatch', severity: 'warning',
  description: 'Verify quantity', expectedValue: '3', foundValue: '2', resolved: false, updatedAt,
}
const em = { fork: jest.fn() }
const cache = { deleteByTags: jest.fn() }
const ctx: McpToolContext = {
  ...scope, userId: 'user-1', isSuperAdmin: false, userFeatures: ['inbox_ops.*', 'sales.*'],
  container: {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      throw new Error(`Unknown token: ${name}`)
    },
  } as never,
}
const accept = aiTools.find((tool) => tool.name === 'inbox_ops_accept_action')!
const detail = aiTools.find((tool) => tool.name === 'inbox_ops_get_proposal')!

function records(
  changes: Partial<InboxProposalAction> = {},
  parent: Partial<InboxProposal> = {},
  discrepancies: Partial<InboxDiscrepancy>[] = [issue as Partial<InboxDiscrepancy>],
) {
  const row = { ...action, ...changes }
  mockFindOneWithDecryption.mockImplementation(async (_em, entity) => entity === InboxProposal ? { ...proposal, ...parent } : row)
  mockFindWithDecryption.mockImplementation(async (_em, entity) => entity === InboxProposalAction ? [row] : discrepancies)
}

async function approve() {
  const preview = await accept.loadBeforeRecord!(input, ctx)
  if (!preview?.recordVersion) throw new Error('Review must bind to evidence')
  return {
    ...ctx,
    approvedPendingActionId: 'decision-1',
    expectedRecordVersions: { [preview.recordId]: preview.recordVersion },
  }
}

describe('inbox_ops proposal evidence and approvals', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    mockResolveCache.mockReturnValue(cache)
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockExecuteAction.mockResolvedValue({
      success: true, createdEntityId: 'quote-1', createdEntityType: 'sales_quote',
      operationLogEntry: { commandId: 'sales.quotes.create' },
    })
    mockResolveOptionalEventBus.mockReturnValue(null)
    mockInvalidateCountsCache.mockResolvedValue(undefined)
    records()
  })

  it('returns scoped action data, participant matches, source references and discrepancies without internal metadata', async () => {
    const result = await detail.handler(input, ctx)
    expect(result).toMatchObject({
      proposal: {
        id: proposal.id, inboxEmailId: 'mail-1', participants: proposal.participants, possiblyIncomplete: false,
        href: `/backend/inbox-ops/proposals/${proposal.id}`, updatedAt: updatedAt.toISOString(),
        actions: [expect.objectContaining({ id: action.id, payload: action.payload, sourceRefs: action.sourceRefs, matchedEntityId: 'person-1' })],
        discrepancies: [expect.objectContaining({ id: issue.id, actionId: action.id, expectedValue: '3', foundValue: '2' })],
      },
    })
    expect(JSON.stringify(result)).not.toContain('metadata')
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em, InboxProposal, { ...scope, id: proposal.id, isActive: true, deletedAt: null }, undefined, scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em, InboxProposalAction, { ...scope, proposalId: proposal.id, isActive: true, deletedAt: null }, expect.anything(), scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em, InboxDiscrepancy, { ...scope, proposalId: proposal.id, deletedAt: null }, expect.anything(), scope,
    )
  })

  it('shows the specific proposed action and original evidence without executing a command', async () => {
    expect(accept).toMatchObject({ isMutation: true, isDestructive: true })
    const preview = await accept.loadBeforeRecord!(input, ctx)
    expect(preview).toMatchObject({
      recordId: action.id, recordVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
      before: { status: 'pending' },
      after: {
        status: 'executed', actionId: action.id, actionType: 'create_quote',
        proposalId: proposal.id, proposal: { summary: proposal.summary, participants: proposal.participants, inboxEmailId: 'mail-1' },
        payload: action.payload, sourceRefs: action.sourceRefs,
        discrepancies: [expect.objectContaining({ actionId: action.id, severity: 'warning' })],
      },
    })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em, InboxProposalAction, { ...scope, id: action.id, proposalId: proposal.id, isActive: true, deletedAt: null }, undefined, scope,
    )
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('returns a pollable receipt and invalidates the scoped cache only after the reviewed write', async () => {
    const approved = await approve()
    expect(await accept.handler(input, approved)).toEqual({
      ok: true, createdEntityId: 'quote-1', createdEntityType: 'sales_quote',
      recordId: 'quote-1', commandName: 'sales.quotes.create',
    })
    expect(mockExecuteAction).toHaveBeenCalledWith(action, expect.objectContaining({
      ...scope, userId: 'user-1', expectedReviewVersion: approved.expectedRecordVersions[action.id],
    }))
    expect(mockRunWithCacheTenant).toHaveBeenCalledWith('tenant-1', expect.any(Function))
    expect(mockInvalidateCountsCache).toHaveBeenCalledWith(cache, 'tenant-1')
  })

  it.each(['pending', 'processing'] as const)('reports failed execution if a %s quote loses its claim', async (status) => {
    records({ status })
    mockExecuteAction.mockResolvedValueOnce({ success: false, statusCode: 409 })
    expect(await accept.handler(input, await approve())).toMatchObject({ ok: false, status: 'conflict' })
    expect(mockInvalidateCountsCache).not.toHaveBeenCalled()
  })

  it.each([
    ['payload', () => records({ payload: { ...action.payload, customerEmail: 'other@example.org' } })],
    ['source', () => records({ sourceRefs: [{ kind: 'email_body', snippet: 'A different request' }] })],
    ['match', () => records({ matchedEntityId: 'person-2' })],
    ['action version', () => records({ updatedAt: new Date(updatedAt.getTime() + 1) })],
    ['proposal version', () => records({}, { updatedAt: new Date(updatedAt.getTime() + 1) })],
    ['source email', () => records({}, { inboxEmailId: 'mail-2' })],
    ['participant', () => records({}, { participants: [] })],
    ['warning', () => records({}, {}, [])],
  ] as const)('refuses changed %s even when the IDs still match', async (_label, change) => {
    const approved = await approve()
    change()
    const current = await accept.loadBeforeRecord!(input, ctx)
    expect(current?.recordVersion).not.toBe(approved.expectedRecordVersions[action.id])
    expect(await accept.handler(input, approved)).toMatchObject({ ok: false, status: 'conflict' })
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it.each(['create_quote', 'draft_reply'] as InboxActionType[])(
    'requires a real pending decision and matching snapshot for %s', async (actionType) => {
      records({ actionType, requiredFeature: null })
      const approved = await approve()
      for (const context of [
        { ...ctx, mutationMode: 'direct' as const },
        { ...ctx, approvedPendingActionId: approved.approvedPendingActionId },
        { ...ctx, expectedRecordVersions: approved.expectedRecordVersions },
      ]) {
        expect(await accept.handler(input, context)).toMatchObject({ ok: false })
      }
      expect(mockExecuteAction).not.toHaveBeenCalled()
    },
  )

  it.each(['update_order', 'update_shipment'] as const)('requires separate Sales review for a %s without a bound target version', async actionType => {
    records({ actionType, requiredFeature: null, payload: { orderId: 'order-1', oldQuantity: 2, newQuantity: 3 } })
    await expect(accept.loadBeforeRecord!(input, ctx)).rejects.toMatchObject({
      status: 409, body: { code: 'sales_review_required', error: expect.stringContaining(proposal.id) },
    })
    for (const context of [ctx, { ...ctx, approvedPendingActionId: 'decision-1' }]) {
      expect(await accept.handler(input, context)).toMatchObject({
        ok: false, error: 'sales_review_required', href: `/backend/inbox-ops/proposals/${proposal.id}`,
      })
    }
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('requires the current registered grant and human approval for an extension action', async () => {
    records({ actionType: 'custom_action' as InboxActionType, requiredFeature: null, payload: { requiredFeature: 'sales.quotes.manage' } })
    await expect(accept.loadBeforeRecord!(input, ctx)).rejects.toMatchObject({ status: 403 })
    const user = { ...ctx, userFeatures: ['inbox_ops.*', 'example.custom.manage'] }
    const preview = await accept.loadBeforeRecord!(input, user)
    if (!preview?.recordVersion) throw new Error('Review must bind to evidence')
    expect(await accept.handler(input, { ...user, mutationMode: 'direct' })).toMatchObject({ ok: false, error: 'approval_required' })
    expect(await accept.handler(input, {
      ...user, approvedPendingActionId: 'decision-1', expectedRecordVersions: { [preview.recordId]: preview.recordVersion },
    })).toMatchObject({ ok: true })
    expect(mockExecuteAction).toHaveBeenCalledTimes(1)
  })

  it.each(['pending', 'processing', 'failed'] as const)('leaves a %s order without a receipt to separate human review', async (status) => {
    records({
      status, actionType: 'create_order', requiredFeature: 'sales.orders.manage',
      payload: { ...action.payload, dealStatus: 'won', customerAccepted: true },
      sourceRefs: [{ kind: 'email_body', snippet: 'Approved' }],
    })
    await expect(accept.loadBeforeRecord!(input, ctx)).rejects.toMatchObject({
      status: 409, body: { code: 'customer_acceptance_required', error: expect.stringContaining(proposal.id) },
    })
    expect(await accept.handler(input, { ...ctx, approvedPendingActionId: 'decision-1' })).toMatchObject({
      ok: false, error: 'customer_acceptance_required', href: `/backend/inbox-ops/proposals/${proposal.id}`,
    })
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('allows reviewed bookkeeping for a previously committed order', async () => {
    records({
      status: 'executed', actionType: 'create_order', requiredFeature: 'sales.orders.manage',
      createdEntityId: 'order-1', createdEntityType: 'sales_order', executionError: 'Retry reconciliation',
    }, { status: 'accepted', reviewedAt: updatedAt })
    mockExecuteAction.mockResolvedValueOnce({ success: true, createdEntityId: 'order-1', createdEntityType: 'sales_order' })
    expect(await accept.handler(input, await approve())).toMatchObject({ ok: true, recordId: 'order-1' })
  })

  it('keeps direct noncommercial execution and wildcard permissions', async () => {
    records({ actionType: 'create_contact', payload: { type: 'person', name: 'Jane Doe' }, requiredFeature: 'customers.people.manage' })
    mockExecuteAction.mockResolvedValueOnce({ success: true, createdEntityId: 'contact-1', createdEntityType: 'customer_person' })
    expect(await accept.handler(input, {
      ...ctx, mutationMode: 'direct', userFeatures: ['inbox_ops.proposals.manage', 'customers.*'],
    })).toMatchObject({ ok: true, recordId: 'contact-1' })
  })

  it('requires review before setting a catalog price and preserves direct unpriced creation', async () => {
    const direct = { ...ctx, mutationMode: 'direct' as const, userFeatures: ['inbox_ops.*', 'catalog.*'] }
    const product = { actionType: 'create_product', requiredFeature: 'catalog.products.manage' } as const
    records({ ...product, payload: { title: 'Box', currencyCode: 'EUR', unitPrice: '1.2360' } })
    expect(await accept.handler(input, direct)).toMatchObject({ ok: false, error: 'approval_required' })
    expect(mockExecuteAction).not.toHaveBeenCalled()
    records({ ...product, payload: { title: 'Box' } })
    mockExecuteAction.mockResolvedValueOnce({ success: true, createdEntityId: 'product-1', createdEntityType: 'catalog_product' })
    expect(await accept.handler(input, direct)).toMatchObject({ ok: true, recordId: 'product-1' })
  })

  it('blocks an old approval without evidence even for actions allowed in direct mode', async () => {
    records({ actionType: 'log_activity', requiredFeature: 'customers.activities.manage' })
    expect(await accept.handler(input, {
      ...ctx, userFeatures: ['inbox_ops.*', 'customers.*'], approvedPendingActionId: 'old-decision',
    })).toMatchObject({ ok: false, status: 'conflict' })
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('rejects a missing parent before looking up an action or emitting a preview', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    await expect(accept.loadBeforeRecord!(input, ctx)).rejects.toMatchObject({ status: 409 })
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('requires proposal visibility for a preview and checks canonical target permissions even if extraction omitted them', async () => {
    records({ requiredFeature: null })
    for (const userFeatures of [['inbox_ops.proposals.manage', 'sales.*'], ['inbox_ops.*']]) {
      await expect(accept.loadBeforeRecord!(input, { ...ctx, userFeatures })).rejects.toMatchObject({ status: 403 })
    }
    const approved = await approve()
    expect(await accept.handler(input, { ...approved, userFeatures: ['inbox_ops.*'] })).toMatchObject({ ok: false, status: 'forbidden' })
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('rechecks the requesting key’s target permissions against the approval scope', async () => {
    mockUserHasAllFeatures.mockResolvedValueOnce(false)
    expect(await accept.handler(input, {
      ...await approve(),
      auditCorrelation: { apiKeyId: 'key-1', requestedByUserId: 'staff-1', correlationId: null, pendingActionId: 'decision-1' },
    })).toMatchObject({ ok: false, status: 'forbidden' })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('api_key:key-1', expect.arrayContaining(['sales.quotes.manage']), scope)
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })

  it('will not execute a blocked, reserved, rejected or retired action', async () => {
    const approved = await approve()
    records({}, {}, [{ ...issue, type: 'quantity_mismatch', severity: 'error' }])
    expect(await accept.handler(input, approved)).toMatchObject({ ok: false, status: 'blocked' })
    records({ metadata: { externalReservation: { userId: 'another-user' } } })
    expect(await accept.handler(input, approved)).toMatchObject({ ok: false })
    records({}, { status: 'rejected' })
    expect(await accept.handler(input, approved)).toMatchObject({ ok: false })
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    expect(await accept.handler(input, approved)).toMatchObject({ ok: false, status: 'missing' })
    expect(mockExecuteAction).not.toHaveBeenCalled()
  })
})
