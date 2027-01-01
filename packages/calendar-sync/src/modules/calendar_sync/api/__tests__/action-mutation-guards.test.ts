import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST as runConnection } from '../connections/run/route'
import { POST as promoteEvent } from '../events/[id]/promote/route'
import { POST as retrySetup } from '../setups/retry/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const resourceId = '44444444-4444-4444-8444-444444444444'
const channelId = '55555555-5555-4555-8555-555555555555'
const otherId = '66666666-6666-4666-8666-666666666666'

const mockOwnedConnection = jest.fn()
const mockFindOne = jest.fn()
const mockFlush = jest.fn()
const mockReadChannelRow = jest.fn()
const mockEnqueueInboundSync = jest.fn()
const mockEnqueueLifecycleReconcile = jest.fn()
const mockExecute = jest.fn()
const mockAfterSuccess = jest.fn()
const mockCreateJob = jest.fn()
const mockFailJob = jest.fn()
const mockNativeUpdate = jest.fn()

const mockReportError = jest.fn()
const mockAuth = jest.fn()
jest.mock('../../lib/route-errors', () => ({
  reportCalendarRouteError: (...args: unknown[]) => mockReportError(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: organizationId,
    allowedIds: [organizationId],
    filterIds: [organizationId],
    tenantId,
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'commandBus') return { execute: mockExecute }
      if (key === 'em') return { fork: () => ({ findOne: mockOwnedConnection, nativeUpdate: mockNativeUpdate }) }
      if (key === 'progressService') return { createJob: mockCreateJob, failJob: mockFailJob }
      return undefined
    },
  }),
}))

jest.mock('../../lib/lifecycle', () => ({
  runHubReadCommittedTx: async (
    _em: unknown,
    run: (transaction: { findOne: typeof mockFindOne; flush: typeof mockFlush }) => Promise<unknown>,
  ) => run({ findOne: mockFindOne, flush: mockFlush }),
}))

jest.mock('../../lib/channel-reader', () => ({
  readChannelRow: (...args: unknown[]) => mockReadChannelRow(...args),
}))

jest.mock('../../lib/provider', () => ({
  hasCalendarProviderAdapter: () => true,
}))

jest.mock('../../lib/queues', () => ({
  enqueueInboundSync: (...args: unknown[]) => mockEnqueueInboundSync(...args),
  enqueueLifecycleReconcile: (...args: unknown[]) => mockEnqueueLifecycleReconcile(...args),
}))

jest.mock('../../commands/promote', () => ({}))

function installGuard(targetEntity: string, modifiedPayload: Record<string, unknown> = {}) {
  registerMutationGuards([{
    moduleId: 'calendar_sync',
    guards: [{
      id: 'calendar_sync.test-guard',
      targetEntity,
      operations: ['update', 'create'],
      validate: async () => ({ ok: true, modifiedPayload, shouldRunAfterSuccess: true }),
      afterSuccess: mockAfterSuccess,
    }],
  }])
}

function request(body: Record<string, unknown>) {
  return new Request('https://app.example.test/calendar-action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
  mockNativeUpdate.mockResolvedValue(1)
  mockOwnedConnection.mockResolvedValue({ id: resourceId })
  mockReadChannelRow.mockResolvedValue({
    id: channelId,
    tenantId,
    organizationId,
    userId,
    status: 'connected',
    deletedAt: null,
  })
})

afterEach(() => registerMutationGuards([]))

it('honors a guard downgrading full sync and keeps the originally guarded connection', async () => {
  const connection = { id: resourceId, channelId, tenantId, organizationId, status: 'active' }
  mockFindOne.mockResolvedValue(connection)
  installGuard('calendar_sync.connection', { id: otherId, mode: 'incremental' })

  const response = await runConnection(request({ id: resourceId, mode: 'full' }))

  expect(response.status).toBe(202)
  expect(mockFindOne).toHaveBeenCalledWith(
    expect.any(Function),
    { id: resourceId, tenantId, organizationId, userId, deletedAt: null },
    expect.anything(),
  )
  expect(mockCreateJob).not.toHaveBeenCalled()
  expect(connection).not.toHaveProperty('fullResyncRequestedAt')
  expect(mockEnqueueInboundSync).toHaveBeenCalledWith({ connectionId: resourceId, tenantId })
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  expect(mockAfterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mockEnqueueInboundSync.mock.invocationCallOrder[0])
})

it('rejects an invalid guarded sync mode before any write or success callback', async () => {
  installGuard('calendar_sync.connection', { mode: 'invalid' })

  const response = await runConnection(request({ id: resourceId, mode: 'full' }))

  expect(response.status).toBe(400)
  expect(mockFindOne).not.toHaveBeenCalled()
  expect(mockEnqueueInboundSync).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('retries the originally guarded channel and invokes afterSuccess only after enqueue', async () => {
  const setup = { retryAfterAt: null }
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(setup)
  installGuard('calendar_sync.channel_setup', { channelId: otherId })

  const response = await retrySetup(request({ channelId }))

  expect(response.status).toBe(202)
  expect(mockReadChannelRow).toHaveBeenCalledWith(expect.anything(), channelId, tenantId, expect.anything())
  expect(mockEnqueueLifecycleReconcile).toHaveBeenCalledWith({ channelId, tenantId, organizationId }, undefined)
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  expect(mockAfterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mockEnqueueLifecycleReconcile.mock.invocationCallOrder[0])
})

it('does not run retry success callbacks when enqueue fails', async () => {
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ retryAfterAt: null })
  mockEnqueueLifecycleReconcile.mockRejectedValue(new Error('[internal] Queue unavailable'))
  installGuard('calendar_sync.channel_setup')

  const response = await retrySetup(request({ channelId }))

  expect(response.status).toBe(500)
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('applies guarded promotion changes without changing the event or manufacturing private sharing consent', async () => {
  mockExecute.mockResolvedValue({ result: { interactionId: resourceId, created: true } })
  installGuard('calendar_sync.external_event', {
    externalEventId: otherId,
    entityId: channelId,
    confirmSharePrivate: true,
  })

  const response = await promoteEvent(
    request({ entityId: otherId, confirmSharePrivate: false }),
    { params: { id: resourceId } },
  )

  expect(response.status).toBe(200)
  expect(mockExecute).toHaveBeenCalledWith('calendar_sync.external_event.promote', expect.objectContaining({
    input: { externalEventId: resourceId, entityId: channelId, confirmSharePrivate: false },
  }))
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  expect(mockAfterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mockExecute.mock.invocationCallOrder[0])
})

it.each([false, true])('accepts legacy confirmPrivate=%s without granting sharing consent', async (confirmPrivate) => {
  mockExecute.mockRejectedValue(new CrudHttpError(404, { code: 'not_found' }))
  installGuard('calendar_sync.external_event')
  const response = await promoteEvent(request({ confirmPrivate }), { params: { id: resourceId } })
  expect(response.status).toBe(404)
  expect(mockExecute.mock.calls[0][1].input).toEqual({ externalEventId: resourceId })
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('does not run promotion success callbacks when the command rejects the write', async () => {
  mockExecute.mockRejectedValue(new CrudHttpError(409, { code: 'confirmation_required' }))
  installGuard('calendar_sync.external_event', { confirmSharePrivate: false })

  const response = await promoteEvent(request({ confirmSharePrivate: true }), { params: { id: resourceId } })

  expect(response.status).toBe(409)
  expect(mockExecute).toHaveBeenCalledWith('calendar_sync.external_event.promote', expect.objectContaining({
    input: { externalEventId: resourceId, confirmSharePrivate: false },
  }))
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('masks another owner before the mutation guard can disclose lock details', async () => {
  mockOwnedConnection.mockResolvedValueOnce(null)
  installGuard('calendar_sync.connection', { mode: 'invalid' })
  const response = await runConnection(request({ id: resourceId, mode: 'full' }))
  expect(response.status).toBe(404)
  expect(mockOwnedConnection).toHaveBeenCalledWith(expect.anything(), {
    id: resourceId, tenantId, organizationId, userId, deletedAt: null,
  }, expect.anything())
  expect(mockCreateJob).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('checks full sync cooldown before starting progress', async () => {
  mockFindOne.mockResolvedValue({
    id: resourceId, channelId, tenantId, organizationId, status: 'active', fullResyncRequestedAt: new Date(),
  })
  const response = await runConnection(request({ id: resourceId, mode: 'full' }))
  expect(response.status).toBe(429)
  expect(mockCreateJob).not.toHaveBeenCalled()
  expect(mockEnqueueInboundSync).not.toHaveBeenCalled()
})

it('releases the exact full-sync reservation and fails progress if the queue rejects it', async () => {
  const connection = { id: resourceId, channelId, tenantId, organizationId, status: 'active' }
  mockFindOne.mockResolvedValue(connection)
  mockCreateJob.mockResolvedValue({ id: otherId })
  mockEnqueueInboundSync.mockRejectedValue(new Error('queue unavailable'))
  const response = await runConnection(request({ id: resourceId, mode: 'full' }))
  expect(response.status).toBe(500)
  expect(mockNativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    id: resourceId, userId, tenantId, organizationId, fullResyncRequestedAt: expect.any(Date),
  }), expect.objectContaining({ fullResyncRequestedAt: null, fullResyncProgressJobId: null }))
  expect(mockFailJob).toHaveBeenCalledWith(otherId, expect.anything(), { tenantId, organizationId, userId })
})

it('reuses dispatcher auth and queues a full sync when progress creation fails', async () => {
  const error = new Error('progress offline')
  mockCreateJob.mockRejectedValueOnce(error)
  mockFindOne.mockResolvedValue({ id: resourceId, channelId, tenantId, organizationId, status: 'active' })

  const response = await runConnection(request({ id: resourceId, mode: 'full' }), {
    auth: { sub: userId, tenantId, orgId: organizationId },
  })

  expect(mockAuth).not.toHaveBeenCalled()
  expect(mockReportError).toHaveBeenCalledWith(error, 'calendar_sync.createProgressJobFailed')
  expect(response.status).toBe(202)
  expect(await response.json()).toEqual({ queued: true })
  expect(mockEnqueueInboundSync).toHaveBeenCalledWith({ connectionId: resourceId, tenantId })
})

it('does not reserve progress when the database transaction rolls back', async () => {
  mockFindOne.mockResolvedValue({ id: resourceId, channelId, tenantId, organizationId, status: 'active' })
  mockFlush.mockRejectedValueOnce(new Error('database transaction failed'))
  const response = await runConnection(request({ id: resourceId, mode: 'full' }))
  expect(response.status).toBe(500)
  expect(mockCreateJob).not.toHaveBeenCalled()
  expect(mockEnqueueInboundSync).not.toHaveBeenCalled()
})

it('restores a retryable error only for the same lease if enqueue fails', async () => {
  mockFindOne.mockResolvedValue({
    id: resourceId, channelId, tenantId, organizationId, status: 'error', leaseEpoch: '3',
    lastError: 'sync_failed', statusChangedAt: new Date(0), consecutiveFailures: 5,
  })
  mockEnqueueInboundSync.mockRejectedValue(new Error('queue unavailable'))
  const response = await runConnection(request({ id: resourceId, mode: 'incremental' }))
  expect(response.status).toBe(500)
  expect(mockNativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    id: resourceId, leaseEpoch: '3', status: 'active', statusChangedAt: expect.any(Date),
  }), expect.objectContaining({ status: 'error', lastError: 'sync_failed', consecutiveFailures: 5 }))
})

it('checks retry against the selected organization instead of the home organization', async () => {
  mockAuth.mockResolvedValue({ sub: userId, tenantId, orgId: otherId })
  mockReadChannelRow.mockResolvedValueOnce({ id: channelId, userId, tenantId, organizationId: otherId, status: 'connected' })
  const response = await retrySetup(request({ channelId }))
  expect(response.status).toBe(404)
  expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
})
