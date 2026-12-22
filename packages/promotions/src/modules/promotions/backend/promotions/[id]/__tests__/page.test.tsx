/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import PromotionDetailPage from '../page'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

type CrudFormCapturedProps = {
  initialValues?: { updatedAt?: string; startsAt?: string | null; endsAt?: string | null }
  onSubmit?: (values: Record<string, unknown>) => Promise<void>
}
type RuleTreeBuilderCapturedProps = {
  refreshSignal?: number
  onSaved?: () => void | Promise<void>
}

const crudFormPropsCapture: { current: CrudFormCapturedProps | null } = { current: null }
const ruleTreeBuilderPropsCapture: { current: RuleTreeBuilderCapturedProps | null } = { current: null }
const apiCallMock = jest.fn()
const summariesCallMock = jest.fn()
const updateCrudMock = jest.fn()

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => <div>header</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div data-testid="error-message">{label}</div>,
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div data-testid="record-not-found">{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CrudFormCapturedProps) => {
    crudFormPropsCapture.current = props
    return <div>form</div>
  },
}))

jest.mock('../../../../components/RuleTreeBuilder', () => ({
  RuleTreeBuilder: (props: RuleTreeBuilderCapturedProps) => {
    ruleTreeBuilderPropsCapture.current = props
    return <div>tree</div>
  },
}))

jest.mock('../../../../components/promotionFormFields', () => ({
  createPromotionFormFields: () => [],
  createPromotionFormGroups: () => [],
  createPromotionFormSchema: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: (...args: unknown[]) => updateCrudMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, ...args: unknown[]) => path.startsWith('/api/promotions/summaries?')
    ? summariesCallMock(path, ...args)
    : apiCallMock(path, ...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

function makeRecord(updatedAt: string, dates: { startsAt?: string | null; endsAt?: string | null } = {}) {
  return {
    id: 'promotion-1',
    name: 'Spring sale',
    description: null,
    active: true,
    startsAt: dates.startsAt ?? null,
    endsAt: dates.endsAt ?? null,
    cumulative: false,
    tags: [],
    excludedTags: [],
    excludeFlags: {},
    eligibleCurrencies: [],
    maxBudget: null,
    budgetCurrency: null,
    updatedAt,
  }
}

describe('PromotionDetailPage', () => {
  beforeEach(() => {
    crudFormPropsCapture.current = null
    ruleTreeBuilderPropsCapture.current = null
    apiCallMock.mockReset()
    summariesCallMock.mockReset().mockResolvedValue({ ok: true, status: 200, result: { items: [] } })
    updateCrudMock.mockReset()
    jest.mocked(flash).mockClear()
    jest.mocked(reportTelemetryError).mockClear()
  })

  it('refreshes record.updatedAt after a CrudForm save, and signals RuleTreeBuilder to refresh its own version', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v1') })
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v2') })
    updateCrudMock.mockResolvedValue({ ok: true, status: 200, result: {} })

    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1')
    })
    const refreshSignalBeforeSubmit = ruleTreeBuilderPropsCapture.current?.refreshSignal

    await act(async () => {
      await crudFormPropsCapture.current!.onSubmit!({
        name: 'Spring sale', tags: [], excludedTags: [], eligibleCurrencies: [],
      })
    })

    expect(updateCrudMock).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v2')
    })
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(ruleTreeBuilderPropsCapture.current?.refreshSignal).not.toBe(refreshSignalBeforeSubmit)
    await waitFor(() => expect(summariesCallMock).toHaveBeenCalledTimes(2))
  })

  it('refreshes record.updatedAt after RuleTreeBuilder reports its own save via onSaved', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v1') })
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v2') })

    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1')
    })

    act(() => {
      ruleTreeBuilderPropsCapture.current!.onSaved!()
    })

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v2')
    })
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(summariesCallMock).toHaveBeenCalledTimes(2))
  })

  it('keeps metadata submission pending until the refreshed version arrives', async () => {
    let resolveRefresh!: (value: unknown) => void
    const refresh = new Promise((resolve) => { resolveRefresh = resolve })
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v1') })
      .mockImplementationOnce(() => refresh)
      .mockResolvedValue({ ok: true, status: 200, result: makeRecord('v2') })
    updateCrudMock.mockResolvedValue({ ok: true, status: 200, result: {} })
    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)
    await waitFor(() => expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1'))
    let completed = false
    let submission!: Promise<void>
    await act(async () => {
      submission = crudFormPropsCapture.current!.onSubmit!({ name: 'Spring sale' })
      void submission.then(() => { completed = true })
      await Promise.resolve()
    })
    expect(completed).toBe(false)
    expect(flash).not.toHaveBeenCalled()
    await act(async () => {
      resolveRefresh({ ok: true, status: 200, result: makeRecord('v2') })
      await submission
    })
    expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v2')
    expect(completed).toBe(true)
  })

  it('returns a tree-save completion that waits for the metadata version refresh', async () => {
    let resolveRefresh!: (value: unknown) => void
    const refresh = new Promise((resolve) => { resolveRefresh = resolve })
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v1') })
      .mockImplementationOnce(() => refresh)
    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)
    await waitFor(() => expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1'))
    let completion: void | Promise<void> = undefined
    act(() => { completion = ruleTreeBuilderPropsCapture.current!.onSaved!() })
    expect(completion!).toBeInstanceOf(Promise)
    await act(async () => {
      resolveRefresh({ ok: true, status: 200, result: makeRecord('v2') })
      await completion
    })
    expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v2')
  })

  it('does not report a successful metadata save when its version refresh fails', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: makeRecord('v1') })
      .mockResolvedValueOnce({ ok: false, status: 503, result: null })
    updateCrudMock.mockResolvedValue({ ok: true, status: 200, result: {} })
    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)
    await waitFor(() => expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1'))
    await act(async () => {
      await expect(crudFormPropsCapture.current!.onSubmit!({ name: 'Spring sale' })).rejects.toThrow()
    })
    expect(flash).not.toHaveBeenCalled()
    expect(crudFormPropsCapture.current?.initialValues?.updatedAt).toBe('v1')
  })

  it('renders the promotion form once loaded', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: makeRecord('v1') })

    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)

    await waitFor(() => {
      expect(screen.getByText('form')).toBeInTheDocument()
      expect(screen.getByText('tree')).toBeInTheDocument()
    })
  })

  it('reports an unexpected summary request failure and keeps the editor usable', async () => {
    const error = new Error('Summary transport unavailable')
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: makeRecord('v1') })
    summariesCallMock.mockRejectedValueOnce(error)

    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)

    expect(await screen.findByText('Usage and details unavailable')).toBeInTheDocument()
    expect(screen.getByText('form')).toBeInTheDocument()
    expect(reportTelemetryError).toHaveBeenCalledWith(error, {
      module: 'promotions', code: 'promotions.summary_load_failed',
    })
  })

  it('does not report summary cancellation when the editor unmounts', async () => {
    const canceled = jest.fn()
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: makeRecord('v1') })
    summariesCallMock.mockImplementationOnce((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          canceled()
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      }),
    )

    const { unmount } = renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)
    await waitFor(() => expect(summariesCallMock).toHaveBeenCalledTimes(1))
    await act(async () => unmount())

    expect(canceled).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('passes API timestamps to date-only fields without a timezone shift', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: makeRecord('v1', {
        startsAt: '2026-10-01T00:00:00.000Z',
        endsAt: '2026-10-31T23:59:59.999Z',
      }),
    })

    renderWithProviders(<PromotionDetailPage params={{ id: 'promotion-1' }} />)

    await waitFor(() => {
      expect(crudFormPropsCapture.current?.initialValues?.startsAt).toBe('2026-10-01')
      expect(crudFormPropsCapture.current?.initialValues?.endsAt).toBe('2026-10-31')
    })
  })
})
