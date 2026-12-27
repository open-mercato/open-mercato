import type { GuidedTourListItem, TourStateResponse } from '../data/validators'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { compareTourProgress, resolveTourConflict } from '../runtime/standalone/conflict'

const apiCallMock = jest.fn()
const scopedHeaders: Array<Record<string, string>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: async <T,>(headers: Record<string, string>, run: () => Promise<T>) => {
    scopedHeaders.push(headers)
    return run()
  },
}))

import { fetchGuidedTours, putTourState } from '../runtime/standalone/api'
import { createTourPersistence, type GuardedRunMutation } from '../runtime/standalone/persistence'

const steps = [{ key: 'a' }, { key: 'b' }, { key: 'c' }]

function serverState(overrides: Partial<TourStateResponse> = {}): TourStateResponse {
  return {
    tourId: 'workflows.first-run',
    tourVersion: 1,
    status: 'in_progress',
    stepKey: 'a',
    startedAt: null,
    completedAt: null,
    dismissedAt: null,
    updatedAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  }
}

function listItem(state: TourStateResponse | null): GuidedTourListItem {
  return { id: 'workflows.first-run', version: 1, titleKey: 't', autoStart: false, stepCount: 3, steps: [], state }
}

describe('conflict merge', () => {
  it('orders completed over dismissed over in_progress, then by step index', () => {
    expect(compareTourProgress({ status: 'completed', stepIndex: 0 }, { status: 'dismissed', stepIndex: 2 })).toBeGreaterThan(0)
    expect(compareTourProgress({ status: 'dismissed', stepIndex: 0 }, { status: 'in_progress', stepIndex: 2 })).toBeGreaterThan(0)
    expect(compareTourProgress({ status: 'in_progress', stepIndex: 2 }, { status: 'in_progress', stepIndex: 1 })).toBeGreaterThan(0)
    expect(compareTourProgress({ status: 'completed', stepIndex: 0 }, { status: 'completed', stepIndex: 2 })).toBe(0)
  })

  it('re-sends only when local progress is strictly more advanced', () => {
    expect(resolveTourConflict({ status: 'in_progress', stepIndex: 2 }, serverState({ stepKey: 'b' }), steps)).toBe('resend')
    expect(resolveTourConflict({ status: 'in_progress', stepIndex: 1 }, serverState({ stepKey: 'b' }), steps)).toBe('adopt')
    expect(resolveTourConflict({ status: 'in_progress', stepIndex: 2 }, serverState({ status: 'dismissed' }), steps)).toBe('adopt')
    expect(resolveTourConflict({ status: 'completed', stepIndex: 2 }, serverState({ status: 'dismissed' }), steps)).toBe('resend')
    expect(resolveTourConflict({ status: 'in_progress', stepIndex: 0 }, null, steps)).toBe('resend')
  })
})

describe('tour persistence', () => {
  const runMutation = jest.fn<Promise<unknown>, [Parameters<GuardedRunMutation>[0]]>((input) => input.operation())
  const fetchTours = jest.fn<Promise<GuidedTourListItem[]>, []>()

  function make() {
    return createTourPersistence({
      runMutation: runMutation as unknown as GuardedRunMutation,
      putState: putTourState,
      fetchTours,
      steps: () => steps,
    })
  }

  beforeEach(() => {
    apiCallMock.mockReset()
    runMutation.mockClear()
    fetchTours.mockReset()
    scopedHeaders.length = 0
  })

  it('sends no lock header on the first save, then the last updatedAt through the guarded mutation', async () => {
    const persistence = make()
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { state: serverState() } })
    await persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'a', stepIndex: 0 })
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { state: serverState({ stepKey: 'b', updatedAt: 'v2' }) } })
    await persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'b', stepIndex: 1 })

    expect(runMutation).toHaveBeenCalledTimes(2)
    expect(runMutation.mock.calls[0][0].context).toEqual(
      expect.objectContaining({ formId: 'guided_tours.standalone', resourceId: 'workflows.first-run' }),
    )
    expect(scopedHeaders[0]).toEqual({})
    expect(scopedHeaders[1]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:00:00.000Z' })
    expect(apiCallMock.mock.calls[1][0]).toBe('/api/guided_tours/states/workflows.first-run')
    expect(apiCallMock.mock.calls[1][1]).toEqual(
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ tourVersion: 1, status: 'in_progress', stepKey: 'b' }) }),
    )
  })

  it('re-sends with the refetched version when local progress wins a 409', async () => {
    const persistence = make()
    apiCallMock
      .mockResolvedValueOnce({ ok: false, status: 409, result: { code: 'optimistic_lock_conflict' } })
      .mockResolvedValueOnce({ ok: true, status: 200, result: { state: serverState({ stepKey: 'c', updatedAt: 'v3' }) } })
    fetchTours.mockResolvedValue([listItem(serverState({ stepKey: 'a', updatedAt: 'v2' }))])
    const outcome = await persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'c', stepIndex: 2 })
    expect(outcome.kind).toBe('saved')
    expect(scopedHeaders[1]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: 'v2' })
  })

  it('adopts the server state when it is at least as advanced', async () => {
    const persistence = make()
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 409, result: { code: 'optimistic_lock_conflict' } })
    const server = serverState({ status: 'completed', stepKey: 'c', updatedAt: 'v9' })
    fetchTours.mockResolvedValue([listItem(server)])
    const outcome = await persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'b', stepIndex: 1 })
    expect(outcome).toEqual({ kind: 'adopt', state: server })
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('drops queued progress behind a remote completion and permits a later restart', async () => {
    const persistence = make()
    const intent = { tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'a', stepIndex: 0 } as const
    const server = serverState({ status: 'completed', updatedAt: 'v9' })
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 409 })
    fetchTours.mockResolvedValue([listItem(server)])
    const first = persistence.save(intent)
    const queued = persistence.save({ ...intent, stepKey: 'b', stepIndex: 1 })
    await expect(first).resolves.toEqual({ kind: 'adopt', state: server })
    await expect(queued).resolves.toEqual({ kind: 'adopt', state: server })
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { state: serverState() } })
    await expect(persistence.save(intent)).resolves.toMatchObject({ kind: 'saved' })
    expect(scopedHeaders[1]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: 'v9' })
  })

  it('retains the last version when the conflict refresh fails', async () => {
    const persistence = make()
    const intent = { tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'a', stepIndex: 0 } as const
    persistence.remember(serverState({ updatedAt: 'v1' }), intent.tourId)
    fetchTours.mockImplementation(fetchGuidedTours)
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 409 }).mockResolvedValueOnce({ ok: false, status: 503 })
    await expect(persistence.save(intent)).resolves.toEqual({ kind: 'failed' })
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 503 })
    await persistence.save(intent)
    expect(scopedHeaders).toEqual(Array(2).fill({ [OPTIMISTIC_LOCK_HEADER_NAME]: 'v1' }))
  })

  it('reports a failure without retrying on other errors', async () => {
    const persistence = make()
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 422, result: null })
    const outcome = await persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'dismissed', stepKey: 'a', stepIndex: 0 })
    expect(outcome).toEqual({ kind: 'failed' })
    expect(fetchTours).not.toHaveBeenCalled()
  })

  it('treats a rejected guarded mutation as a failed save and keeps the queue moving', async () => {
    const onError = jest.fn()
    const persistence = createTourPersistence({
      runMutation: runMutation as unknown as GuardedRunMutation,
      putState: putTourState,
      fetchTours,
      steps: () => steps,
      onError,
    })
    const timeout = new Error('[internal] Guarded mutation runner was not provided in time')
    runMutation.mockRejectedValueOnce(timeout)
    apiCallMock.mockResolvedValueOnce({ ok: true, status: 200, result: { state: serverState({ stepKey: 'b' }) } })
    const first = persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'a', stepIndex: 0 })
    const second = persistence.save({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'b', stepIndex: 1 })
    await expect(first).resolves.toEqual({ kind: 'failed' })
    await expect(second).resolves.toEqual(expect.objectContaining({ kind: 'saved' }))
    expect(onError).toHaveBeenCalledWith(timeout)
    expect(fetchTours).not.toHaveBeenCalled()
  })
})
