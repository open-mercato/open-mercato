/** @jest-environment node */

import { PATCH } from '@open-mercato/core/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/route'
import { InboxProposal, InboxProposalAction } from '@open-mercato/core/modules/inbox_ops/data/entities'
import { LockMode } from '@mikro-orm/core'
import { emitInboxOpsEvent } from '@open-mercato/core/modules/inbox_ops/events'
import { invalidateCountsCache } from '@open-mercato/core/modules/inbox_ops/lib/cache'
import { z } from 'zod'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockRevalidateOrder = jest.fn()
jest.mock('@open-mercato/core/modules/inbox_ops/lib/revalidateOrder', () => ({
  revalidateOrder: (...args: unknown[]) => mockRevalidateOrder(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

const authResult = {
  sub: 'user-1',
  tenantId: 'tenant-1',
  orgId: 'org-1',
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authResult),
}))

const mockTransactionEm = { flush: jest.fn() }
const mockEm = {
  fork: jest.fn(),
  transactional: jest.fn(),
}
const mockGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'CustomerEntity') return class Customer {}
    if (token === 'crudMutationGuardService') return mockGuard
    return null
  }),
}

const mockEventBus = { emit: jest.fn() }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/inbox_ops/lib/eventBus', () => ({
  resolveOptionalEventBus: jest.fn(() => mockEventBus),
}))

jest.mock('@open-mercato/core/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/inbox_ops/lib/cache', () => ({
  resolveCache: jest.fn(),
  invalidateCountsCache: jest.fn(),
}))

const mockGetInboxAction = jest.fn()

jest.mock('@/.mercato/generated/inbox-actions.generated', () => ({
  getInboxAction: (...args: unknown[]) => mockGetInboxAction(...args),
}))

const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function makeRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/inbox_ops/proposals/11111111-1111-4111-8111-111111111111/actions/22222222-2222-4222-8222-222222222222', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('PATCH /api/inbox_ops/proposals/[id]/actions/[actionId]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.transactional.mockImplementation((work) => work(mockTransactionEm))
    mockTransactionEm.flush.mockResolvedValue(undefined)
    mockGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: false })
    mockGetInboxAction.mockReturnValue(undefined)
  })

  it('resolves the old draft warning when the new recipient is known', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222', proposalId: '11111111-1111-4111-8111-111111111111', actionType: 'draft_reply', status: 'pending',
      payload: { to: 'old@example.com', subject: 'Meeting', body: 'Hello' },
    }
    const error = { foundValue: action.payload.to, resolved: false }
    mockFindOneWithDecryption.mockResolvedValueOnce(action).mockResolvedValueOnce({ id: action.proposalId })
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'person', primaryEmail: 'new@example.com', kind: 'person' }])
      .mockResolvedValueOnce([error])
    const response = await PATCH(makeRequest({ payload: { to: 'new@example.com' } }))
    expect(response.status).toBe(200)
    expect(error.resolved).toBe(true)
    expect(mockFindWithDecryption).toHaveBeenLastCalledWith(
      mockTransactionEm, expect.anything(), expect.objectContaining({ type: 'unknown_contact', actionId: action.id }),
      undefined, expect.anything(),
    )
  })

  it('clears stale shipment selectors without dropping the order or the replacement tracking number', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222', proposalId: '11111111-1111-4111-8111-111111111111', actionType: 'update_shipment', status: 'pending',
      payload: { orderNumber: 'O1', statusLabel: 'Shipped', shipmentId: '11111111-1111-4111-8111-111111111111', shipmentNumber: 'S1' },
    }
    mockFindOneWithDecryption.mockResolvedValueOnce(action).mockResolvedValueOnce({ id: action.proposalId })
    const response = await PATCH(makeRequest({ payload: { shipmentId: '', shipmentNumber: '', trackingNumbers: ['NEW'] } }))
    expect(response.status).toBe(200)
    expect(action.payload).toEqual({ orderNumber: 'O1', statusLabel: 'Shipped', trackingNumbers: ['NEW'] })
  })

  it('merges payload and saves the action', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status: 'pending',
      payload: {
        customerName: 'Old Name',
        customerEmail: 'old@example.test',
        customerEntityId: '11111111-1111-4111-8111-111111111111',
        shippingAddressId: '22222222-2222-4222-8222-222222222222',
        billingAddressId: '33333333-3333-4333-8333-333333333333',
        currencyCode: 'USD',
        channelId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        lineItems: [{ productName: 'Widget', quantity: '10' }],
      },
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(makeRequest({ payload: { customerName: 'New Name', customerEmail: '' } }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
    expect(mockRevalidateOrder).toHaveBeenCalledWith(mockTransactionEm, action, expect.anything(), mockContainer, { edited: true })
    for (const key of ['customerEmail', 'customerEntityId', 'shippingAddressId', 'billingAddressId']) {
      expect(action.payload).not.toHaveProperty(key)
    }
    expect(action.payload).toEqual(
      expect.objectContaining({ customerName: 'New Name', currencyCode: 'USD' }),
    )
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      1,
      mockTransactionEm,
      InboxProposalAction,
      { id: '22222222-2222-4222-8222-222222222222', proposalId: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/__tests__/route.test.ts
=======
  it.each(['Company', 'COMPANY'])('stores the edited contact type %p in its normalized form', async (type) => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_contact',
      status: 'pending',
      payload: { type: 'person', name: 'Acme Wholesale', source: 'inbox_ops' },
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(makeRequest({ payload: { type } }))

    expect(response.status).toBe(200)
    expect(action.payload).toEqual({ type: 'company', name: 'Acme Wholesale', source: 'inbox_ops' })
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

  it('stores a contact type rewritten by a mutation guard in its normalized form', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_contact',
      status: 'pending',
      payload: { type: 'person', name: 'Acme Wholesale', source: 'inbox_ops' },
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: true,
      modifiedPayload: { payload: { type: 'COMPANY' } },
      runAfterSuccess: async () => undefined,
    })

    const response = await PATCH(makeRequest({ payload: { type: 'person' } }))

    expect(response.status).toBe(200)
    expect(action.payload).toEqual({ type: 'company', name: 'Acme Wholesale', source: 'inbox_ops' })
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/__tests__/route.test.ts
  it.each(['processing', 'executed'])('leaves a %s action unchanged at the locked read', async (status) => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status,
      payload: {},
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(makeRequest({ payload: { customerName: 'New Name' } }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload).toEqual({ error: 'Action already processed' })
    expect(action.payload).toEqual({})
    expect(mockFindOneWithDecryption).toHaveBeenNthCalledWith(
      1, mockTransactionEm, InboxProposalAction, expect.anything(),
      { lockMode: LockMode.PESSIMISTIC_WRITE }, expect.anything(),
    )
    expect(mockTransactionEm.flush).not.toHaveBeenCalled()
    expect(mockGuard.validateMutation).not.toHaveBeenCalled()
    expect(mockGuard.afterMutationSuccess).not.toHaveBeenCalled()
    expect(invalidateCountsCache).not.toHaveBeenCalled()
    expect(emitInboxOpsEvent).not.toHaveBeenCalled()
  })

  it('returns 404 when action not found', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await PATCH(makeRequest({ payload: { customerName: 'Test' } }))
    const payload = await response.json()

    expect(response.status).toBe(404)
    expect(payload.error).toContain('Action not found')
  })

  it('returns 409 when proposal has been superseded', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status: 'pending',
      payload: {},
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(null)

    const response = await PATCH(makeRequest({ payload: { customerName: 'Test' } }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.error).toContain('superseded')
  })

  it('returns 400 for invalid edit payload', async () => {
    const response = await PATCH(makeRequest({ invalid: 'field' }))
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload.error).toContain('Invalid payload')
  })

  it('allows editing a failed action', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status: 'failed',
      payload: {
        customerName: 'Old',
        currencyCode: 'EUR',
        channelId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        lineItems: [{ productName: 'Item', quantity: '5' }],
      },
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(makeRequest({ payload: { customerName: 'Fixed Name' } }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
  })

  it('returns a 409 optimistic-lock conflict on a stale action edit instead of overwriting', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status: 'pending',
      payload: {
        customerName: 'Current Name',
        currencyCode: 'USD',
        channelId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        lineItems: [{ productName: 'Widget', quantity: '10' }],
      },
      updatedAt: new Date('2026-06-18T12:00:00.000Z'),
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(
      makeRequest(
        { payload: { customerName: 'Stale Name' } },
        { [OPTIMISTIC_LOCK_HEADER]: '2026-06-18T11:00:00.000Z' },
      ),
    )
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.code).toBe('optimistic_lock_conflict')
    expect(action.payload).toEqual(
      expect.objectContaining({ customerName: 'Current Name' }),
    )
    expect(mockTransactionEm.flush).not.toHaveBeenCalled()
  })

  it('saves the action when the expected version matches the current one', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_order',
      status: 'pending',
      payload: {
        customerName: 'Old Name',
        currencyCode: 'USD',
        channelId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        lineItems: [{ productName: 'Widget', quantity: '10' }],
      },
      updatedAt: new Date('2026-06-18T12:00:00.000Z'),
    } as unknown as InboxProposalAction

    const proposal = {
      id: '11111111-1111-4111-8111-111111111111',
      isActive: true,
    } as unknown as InboxProposal

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(proposal)

    const response = await PATCH(
      makeRequest(
        { payload: { customerName: 'New Name' } },
        { [OPTIMISTIC_LOCK_HEADER]: '2026-06-18T12:00:00.000Z' },
      ),
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
    expect(action.payload).toEqual(
      expect.objectContaining({ customerName: 'New Name', currencyCode: 'USD' }),
    )
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

  it('runs the mutation success hook, cache invalidation, and event after commit', async () => {
    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '22222222-2222-4222-8222-222222222222', proposalId: '11111111-1111-4111-8111-111111111111', actionType: 'create_quote', status: 'pending',
        payload: { customerName: 'Old Name' },
      })
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true })
    mockGetInboxAction.mockReturnValue({ payloadSchema: z.object({ customerName: z.string() }) })
    const guardMetadata = { approvalId: 'synthetic-approval' }
    mockGuard.validateMutation.mockResolvedValueOnce({ ok: true, shouldRunAfterSuccess: true, metadata: guardMetadata })
    mockEm.transactional.mockImplementationOnce(async (work) => {
      const result = await work(mockTransactionEm)
      expect(mockTransactionEm.flush).toHaveBeenCalled()
      expect(mockGuard.afterMutationSuccess).not.toHaveBeenCalled()
      expect(invalidateCountsCache).not.toHaveBeenCalled()
      expect(emitInboxOpsEvent).not.toHaveBeenCalled()
      return result
    })

    const response = await PATCH(makeRequest({ payload: { customerName: 'New Name' } }))

    expect(response.status).toBe(200)
    expect(mockGuard.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({ metadata: guardMetadata }))
    expect(invalidateCountsCache).toHaveBeenCalled()
    expect(emitInboxOpsEvent).toHaveBeenCalledWith(
      'inbox_ops.action.edited',
      expect.objectContaining({ actionId: '22222222-2222-4222-8222-222222222222' }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/__tests__/route.test.ts
=======
  it('keeps the case-sensitive payload of another registered action unchanged on edit', async () => {
    mockGetInboxAction.mockReturnValue({
      type: 'vendor_route_shipment',
      payloadSchema: z.object({
        type: z.enum(['B2B', 'B2C']),
        contactType: z.enum(['Carrier', 'Broker']),
        note: z.string().optional(),
      }),
    })
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'vendor_route_shipment',
      status: 'pending',
      payload: { type: 'B2B', contactType: 'Carrier' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true } as unknown as InboxProposal)

    const response = await PATCH(makeRequest({ payload: { note: 'Call before delivery' } }))

    expect(response.status).toBe(200)
    expect(action.payload).toEqual({ type: 'B2B', contactType: 'Carrier', note: 'Call before delivery' })
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

  it('stores the edited contact type of a link_contact action in its normalized form', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'link_contact',
      status: 'pending',
      payload: {
        emailAddress: 'buyer@example.com',
        contactId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        contactType: 'person',
        contactName: 'Acme Wholesale',
      },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true } as unknown as InboxProposal)

    const response = await PATCH(makeRequest({ payload: { contactType: 'Company' } }))

    expect(response.status).toBe(200)
    expect(action.payload).toEqual(expect.objectContaining({ contactType: 'company' }))
  })

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/__tests__/route.test.ts
  it('validates the edit against an overridden action payloadSchema (#6279)', async () => {
    mockGetInboxAction.mockReturnValue({
      type: 'create_quote',
      payloadSchema: z.object({
        customerName: z.string().min(1),
        customerEmail: z.string().email(),
      }),
    })
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_quote',
      status: 'pending',
      payload: { customerName: 'A. Person', customerEmail: 'a@example.com' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true } as unknown as InboxProposal)

    const response = await PATCH(makeRequest({ payload: { customerName: 'B. Person' } }))
    const payload = await response.json()

    expect(mockGetInboxAction).toHaveBeenCalledWith('create_quote')
    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
    expect(action.payload).toEqual({ customerName: 'B. Person', customerEmail: 'a@example.com' })
    expect(mockTransactionEm.flush).toHaveBeenCalled()
  })

  it('rejects an edit the overridden action payloadSchema refuses (#6279)', async () => {
    mockGetInboxAction.mockReturnValue({
      type: 'create_quote',
      payloadSchema: z.object({ customerEmail: z.string().email() }),
    })
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_quote',
      status: 'pending',
      payload: { customerEmail: 'a@example.com' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true } as unknown as InboxProposal)

    const response = await PATCH(makeRequest({ payload: { customerEmail: 'not-an-email' } }))
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload.error).toContain('customerEmail')
    expect(mockTransactionEm.flush).not.toHaveBeenCalled()
  })

  it('falls back to the installed schema when no action definition is registered', async () => {
    const action = {
      id: '22222222-2222-4222-8222-222222222222',
      proposalId: '11111111-1111-4111-8111-111111111111',
      actionType: 'create_quote',
      status: 'pending',
      payload: { customerName: 'A. Person', customerEmail: 'a@example.com' },
    } as unknown as InboxProposalAction

    mockFindOneWithDecryption
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111', isActive: true } as unknown as InboxProposal)

    const response = await PATCH(makeRequest({ payload: { customerName: 'B. Person' } }))
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload.error).toContain('Invalid payload for create_quote')
    expect(mockTransactionEm.flush).not.toHaveBeenCalled()
  })

  it('returns 401 when not authenticated', async () => {
    const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
      getAuthFromRequest: jest.Mock
    }
    getAuthFromRequest.mockResolvedValueOnce(null)

    const response = await PATCH(makeRequest({ payload: {} }))
    expect(response.status).toBe(401)
  })
})
