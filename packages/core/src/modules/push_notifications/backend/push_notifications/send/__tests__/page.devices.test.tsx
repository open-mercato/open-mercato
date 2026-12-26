/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CrudCustomField, CrudField } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import translations from '../../../../i18n/en.json'
import PushCustomSendPage from '../page'

const mockTranslate = (key: string, fallback?: string) => (translations as Record<string, string>)[key] ?? fallback ?? key

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn(), apiCallOrThrow: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: function MockCrudForm({ fields, initialValues, formId, onSubmit }: {
    fields: CrudField[]
    initialValues: Record<string, unknown>
    formId: string
    onSubmit: (values: Record<string, unknown>) => Promise<void>
  }) {
    const [values, setValues] = React.useState(initialValues)
    const [submissionError, setSubmissionError] = React.useState('')
    const submit = async () => {
      setSubmissionError('')
      try {
        await onSubmit({ ...values, title: 'QA push' })
      } catch (error) {
        setSubmissionError(error instanceof Error ? error.message : 'Unexpected submission error')
      }
    }
    const field = fields.find((candidate): candidate is CrudCustomField => candidate.id === 'deviceId' && candidate.type === 'custom')
    const Device = field?.component
    return (
      <form id={formId} onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <button type="button" onClick={() => { void submit() }}>Submit from header</button>
        <output aria-label="Submit result">{submissionError}</output>
        <select aria-label="Recipient" value={String(values.userId)} onChange={(event) => {
          const userId = event.target.value
          setValues((current) => ({ ...current, userId }))
        }}>
          <option value="">Select recipient</option>
          <option value="recipient-a">Recipient A</option>
          <option value="recipient-b">Recipient B</option>
        </select>
        {Device ? <Device
          id="deviceId"
          value={values.deviceId}
          values={values}
          setValue={(deviceId) => setValues((current) => ({ ...current, deviceId }))}
          setFormValue={(id, value) => setValues((current) => ({ ...current, [id]: value }))}
        /> : null}
      </form>
    )
  },
}))

const mockApiCall = jest.mocked(apiCall)
const mockApiCallOrThrow = jest.mocked(apiCallOrThrow)
const mockReportTelemetryError = jest.mocked(reportTelemetryError)
const loadError = 'Could not load this recipient’s devices. Try again.'
const emptyMessage = 'This recipient has no push-capable devices'
const registeredDevice = { id: 'device-a', deviceId: 'Phone A', platform: 'android', pushProvider: 'fcm', pushTokenUpdatedAt: '2026-12-26T18:00:00.000Z' }

type ApiResult = Awaited<ReturnType<typeof apiCall>>

function pendingResult() {
  let resolve!: (result: ApiResult) => void
  let reject!: (error: Error) => void
  const promise = new Promise<ApiResult>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function selectRecipient(userId = 'recipient-a') {
  fireEvent.change(screen.getByLabelText('Recipient'), { target: { value: userId } })
}

beforeEach(() => {
  jest.resetAllMocks()
})

it.each(['http', 'transport'])('shows a recoverable error for a %s failure and enables sending only after retry succeeds', async (failure) => {
  const retry = pendingResult()
  if (failure === 'http') {
    mockApiCall.mockResolvedValueOnce({ ok: false, status: 500, result: { error: 'Server unavailable' } } as ApiResult)
  } else {
    mockApiCall.mockRejectedValueOnce(new Error('Network unavailable'))
  }
  mockApiCall.mockReturnValueOnce(retry.promise)
  render(<PushCustomSendPage />)
  selectRecipient()

  expect(await screen.findByRole('alert')).toHaveTextContent(loadError)
  expect(screen.queryAllByText(emptyMessage)).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Send push' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(screen.getByRole('button', { name: 'Send push' })).toBeDisabled()
  expect(screen.queryAllByText(emptyMessage)).toHaveLength(0)

  await act(async () => { retry.resolve({ ok: true, result: { items: [registeredDevice] } } as ApiResult) })

  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  expect(screen.getByText('All devices (1)')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send push' })).toBeEnabled()
  expect(mockApiCall).toHaveBeenCalledTimes(2)
  expect(mockApiCall.mock.calls.map(([url]) => url)).toEqual([
    '/api/devices/admin/devices?userId=recipient-a&pageSize=50',
    '/api/devices/admin/devices?userId=recipient-a&pageSize=50',
  ])
  if (failure === 'transport') {
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Network unavailable' }), {
      module: 'push_notifications', code: 'push_notifications.device_lookup_failed',
    })
  } else {
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  }
})

it('keeps a successful empty device list distinct from a failed lookup', async () => {
  mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } } as ApiResult)
  render(<PushCustomSendPage />)
  selectRecipient()

  await waitFor(() => { expect(screen.getAllByText(emptyMessage)).toHaveLength(2) })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send push' })).toBeDisabled()
})

it.each(['success', 'failure'])('ignores a previous recipient’s retry %s after the recipient changes', async (outcome) => {
  const retry = pendingResult()
  const recipientB = { ...registeredDevice, id: 'device-b', deviceId: 'Phone B' }
  mockApiCall
    .mockResolvedValueOnce({ ok: false, status: 500, result: null } as ApiResult)
    .mockReturnValueOnce(retry.promise)
    .mockResolvedValueOnce({ ok: true, result: { items: [recipientB] } } as ApiResult)
  render(<PushCustomSendPage />)
  selectRecipient()
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  selectRecipient('recipient-b')
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Send push' })).toBeEnabled() })

  await act(async () => {
    if (outcome === 'success') retry.resolve({ ok: true, result: { items: [registeredDevice] } } as ApiResult)
    else retry.reject(new Error('Recipient A request failed'))
  })

  expect(screen.getByText('Phone B · android · fcm')).toBeInTheDocument()
  expect(screen.queryByText('Phone A · android · fcm')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryAllByText(emptyMessage)).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Send push' })).toBeEnabled()
  expect(mockReportTelemetryError).not.toHaveBeenCalled()
})

it('disables sending while loading a different recipient and after that lookup fails', async () => {
  const recipientB = pendingResult()
  mockApiCall
    .mockResolvedValueOnce({ ok: true, result: { items: [registeredDevice] } } as ApiResult)
    .mockReturnValueOnce(recipientB.promise)
  render(<PushCustomSendPage />)
  selectRecipient()
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Send push' })).toBeEnabled() })

  selectRecipient('recipient-b')
  expect(screen.getByRole('button', { name: 'Send push' })).toBeDisabled()
  await act(async () => { recipientB.resolve({ ok: false, status: 500, result: null } as ApiResult) })

  expect(screen.getByRole('alert')).toHaveTextContent(loadError)
  expect(screen.queryAllByText(emptyMessage)).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Send push' })).toBeDisabled()
})


it.each(['header', 'keyboard'])('blocks %s submission during lookup failure/loading and admits it after successful retry', async (entry) => {
  const retry = pendingResult()
  mockApiCall
    .mockResolvedValueOnce({ ok: false, status: 500, result: null } as ApiResult)
    .mockReturnValueOnce(retry.promise)
  mockApiCallOrThrow.mockResolvedValue({ result: { matched: 1, enqueued: 1, failed: 0 } } as Awaited<ReturnType<typeof apiCallOrThrow>>)
  render(<PushCustomSendPage />)
  await act(async () => { selectRecipient() })
  await screen.findByRole('alert')
  const submit = () => {
    if (entry === 'header') fireEvent.click(screen.getByRole('button', { name: 'Submit from header' }))
    else fireEvent.submit(document.getElementById('push-custom-send-form')!)
  }

  submit()
  await waitFor(() => { expect(screen.getByLabelText('Submit result')).toHaveTextContent(loadError) })
  expect(mockApiCallOrThrow).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  submit()
  await waitFor(() => { expect(screen.getByLabelText('Submit result')).toHaveTextContent('Loading') })
  expect(mockApiCallOrThrow).not.toHaveBeenCalled()

  await act(async () => { retry.resolve({ ok: true, result: { items: [registeredDevice] } } as ApiResult) })
  submit()
  await waitFor(() => { expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1) })
  expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/push_notifications/custom-send', expect.objectContaining({
    method: 'POST', body: expect.stringContaining('"recipientUserId":"recipient-a"'),
  }))
  expect(screen.getByLabelText('Submit result')).toBeEmptyDOMElement()
})

it('blocks submission while a different recipient loads and when its successful lookup is empty', async () => {
  const recipientB = pendingResult()
  mockApiCall
    .mockResolvedValueOnce({ ok: true, result: { items: [registeredDevice] } } as ApiResult)
    .mockReturnValueOnce(recipientB.promise)
  render(<PushCustomSendPage />)
  selectRecipient()
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Send push' })).toBeEnabled() })
  selectRecipient('recipient-b')
  fireEvent.click(screen.getByRole('button', { name: 'Submit from header' }))
  await waitFor(() => { expect(screen.getByLabelText('Submit result')).toHaveTextContent('Loading') })
  expect(mockApiCallOrThrow).not.toHaveBeenCalled()

  await act(async () => { recipientB.resolve({ ok: true, result: { items: [] } } as ApiResult) })
  fireEvent.click(screen.getByRole('button', { name: 'Submit from header' }))
  await waitFor(() => { expect(screen.getByLabelText('Submit result')).toHaveTextContent(emptyMessage) })
  expect(mockApiCallOrThrow).not.toHaveBeenCalled()
})
