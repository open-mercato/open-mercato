/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'
import type { ProgressJobDto } from '@open-mercato/ui/backend/progress/useProgressPoll'
import {
  DISAPPEARED_JOB_RECHECK_DELAY_MS,
  useProgressJobRefetchTriggers,
  useRefetchOnVisible,
} from '../useImportRefetchTriggers'
import { CONTACT_IMPORT_RUNNING_ABANDON_SECONDS } from '../../../../lib/contact-import-bounds'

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

  describe('abandon re-check after a job disappears', () => {
    beforeEach(() => { jest.useFakeTimers() })
    afterEach(() => { jest.useRealTimers() })

    it('re-checks once more after the running-abandon bound', () => {
      expect(DISAPPEARED_JOB_RECHECK_DELAY_MS).toBeGreaterThan(CONTACT_IMPORT_RUNNING_ABANDON_SECONDS * 1000)
      const { onRefetch, rerender } = setup({
        progressJobId: 'job-1',
        activeJobs: [job({})],
        recentlyCompleted: [],
      })
      rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
      expect(onRefetch).toHaveBeenCalledTimes(1)

      act(() => { jest.advanceTimersByTime(DISAPPEARED_JOB_RECHECK_DELAY_MS - 1) })
      expect(onRefetch).toHaveBeenCalledTimes(1)

      act(() => { jest.advanceTimersByTime(1) })
      expect(onRefetch).toHaveBeenCalledTimes(2)
      expect(onRefetch).toHaveBeenLastCalledWith('abandon_recheck')

      act(() => { jest.advanceTimersByTime(DISAPPEARED_JOB_RECHECK_DELAY_MS * 2) })
      expect(onRefetch).toHaveBeenCalledTimes(2)
    })

    it('drops the pending re-check when the import settles and the hook unmounts', () => {
      const { onRefetch, rerender, unmount } = setup({
        progressJobId: 'job-1',
        activeJobs: [job({})],
        recentlyCompleted: [],
      })
      rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
      unmount()
      act(() => { jest.advanceTimersByTime(DISAPPEARED_JOB_RECHECK_DELAY_MS) })
      expect(onRefetch).toHaveBeenCalledTimes(1)
    })

    it('drops the pending re-check when the job shows up again', () => {
      const { onRefetch, rerender } = setup({
        progressJobId: 'job-1',
        activeJobs: [job({})],
        recentlyCompleted: [],
      })
      rerender({ progressJobId: 'job-1', activeJobs: [], recentlyCompleted: [] })
      rerender({ progressJobId: 'job-1', activeJobs: [job({})], recentlyCompleted: [] })
      act(() => { jest.advanceTimersByTime(DISAPPEARED_JOB_RECHECK_DELAY_MS) })
      expect(onRefetch).toHaveBeenCalledTimes(1)
    })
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
