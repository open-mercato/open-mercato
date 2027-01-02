/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, waitFor, within } from '@testing-library/react'

import type { ProgressJobDto, UseProgressPollResult } from '../useProgressPoll'

const mockUseProgress = jest.fn<UseProgressPollResult, []>()
const mockUseBackendChrome = jest.fn<{ payload: { grantedFeatures: string[] } | null }, []>()
const mockApiCall = jest.fn()

jest.mock('../useProgress', () => ({
  useProgress: () => mockUseProgress(),
}))

jest.mock('../../BackendChromeProvider', () => ({
  useBackendChrome: () => mockUseBackendChrome(),
}))

jest.mock('../../utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

// Real auto-hide hook keeps completed jobs visible for this test.
jest.mock('../useAutoHideCompletedJobs', () => ({
  useAutoHideCompletedJobs: (jobs: ProgressJobDto[]) => jobs,
}))

import { ProgressTopBar } from '../ProgressTopBar'

const activeJob: ProgressJobDto = {
  id: 'job-1',
  jobType: 'test.bulk_update',
  name: 'Bulk update',
  status: 'running',
  processedCount: 3,
  totalCount: 10,
  progressPercent: 30,
  cancellable: true,
}

const translate = ((key: string, fallback?: string) => fallback ?? key) as never

function progressResult(overrides: Partial<UseProgressPollResult> = {}): UseProgressPollResult {
  return {
    activeJobs: [activeJob],
    recentlyCompleted: [],
    isLoading: false,
    error: null,
    refresh: () => {},
    ...overrides,
  } as UseProgressPollResult
}

describe('ProgressTopBar progress.view gating', () => {
  beforeEach(() => {
    localStorage.clear()
    mockUseProgress.mockReset()
    mockUseBackendChrome.mockReset()
    mockUseProgress.mockReturnValue(progressResult())
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('renders nothing and never subscribes to progress reads when progress.view is not granted', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['configs.manage'] } })
    const { container } = render(<ProgressTopBar t={translate} />)
    expect(container.firstChild).toBeNull()
    // useProgress fires `/api/progress/active`; it must not run without the feature.
    expect(mockUseProgress).not.toHaveBeenCalled()
  })

  it('renders nothing when the chrome payload has no granted features yet', () => {
    mockUseBackendChrome.mockReturnValue({ payload: null })
    const { container } = render(<ProgressTopBar t={translate} />)
    expect(container.firstChild).toBeNull()
    expect(mockUseProgress).not.toHaveBeenCalled()
  })

  it('renders the bar and subscribes to progress reads when progress.view is granted', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
    const { container } = render(<ProgressTopBar t={translate} />)
    expect(mockUseProgress).toHaveBeenCalled()
    expect(container.textContent).toContain('Bulk update')
  })

  it('retains a long operation name and its expand action in the compact summary', () => {
    const name = 'Reassign selected deals to a new owner with a long operation description'
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
    mockUseProgress.mockReturnValue(progressResult({ activeJobs: [{ ...activeJob, name }] }))
    const { getByRole, getByText, getByTestId } = render(<ProgressTopBar t={translate} />)
    const summary = getByRole('button', { name: new RegExp(name) })
    fireEvent.click(summary)
    expect(getByText(name)).toBeVisible()
    expect(getByTestId('progress-top-bar-panel')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto')
    fireEvent.click(summary)
    expect(getByRole('button', { name: new RegExp(name) })).toBeVisible()
  })

  it('honors wildcard grants such as progress.* for the read gate', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.*'] } })
    const { container } = render(<ProgressTopBar t={translate} />)
    expect(mockUseProgress).toHaveBeenCalled()
    expect(container.textContent).toContain('Bulk update')
  })

  it('does not announce failed operations as completed successfully', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: [{ ...activeJob, status: 'failed', errorMessage: 'Operation refused' }],
    }))
    const { getByRole, queryByRole } = render(<ProgressTopBar t={translate} />)
    expect(getByRole('button', { name: '{count} operations failed' })).toBeVisible()
    expect(queryByRole('button', { name: '{count} operations completed' })).toBeNull()
  })

  it('keeps cancellation distinct from successful completion and shows processed progress when expanded', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: [{ ...activeJob, status: 'cancelled' }],
    }))
    const { getByRole, getByTestId } = render(<ProgressTopBar t={translate} />)
    const trigger = getByRole('button', { name: '{count} operations cancelled' })
    expect(trigger).toBeVisible()
    fireEvent.click(trigger)
    const panel = getByTestId('progress-top-bar-panel')
    expect(panel.textContent).toContain('Bulk update')
    expect(panel.textContent).toContain('3 / 10')
  })

  it('shows processed count without total for cancelled jobs with unknown totalCount', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: [{ ...activeJob, status: 'cancelled', processedCount: 4, totalCount: null }],
    }))
    const { getByRole, getByTestId } = render(<ProgressTopBar t={translate} />)
    fireEvent.click(getByRole('button', { name: '{count} operations cancelled' }))
    expect(getByTestId('progress-top-bar-panel').textContent).toContain('4 processed')
  })
})

describe('ProgressTopBar cancellation', () => {
  it('offers Cancel only for an active job with an explicit cancellation grant', async () => {
    const refresh = jest.fn()
    mockApiCall.mockResolvedValue({ ok: true })
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view', 'progress.cancel'] } })
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [
        { ...activeJob, name: 'Allowed operation', canCancel: true },
        { ...activeJob, id: 'job-2', name: 'Denied operation', canCancel: false },
        { ...activeJob, id: 'job-3', name: 'Legacy operation' },
      ],
      refresh,
    }))

    const { getByRole, getByText, getAllByRole } = render(<ProgressTopBar t={translate} />)
    fireEvent.click(getByRole('button', { name: /operations/ }))
    expect(getByText('Denied operation')).toBeVisible()
    expect(getByText('Legacy operation')).toBeVisible()
    const [cancel] = getAllByRole('button', { name: 'Cancel', exact: true })
    expect(getAllByRole('button', { name: 'Cancel', exact: true })).toHaveLength(1)
    expect(within(cancel.parentElement as HTMLElement).getByText('Allowed operation')).toBeVisible()

    fireEvent.click(cancel)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mockApiCall).toHaveBeenCalledWith('/api/progress/jobs/job-1', { method: 'DELETE' })
  })
})

describe('ProgressTopBar expanded preference storage', () => {
  const grantProgress = () =>
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })

  let getItemSpy: jest.SpyInstance
  let setItemSpy: jest.SpyInstance

  beforeEach(() => {
    localStorage.clear()
    mockUseProgress.mockReset()
    mockUseBackendChrome.mockReset()
    mockUseProgress.mockReturnValue(progressResult())
    getItemSpy = jest.spyOn(Storage.prototype, 'getItem')
    setItemSpy = jest.spyOn(Storage.prototype, 'setItem')
  })

  afterEach(() => {
    getItemSpy.mockRestore()
    setItemSpy.mockRestore()
    localStorage.clear()
  })

  const blockReads = () =>
    getItemSpy.mockImplementation(() => {
      throw new DOMException('[internal] storage blocked', 'SecurityError')
    })
  const blockWrites = () =>
    setItemSpy.mockImplementation(() => {
      throw new DOMException('[internal] quota exceeded', 'QuotaExceededError')
    })

  it('survives blocked storage reads and writes when there are no jobs', () => {
    grantProgress()
    mockUseProgress.mockReturnValue(progressResult({ activeJobs: [] }))
    blockReads()
    blockWrites()
    const { container } = render(<ProgressTopBar t={translate} />)
    expect(container.firstChild).toBeNull()
    expect(getItemSpy).toHaveBeenCalledWith('om:progress:expanded')
    expect(setItemSpy).not.toHaveBeenCalled()
  })

  it('survives blocked storage reads and writes with active jobs and still toggles', () => {
    grantProgress()
    blockReads()
    blockWrites()
    const { getByRole, getByTestId, queryByTestId } = render(<ProgressTopBar t={translate} />)
    expect(setItemSpy).not.toHaveBeenCalled()
    const trigger = getByRole('button', { name: /operations running/ })
    fireEvent.click(trigger)
    expect(getByTestId('progress-top-bar-panel')).toBeVisible()
    expect(setItemSpy).toHaveBeenCalledWith('om:progress:expanded', 'true')
    fireEvent.click(trigger)
    expect(queryByTestId('progress-top-bar-panel')).toBeNull()
  })

  it('keeps toggling in memory when the storage quota is full', () => {
    grantProgress()
    blockWrites()
    const { getByRole, getByTestId, queryByTestId } = render(<ProgressTopBar t={translate} />)
    const trigger = getByRole('button', { name: /operations running/ })
    fireEvent.click(trigger)
    expect(getByTestId('progress-top-bar-panel')).toBeVisible()
    fireEvent.click(trigger)
    expect(queryByTestId('progress-top-bar-panel')).toBeNull()
  })

  it('restores a saved expanded flag without writing on mount', () => {
    localStorage.setItem('om:progress:expanded', 'true')
    setItemSpy.mockClear()
    grantProgress()
    const { getByRole, getByTestId, queryByTestId } = render(<ProgressTopBar t={translate} />)
    expect(getByTestId('progress-top-bar-panel')).toBeVisible()
    expect(setItemSpy).not.toHaveBeenCalled()
    fireEvent.click(getByRole('button', { name: /operations running/ }))
    expect(queryByTestId('progress-top-bar-panel')).toBeNull()
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('om:progress:expanded')).toBe('false')
  })

  it('makes no storage calls without the progress.view grant', () => {
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['configs.manage'] } })
    render(<ProgressTopBar t={translate} />)
    expect(getItemSpy).not.toHaveBeenCalled()
    expect(setItemSpy).not.toHaveBeenCalled()
  })
})
