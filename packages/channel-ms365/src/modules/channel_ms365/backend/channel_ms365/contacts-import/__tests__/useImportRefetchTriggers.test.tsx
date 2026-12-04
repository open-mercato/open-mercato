/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'
import type { ProgressJobDto } from '@open-mercato/ui/backend/progress/useProgressPoll'
import { useProgressJobRefetchTriggers, useRefetchOnVisible } from '../useImportRefetchTriggers'

function job(overrides: Partial<ProgressJobDto>): ProgressJobDto {
  return {
    id: 'job-1',
    status: 'running',
    errorMessage: null,
    finishedAt: null,
    ...overrides,
  } as ProgressJobDto
}

type HookProps = {
  progressJobId: string | null
  activeJobs: ProgressJobDto[]
  recentlyCompleted: ProgressJobDto[]
}

function setup(initial: HookProps) {
  const onRefetch = jest.fn()
  const hook = renderHook((props: HookProps) => useProgressJobRefetchTriggers({ ...props, onRefetch }), {
    initialProps: initial,
  })
  return { onRefetch, ...hook }
}

describe('useProgressJobRefetchTriggers', () => {
  it('re-fetches once when the matched job reaches a terminal state', () => {
    const { onRefetch, rerender, result } = setup({
      progressJobId: 'job-1',
      activeJobs: [job({})],
      recentlyCompleted: [],
    })
    expect(result.current?.id).toBe('job-1')
    expect(onRefetch).not.toHaveBeenCalled()

    const completed = job({ status: 'completed', finishedAt: '2026-12-02T10:00:00.000Z' })
    rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [completed] })
    expect(onRefetch).toHaveBeenCalledTimes(1)
    expect(onRefetch).toHaveBeenLastCalledWith('terminal')

    rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [completed] })
    expect(onRefetch).toHaveBeenCalledTimes(1)
  })

  it('reports a stale-swept job separately', () => {
    const { onRefetch, rerender } = setup({
      progressJobId: 'job-1',
      activeJobs: [job({})],
      recentlyCompleted: [],
    })
    rerender({
      progressJobId: 'job-1',
      activeJobs: [],
      recentlyCompleted: [job({ status: 'failed', errorMessage: 'Job stale: no heartbeat', finishedAt: 'x' })],
    })
    expect(onRefetch).toHaveBeenCalledWith('stale')
  })

  it('re-fetches when a job it has seen disappears from both lists', () => {
    const { onRefetch, rerender } = setup({
      progressJobId: 'job-1',
      activeJobs: [job({})],
      recentlyCompleted: [],
    })
    rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
    expect(onRefetch).toHaveBeenCalledTimes(1)
    expect(onRefetch).toHaveBeenCalledWith('disappeared')
  })

  it('schedules no timer of its own after a job disappears (the page re-reads after the server\'s recheckAfterMs)', () => {
    jest.useFakeTimers()
    try {
      const { onRefetch, rerender } = setup({
        progressJobId: 'job-1',
        activeJobs: [job({})],
        recentlyCompleted: [],
      })
      rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
      act(() => { jest.advanceTimersByTime(60 * 60 * 1000) })
      expect(onRefetch).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not treat a job that was never seen as disappeared', () => {
    const { onRefetch } = setup({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
    expect(onRefetch).not.toHaveBeenCalled()
  })

  it('ignores jobs belonging to other imports', () => {
    const { onRefetch } = setup({
      progressJobId: 'job-1',
      activeJobs: [],
      recentlyCompleted: [job({ id: 'job-2', status: 'completed', finishedAt: 'x' })],
    })
    expect(onRefetch).not.toHaveBeenCalled()
  })
})

describe('useRefetchOnVisible', () => {
  function setVisibility(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  }

  it('re-fetches when the tab becomes visible while enabled', () => {
    const onRefetch = jest.fn()
    const { rerender } = renderHook(({ enabled }: { enabled: boolean }) => useRefetchOnVisible(enabled, onRefetch), {
      initialProps: { enabled: true },
    })

    setVisibility('hidden')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(onRefetch).not.toHaveBeenCalled()

    setVisibility('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(onRefetch).toHaveBeenCalledTimes(1)

    rerender({ enabled: false })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(onRefetch).toHaveBeenCalledTimes(1)
  })
})
