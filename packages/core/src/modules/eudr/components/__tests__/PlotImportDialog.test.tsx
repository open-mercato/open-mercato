/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { APP_EVENT_DOM_NAME } from '@open-mercato/ui/backend/injection/useAppEvent'
import { PlotImportDialog } from '../PlotImportDialog'

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockFlash = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, params?: Record<string, unknown>) => {
    if (!params) return key
    return `${key}:${JSON.stringify(params)}`
  }
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => false,
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
}))

jest.mock('../formConfig', () => ({
  CompanySelectField: ({ id, onChange }: { id: string; onChange: (value: string | null) => void }) => (
    <button type="button" data-testid={id} onClick={() => onChange('11111111-1111-4111-8111-111111111111')}>
      Pick supplier
    </button>
  ),
}))

jest.mock('../CountrySelectField', () => ({
  CountrySelectField: () => <div data-testid="country-select" />,
}))

jest.mock('../GeometryInput', () => ({
  readJsonFileText: async () => '',
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, onKeyDown }: { children: React.ReactNode; onKeyDown?: React.KeyboardEventHandler }) => (
    <div onKeyDown={onKeyDown}>{children}</div>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const VALID_GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { name: 'Plot A' }, geometry: { type: 'Point', coordinates: [1, 2] } },
    { type: 'Feature', properties: { name: 'Plot B' }, geometry: { type: 'Point', coordinates: [3, 4] } },
  ],
})

const JOB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function emitAppEvent(id: string, payload: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, { detail: { id, payload } }))
  })
}

async function fillAndSubmit() {
  fireEvent.click(screen.getByTestId('eudr-plot-import-supplier'))
  fireEvent.change(screen.getByPlaceholderText('eudr.plots.import.placeholder'), {
    target: { value: VALID_GEOJSON },
  })
  fireEvent.click(screen.getByRole('button', { name: 'eudr.plots.import.submit' }))
}

describe('PlotImportDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { status: 'running', processedCount: 0, totalCount: 2 } })
  })

  it('queues with async=true, tracks progress events, and renders the final summary once', async () => {
    const onImported = jest.fn()
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 202,
      result: { ok: true, progressJobId: JOB_ID, message: 'Plot import started' },
    })

    render(<PlotImportDialog open onOpenChange={jest.fn()} onImported={onImported} />)
    await fillAndSubmit()

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('eudr.plots.import.inProgress:{"processed":0,"total":2}')
    })

    const [, init] = mockApiCallOrThrow.mock.calls[0]
    expect(JSON.parse(init.body as string)).toMatchObject({ async: true })

    emitAppEvent('progress.job.updated', { jobId: JOB_ID, processedCount: 1, totalCount: 2 })
    expect(screen.getByRole('status')).toHaveTextContent('eudr.plots.import.inProgress:{"processed":1,"total":2}')

    const finalSummary = {
      created: 1,
      failed: [{ index: 1, name: 'Plot B', errorKey: 'eudr.errors.importCountryMissing' }],
    }
    emitAppEvent('progress.job.completed', { jobId: JOB_ID, resultSummary: finalSummary })
    emitAppEvent('progress.job.completed', { jobId: JOB_ID, resultSummary: finalSummary })

    await waitFor(() => {
      expect(screen.getByText('eudr.plots.import.createdCount:{"count":1}')).toBeInTheDocument()
    })
    expect(screen.getByText('Plot B')).toBeInTheDocument()
    expect(screen.getByText('eudr.errors.importCountryMissing')).toBeInTheDocument()
    expect(onImported).toHaveBeenCalledTimes(1)
    expect(mockFlash).toHaveBeenCalledTimes(2)
  })

  it('fetches job details when progress.job.completed arrives without resultSummary', async () => {
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 202,
      result: { ok: true, progressJobId: JOB_ID },
    })
    mockApiCall
      .mockResolvedValueOnce({ ok: true, status: 200, result: { status: 'running', processedCount: 1, totalCount: 2 } })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { status: 'completed', processedCount: 2, totalCount: 2, resultSummary: { created: 2, failed: [] } },
      })

    render(<PlotImportDialog open onOpenChange={jest.fn()} />)
    await fillAndSubmit()
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())

    emitAppEvent('progress.job.completed', { jobId: JOB_ID })

    await waitFor(() => {
      expect(screen.getByText('eudr.plots.import.createdCount:{"count":2}')).toBeInTheDocument()
    })
    expect(mockApiCall).toHaveBeenCalledWith(`/api/eudr/plots/import/${JOB_ID}`)
  })

  it('shows failure message and re-enables submit when job fails', async () => {
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 202,
      result: { ok: true, progressJobId: JOB_ID },
    })

    render(<PlotImportDialog open onOpenChange={jest.fn()} />)
    await fillAndSubmit()
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())

    emitAppEvent('progress.job.failed', { jobId: JOB_ID, errorMessage: 'Worker crashed' })

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Worker crashed')
    })
    expect(screen.getByRole('button', { name: 'eudr.plots.import.submit' })).toBeEnabled()
  })

  it('shows no-progress notice on 403 without losing the background job state', async () => {
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 202,
      result: { ok: true, progressJobId: JOB_ID },
    })
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 403, result: null })

    render(<PlotImportDialog open onOpenChange={jest.fn()} />)
    await fillAndSubmit()

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('eudr.plots.import.queuedNoProgress')
    })

    emitAppEvent('progress.job.completed', { jobId: JOB_ID })
    emitAppEvent('progress.job.cancelled', { jobId: JOB_ID })
    expect(mockApiCall).toHaveBeenCalledTimes(1)
  })

  it('continues to handle an immediate 200 {created, failed} response', async () => {
    const onImported = jest.fn()
    const onOpenChange = jest.fn()
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { created: 2, failed: [] },
    })

    render(<PlotImportDialog open onOpenChange={onOpenChange} onImported={onImported} />)
    await fillAndSubmit()

    await waitFor(() => {
      expect(screen.getByText('eudr.plots.import.createdCount:{"count":2}')).toBeInTheDocument()
    })
    expect(onImported).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'eudr.plots.import.close' }))
    expect(onImported).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale job-status response that resolves after closing and reopening the dialog', async () => {
    let resolveStalePoll: ((value: unknown) => void) | null = null
    mockApiCallOrThrow.mockResolvedValueOnce({
      ok: true,
      status: 202,
      result: { ok: true, progressJobId: JOB_ID },
    })
    mockApiCall.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStalePoll = resolve
    }))

    const { rerender } = render(<PlotImportDialog open onOpenChange={jest.fn()} />)
    await fillAndSubmit()
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())

    rerender(<PlotImportDialog open={false} onOpenChange={jest.fn()} />)
    rerender(<PlotImportDialog open onOpenChange={jest.fn()} />)

    await act(async () => {
      resolveStalePoll?.({
        ok: true,
        status: 200,
        result: { status: 'completed', processedCount: 2, totalCount: 2, resultSummary: { created: 2, failed: [] } },
      })
    })

    expect(screen.queryByText('eudr.plots.import.createdCount:{"count":2}')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
