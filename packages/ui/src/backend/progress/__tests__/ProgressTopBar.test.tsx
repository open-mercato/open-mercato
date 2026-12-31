/** @jest-environment jsdom */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as React from 'react'
import { fireEvent, render, waitFor, within } from '@testing-library/react'
import { I18nProvider, useT, type Dict } from '@open-mercato/shared/lib/i18n/context'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'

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
    expect(getByRole('button', { name: '{count} operation failed' })).toBeVisible()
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

function loadProgressDict(locale: Locale): Dict {
  const filePath = path.resolve(
    __dirname,
    `../../../../../core/src/modules/progress/i18n/${locale}.json`,
  )
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Dict
}

function makeFailedJobs(count: number): ProgressJobDto[] {
  return Array.from({ length: count }, (_, index) => ({
    ...activeJob,
    id: `failed-job-${index + 1}`,
    name: `Failed operation ${index + 1}`,
    status: 'failed',
    errorMessage: 'Operation refused',
  }))
}

function ProgressTopBarWithI18n({ locale }: { locale?: string }) {
  const t = useT()
  return <ProgressTopBar t={t} locale={locale} />
}

describe('ProgressTopBar failed operation pluralization', () => {
  beforeEach(() => {
    localStorage.clear()
    mockUseProgress.mockReset()
    mockUseBackendChrome.mockReset()
    mockUseBackendChrome.mockReturnValue({ payload: { grantedFeatures: ['progress.view'] } })
  })

  afterEach(() => {
    localStorage.clear()
  })

  it.each([
    [1, '1 operacja zakończona niepowodzeniem'],
    [2, '2 operacje zakończone niepowodzeniem'],
    [3, '3 operacje zakończone niepowodzeniem'],
    [4, '4 operacje zakończone niepowodzeniem'],
    [5, '5 operacji zakończonych niepowodzeniem'],
    [12, '12 operacji zakończonych niepowodzeniem'],
    [13, '13 operacji zakończonych niepowodzeniem'],
    [14, '14 operacji zakończonych niepowodzeniem'],
    [22, '22 operacje zakończone niepowodzeniem'],
  ])('renders Polish plural form for %i failed operations', (count, expectedLabel) => {
    const dict = loadProgressDict('pl')
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: makeFailedJobs(count),
    }))
    const { getByRole } = render(
      <I18nProvider locale="pl" dict={dict}>
        <ProgressTopBarWithI18n />
      </I18nProvider>,
    )
    expect(getByRole('button', { name: expectedLabel })).toBeVisible()
  })

  it.each([
    ['en' as Locale, 1, '1 operation failed'],
    ['en' as Locale, 2, '2 operations failed'],
    ['de' as Locale, 1, '1 Vorgang fehlgeschlagen'],
    ['de' as Locale, 2, '2 Vorgänge fehlgeschlagen'],
    ['es' as Locale, 1, '1 operación fallida'],
    ['es' as Locale, 2, '2 operaciones fallidas'],
    ['ko' as Locale, 1, '작업 1개 실패'],
    ['ko' as Locale, 2, '작업 2개 실패'],
  ])('renders %s plural form for %i failed operations', (locale, count, expectedLabel) => {
    const dict = loadProgressDict(locale)
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: makeFailedJobs(count),
    }))
    const { getByRole } = render(
      <I18nProvider locale={locale} dict={dict}>
        <ProgressTopBarWithI18n />
      </I18nProvider>,
    )
    expect(getByRole('button', { name: expectedLabel })).toBeVisible()
  })

  it('falls back safely when given an invalid locale tag', () => {
    const dict = loadProgressDict('en')
    mockUseProgress.mockReturnValue(progressResult({
      activeJobs: [],
      recentlyCompleted: makeFailedJobs(1),
    }))
    const { getByRole } = render(
      <I18nProvider locale="en" dict={dict}>
        <ProgressTopBarWithI18n locale="invalid_locale_tag!!!" />
      </I18nProvider>,
    )
    expect(getByRole('button', { name: '1 operation failed' })).toBeVisible()
  })
})
