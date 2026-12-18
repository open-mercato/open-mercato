/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseEmailThreadSummaryResponse, useEmailThreadSummary } from '../useEmailThreadSummary'

const apiCallOrThrowMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
}))

const INTERACTION_ID = '11111111-1111-4111-8111-111111111111'

const SUMMARY_PAYLOAD = {
  ok: true,
  summary: 'The customer asked for a revised offer.\nThey expect a reply this week.',
  sentiment: 'positive',
  messageCount: 4,
  generatedAt: '2026-12-18T10:00:00.000Z',
  cached: false,
}

function httpError(status: number): Error {
  return Object.assign(new Error(`Request failed (${status})`), { status })
}

function resolveApiWith(payload: unknown) {
  apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: payload })
}

describe('useEmailThreadSummary', () => {
  let unregisterReporter: () => void

  beforeEach(() => {
    apiCallOrThrowMock.mockReset()
    reportErrorMock.mockReset()
    unregisterReporter = registerTelemetryErrorReporter(reportErrorMock)
  })

  afterEach(() => {
    unregisterReporter()
  })

  it('posts to the thread-summary route and shows the stored summary', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    expect(result.current.showSummary).toBe(false)
    act(() => result.current.toggle())
    expect(result.current.loading).toBe(true)

    await waitFor(() => expect(result.current.showSummary).toBe(true))
    expect(result.current.loading).toBe(false)
    expect(result.current.refusal).toBeNull()
    expect(result.current.summary).toEqual({
      summary: SUMMARY_PAYLOAD.summary,
      sentiment: 'positive',
      messageCount: 4,
      generatedAt: '2026-12-18T10:00:00.000Z',
      cached: false,
    })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    const [url, init] = apiCallOrThrowMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/customers/interactions/${INTERACTION_ID}/thread-summary`)
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{}')
  })

  it('asks the server again each time the summary is opened and shows the fresh answer', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.showSummary).toBe(true))
    act(() => result.current.toggle())
    expect(result.current.showSummary).toBe(false)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    resolveApiWith({ ...SUMMARY_PAYLOAD, summary: 'A new reply landed.', messageCount: 5, cached: false })
    act(() => result.current.toggle())
    expect(result.current.loading).toBe(true)
    expect(result.current.showSummary).toBe(false)
    await waitFor(() => expect(result.current.showSummary).toBe(true))

    expect(result.current.summary).toMatchObject({ summary: 'A new reply landed.', messageCount: 5 })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
  })

  it('drops the earlier summary when reopening is refused', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.showSummary).toBe(true))
    act(() => result.current.toggle())

    apiCallOrThrowMock.mockRejectedValueOnce(httpError(500))
    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(result.current.showSummary).toBe(false)
    expect(result.current.summary).toBeNull()
  })

  it('ignores a second toggle while the first request is still running', async () => {
    let release: (value: unknown) => void = () => {}
    apiCallOrThrowMock.mockReturnValue(new Promise((resolve) => { release = resolve }))
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    act(() => result.current.toggle())
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      release({ ok: true, status: 200, result: SUMMARY_PAYLOAD })
    })
    expect(result.current.showSummary).toBe(true)
  })

  it.each(['unavailable', 'forbidden', 'empty', 'busy', 'failed'] as const)(
    'maps the %s refusal body to its reason and keeps the email visible',
    async (reason) => {
      resolveApiWith({ ok: false, reason })
      const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

      act(() => result.current.toggle())
      await waitFor(() => expect(result.current.refusal).toBe(reason))

      expect(result.current.showSummary).toBe(false)
      expect(result.current.summary).toBeNull()
      expect(result.current.loading).toBe(false)
      expect(reportErrorMock).not.toHaveBeenCalled()
    },
  )

  it.each([401, 404, 403, 422])(
    'maps an expected %i rejection to the failed reason without an error report',
    async (status) => {
      apiCallOrThrowMock.mockRejectedValue(httpError(status))
      const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

      act(() => result.current.toggle())
      await waitFor(() => expect(result.current.refusal).toBe('failed'))

      expect(result.current.showSummary).toBe(false)
      expect(result.current.loading).toBe(false)
      expect(reportErrorMock).not.toHaveBeenCalled()
    },
  )

  it('maps a 429 to the rateLimited reason without an error report', async () => {
    apiCallOrThrowMock.mockRejectedValue(httpError(429))
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('rateLimited'))

    expect(result.current.showSummary).toBe(false)
    expect(result.current.loading).toBe(false)
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('reports a network failure that has no status', async () => {
    const error = new TypeError('Failed to fetch')
    apiCallOrThrowMock.mockRejectedValue(error)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(reportErrorMock).toHaveBeenCalledWith(error, {
      module: 'customers',
      code: 'customers.email_thread_summary_request_failed',
      attributes: { interactionId: INTERACTION_ID, status: undefined },
    })
  })

  it.each([400, 500, 503])('maps a thrown %i response to the failed reason and reports it', async (status) => {
    const error = httpError(status)
    apiCallOrThrowMock.mockRejectedValue(error)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(result.current.showSummary).toBe(false)
    expect(result.current.loading).toBe(false)
    expect(reportErrorMock).toHaveBeenCalledWith(error, {
      module: 'customers',
      code: 'customers.email_thread_summary_request_failed',
      attributes: { interactionId: INTERACTION_ID, status },
    })
  })

  it('retries after a failure and clears the hint once the summary arrives', async () => {
    apiCallOrThrowMock.mockRejectedValueOnce(httpError(500))
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    resolveApiWith({ ...SUMMARY_PAYLOAD, cached: true })
    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.showSummary).toBe(true))

    expect(result.current.refusal).toBeNull()
    expect(result.current.summary?.cached).toBe(true)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
  })

  it('runs the request through the guarded mutation runner when one is provided', async () => {
    resolveApiWith(SUMMARY_PAYLOAD)
    const runMutation = jest.fn(<T,>(operation: () => Promise<T>) => operation())
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID, { runMutation }))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.showSummary).toBe(true))

    expect(runMutation).toHaveBeenCalledTimes(1)
    expect(runMutation.mock.calls[0][1]).toEqual({ id: INTERACTION_ID, operation: 'summarizeEmailThread' })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  it('shows the failed reason without an error report when the guarded mutation blocks the call', async () => {
    const runMutation = jest.fn(async () => {
      throw new Error('[internal] save blocked')
    })
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID, { runMutation }))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('reports a failure of the request sent through the guarded mutation runner', async () => {
    const error = httpError(500)
    apiCallOrThrowMock.mockRejectedValue(error)
    const runMutation = jest.fn(<T,>(operation: () => Promise<T>) => operation())
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID, { runMutation }))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(reportErrorMock).toHaveBeenCalledWith(error, expect.objectContaining({ code: 'customers.email_thread_summary_request_failed' }))
  })

  it('does not update state or warn when unmounted before the response arrives', async () => {
    let release: (value: unknown) => void = () => {}
    apiCallOrThrowMock.mockReturnValue(new Promise((resolve) => { release = resolve }))
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result, unmount } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

      act(() => result.current.toggle())
      expect(result.current.loading).toBe(true)
      const lastRendered = result.current
      unmount()

      await act(async () => {
        release({ ok: true, status: 200, result: SUMMARY_PAYLOAD })
      })

      expect(result.current).toBe(lastRendered)
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      expect(reportErrorMock).not.toHaveBeenCalled()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('does not apply an in-flight response to a row rerendered with another interaction id', async () => {
    const otherInteractionId = '33333333-3333-4333-8333-333333333333'
    let releaseFirst: (value: unknown) => void = () => {}
    apiCallOrThrowMock.mockReturnValueOnce(new Promise((resolve) => { releaseFirst = resolve }))
    const { result, rerender } = renderHook(({ id }) => useEmailThreadSummary(id), {
      initialProps: { id: INTERACTION_ID },
    })

    act(() => result.current.toggle())
    expect(result.current.loading).toBe(true)

    rerender({ id: otherInteractionId })
    expect(result.current.loading).toBe(false)
    expect(result.current.showSummary).toBe(false)

    await act(async () => {
      releaseFirst({ ok: true, status: 200, result: SUMMARY_PAYLOAD })
    })
    expect(result.current.showSummary).toBe(false)
    expect(result.current.summary).toBeNull()
    expect(result.current.loading).toBe(false)

    resolveApiWith({ ...SUMMARY_PAYLOAD, summary: 'Summary of the other thread.' })
    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.showSummary).toBe(true))

    expect(result.current.summary?.summary).toBe('Summary of the other thread.')
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2)
    expect(apiCallOrThrowMock.mock.calls[1][0]).toBe(`/api/customers/interactions/${otherInteractionId}/thread-summary`)
  })
})

describe('parseEmailThreadSummaryResponse', () => {
  it.each([
    ['a missing payload', null],
    ['a payload without ok', { summary: 'text', sentiment: 'neutral', messageCount: 1 }],
    ['an unknown refusal reason', { ok: false, reason: 'rate_limited' }],
    ['the client-only rateLimited reason', { ok: false, reason: 'rateLimited' }],
    ['an unknown sentiment', { ...SUMMARY_PAYLOAD, sentiment: 'angry' }],
    ['an empty summary', { ...SUMMARY_PAYLOAD, summary: '   ' }],
    ['a non-numeric message count', { ...SUMMARY_PAYLOAD, messageCount: '4' }],
  ])('treats %s as failed', (_label, payload) => {
    expect(parseEmailThreadSummaryResponse(payload)).toEqual({ ok: false, reason: 'failed' })
  })

  it('accepts a summary without the optional fields', () => {
    expect(parseEmailThreadSummaryResponse({ ok: true, summary: 'Short', sentiment: 'negative', messageCount: 2 })).toEqual({
      ok: true,
      summary: { summary: 'Short', sentiment: 'negative', messageCount: 2, generatedAt: null, cached: false },
    })
  })
})
