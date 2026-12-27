/** @jest-environment node */

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
import { PATCH } from '@open-mercato/core/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route'
import { InboxProposal, InboxProposalAction } from '@open-mercato/core/modules/inbox_ops/data/entities'
=======
import { PATCH } from '@open-mercato/inbox-ops/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/route'
import { InboxProposal, InboxProposalAction } from '@open-mercato/inbox-ops/modules/inbox_ops/data/entities'
import { ExecutionError } from '@open-mercato/inbox-ops/modules/inbox_ops/lib/executionHelpers'

class MockSalesOrder {}
class MockSalesQuote {}
class MockCatalogProduct {}
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts

type StoredAction = {
  id: string
  proposalId: string
  actionType: string
  payload: Record<string, unknown>
  tenantId: string
  organizationId: string
  status: string
  deletedAt: Date | null
  executedAt: Date | null
  executedByUserId: string | null
  createdEntityId: string | null
  createdEntityType: string | null
  executionError: string | null
  updatedAt: Date
  metadata?: Record<string, unknown>
}

type ActionWhere = {
  id?: string
  proposalId?: string
  tenantId?: string
  organizationId?: string
  status?: string | { $in: string[] }
  executionError?: string | null
  deletedAt?: null
}

const store: {
  action: StoredAction
  afterFirstActionRead: ((row: StoredAction) => void) | null
  actionReads: number
  linkedRecords: Map<unknown, Set<string>>
  disabledTokens: Set<string>
} = {
  action: buildAction('pending'),
  afterFirstActionRead: null,
  actionReads: 0,
  linkedRecords: new Map(),
  disabledTokens: new Set(),
}

function buildAction(status: string): StoredAction {
  return {
    id: 'action-1',
    proposalId: 'proposal-1',
    actionType: 'create_order',
    payload: {},
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    status,
    deletedAt: null,
    executedAt: null,
    executedByUserId: null,
    createdEntityId: null,
    createdEntityType: null,
    executionError: 'previous failure',
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  }
}

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown) => {
=======
const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)
jest.mock('../../../../../../../lib/errorTranslate', () => ({
  resolveErrorTranslate: async () => mockTranslate,
}))

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where?: Record<string, unknown>) => {
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
  if (entity === InboxProposalAction) {
    store.actionReads += 1
    const row = store.action
    if (store.actionReads === 1 && store.afterFirstActionRead) {
      const snapshot = { ...row }
      store.afterFirstActionRead(row)
      return snapshot
    }
    return row.deletedAt === null ? row : null
  }
  if (entity === InboxProposal) {
    return { id: 'proposal-1', isActive: true, status: 'pending' }
  }
  const records = store.linkedRecords.get(entity)
  if (
    records
    && typeof where?.id === 'string'
    && where.tenantId === 'tenant-1'
    && where.organizationId === 'org-1'
    && where.deletedAt === null
    && records.has(where.id)
  ) {
    return { id: where.id, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null }
  }
  return null
})

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: [unknown, unknown, Record<string, unknown>?]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })),
}))

const mockNativeUpdate = jest.fn(async (entity: unknown, where: ActionWhere, data: Partial<StoredAction>) => {
  if (entity !== InboxProposalAction) return 0
  const row = store.action
  if (where.id !== undefined && where.id !== row.id) return 0
  if (where.proposalId !== undefined && where.proposalId !== row.proposalId) return 0
  if (where.tenantId !== undefined && where.tenantId !== row.tenantId) return 0
  if (where.organizationId !== undefined && where.organizationId !== row.organizationId) return 0
  if (where.status && !(typeof where.status === 'string' ? where.status === row.status : where.status.$in.includes(row.status))) return 0
  if ('executionError' in where && where.executionError !== row.executionError) return 0
  if ('deletedAt' in where && row.deletedAt !== null) return 0
  Object.assign(row, data)
  return 1
})

const mockFlushWithUpdatedAtHook = jest.fn(async () => {
  store.action.updatedAt = new Date()
})

const mockForkedEm = {
  nativeUpdate: mockNativeUpdate,
  flush: mockFlushWithUpdatedAtHook,
  transactional: jest.fn(async (run: (transaction: typeof mockTransaction) => Promise<unknown>) => run(mockTransaction)),
}

const mockTransaction = { nativeUpdate: mockNativeUpdate }
const mockEmit = jest.fn(async () => {})
const mockLog = jest.fn(async () => {})
const mockReportError = jest.fn()

const mockRequestEm = {
  fork: jest.fn(() => mockForkedEm),
}

const mockEm = {
  fork: jest.fn(() => mockRequestEm),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: jest.fn((token: string) => {
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
=======
      if (store.disabledTokens.has(token)) return undefined
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
      if (token === 'em') return mockEm
      if (token === 'eventBus') return { emit: mockEmit }
      if (token === 'actionLogService') return { log: mockLog }
      if (token === 'SalesOrder') return MockSalesOrder
      if (token === 'SalesQuote') return MockSalesQuote
      if (token === 'CatalogProduct') return MockCatalogProduct
      return null
    }),
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string, fn: () => unknown) => fn(),
}))

const mockInvalidateCountsCache = jest.fn(async () => {})

jest.mock('@open-mercato/core/modules/inbox_ops/lib/cache', () => ({
  resolveCache: jest.fn(() => null),
  invalidateCountsCache: (...args: unknown[]) => mockInvalidateCountsCache(...args),
}))

const mockRecalculateProposalStatus = jest.fn(async () => {})
const mockEnsureUserCanExecuteAction = jest.fn(async () => ['sales.orders.manage'])

jest.mock('@open-mercato/core/modules/inbox_ops/lib/executionEngine', () => ({
  ACTION_EXECUTABLE_STATUSES: ['pending', 'failed'],
  ensureUserCanExecuteAction: (...args: unknown[]) => mockEnsureUserCanExecuteAction(...args),
  RETRY_RECONCILIATION: 'Retry linking',
  lockActiveProposal: jest.fn(async () => ({ id: 'proposal-1' })),
  reconcileCompletedAction: (...args: unknown[]) => mockRecalculateProposalStatus(...args),
}))

const SALES_ORDER_ID = 'd290f1ee-6c54-4b01-90e6-d701748f0851'
const OTHER_ORDER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

function requestBody(body: Record<string, unknown>) {
  return new Request('http://localhost/api/inbox_ops/proposals/proposal-1/actions/action-1/complete', {
    method: 'PATCH', body: JSON.stringify(body),
  })
}

function makeRequest(createdEntityId: string = SALES_ORDER_ID, expectedUpdatedAt?: string) {
  return new Request('http://localhost/api/inbox_ops/proposals/proposal-1/actions/action-1/complete', {
    method: 'PATCH',
    body: JSON.stringify({ createdEntityId, createdEntityType: 'sales_order', expectedUpdatedAt }),
  })
}

describe('PATCH /api/inbox_ops/proposals/[id]/actions/[actionId]/complete', () => {
  beforeEach(() => {
    jest.clearAllMocks()
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
=======
    mockTranslate.mockImplementation((key: string, fallback?: string) => fallback ?? key)
>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
    mockFindWithDecryption.mockResolvedValue([])
    mockEnsureUserCanExecuteAction.mockResolvedValue(['sales.orders.manage'])
    store.action = buildAction('pending')
    store.afterFirstActionRead = null
    store.actionReads = 0
    store.disabledTokens = new Set()
    store.linkedRecords = new Map<unknown, Set<string>>([
      [MockSalesOrder, new Set([SALES_ORDER_ID, OTHER_ORDER_ID])],
      [MockSalesQuote, new Set([SALES_ORDER_ID, OTHER_ORDER_ID])],
      [MockCatalogProduct, new Set([SALES_ORDER_ID, OTHER_ORDER_ID])],
    ])
  })

  it.each(['pending', 'failed'])('completes a %s action with the submitted entity', async (status) => {
    store.action = buildAction(status)

    const response = await PATCH(makeRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.ok).toBe(true)
    expect(payload.action).toEqual(expect.objectContaining({
      id: 'action-1',
      status: 'executed',
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'sales_order',
    }))
    expect(store.action).toEqual(expect.objectContaining({
      status: 'executed',
      executedByUserId: 'user-1',
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'sales_order',
      executionError: null,
    }))
    expect(store.action.executedAt).toBeInstanceOf(Date)
    expect(store.action.updatedAt.getTime()).toBeGreaterThan(new Date('2026-01-01T00:00:00.000Z').getTime())
    expect(mockRecalculateProposalStatus).toHaveBeenCalledWith(expect.objectContaining({ createdEntityId: SALES_ORDER_ID }), expect.objectContaining({ userId: 'user-1' }))
    expect(mockInvalidateCountsCache).toHaveBeenCalled()
    expect(mockLog).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      actorUserId: 'user-1',
      commandId: 'inbox_ops.action.executed',
      resourceKind: 'inbox_ops.create_order',
      resourceId: 'action-1',
      commandPayload: {
        proposalId: 'proposal-1',
        actionType: 'create_order',
        createdEntityId: SALES_ORDER_ID,
        createdEntityType: 'sales_order',
      },
    }, mockTransaction)
    expect(mockEmit).toHaveBeenCalledWith('inbox_ops.action.executed', {
      actionId: 'action-1',
      proposalId: 'proposal-1',
      actionType: 'create_order',
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'sales_order',
      executedByUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, { tenantId: 'tenant-1', organizationId: 'org-1', persistent: true })
  })

  it('reports an event publication failure and returns the committed completion', async () => {
    const error = new Error('[internal] Queue unavailable')
    mockEmit.mockRejectedValueOnce(error)

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(200)
    expect(store.action.status).toBe('executed')
    expect(mockLog).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(error, {
      module: 'inbox_ops',
      code: 'inbox_ops.action_executed_emit_failed',
    })
  })

  it('keeps the receipt after failed product linking and publishes only after a successful retry', async () => {
    store.action.actionType = 'create_product'
    const reservation = { expectedUpdatedAt: store.action.updatedAt.toISOString(), reservationId: OTHER_ORDER_ID }
    expect((await PATCH(requestBody({ operation: 'reserve', ...reservation }))).status).toBe(200)
    const receipt = { ...reservation, createdEntityId: SALES_ORDER_ID, createdEntityType: 'catalog_product' }
    mockRecalculateProposalStatus.mockRejectedValueOnce(new Error('[internal] Product linking transaction aborted'))
    expect((await PATCH(requestBody(receipt))).status).toBe(500)
    expect(store.action).toMatchObject({ status: 'executed', createdEntityId: SALES_ORDER_ID, executionError: 'Retry linking' })
    expect(mockEmit).not.toHaveBeenCalled()
    expect((await PATCH(requestBody(receipt))).status).toBe(200)
    expect(store.action.executionError).toBeNull()
    expect((await PATCH(requestBody(receipt))).status).toBe(200)
    expect(mockRecalculateProposalStatus).toHaveBeenCalledTimes(2)
    expect(mockLog).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  it('reserves the reviewed version for one owner and releases back to the original status', async () => {
    store.action.status = 'failed'
    const expectedUpdatedAt = store.action.updatedAt.toISOString()
    const reserve = { operation: 'reserve', reservationId: OTHER_ORDER_ID, expectedUpdatedAt }
    const release = { ...reserve, operation: 'release' }
    expect((await PATCH(requestBody({ ...reserve, expectedUpdatedAt: new Date(0).toISOString() }))).status).toBe(409)
    const first = await PATCH(requestBody(reserve))
    expect(await first.json()).toMatchObject({ ok: true, resumed: false, action: { status: 'processing', updatedAt: expectedUpdatedAt } })
    expect(await (await PATCH(requestBody(reserve))).json()).toMatchObject({ ok: true, resumed: true })
    expect((await PATCH(requestBody({ ...reserve, reservationId: SALES_ORDER_ID }))).status).toBe(409)
    expect((await PATCH(requestBody({ ...release, reservationId: SALES_ORDER_ID }))).status).toBe(409)
    expect((await PATCH(makeRequest())).status).toBe(409)
    expect(store.action.status).toBe('processing')
    expect((await PATCH(requestBody(release))).status).toBe(200)
    expect(store.action.status).toBe('failed')
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('blocks an external creation when the reviewed action has an unresolved error', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { actionId: store.action.id, resolved: false, type: 'duplicate_order', severity: 'error' },
    ])
    const response = await PATCH(requestBody({
      operation: 'reserve', reservationId: OTHER_ORDER_ID, expectedUpdatedAt: store.action.updatedAt.toISOString(),
    }))
    expect(response.status).toBe(422)
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

<<<<<<< HEAD:packages/core/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
=======
  it('checks blocking review errors even without a reservation with localized message', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { actionId: store.action.id, resolved: false, type: 'duplicate_order', severity: 'error' },
    ])
    mockTranslate.mockImplementationOnce((key: string) => 'localized:' + key)
    const response = await PATCH(makeRequest())
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'localized:inbox_ops.action.accept_blocked' })
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

  it('leaves the action pending with localized error when the target is missing from this scope', async () => {
    const unknownId = '11111111-1111-4111-8111-111111111111'
    mockTranslate.mockImplementationOnce((key: string) => 'localized:' + key)
    const response = await PATCH(makeRequest(unknownId))
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'localized:inbox_ops.errors.linkedEntityNotFound' })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockTransaction,
      MockSalesOrder,
      { id: unknownId, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { fields: ['id'] },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

  it('validates action ids before reading the proposal', async () => {
    const request = makeRequest()
    const invalid = new Request(request.url.replace(store.action.id, 'invalid'), {
      method: 'PATCH', body: await request.text(),
    })
    expect((await PATCH(invalid)).status).toBe(400)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

>>>>>>> bedd103d7c (fix(inbox_ops): enforce permission, blocking-error, and scoped-entity checks on action completion (#13988) (#14489)):packages/inbox-ops/src/modules/inbox_ops/api/proposals/[id]/actions/[actionId]/complete/__tests__/route.test.ts
  it('checks the version again under the action lock', async () => {
    const expected = store.action.updatedAt.toISOString()
    store.afterFirstActionRead = (row) => { row.updatedAt = new Date('2026-03-02T00:00:00Z') }
    expect((await PATCH(makeRequest(SALES_ORDER_ID, expected))).status).toBe(409)
    expect(store.action.status).toBe('pending')
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('replays a matching saved entity without publishing a second completion', async () => {
    const version = store.action.updatedAt.toISOString()
    expect((await PATCH(makeRequest(SALES_ORDER_ID, version))).status).toBe(200)
    expect((await PATCH(makeRequest(SALES_ORDER_ID, version))).status).toBe(200)
    expect(mockLog).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  it('returns 409 for an action that is already executed', async () => {
    store.action = { ...buildAction('executed'), createdEntityId: OTHER_ORDER_ID, createdEntityType: 'sales_order' }

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Action already processed' })
    expect(store.action.createdEntityId).toBe(OTHER_ORDER_ID)
    expect(mockRecalculateProposalStatus).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it.each([
    ['executed', OTHER_ORDER_ID],
    ['processing', null],
    ['rejected', null],
  ])('does not overwrite an action another request moved to %s after the status check', async (concurrentStatus, concurrentEntityId) => {
    store.afterFirstActionRead = (row) => {
      row.status = concurrentStatus
      row.createdEntityId = concurrentEntityId
      row.createdEntityType = concurrentEntityId ? 'sales_order' : null
    }

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Action already processed' })
    expect(store.action.status).toBe(concurrentStatus)
    expect(store.action.createdEntityId).toBe(concurrentEntityId)
    expect(store.action.executedByUserId).toBeNull()
    expect(mockRecalculateProposalStatus).not.toHaveBeenCalled()
    expect(mockInvalidateCountsCache).not.toHaveBeenCalled()
  })

  it('returns 409 when the action is deleted after the status check', async () => {
    store.afterFirstActionRead = (row) => {
      row.deletedAt = new Date()
    }

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(409)
    expect(store.action.status).toBe('pending')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockRecalculateProposalStatus).not.toHaveBeenCalled()
  })

  it('lets exactly one of two concurrent completions win', async () => {
    const [first, second] = await Promise.all([
      PATCH(makeRequest(SALES_ORDER_ID)),
      PATCH(makeRequest(OTHER_ORDER_ID)),
    ])

    const statuses = [first.status, second.status].sort((left, right) => left - right)
    expect(statuses).toEqual([200, 409])
    const winner = first.status === 200 ? SALES_ORDER_ID : OTHER_ORDER_ID
    const winnerPayload = await (first.status === 200 ? first : second).json()
    expect(winnerPayload.action.createdEntityId).toBe(winner)
    expect(store.action.createdEntityId).toBe(winner)
    expect(mockRecalculateProposalStatus).toHaveBeenCalledTimes(1)
    expect(mockLog).toHaveBeenCalledTimes(1)
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ commandPayload: expect.objectContaining({ createdEntityId: winner }) }),
      mockTransaction,
    )
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit.mock.calls).toEqual([
      ['inbox_ops.action.executed', expect.objectContaining({ createdEntityId: winner }), expect.anything()],
    ])
  })

  it('rejects an invalid body without touching the action', async () => {
    const response = await PATCH(new Request('http://localhost/api/inbox_ops/proposals/proposal-1/actions/action-1/complete', {
      method: 'PATCH',
      body: JSON.stringify({ createdEntityId: 'not-a-uuid', createdEntityType: 'sales_order' }),
    }))

    expect(response.status).toBe(400)
    expect(store.action.status).toBe('pending')
    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 403 on direct completion without reservation when target permission is missing', async () => {
    mockEnsureUserCanExecuteAction.mockRejectedValueOnce(
      new ExecutionError('Insufficient permissions: sales.orders.manage required', 403),
    )

    const response = await PATCH(makeRequest('11111111-1111-4111-8111-111111111111'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Insufficient permissions: sales.orders.manage required' })
    expect(store.action.status).toBe('pending')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 403 on reserved completion if target permission was revoked', async () => {
    const expectedUpdatedAt = store.action.updatedAt.toISOString()
    const reservationId = OTHER_ORDER_ID
    expect((await PATCH(requestBody({ operation: 'reserve', reservationId, expectedUpdatedAt }))).status).toBe(200)

    mockEnsureUserCanExecuteAction.mockRejectedValueOnce(
      new ExecutionError('Insufficient permissions: sales.orders.manage required', 403),
    )
    const response = await PATCH(requestBody({
      reservationId,
      expectedUpdatedAt,
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'sales_order',
    }))

    expect(response.status).toBe(403)
    expect(store.action.status).toBe('processing')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 422 on direct completion when the action has an unresolved blocking error', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { actionId: store.action.id, resolved: false, type: 'duplicate_order', severity: 'error' },
    ])

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'Resolve errors before accepting' })
    expect(store.action.status).toBe('pending')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('returns 422 on reserved completion if an unresolved blocking error exists', async () => {
    const expectedUpdatedAt = store.action.updatedAt.toISOString()
    const reservationId = OTHER_ORDER_ID
    expect((await PATCH(requestBody({ operation: 'reserve', reservationId, expectedUpdatedAt }))).status).toBe(200)

    mockFindWithDecryption.mockResolvedValueOnce([
      { actionId: store.action.id, resolved: false, type: 'duplicate_order', severity: 'error' },
    ])
    const response = await PATCH(requestBody({
      reservationId,
      expectedUpdatedAt,
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'sales_order',
    }))

    expect(response.status).toBe(422)
    expect(store.action.status).toBe('processing')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('returns 400 when createdEntityType does not match the action type', async () => {
    const response = await PATCH(requestBody({
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'catalog_product',
    }))

    expect(response.status).toBe(400)
    expect(store.action.status).toBe('pending')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

  it('returns 409 when completing an action type that does not support external linking', async () => {
    store.action.actionType = 'create_contact'

    const response = await PATCH(requestBody({
      createdEntityId: SALES_ORDER_ID,
      createdEntityType: 'customer_person',
    }))

    expect(response.status).toBe(409)
    expect(store.action.status).toBe('pending')
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })

  it('returns 404 when createdEntityId does not exist in caller tenant and organization scope', async () => {
    const unknownId = '11111111-1111-4111-8111-111111111111'
    const response = await PATCH(makeRequest(unknownId))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Linked entity not found' })
    expect(store.action.status).toBe('pending')
    expect(store.action.createdEntityId).toBeNull()
    expect(mockNativeUpdate).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockTransaction,
      MockSalesOrder,
      { id: unknownId, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { fields: ['id'] },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('returns 503 when the linked entity module is unavailable in DI', async () => {
    store.disabledTokens.add('SalesOrder')

    const response = await PATCH(makeRequest())

    expect(response.status).toBe(503)
    expect(store.action.status).toBe('pending')
    expect(mockNativeUpdate).not.toHaveBeenCalled()
  })
})
