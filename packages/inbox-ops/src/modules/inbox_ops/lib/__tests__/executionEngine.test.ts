/** @jest-environment node */

import {
  executeAction,
  rejectAction,
  rejectProposal,
  recalculateProposalStatus,
  acceptAllActions,
  ensureUserCanExecuteAction,
  getRequiredFeature,
  reconcileCompletedAction,
  tryRejectAction,
  tryRejectProposal,
} from '../executionEngine'
import type { InboxActionType, InboxProposal, InboxProposalAction } from '../../data/entities'
import { REQUIRED_FEATURES_MAP } from '../constants'
import { loadActionReview } from '../proposalReview'

const mockRevalidateOrder = jest.fn()
jest.mock('../revalidateOrder', () => ({
  revalidateDependencies: (...args: unknown[]) => mockRevalidateOrder(...args),
  revalidateOrder: (...args: unknown[]) => mockRevalidateOrder(...args),
}))

const mockLockProposal = jest.fn()
const mockEligibilityErrors = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => (args[3] as { lockMode?: unknown })?.lockMode ? mockLockProposal(...args) : mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => (args[2] as { severity?: string })?.severity === 'error' ? mockEligibilityErrors(...args) : mockFindWithDecryption(...args),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@/.mercato/generated/inbox-actions.generated', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sales = require('@open-mercato/core/modules/sales/inbox-actions')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const customers = require('@open-mercato/core/modules/customers/inbox-actions')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const catalog = require('@open-mercato/core/modules/catalog/inbox-actions')
  const allActions = [
    { type: 'custom_action', requiredFeature: 'example.custom.manage' },
    ...(sales.default ?? sales.inboxActions ?? []),
    ...(customers.default ?? customers.inboxActions ?? []),
    ...(catalog.default ?? catalog.inboxActions ?? []),
  ]
  const actionTypeMap = new Map(allActions.map((a: { type: string }) => [a.type, a]))
  return {
    inboxActions: allActions,
    getInboxAction: (type: string) => actionTypeMap.get(type),
    getRegisteredActionTypes: () => Array.from(actionTypeMap.keys()),
  }
})

function createMockEm() {
  const em: Record<string, jest.Mock> = {
    fork: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    nativeUpdate: jest.fn(),
    flush: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (work: (transaction: unknown) => unknown) => work(em))
  em.flush.mockResolvedValue(undefined)
  return em
}

const mockRbacService = {
  userHasAllFeatures: jest.fn(),
}

const mockCommandBus = {
  execute: jest.fn(),
}

const mockEventBus = {
  emit: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string): unknown => {
    if (token === 'rbacService') return mockRbacService
    if (token === 'commandBus') return mockCommandBus
    return null
  }),
}

const MockCustomerEntity = class {} as unknown
const MockSalesOrder = class {} as unknown
const MockSalesShipment = class {} as unknown
const MockSalesChannel = class {} as unknown
const MockDictionary = class {} as unknown
const MockDictionaryEntry = class {} as unknown

function makeCtx(em: ReturnType<typeof createMockEm>, overrides?: Record<string, unknown>) {
  return {
    em,
    userId: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    eventBus: mockEventBus,
    container: mockContainer,
    entities: {
      CustomerEntity: MockCustomerEntity,
      SalesOrder: MockSalesOrder,
      SalesShipment: MockSalesShipment,
      SalesChannel: MockSalesChannel,
      Dictionary: MockDictionary,
      DictionaryEntry: MockDictionaryEntry,
    },
    ...overrides,
  } as any
}

const VALID_UUID = '123e4567-e89b-4d56-a456-426614174000'
const VALID_UUID_2 = '123e4567-e89b-4d56-a456-426614174001'

function makeAction(overrides?: Partial<InboxProposalAction>): InboxProposalAction {
  return {
    id: 'action-1',
    proposalId: 'proposal-1',
    actionType: 'create_order',
    status: 'pending',
    payload: {
      customerName: 'Test Customer',
      channelId: VALID_UUID,
      currencyCode: 'EUR',
      lineItems: [{ productName: 'Widget', quantity: '10' }],
    },
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    sortOrder: 0,
    deletedAt: null,
    ...overrides,
  } as unknown as InboxProposalAction
}

describe('executionEngine', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockLockProposal.mockResolvedValue({ id: 'proposal-1', status: 'pending' })
    mockEligibilityErrors.mockResolvedValue([])
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
    mockEventBus.emit.mockResolvedValue(undefined)
    mockCommandBus.execute.mockResolvedValue({ result: {} })
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
    mockContainer.resolve.mockImplementation((token: string) => {
      if (token === 'rbacService') return mockRbacService
      if (token === 'commandBus') return mockCommandBus
      return null
    })
  })

  describe('executeAction', () => {
    it('links all matching lines after external product creation, preserves other issues and rechecks pricing', async () => {
      const em = createMockEm()
      const ctx = makeCtx(em)
      const Product = class {}
      mockContainer.resolve.mockImplementation((name: string) => name === 'CatalogProduct' ? Product : null)
      const product = makeAction({
        actionType: 'create_product', status: 'executed', createdEntityId: VALID_UUID,
        payload: { title: 'Coffee', sku: 'A' },
      })
      const order = makeAction({
        id: 'order',
        payload: { lineItems: [
          ...['A', 'A', 'B'].map((sku) => ({ productName: 'Coffee', sku })),
          { productName: 'Coffee', kind: 'service' },
        ] },
      })
      const issue = { actionId: order.id, foundValue: 'Coffee', expectedValue: 'A', resolved: false }
      const unrelated = { ...issue, expectedValue: 'B' }
      mockFindWithDecryption.mockImplementation(async (_manager, entity, where) => {
        if (entity === Product) return [{ id: VALID_UUID, title: 'Coffee beans', sku: 'CORRECTED' }]
        if (where.type === 'product_not_found') return [issue, unrelated]
        if (where.actionType) return [order]
        return []
      })
      await reconcileCompletedAction(product, ctx)
      expect(order.payload.lineItems).toEqual([
        { productName: 'Coffee beans', sku: 'CORRECTED', productId: VALID_UUID },
        { productName: 'Coffee beans', sku: 'CORRECTED', productId: VALID_UUID },
        { productName: 'Coffee', sku: 'B' },
        { productName: 'Coffee', kind: 'service' },
      ])
      expect(issue.resolved).toBe(true)
      expect(unrelated.resolved).toBe(false)
      expect(mockRevalidateOrder).toHaveBeenCalledWith(em, [order], expect.anything(), mockContainer)
    })

    it('does not execute after retirement wins the proposal row lock', async () => {
      const em = createMockEm()
      mockLockProposal.mockResolvedValueOnce(null)
      expect(await executeAction(makeAction(), makeCtx(em))).toMatchObject({ statusCode: 409 })
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it.each(['changed', 'unchanged'])('checks %s evidence under both locks before claiming a reviewed write', async (state) => {
      const em = createMockEm()
      const ctx = makeCtx(em)
      const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
      const updatedAt = new Date('2026-12-01T10:00:00Z')
      const proposal = { id: 'proposal-1', status: 'pending', confidence: '0.95', updatedAt } as InboxProposal
      const action = makeAction({ actionType: 'create_quote', confidence: '0.9', updatedAt })
      mockFindOneWithDecryption.mockResolvedValueOnce(action)
      const review = await loadActionReview(ctx.em, proposal, action.id, scope)
      if (!review) throw new Error('Review must bind to evidence')
      mockLockProposal.mockResolvedValueOnce(proposal).mockResolvedValueOnce({
        ...action, payload: state === 'changed' ? { ...action.payload, customerName: 'Another buyer' } : action.payload,
      })
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce({ ...action, status: 'processing' })
      mockCommandBus.execute.mockResolvedValueOnce({ result: { quoteId: 'approved-quote' } })
      const result = await executeAction(action, { ...ctx, expectedReviewVersion: review.version })
      expect(mockLockProposal).toHaveBeenNthCalledWith(
        2,
        em, expect.anything(), { ...scope, id: action.id, proposalId: proposal.id, isActive: true, deletedAt: null },
        expect.objectContaining({ lockMode: expect.anything(), refresh: true }), scope,
      )
      if (state === 'changed') {
        expect(result).toMatchObject({ success: false, statusCode: 409 })
        expect(em.nativeUpdate).not.toHaveBeenCalled()
        expect(mockCommandBus.execute).not.toHaveBeenCalled()
      } else {
        expect(result).toMatchObject({ success: true, createdEntityId: 'approved-quote' })
        expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
        expect(mockCommandBus.execute).toHaveBeenCalledWith(
          'sales.quotes.create', expect.objectContaining({ input: expect.objectContaining({ creationKey: 'inbox-ops:action-1' }) }),
        )
      }
    })

    it('skips blocked actions in bulk and checks the next action against fresh errors', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const actions = [
        makeAction({ id: 'blocked' }),
        makeAction({ id: 'incomplete', actionType: 'create_contact', payload: { name: 'Jo', type: 'Person' } }),
        makeAction({ id: 'approved' }),
      ]
      mockFindWithDecryption.mockResolvedValueOnce(actions)
      mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where) =>
        actions.find((action) => action.id === where.id) ?? null)
      mockEligibilityErrors.mockResolvedValueOnce([{ actionId: 'blocked', severity: 'error', resolved: false }])
      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-1' } })
      const result = await acceptAllActions('proposal-1', makeCtx(em))
      expect(result.skipped.map((item) => item.actionId)).toEqual(['blocked', 'incomplete'])
      expect(result.untouched).toBe(0)
      expect(result.stoppedOnFailure).toBe(false)
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      expect(mockCommandBus.execute).toHaveBeenCalledWith('sales.orders.create', expect.objectContaining({
        input: expect.objectContaining({ creationKey: 'inbox-ops:approved' }),
      }))
    })

    it('retains the Sales document after an event error and retries bookkeeping only', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction()
      mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where) =>
        where.id === action.id ? action : null)
      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-1' } })
      mockEventBus.emit.mockRejectedValueOnce(new Error('Queue unavailable'))
      const ctx = makeCtx(em)
      expect(await executeAction(action, ctx)).toMatchObject({ success: true, createdEntityId: 'order-1', statusCode: 200, warning: expect.any(String) })
      expect(action.status).toBe('executed')
      expect(action.executionError).toBeTruthy()
      expect(await executeAction(action, ctx)).toMatchObject({ success: true, createdEntityId: 'order-1' })
      expect(action.executionError).toBeNull()
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      expect(mockEventBus.emit).toHaveBeenCalledTimes(2)
    })

    it('does not steal a stale linked-form reservation or reject the proposal', async () => {
      const em = createMockEm()
      const action = makeAction({ status: 'processing', actionType: 'create_quote', updatedAt: new Date(0) })
      const reserved = { ...action, metadata: { externalReservation: { userId: 'reviewer' } } }
      mockLockProposal.mockResolvedValueOnce({ id: action.proposalId }).mockResolvedValueOnce(reserved)
      expect(await executeAction(action, makeCtx(em))).toMatchObject({ statusCode: 409 })
      mockFindWithDecryption.mockResolvedValueOnce([reserved])
      expect(await tryRejectProposal(action.proposalId, makeCtx(em))).toBe(false)
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('replays a stale Sales claim with the original creation key', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction({ status: 'processing', actionType: 'create_quote' })
      mockFindOneWithDecryption.mockResolvedValueOnce(action)
      mockCommandBus.execute.mockResolvedValue({ result: { quoteId: 'existing', duplicate: true } })
      expect(await executeAction(action, makeCtx(em))).toMatchObject({ createdEntityId: 'existing' })
      expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        status: 'processing', updatedAt: { $lt: expect.any(Date) },
      }), expect.anything())
      expect(mockCommandBus.execute).toHaveBeenCalledWith('sales.quotes.create', expect.objectContaining({
        input: expect.objectContaining({ creationKey: 'inbox-ops:action-1' }),
      }))
    })

    it('returns 403 when user lacks required feature', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)
      const em = createMockEm()
      const action = makeAction()

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(403)
      expect(result.error).toContain('Insufficient permissions')
      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })

    it('uses the registered permission for a custom action independently of its payload', async () => {
      const action = makeAction({ actionType: 'custom_action' as never, payload: { requiredFeature: 'ignored' } })
      await expect(ensureUserCanExecuteAction(action, makeCtx(createMockEm()))).resolves.toEqual(['example.custom.manage'])
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['example.custom.manage'], expect.anything())
    })

    it('fails closed (403) when the action type has no required feature mapped (#2700)', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(true)
      const em = createMockEm()
      const action = makeAction({ actionType: 'unknown_action_without_feature' as never })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(403)
      expect(result.error).toContain('No required feature')
      expect(mockRbacService.userHasAllFeatures).not.toHaveBeenCalled()
      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })

    it('returns 409 when optimistic lock fails (action already processed)', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(0)
      const action = makeAction()

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(409)
      expect(result.error).toContain('already processed')
    })

    it('executes action successfully and creates entity', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({ status: 'processing' })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      const operationLogEntry = {
        id: 'log-1',
        undoToken: 'undo-1',
        commandId: 'sales.orders.create',
        createdAt: new Date('2026-03-19T09:00:00.000Z'),
      }
      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-1' }, logEntry: operationLogEntry })

      const action = makeAction()
      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('order-1')
      expect(result.createdEntityType).toBe('sales_order')
      expect(result.operationLogEntry).toEqual(operationLogEntry)
      expect(freshAction.status).toBe('executed')
      expect(freshAction.executedByUserId).toBe('user-1')
      expect(freshAction.createdEntityId).toBe('order-1')
    })

    it('marks action as failed and emits failure event on error', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({ status: 'processing' })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute.mockRejectedValue(new Error('Command failed'))

      const action = makeAction()
      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.error).toBe('Action execution failed')
      expect(freshAction.status).toBe('failed')
      expect(freshAction.executionError).toBe('Action execution failed')
      expect(mockEventBus.emit).toHaveBeenCalledWith(
        'inbox_ops.action.failed',
        expect.objectContaining({ actionId: freshAction.id }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })

    it('emits action.executed event on success', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({ status: 'processing' })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-1' } })

      const action = makeAction()
      await executeAction(action, makeCtx(em))

      expect(mockEventBus.emit).toHaveBeenCalledWith(
        'inbox_ops.action.executed',
        expect.objectContaining({
          actionId: freshAction.id,
          actionType: 'create_order',
          createdEntityId: 'order-1',
          createdEntityType: 'sales_order',
        }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })
  })

  describe('rejectAction', () => {
    it('rejects and recalculates proposal status', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const action = makeAction()
      mockFindOneWithDecryption.mockResolvedValueOnce(action)

      await expect(rejectAction(action, makeCtx(em))).resolves.toBeUndefined()

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: 'action-1', status: { $in: ['pending', 'failed'] } }),
        expect.objectContaining({ status: 'rejected' }),
      )
      expect(mockEventBus.emit).toHaveBeenCalledWith(
        'inbox_ops.action.rejected',
        expect.objectContaining({ actionId: 'action-1' }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })

    it('reports an unclaimed rejection without running side effects', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(0)
      const action = makeAction()

      await expect(tryRejectAction(action, makeCtx(em))).resolves.toBe(false)

      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockEventBus.emit).not.toHaveBeenCalled()
    })
  })

  describe('rejectProposal', () => {
    it('bulk rejects all pending actions and resolves discrepancies', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      await rejectProposal('proposal-1', makeCtx(em))

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ proposalId: 'proposal-1', status: { $in: ['pending', 'failed'] } }),
        expect.objectContaining({ status: 'rejected' }),
      )
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ proposalId: 'proposal-1', resolved: false }),
        { resolved: true },
      )
      expect(mockEventBus.emit).toHaveBeenCalledWith(
        'inbox_ops.proposal.rejected',
        expect.objectContaining({ proposalId: 'proposal-1' }),
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })
  })

  describe('recalculateProposalStatus', () => {
    it('closes mixed outcomes and starts the email retention clock at review completion', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'partial', inboxEmailId: 'mail' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([{ status: 'executed' }, { status: 'rejected' }])
      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant', organizationId: 'org' }, 'reviewer')
      expect(proposal).toMatchObject({ status: 'partial', reviewedAt: expect.any(Date), reviewedByUserId: 'reviewer' })
      expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        id: 'mail', status: { $in: ['needs_review', 'processed'] },
      }), { status: 'processed', updatedAt: expect.any(Date) })
    })

    it('honors explicit dismissal even when extraction suggested no actions', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'pending' }
      mockLockProposal.mockResolvedValue(proposal)
      await rejectProposal(proposal.id, makeCtx(em))
      expect(proposal).toMatchObject({ status: 'rejected', reviewedAt: expect.any(Date) })
    })

    it('sets status to accepted when all actions are accepted/executed', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'pending' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([
        { status: 'executed' },
        { status: 'accepted' },
      ])

      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(proposal.status).toBe('accepted')
      expect(em.flush).toHaveBeenCalled()
    })

    it('sets status to rejected when all actions are rejected', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'pending' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([
        { status: 'rejected' },
        { status: 'rejected' },
      ])

      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(proposal.status).toBe('rejected')
    })

    it('sets status to partial when actions have mixed statuses', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'pending' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([
        { status: 'executed' },
        { status: 'pending' },
      ])

      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(proposal.status).toBe('partial')
    })

    it('keeps status as pending when all actions are pending', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'pending' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([
        { status: 'pending' },
        { status: 'pending' },
      ])

      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(proposal.status).toBe('pending')
      expect(em.flush).toHaveBeenCalledTimes(0)
    })

    it('sets status to pending when no actions exist', async () => {
      const em = createMockEm()
      const proposal = { id: 'p-1', status: 'partial' }
      mockLockProposal.mockResolvedValueOnce(proposal)
      mockFindWithDecryption.mockResolvedValueOnce([])

      await recalculateProposalStatus(em as any, 'p-1', { tenantId: 'tenant-1', organizationId: 'org-1' })

      expect(proposal.status).toBe('pending')
      expect(em.flush).toHaveBeenCalled()
    })
  })

  describe('acceptAllActions', () => {
    it('executes actions in sort order and stops on first failure', async () => {
      const em = createMockEm()
      const action1 = makeAction({ id: 'a-1', sortOrder: 0 } as any)
      const action2 = makeAction({ id: 'a-2', sortOrder: 1 } as any)

      mockFindWithDecryption.mockResolvedValueOnce([action1, action2])

      // First executeAction: succeeds
      em.nativeUpdate.mockResolvedValueOnce(1)
      const freshAction1 = makeAction({ id: 'a-1', status: 'processing' })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction1)
      mockCommandBus.execute.mockResolvedValueOnce({ result: { orderId: 'o-1' } })

      // Second executeAction: claim fails
      em.nativeUpdate.mockResolvedValueOnce(0)

      const { results, stoppedOnFailure } = await acceptAllActions('proposal-1', makeCtx(em))

      expect(results).toHaveLength(2)
      expect(results[0].success).toBe(true)
      expect(results[1].success).toBe(false)
      expect(stoppedOnFailure).toBe(true)
    })

    it('returns empty results when no pending actions', async () => {
      const em = createMockEm()
      mockFindWithDecryption.mockResolvedValueOnce([])

      const { results, stoppedOnFailure } = await acceptAllActions('proposal-1', makeCtx(em))

      expect(results).toHaveLength(0)
      expect(stoppedOnFailure).toBe(false)
    })
  })

  describe('executeAction — create_contact dedup', () => {
    it('returns existing contact instead of creating duplicate when email matches', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-contact',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'Jane Doe',
          email: 'jane@example.com',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({
          id: 'existing-contact-1',
          entityType: 'person',
          primaryEmail: 'jane@example.com',
        })

      const action = makeAction({
        id: 'a-contact',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Jane Doe',
          email: 'jane@example.com',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('existing-contact-1')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })
  })

  describe('executeAction — create_contact permissions follow the normalized contact type', () => {
    const PEOPLE_FEATURE = 'customers.people.manage'
    const COMPANIES_FEATURE = 'customers.companies.manage'

    function grantFeatures(...granted: string[]) {
      const grantedSet = new Set(granted)
      mockRbacService.userHasAllFeatures.mockImplementation(
        async (_userId: string, features: string[]) => features.every((feature) => grantedSet.has(feature)),
      )
    }

    function makeContactAction(type: unknown, overrides?: Partial<InboxProposalAction>) {
      return makeAction({
        id: 'a-contact-type',
        actionType: 'create_contact',
        payload: { type, name: 'Acme Wholesale', source: 'inbox_ops' },
        ...overrides,
      })
    }

    it.each(['Company', 'COMPANY', 'company'])(
      'denies type %p to a user with people access only, without claiming or creating a company',
      async (type) => {
        grantFeatures(PEOPLE_FEATURE)
        const em = createMockEm()

        const result = await executeAction(makeContactAction(type), makeCtx(em))

        expect(result.success).toBe(false)
        expect(result.statusCode).toBe(403)
        expect(result.error).toContain(COMPANIES_FEATURE)
        expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
          'user-1',
          [COMPANIES_FEATURE],
          { tenantId: 'tenant-1', organizationId: 'org-1' },
        )
        expect(em.nativeUpdate).not.toHaveBeenCalled()
        expect(mockCommandBus.execute).not.toHaveBeenCalled()
      },
    )

    it.each(['Company', 'COMPANY'])('creates a company for type %p when the user has company access', async (type) => {
      grantFeatures(COMPANIES_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction(type, { status: 'processing' }))
      mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'company-1' } })

      const result = await executeAction(makeContactAction(type), makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityType).toBe('customer_company')
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.companies.create', expect.anything())
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledTimes(1)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        'user-1',
        [COMPANIES_FEATURE],
        expect.anything(),
      )
    })

    it.each(['person', 'Person'])('keeps requiring only people access for type %p', async (type) => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction(type, { status: 'processing' }))
      mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'person-1' } })

      const result = await executeAction(makeContactAction(type), makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityType).toBe('customer_person')
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledTimes(1)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith('user-1', [PEOPLE_FEATURE], expect.anything())
    })

    it.each([' company ', 'organization', '', undefined, 42])(
      'keeps rejecting an unrecognized type %p as an invalid payload without creating a company',
      async (type) => {
        grantFeatures(PEOPLE_FEATURE)
        const em = createMockEm()
        em.nativeUpdate.mockResolvedValue(1)
        const claimedAction = makeContactAction(type, { status: 'processing' })
        mockFindOneWithDecryption.mockResolvedValueOnce(claimedAction)

        const result = await executeAction(makeContactAction(type), makeCtx(em))

        expect(result.success).toBe(false)
        expect(result.statusCode).toBe(400)
        expect(result.error).toContain('Invalid create_contact payload')
        expect(claimedAction.status).toBe('failed')
        expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledTimes(1)
        expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith('user-1', [PEOPLE_FEATURE], expect.anything())
        expect(mockCommandBus.execute).not.toHaveBeenCalled()
      },
    )

    const CLAIM_FILTER = expect.objectContaining({
      id: 'a-contact-type',
      proposalId: 'proposal-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: { $in: ['pending', 'failed'] },
      deletedAt: null,
    })

    it('claims only the reviewed millisecond and reads the action back inside one transaction', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      const claimTx = createMockEm()
      const updatedAt = new Date('2026-01-01T00:00:00.999123Z')
      claimTx.nativeUpdate.mockResolvedValue(1)
      em.transactional.mockImplementationOnce(async (work: (transaction: unknown) => unknown) => work(claimTx))
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction('person', { status: 'processing' }))
      mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'person-1' } })

      await executeAction(makeContactAction('person', { status: 'failed', executionError: 'earlier error', updatedAt }), makeCtx(em))

      expect(claimTx.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        CLAIM_FILTER,
        { status: 'processing', executionError: null, updatedAt: expect.any(Date) },
      )
      expect(claimTx.nativeUpdate.mock.calls[0][1].updatedAt).toEqual({
        $gte: new Date('2026-01-01T00:00:00.999Z'),
        $lt: new Date('2026-01-01T00:00:01.000Z'),
      })
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        claimTx,
        expect.anything(),
        { id: 'a-contact-type', proposalId: 'proposal-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
        undefined,
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })

    it('rolls the claim back when the claimed action is blocked by an unresolved error', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction('person', { status: 'processing' }))
      mockEligibilityErrors.mockResolvedValueOnce([
        { actionId: 'a-contact-type', severity: 'error', resolved: false },
      ])

      const transactionOutcome = jest.fn()
      em.transactional.mockImplementation(async (work: (transaction: unknown) => unknown) => {
        try {
          const value = await work(em)
          transactionOutcome('committed')
          return value
        } catch (err) {
          transactionOutcome('rolled back')
          throw err
        }
      })

      const result = await executeAction(makeContactAction('person', { status: 'failed', executionError: 'earlier error' }), makeCtx(em))

      expect(result).toEqual({
        success: false,
        skipped: true,
        error: 'Resolve errors before accepting',
        statusCode: 422,
      })
      expect(transactionOutcome).toHaveBeenCalledWith('rolled back')
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(em.flush).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(mockEventBus.emit).not.toHaveBeenCalled()
    })

    it('rolls the claim back when the claimed action needs a feature the user lacks', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction('Company', { status: 'processing' }))

      const transactionOutcome = jest.fn()
      em.transactional.mockImplementation(async (work: (transaction: unknown) => unknown) => {
        try {
          const value = await work(em)
          transactionOutcome('committed')
          return value
        } catch (err) {
          transactionOutcome('rolled back')
          throw err
        }
      })

      const result = await executeAction(makeContactAction('person', { status: 'failed', executionError: 'earlier error' }), makeCtx(em))

      expect(result).toEqual({ success: false, error: `Insufficient permissions: ${COMPANIES_FEATURE} required`, statusCode: 403 })
      expect(transactionOutcome).toHaveBeenCalledWith('rolled back')
      expect(mockRbacService.userHasAllFeatures).toHaveBeenLastCalledWith('user-1', [COMPANIES_FEATURE], expect.anything())
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(em.flush).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(mockEventBus.emit).not.toHaveBeenCalled()
      expect(mockReportError).not.toHaveBeenCalled()
    })

    it('rolls the claim back and returns a generic 503 when the permission check fails to run', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockRbacService.userHasAllFeatures
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('[internal] rbac unavailable at db-host'))
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction('Company', { status: 'processing' }))

      const result = await executeAction(makeContactAction('person', { status: 'failed' }), makeCtx(em))

      expect(result).toEqual({ success: false, error: 'Unable to verify permissions', statusCode: 503 })
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        code: 'inbox_ops.action_permission_check_failed',
      }))
    })

    it('returns a generic 503 when the first permission check fails to run', async () => {
      const em = createMockEm()
      mockRbacService.userHasAllFeatures.mockRejectedValueOnce(new Error('[internal] rbac unavailable at db-host'))

      const result = await executeAction(makeContactAction('person'), makeCtx(em))

      expect(result).toEqual({ success: false, error: 'Unable to verify permissions', statusCode: 503 })
      expect(em.transactional).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledTimes(1)
    })

    it('rolls the claim back when the claimed action cannot be read back', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const result = await executeAction(makeContactAction('person'), makeCtx(em))

      expect(result.statusCode).toBe(404)
      expect(em.flush).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('returns 409 without reading or executing when nothing executable is left to claim', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(0)

      const result = await executeAction(makeContactAction('person', { status: 'failed' }), makeCtx(em))

      expect(result.statusCode).toBe(409)
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('does not report a plain permission denial as an error', async () => {
      grantFeatures(PEOPLE_FEATURE)
      const em = createMockEm()

      const result = await executeAction(makeContactAction('Company'), makeCtx(em))

      expect(result.statusCode).toBe(403)
      expect(mockReportError).not.toHaveBeenCalled()
    })

    it('executes the claimed company action when the user has access to the changed type', async () => {
      grantFeatures(PEOPLE_FEATURE, COMPANIES_FEATURE)
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      mockFindOneWithDecryption.mockResolvedValueOnce(makeContactAction('Company', { status: 'processing' }))
      mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'company-1' } })

      const result = await executeAction(makeContactAction('person'), makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityType).toBe('customer_company')
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledTimes(2)
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    })

    it.each(
      (Object.entries(REQUIRED_FEATURES_MAP) as Array<[InboxActionType, string]>).filter(
        ([actionType]) => actionType !== 'create_contact',
      ),
    )('checks exactly the mapped feature for built-in type %p', async (actionType, feature) => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)
      const em = createMockEm()

      const result = await executeAction(makeAction({ actionType, payload: { type: 'Company' } }), makeCtx(em))

      expect(result.statusCode).toBe(403)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith('user-1', [actionType === 'link_contact' ? COMPANIES_FEATURE : feature], expect.anything())
      expect(getRequiredFeature(actionType)).toBe(feature)
    })
  })

  describe('executeAction — draft_reply no contact', () => {
    it('fails with clear error when no contact found for draft reply', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-reply',
        actionType: 'draft_reply',
        status: 'processing',
        payload: {
          to: 'unknown@example.com',
          subject: 'Re: Order',
          body: 'Thank you for your order.',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      const action = makeAction({
        id: 'a-reply',
        actionType: 'draft_reply',
        payload: {
          to: 'unknown@example.com',
          subject: 'Re: Order',
          body: 'Thank you for your order.',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.error).toContain('No matching contact found')
      expect(result.error).toContain('unknown@example.com')
    })
  })

  describe('acceptAllActions — partial failure', () => {
    it('stops on failure and leaves remaining actions as pending', async () => {
      const em = createMockEm()

      const action1 = makeAction({ id: 'a-1', sortOrder: 0 })
      const action2 = makeAction({ id: 'a-2', sortOrder: 1 })
      const action3 = makeAction({ id: 'a-3', sortOrder: 2 })

      mockFindWithDecryption.mockResolvedValueOnce([action1, action2, action3])

      // Action 1: succeeds
      em.nativeUpdate.mockResolvedValueOnce(1)
      const fresh1 = makeAction({ id: 'a-1', status: 'processing' })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(fresh1)   // fresh action 1
        .mockResolvedValueOnce(null)     // SalesChannel lookup (resolveEffectiveDocumentKind)
      mockCommandBus.execute.mockResolvedValueOnce({ result: { orderId: 'o-1' } })

      // Action 2: fails execution
      em.nativeUpdate.mockResolvedValueOnce(1)
      const fresh2 = makeAction({ id: 'a-2', status: 'processing' })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(fresh2)   // fresh action 2
        .mockResolvedValueOnce(null)     // SalesChannel lookup (resolveEffectiveDocumentKind)
      mockCommandBus.execute.mockRejectedValueOnce(new Error('Inventory unavailable'))

      const { results, stoppedOnFailure } = await acceptAllActions('proposal-1', makeCtx(em))

      expect(results).toHaveLength(2)
      expect(results[0].success).toBe(true)
      expect(results[0].createdEntityId).toBe('o-1')
      expect(results[1].success).toBe(false)
      expect(results[1].error).toBe('Action execution failed')
      expect(stoppedOnFailure).toBe(true)
      // Action 3 was never attempted
      expect(fresh1.status).toBe('executed')
      expect(fresh2.status).toBe('failed')
    })
  })

  describe('executeAction — create_quote', () => {
    it('creates a quote via sales.quotes.create command', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-quote',
        actionType: 'create_quote',
        status: 'processing',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Service A', quantity: '5', kind: 'service' }],
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute.mockResolvedValue({ result: { quoteId: 'quote-1' } })

      const action = makeAction({
        id: 'a-quote',
        actionType: 'create_quote',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Service A', quantity: '5', kind: 'service' }],
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('quote-1')
      expect(result.createdEntityType).toBe('sales_quote')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.quotes.create',
        expect.objectContaining({
          input: expect.objectContaining({ currencyCode: 'EUR' }),
        }),
      )
    })
  })

  describe('executeAction — create_order auto-switches to quote when channel requires it', () => {
    it('creates a quote instead of order when channel metadata.quotesRequired is true', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-order-switch',
        actionType: 'create_order',
        status: 'processing',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: VALID_UUID, name: 'Web', metadata: { quotesRequired: true } })

      mockCommandBus.execute.mockResolvedValue({ result: { quoteId: 'quote-auto-1' } })

      const action = makeAction({
        id: 'a-order-switch',
        actionType: 'create_order',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('quote-auto-1')
      expect(result.createdEntityType).toBe('sales_quote')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.quotes.create',
        expect.anything(),
      )
    })

    it('creates an order normally when channel metadata.quotesRequired is absent', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-order-normal',
        status: 'processing',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: VALID_UUID, name: 'Web', metadata: {} })

      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-normal-1' } })

      const action = makeAction({
        id: 'a-order-normal',
        payload: {
          customerName: 'Acme Corp',
          channelId: VALID_UUID,
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('order-normal-1')
      expect(result.createdEntityType).toBe('sales_order')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.orders.create',
        expect.anything(),
      )
    })
  })

  describe('executeAction — update_order', () => {
    it('refuses a stale line ID that no longer names the reviewed item', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction({ actionType: 'update_order', payload: {
        orderNumber: 'O1', quantityChanges: [{ lineItemId: VALID_UUID, lineItemName: 'Second', newQuantity: '4' }],
      } })
      const ctx = makeCtx(em)
      ctx.entities.SalesOrderLine = class {}
      mockFindOneWithDecryption.mockResolvedValueOnce(action).mockResolvedValueOnce({ id: VALID_UUID, currencyCode: 'EUR' })
      mockFindWithDecryption.mockResolvedValueOnce([{ id: VALID_UUID, name: 'First' }, { id: 'two', name: 'Second' }])
      const result = await executeAction(action, ctx)
      expect(result.error).toContain('Cannot resolve line item')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it.each([true, false])('resolves every named line before a combined update (ambiguous %s)', async (ambiguous) => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction({ actionType: 'update_order', payload: {
        orderNumber: 'O1', noteAdditions: ['New note'],
        quantityChanges: [{ lineItemName: 'First', newQuantity: '4' }, { lineItemName: 'Second', newQuantity: '2' }],
      } })
      const ctx = makeCtx(em)
      ctx.entities.SalesOrderLine = class {}
      mockFindOneWithDecryption.mockResolvedValueOnce(action).mockResolvedValueOnce({ id: VALID_UUID, currencyCode: 'EUR' })
      mockFindWithDecryption.mockResolvedValueOnce([
        { id: 'one', name: 'First' }, { id: 'two', name: 'Second' }, ...(ambiguous ? [{ id: 'three', name: 'Second' }] : []),
      ])
      const result = await executeAction(action, ctx)
      expect(result.success).toBe(!ambiguous)
      if (ambiguous) expect(mockCommandBus.execute).not.toHaveBeenCalled()
      else expect(mockCommandBus.execute).toHaveBeenCalledWith('sales.orders.lines.upsert_many', expect.objectContaining({
        input: { orderChanges: { noteAdditions: ['New note'] }, body: expect.objectContaining({ lines: [
          { id: 'one', quantity: 4, currencyCode: 'EUR' }, { id: 'two', quantity: 2, currencyCode: 'EUR' },
        ] }) },
      }))
    })

    it('updates order delivery date and notes via command', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-update',
        actionType: 'update_order',
        status: 'processing',
        payload: {
          orderId: VALID_UUID,
          deliveryDateChange: { newDate: '2026-03-15' },
          noteAdditions: ['Updated per client request'],
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({
          id: VALID_UUID,
          orderNumber: 'ORD-001',
          currencyCode: 'EUR',
          comments: 'Existing note',
        })

      mockCommandBus.execute.mockResolvedValue({ result: { orderId: VALID_UUID } })

      const action = makeAction({
        id: 'a-update',
        actionType: 'update_order',
        payload: {
          orderId: VALID_UUID,
          deliveryDateChange: { newDate: '2026-03-15' },
          noteAdditions: ['Updated per client request'],
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe(VALID_UUID)
      expect(result.createdEntityType).toBe('sales_order')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.orders.update',
        expect.objectContaining({
          input: expect.objectContaining({
            id: VALID_UUID,
            comments: expect.stringContaining('Updated per client request'),
          }),
        }),
      )
    })
  })

  describe('executeAction — update_shipment', () => {
    it.each([['TRACK-OLD', true], ['UNKNOWN', false]] as const)('targets the referenced shipment for %s or refuses an ambiguous update', async (tracking, success) => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction({ actionType: 'update_shipment', payload: {
        orderId: VALID_UUID, statusLabel: 'Shipped', trackingNumbers: [tracking],
      } })
      mockFindOneWithDecryption.mockResolvedValueOnce(action)
        .mockResolvedValueOnce({ id: VALID_UUID }).mockResolvedValueOnce({ id: 'dict-1' })
      mockFindWithDecryption.mockResolvedValueOnce([
        { id: 'new', trackingNumbers: ['TRACK-NEW'] }, { id: 'old', trackingNumbers: ['TRACK-OLD'] },
      ]).mockResolvedValueOnce([{ id: 'shipped', label: 'Shipped', value: 'shipped' }])
      const result = await executeAction(action, makeCtx(em))
      expect(result.success).toBe(success)
      expect(mockCommandBus.execute.mock.calls.map(([, options]) => options.input.id)).toEqual(success ? ['old'] : [])
    })

    it('updates shipment status via dictionary lookup and command', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-ship',
        actionType: 'update_shipment',
        status: 'processing',
        payload: {
          orderId: VALID_UUID,
          statusLabel: 'Shipped',
          trackingNumbers: ['TRACK-123'],
          carrierName: 'DHL',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: VALID_UUID, orderNumber: 'ORD-001', currencyCode: 'EUR' })

        .mockResolvedValueOnce({ id: 'dict-1', key: 'sales.shipment_status' })

      mockFindWithDecryption.mockResolvedValueOnce([{ id: 'ship-1', order: VALID_UUID }]).mockResolvedValueOnce([
        { id: 'entry-1', label: 'Pending', value: 'pending', normalizedValue: 'pending' },
        { id: 'entry-2', label: 'Shipped', value: 'shipped', normalizedValue: 'shipped' },
        { id: 'entry-3', label: 'Delivered', value: 'delivered', normalizedValue: 'delivered' },
      ])

      mockCommandBus.execute.mockResolvedValue({ result: { shipmentId: 'ship-1' } })

      const action = makeAction({
        id: 'a-ship',
        actionType: 'update_shipment',
        payload: {
          orderId: VALID_UUID,
          statusLabel: 'Shipped',
          trackingNumbers: ['TRACK-123'],
          carrierName: 'DHL',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('ship-1')
      expect(result.createdEntityType).toBe('sales_shipment')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'sales.shipments.update',
        expect.objectContaining({
          input: expect.objectContaining({
            statusEntryId: 'entry-2',
            trackingNumbers: ['TRACK-123'],
            carrierName: 'DHL',
          }),
        }),
      )
    })

    it('fails when no shipment found for the order', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-ship-missing',
        actionType: 'update_shipment',
        status: 'processing',
        payload: {
          orderId: VALID_UUID,
          statusLabel: 'Shipped',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: VALID_UUID, orderNumber: 'ORD-001', currencyCode: 'EUR' })

      const action = makeAction({
        id: 'a-ship-missing',
        actionType: 'update_shipment',
        payload: {
          orderId: VALID_UUID,
          statusLabel: 'Shipped',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.error).toContain('No shipment found')
    })
  })

  describe('executeAction — link_contact', () => {
    it('requires an active matched contact in the requested organization', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const action = makeAction({
        actionType: 'link_contact',
        payload: { emailAddress: 'john@example.com', contactId: VALID_UUID, contactType: 'person', contactName: 'John' },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce({ ...action, status: 'processing' }).mockResolvedValueOnce(null)
      const result = await executeAction(action, makeCtx(em))
      expect(result.success).toBe(false)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(expect.anything(), MockCustomerEntity, expect.objectContaining({
        id: VALID_UUID, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null,
      }), expect.anything(), expect.anything())
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('returns matched entity without dispatching a command', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          emailAddress: 'john@example.com',
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'John Doe',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      const action = makeAction({
        id: 'a-link',
        actionType: 'link_contact',
        payload: {
          emailAddress: 'john@example.com',
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'John Doe',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe(VALID_UUID)
      expect(result.createdEntityType).toBe('customer_person')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('normalizes LLM-style field names (email/id/type/name) to schema-expected names', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link-llm',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          email: 'john@example.com',
          id: VALID_UUID,
          type: 'Person',
          name: 'John Doe',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      const action = makeAction({
        id: 'a-link-llm',
        actionType: 'link_contact',
        payload: {
          email: 'john@example.com',
          id: VALID_UUID,
          type: 'Person',
          name: 'John Doe',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe(VALID_UUID)
      expect(result.createdEntityType).toBe('customer_person')
    })

    it('returns customer_company for company contact type', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link-co',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          emailAddress: 'info@acme.com',
          contactId: VALID_UUID,
          contactType: 'company',
          contactName: 'Acme Corp',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      const action = makeAction({
        id: 'a-link-co',
        actionType: 'link_contact',
        payload: {
          emailAddress: 'info@acme.com',
          contactId: VALID_UUID,
          contactType: 'company',
          contactName: 'Acme Corp',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityType).toBe('customer_company')
    })
  })

  describe('executeAction — log_activity', () => {
    it('creates activity on contact via customers.activities.create', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-activity',
        actionType: 'log_activity',
        status: 'processing',
        payload: {
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'Jane Doe',
          activityType: 'note',
          subject: 'Follow-up from email',
          body: 'Client requested updated pricing.',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute.mockResolvedValue({ result: { interactionId: 'act-1' } })

      const action = makeAction({
        id: 'a-activity',
        actionType: 'log_activity',
        payload: {
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'Jane Doe',
          activityType: 'note',
          subject: 'Follow-up from email',
          body: 'Client requested updated pricing.',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('act-1')
      expect(result.createdEntityType).toBe('customer_interaction')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.interactions.create',
        expect.objectContaining({
          input: expect.objectContaining({
            entityId: VALID_UUID,
            interactionType: 'note',
            title: 'Follow-up from email',
            status: 'done',
          }),
        }),
      )
    })

    it('resolves contactId by name+type when missing', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-activity-resolve',
        actionType: 'log_activity',
        status: 'processing',
        payload: {
          contactType: 'person',
          contactName: 'Jane Doe',
          activityType: 'note',
          subject: 'Follow-up',
          body: 'Resolved contact body',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: 'resolved-contact-1', kind: 'person', displayName: 'Jane Doe' })

      mockCommandBus.execute.mockResolvedValue({ result: { interactionId: 'act-resolved' } })

      const action = makeAction({
        id: 'a-activity-resolve',
        actionType: 'log_activity',
        payload: {
          contactType: 'person',
          contactName: 'Jane Doe',
          activityType: 'note',
          subject: 'Follow-up',
          body: 'Resolved contact body',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('act-resolved')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.interactions.create',
        expect.objectContaining({
          input: expect.objectContaining({ entityId: 'resolved-contact-1' }),
        }),
      )
    })

    it('fails when contactId is missing and cannot be resolved', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-activity-no-contact',
        actionType: 'log_activity',
        status: 'processing',
        payload: {
          contactType: 'person',
          contactName: 'Unknown',
          activityType: 'note',
          subject: 'Test',
          body: 'Test body',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      const action = makeAction({
        id: 'a-activity-no-contact',
        actionType: 'log_activity',
        payload: {
          contactType: 'person',
          contactName: 'Unknown',
          activityType: 'note',
          subject: 'Test',
          body: 'Test body',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.error).toContain('contactId')
      expect(result.error).toContain('Unknown')
    })
  })

  describe('executeAction — create_contact company', () => {
    it('creates company via resolveOrCreateCompany when type is company', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-company',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'company',
          name: 'Acme Corp',
          email: 'info@acme.com',
          phone: '+12025550123',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)
      // resolveOrCreateCompany: no existing company found
      mockFindWithDecryption.mockResolvedValueOnce([])
      mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'company-1' } })

      const action = makeAction({
        id: 'a-company',
        actionType: 'create_contact',
        payload: {
          type: 'company',
          name: 'Acme Corp',
          email: 'info@acme.com',
          phone: '+12025550123',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('company-1')
      expect(result.createdEntityType).toBe('customer_company')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.companies.create',
        expect.objectContaining({
          input: expect.objectContaining({
            displayName: 'Acme Corp',
            primaryEmail: 'info@acme.com',
            primaryPhone: '+12025550123',
          }),
        }),
      )
    })

    it('returns existing company when email matches', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-company-dup',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'company',
          name: 'Acme Corp',
          email: 'info@acme.com',
          phone: '+12025550123',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'existing-company-1',
        kind: 'company',
        displayName: 'Acme Corp',
        primaryEmail: 'info@acme.com',
      })

      const action = makeAction({
        id: 'a-company-dup',
        actionType: 'create_contact',
        payload: {
          type: 'company',
          name: 'Acme Corp',
          email: 'info@acme.com',
          phone: '+12025550123',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('existing-company-1')
      expect(result.createdEntityType).toBe('customer_company')
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('reuses existing company by name when type is company (no duplicate)', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-company-name-dedup',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'company',
          name: 'MedCore Solutions Ltd',
          source: 'inbox_ops',
        },
      })
      // First call: load fresh action
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)
      // No email match (no email on payload)
      // resolveOrCreateCompany: findWithDecryption returns existing company
      mockFindWithDecryption.mockResolvedValueOnce([
        { id: 'existing-medcore', displayName: 'MedCore Solutions Ltd', kind: 'company' },
      ])

      const action = makeAction({
        id: 'a-company-name-dedup',
        actionType: 'create_contact',
        payload: {
          type: 'company',
          name: 'MedCore Solutions Ltd',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('existing-medcore')
      expect(result.createdEntityType).toBe('customer_company')
      expect(mockCommandBus.execute).not.toHaveBeenCalledWith(
        'customers.companies.create',
        expect.anything(),
      )
    })
  })

  describe('executeAction — create_contact person with company (#898)', () => {
    it('links people to the approved company ID without creating a second name-only company', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const person = makeAction({
        id: 'person', actionType: 'create_contact', payload: { type: 'person', name: 'Ann Lee', companyName: 'ACME' },
      })
      const company = makeAction({
        id: 'company', actionType: 'create_contact', status: 'processing',
        payload: { type: 'company', name: 'Acme', email: 'sales@acme.com', phone: '12345' },
      })
      mockFindOneWithDecryption.mockImplementation(async (_manager, entity, where) => {
        if (entity.name !== 'InboxProposalAction') return null
        return where.id === company.id ? company : { ...person, status: 'processing' }
      })
      mockFindWithDecryption.mockImplementation(async (_manager, _entity, where) => {
        if (where.actionType === 'create_contact') return [company, person]
        return []
      })
      mockCommandBus.execute.mockImplementation(async (id) => ({
        result: { entityId: id === 'customers.companies.create' ? 'approved-company' : 'person-id' },
      }))
      expect(await executeAction({ ...company, status: 'pending' }, makeCtx(em))).toMatchObject({ success: true })
      expect(await executeAction(person, makeCtx(em))).toMatchObject({ success: true })
      expect(mockCommandBus.execute.mock.calls.map(([id]) => id)).toEqual(['customers.companies.create', 'customers.people.create'])
      expect(mockCommandBus.execute.mock.calls[0][1].input).toMatchObject({ primaryEmail: 'sales@acme.com', primaryPhone: '12345' })
      expect(mockCommandBus.execute.mock.calls[1][1].input.companyEntityId).toBe('approved-company')
    })

    it('does not silently create a name-only company if its explicit action is pending', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)
      const person = makeAction({
        id: 'person', actionType: 'create_contact', payload: { type: 'person', name: 'Ann Lee', companyName: 'Acme' },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce({ ...person, status: 'processing' })
      mockFindWithDecryption.mockResolvedValueOnce([makeAction({
        id: 'company', actionType: 'create_contact', payload: { type: 'company', name: 'Acme', phone: '12345' },
      })])
      expect(await executeAction(person, makeCtx(em))).toMatchObject({ success: false, statusCode: 409 })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('creates company and person with companyEntityId when companyName is provided', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-person-company',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'Katarzyna Lewandowska',
          email: 'k.lewandowska@vitamed.pl',
          companyName: 'VitaMed Sp. z o.o.',
          role: 'Koordynator ds. Zaopatrzenia',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce(null)

      mockCommandBus.execute
        .mockResolvedValueOnce({ result: { entityId: 'company-vitamed' } })
        .mockResolvedValueOnce({ result: { entityId: 'person-1' } })

      const action = makeAction({
        id: 'a-person-company',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Katarzyna Lewandowska',
          email: 'k.lewandowska@vitamed.pl',
          companyName: 'VitaMed Sp. z o.o.',
          role: 'Koordynator ds. Zaopatrzenia',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('person-1')

      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.companies.create',
        expect.objectContaining({
          input: expect.objectContaining({
            displayName: 'VitaMed Sp. z o.o.',
          }),
        }),
      )

      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.people.create',
        expect.objectContaining({
          input: expect.objectContaining({
            firstName: 'Katarzyna',
            lastName: 'Lewandowska',
            companyEntityId: 'company-vitamed',
          }),
        }),
      )
    })

    it('reuses existing company instead of creating a duplicate', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-person-existing-company',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'Jan Kowalski',
          email: 'jan@vitamed.pl',
          companyName: 'VitaMed Sp. z o.o.',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce(null)
      // resolveOrCreateCompany finds existing company via findWithDecryption
      mockFindWithDecryption
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]) // no explicit company action
        .mockResolvedValueOnce([{ id: 'existing-company', displayName: 'VitaMed Sp. z o.o.', kind: 'company' }])

      mockCommandBus.execute
        .mockResolvedValueOnce({ result: { entityId: 'person-new' } })

      const action = makeAction({
        id: 'a-person-existing-company',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Jan Kowalski',
          email: 'jan@vitamed.pl',
          companyName: 'VitaMed Sp. z o.o.',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(mockCommandBus.execute).not.toHaveBeenCalledWith(
        'customers.companies.create',
        expect.anything(),
      )
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.people.create',
        expect.objectContaining({
          input: expect.objectContaining({
            companyEntityId: 'existing-company',
          }),
        }),
      )
    })

    it('creates person even when company creation fails (non-fatal)', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-person-company-fail',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'Anna Nowak',
          email: 'anna@example.com',
          companyName: 'Failing Corp',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce(null)
      // resolveOrCreateCompany: no existing match, then company creation throws
      mockFindWithDecryption
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])

      mockCommandBus.execute
        .mockRejectedValueOnce(new Error('Company creation failed'))
        .mockResolvedValueOnce({ result: { entityId: 'person-fallback' } })

      const action = makeAction({
        id: 'a-person-company-fail',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Anna Nowak',
          email: 'anna@example.com',
          companyName: 'Failing Corp',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('person-fallback')
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.people.create',
        expect.objectContaining({
          input: expect.not.objectContaining({
            companyEntityId: expect.any(String),
          }),
        }),
      )
    })

    it('strips title from name when creating person (mgr → title stripped)', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-person-title',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'mgr Katarzyna Lewandowska',
          email: 'k.lewandowska@example.com',
          source: 'inbox_ops',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute
        .mockResolvedValueOnce({ result: { entityId: 'person-2' } })

      const action = makeAction({
        id: 'a-person-title',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'mgr Katarzyna Lewandowska',
          email: 'k.lewandowska@example.com',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'customers.people.create',
        expect.objectContaining({
          input: expect.objectContaining({
            displayName: 'Katarzyna Lewandowska',
            firstName: 'Katarzyna',
            lastName: 'Lewandowska',
          }),
        }),
      )
    })
  })

  describe('executeAction — create_contact company requires customers.companies.manage', () => {
    it('checks customers.companies.manage when create_contact type is company', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)
      const em = createMockEm()

      const action = makeAction({
        id: 'a-company-perm',
        actionType: 'create_contact',
        payload: {
          type: 'company',
          name: 'Acme Corp',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(403)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        'user-1',
        ['customers.companies.manage'],
        expect.objectContaining({ tenantId: 'tenant-1' }),
      )
    })

    it('checks customers.people.manage when create_contact type is person', async () => {
      mockRbacService.userHasAllFeatures.mockResolvedValue(false)
      const em = createMockEm()

      const action = makeAction({
        id: 'a-person-perm',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Jane Doe',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(false)
      expect(result.statusCode).toBe(403)
      expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
        'user-1',
        ['customers.people.manage'],
        expect.objectContaining({ tenantId: 'tenant-1' }),
      )
    })
  })

  describe('executeAction — create_contact resolves cross-action unknown_contact discrepancies', () => {
    it('resolves unknown_contact discrepancies on other actions (e.g. draft_reply) for the same email', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-create-contact',
        proposalId: 'proposal-cross',
        actionType: 'create_contact',
        status: 'processing',
        payload: {
          type: 'person',
          name: 'Arjun Patel',
          email: 'arjun@example.com',
          source: 'inbox_ops',
        },
      })

      // 1. findOneWithDecryption: fresh action
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)
      // 2. findOneWithDecryption: no existing contact by DB query (triggers in-memory fallback)
      mockFindOneWithDecryption.mockResolvedValueOnce(null)
      // 2b. findWithDecryption: in-memory email fallback → no match (triggers create)
      mockFindWithDecryption.mockResolvedValueOnce([])
      // 3. command bus: create person
      mockCommandBus.execute.mockResolvedValueOnce({ result: { entityId: 'new-contact-1' } })

      // After execution: resolveActionDiscrepancies (for the create_contact action itself)
      // 4. findWithDecryption: discrepancies for this action ID → empty
      mockFindWithDecryption.mockResolvedValueOnce([])

      // After execution: resolveUnknownContactDiscrepanciesInProposal
      // 5. findWithDecryption: unknown_contact discrepancies in the proposal
      const draftReplyDiscrepancy = { id: 'disc-draft', proposalId: 'proposal-cross', type: 'unknown_contact', resolved: false, foundValue: 'arjun@example.com' }
      const otherDiscrepancy = { id: 'disc-other', proposalId: 'proposal-cross', type: 'unknown_contact', resolved: false, foundValue: 'other@example.com' }
      const general = { ...draftReplyDiscrepancy, foundValue: 'Arjun Patel (ARJUN@example.com)' }
      mockFindWithDecryption.mockResolvedValueOnce([draftReplyDiscrepancy, otherDiscrepancy, general])

      // recalculateProposalStatus
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: 'new-contact-1', primaryEmail: 'arjun@example.com' })

      const action = makeAction({
        id: 'a-create-contact',
        proposalId: 'proposal-cross',
        actionType: 'create_contact',
        payload: {
          type: 'person',
          name: 'Arjun Patel',
          email: 'arjun@example.com',
          source: 'inbox_ops',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      // The matching discrepancy should be resolved
      expect(draftReplyDiscrepancy.resolved).toBe(true)
      expect(general.resolved).toBe(true)
      // The non-matching discrepancy should NOT be resolved
      expect(otherDiscrepancy.resolved).toBe(false)
    })

    it('resolves unknown_contact discrepancies after link_contact using emailAddress field', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link-cross',
        proposalId: 'proposal-link-cross',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          emailAddress: 'linked@example.com',
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'Linked Person',
        },
      })

      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      // resolveActionDiscrepancies
      mockFindWithDecryption.mockResolvedValueOnce([])

      // resolveUnknownContactDiscrepanciesInProposal
      const discrepancy = { id: 'disc-link', proposalId: 'proposal-link-cross', type: 'unknown_contact', resolved: false, foundValue: 'linked@example.com' }
      mockFindWithDecryption.mockResolvedValueOnce([discrepancy])

      mockFindOneWithDecryption.mockResolvedValueOnce({ id: VALID_UUID, primaryEmail: 'linked@example.com' })

      const action = makeAction({
        id: 'a-link-cross',
        proposalId: 'proposal-link-cross',
        actionType: 'link_contact',
        payload: {
          emailAddress: 'linked@example.com',
          contactId: VALID_UUID,
          contactType: 'person',
          contactName: 'Linked Person',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(discrepancy.resolved).toBe(true)
    })
  })

  describe('executeAction — link_contact normalizes matchedId/matchedType from pre-matched contacts format', () => {
    it('normalizes matchedId to contactId and matchedType to contactType', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link-matched',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          contactEmail: 'hans@example.com',
          matchedId: VALID_UUID,
          matchedType: 'Person',
          displayName: 'Hans Mueller',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      const action = makeAction({
        id: 'a-link-matched',
        actionType: 'link_contact',
        payload: {
          contactEmail: 'hans@example.com',
          matchedId: VALID_UUID,
          matchedType: 'Person',
          displayName: 'Hans Mueller',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe(VALID_UUID)
      expect(result.createdEntityType).toBe('customer_person')
    })

    it('normalizes matchedContactId and matchedContactType variants', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-link-matched-2',
        actionType: 'link_contact',
        status: 'processing',
        payload: {
          email: 'naomi@example.com',
          matchedContactId: VALID_UUID,
          matchedContactType: 'person',
          name: 'Naomi Harris',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction).mockResolvedValueOnce({ id: VALID_UUID })

      const action = makeAction({
        id: 'a-link-matched-2',
        actionType: 'link_contact',
        payload: {
          email: 'naomi@example.com',
          matchedContactId: VALID_UUID,
          matchedContactType: 'person',
          name: 'Naomi Harris',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe(VALID_UUID)
    })
  })

  describe('executeAction — create_order resolves channel from container when entities.SalesChannel is undefined', () => {
    it('resolves channel from container fallback when entities does not include SalesChannel', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-order-no-channel',
        status: 'processing',
        payload: {
          customerName: 'Test Customer',
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })

      // findOneWithDecryption: fresh action
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      // container.resolve('SalesChannel') fallback
      const MockSalesChannelFallback = class {} as unknown
      mockContainer.resolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return mockRbacService
        if (token === 'commandBus') return mockCommandBus
        if (token === 'SalesChannel') return MockSalesChannelFallback
        return null
      })

      // findOneWithDecryption: resolveFirstChannelId (finds a channel)
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'channel-from-container',
        name: 'Online Store',
        metadata: null,
      })
      // findOneWithDecryption: resolveEffectiveDocumentKind
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'channel-from-container',
        name: 'Online Store',
        metadata: {},
      })

      mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-fallback' } })

      const action = makeAction({
        id: 'a-order-no-channel',
        payload: {
          customerName: 'Test Customer',
          currencyCode: 'EUR',
          lineItems: [{ productName: 'Widget', quantity: '10' }],
        },
      })

      // Pass entities WITHOUT SalesChannel
      const result = await executeAction(action, makeCtx(em, {
        entities: {
          CustomerEntity: MockCustomerEntity,
          SalesOrder: MockSalesOrder,
          SalesShipment: MockSalesShipment,
          Dictionary: MockDictionary,
          DictionaryEntry: MockDictionaryEntry,
        },
      }))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('order-fallback')
    })
  })

  describe('executeAction — create_product with default variant (#891)', () => {
    it('creates product and default variant via two command bus calls', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-product',
        actionType: 'create_product',
        status: 'processing',
        payload: {
          title: 'Steel Bearing',
          sku: 'SB-001',
          description: 'Industrial steel bearing',
        },
      })
      mockFindOneWithDecryption.mockResolvedValueOnce(freshAction)

      mockCommandBus.execute
        .mockResolvedValueOnce({ result: { productId: 'product-1' } })
        .mockResolvedValueOnce({ result: { variantId: 'variant-1' } })

      const action = makeAction({
        id: 'a-product',
        actionType: 'create_product',
        payload: {
          title: 'Steel Bearing',
          sku: 'SB-001',
          description: 'Industrial steel bearing',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(result.createdEntityId).toBe('product-1')
      expect(result.createdEntityType).toBe('catalog_product')

      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'catalog.products.create',
        expect.objectContaining({
          input: expect.objectContaining({ title: 'Steel Bearing', sku: 'SB-001' }),
        }),
      )

      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'catalog.variants.create',
        expect.objectContaining({
          input: expect.objectContaining({
            productId: 'product-1',
            isDefault: true,
            sku: 'SB-001',
          }),
        }),
      )
    })

    it('creates product with default variant and price when unitPrice and currencyCode are provided', async () => {
      const em = createMockEm()
      em.nativeUpdate.mockResolvedValue(1)

      const freshAction = makeAction({
        id: 'a-product-price',
        actionType: 'create_product',
        status: 'processing',
        payload: {
          title: 'Widget',
          unitPrice: '12.50',
          currencyCode: 'EUR',
        },
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(freshAction)
        .mockResolvedValueOnce({ id: 'pk-regular', code: 'regular' })

      mockCommandBus.execute
        .mockResolvedValueOnce({ result: { productId: 'product-2' } })
        .mockResolvedValueOnce({ result: { variantId: 'variant-2' } })
        .mockResolvedValueOnce({ result: { priceId: 'price-1' } })

      const action = makeAction({
        id: 'a-product-price',
        actionType: 'create_product',
        payload: {
          title: 'Widget',
          unitPrice: '12.50',
          currencyCode: 'EUR',
        },
      })

      const result = await executeAction(action, makeCtx(em))

      expect(result.success).toBe(true)
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'catalog.prices.create',
        expect.objectContaining({
          input: expect.objectContaining({
            variantId: 'variant-2',
            productId: 'product-2',
            currencyCode: 'EUR',
            unitPriceNet: '12.50',
          }),
        }),
      )
    })

  })

  describe('getRequiredFeature', () => {
    it.each([
      ['create_order', 'sales.orders.manage'],
      ['create_quote', 'sales.quotes.manage'],
      ['update_order', 'sales.orders.manage'],
      ['update_shipment', 'sales.shipments.manage'],
      ['create_contact', 'customers.people.manage'],
      ['link_contact', 'customers.people.manage'],
      ['log_activity', 'customers.activities.manage'],
      ['draft_reply', 'inbox_ops.replies.send'],
    ] as const)('returns correct feature for %s', (actionType, expectedFeature) => {
      expect(getRequiredFeature(actionType)).toBe(expectedFeature)
    })
  })
})
