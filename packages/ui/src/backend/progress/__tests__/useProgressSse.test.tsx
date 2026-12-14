/** @jest-environment jsdom */

import { act, renderHook, waitFor } from '@testing-library/react'
import { useProgressSse } from '../useProgressSse'
import type { ProgressJobDto } from '../useProgressPoll'

const mockApiCall = jest.fn()
const mockHandlers = new Map<string, (event: { payload: unknown }) => void>()

jest.mock('../../utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('../../injection/useAppEvent', () => ({
  BRIDGE_RECONNECTED_EVENT_ID: 'bridge.reconnected',
  useAppEvent: (eventId: string, handler: (event: { payload: unknown }) => void) => {
    mockHandlers.set(eventId, handler)
  },
}))

beforeEach(() => {
  mockApiCall.mockReset()
  mockHandlers.clear()
})

it('keeps authenticated cancellation capabilities across SSE updates', async () => {
  const allowedJob: ProgressJobDto = {
    id: 'allowed',
    jobType: 'test.export',
    name: 'Export',
    status: 'running',
    progressPercent: 0,
    processedCount: 0,
    cancellable: true,
    canCancel: true,
  }
  const deniedJob = { ...allowedJob, id: 'denied', canCancel: false }
  mockApiCall.mockResolvedValue({ ok: true, result: { active: [allowedJob, deniedJob], recentlyCompleted: [] } })

  const { result } = renderHook(() => useProgressSse())
  await waitFor(() => expect(result.current.activeJobs).toEqual([allowedJob, deniedJob]))

  act(() => {
    const update = mockHandlers.get('progress.job.updated')
    if (!update) throw new Error('[internal] Missing progress update handler')
    update({ payload: { jobId: 'allowed', processedCount: 1 } })
    update({ payload: { jobId: 'denied', processedCount: 2, canCancel: true } })
  })

  expect(result.current.activeJobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'allowed', processedCount: 1, cancellable: true, canCancel: true }),
    expect.objectContaining({ id: 'denied', processedCount: 2, canCancel: false }),
  ]))
  expect(mockApiCall).toHaveBeenCalledTimes(1)
})

it('reconciles unknown server jobs through a rate-limited fetch without displaying their payloads', async () => {
  const visibleJob: ProgressJobDto = {
    id: 'visible',
    jobType: 'test.export',
    name: 'Authorized export',
    status: 'running',
    progressPercent: 0,
    processedCount: 0,
    cancellable: false,
  }
  mockApiCall
    .mockResolvedValueOnce({ ok: true, result: { active: [], recentlyCompleted: [] } })
    .mockResolvedValueOnce({ ok: true, result: { active: [visibleJob], recentlyCompleted: [] } })

  const { result } = renderHook(() => useProgressSse())
  await waitFor(() => expect(result.current.isLoading).toBe(false))

  act(() => {
    const update = mockHandlers.get('progress.job.updated')
    if (!update) throw new Error('[internal] Missing progress update handler')
    update({ payload: { jobId: 'visible', name: 'Broadcast export' } })
    update({ payload: { jobId: 'other-active', status: 'running' } })
    update({ payload: { jobId: 'other-recent', status: 'failed' } })
  })

  expect(result.current.activeJobs).toEqual([])
  expect(result.current.recentlyCompleted).toEqual([])
  await waitFor(() => expect(result.current.activeJobs).toEqual([visibleJob]))
  expect(result.current.recentlyCompleted).toEqual([])
  expect(mockApiCall).toHaveBeenCalledTimes(2)
})
