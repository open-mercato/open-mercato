/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseEmailThreadSummaryResponse, useEmailThreadSummary } from '../useEmailThreadSummary'

const apiCallOrThrowMock = jest.fn()
const reportErrorMock = jest.fn()
const loggerWarnMock = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/logger')
  return {
    ...actual,
    createLogger: (namespace: string) => {
      const real = actual.createLogger(namespace)
      return {
        ...real,
        warn: (...args: unknown[]) => loggerWarnMock(...args),
      }
    },
  }
})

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

function httpError(status: number, body: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`Request failed (${status})`), { ...body, status })
}

function resolveApiWith(payload: unknown) {
  apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: payload })
}

describe('useEmailThreadSummary', () => {
  let unregisterReporter: () => void

  beforeEach(() => {
    apiCallOrThrowMock.mockReset()
    reportErrorMock.mockReset()
    loggerWarnMock.mockReset()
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

  it.each([401, 403, 404, 409, 422, 423])(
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

  it('shows the failed reason for a 429 that carries another rejection code', async () => {
    apiCallOrThrowMock.mockRejectedValue(
      httpError(429, { error: 'Active record lock limit reached', code: 'record_lock_quota_exceeded' }),
    )
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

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

  it.each([400, 405, 408, 413, 500, 502, 503])('maps a thrown %i response to the failed reason and reports it', async (status) => {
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

  it.each([
    ['a non-object body', '<html>Gateway</html>'],
    ['a null body', null],
    ['a body without ok', { summary: SUMMARY_PAYLOAD.summary, sentiment: 'neutral', messageCount: 1 }],
    ['an unknown sentiment', { ...SUMMARY_PAYLOAD, sentiment: 'furious' }],
    ['a blank summary', { ...SUMMARY_PAYLOAD, summary: '   ' }],
    ['a non-numeric message count', { ...SUMMARY_PAYLOAD, messageCount: '4' }],
    ['an unknown refusal reason', { ok: false, reason: 'quota', detail: SUMMARY_PAYLOAD.summary }],
  ])('logs and reports %s once without its text and shows the failed reason', async (_label, payload) => {
    resolveApiWith(payload)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(result.current.showSummary).toBe(false)
    expect(result.current.summary).toBeNull()
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    const [reportedError, reportContext] = reportErrorMock.mock.calls[0] as [Error, Record<string, unknown>]
    expect(reportedError.message).toBe('[internal] email_thread_summary_malformed_response')
    expect(reportContext).toMatchObject({
      module: 'customers',
      code: 'customers.email_thread_summary_malformed_response',
      attributes: expect.objectContaining({ interactionId: INTERACTION_ID }),
    })
    const malformedWarnings = loggerWarnMock.mock.calls.filter(
      ([message]) => message === 'Email thread summary response was malformed',
    )
    expect(malformedWarnings).toHaveLength(1)
    const serialized = JSON.stringify([reportErrorMock.mock.calls, loggerWarnMock.mock.calls])
    expect(serialized).not.toContain('revised offer')
    expect(serialized).not.toContain('Gateway')
    expect(serialized).not.toContain('furious')
    expect(serialized).not.toContain('quota')
  })

  it('logs the sorted top-level keys and the type of ok for a malformed body', async () => {
    resolveApiWith({ sentiment: 'furious', ok: 'yes', summary: 'secret text' })
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(loggerWarnMock).toHaveBeenCalledWith('Email thread summary response was malformed', {
      component: 'useEmailThreadSummary',
      interactionId: INTERACTION_ID,
      payloadType: 'object',
      keyCount: 3,
      keys: ['ok', 'sentiment', 'summary'],
      okType: 'string',
    })
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customers',
      code: 'customers.email_thread_summary_malformed_response',
      attributes: {
        interactionId: INTERACTION_ID,
        payloadType: 'object',
        keyCount: 3,
        keys: 'ok,sentiment,summary',
        okType: 'string',
      },
    })
  })

  it('bounds the number and length of the key names reported for a malformed body', async () => {
    const longKey = 'a'.repeat(200)
    const payload: Record<string, unknown> = {}
    for (let index = 48; index >= 0; index -= 1) {
      payload[`field_${String(index).padStart(2, '0')}`] = index
    }
    payload[longKey] = 'secret text'
    resolveApiWith(payload)
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    const expectedKeys = [
      'a'.repeat(32),
      'field_00',
      'field_01',
      'field_02',
      'field_03',
      'field_04',
      'field_05',
      'field_06',
      'field_07',
      'field_08',
    ]
    expect(loggerWarnMock).toHaveBeenCalledWith('Email thread summary response was malformed', {
      component: 'useEmailThreadSummary',
      interactionId: INTERACTION_ID,
      payloadType: 'object',
      keyCount: 50,
      keys: expectedKeys,
      okType: 'undefined',
    })
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock.mock.calls[0][1]).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_malformed_response',
      attributes: {
        interactionId: INTERACTION_ID,
        payloadType: 'object',
        keyCount: 50,
        keys: expectedKeys.join(','),
        okType: 'undefined',
      },
    })
    const serialized = JSON.stringify([reportErrorMock.mock.calls, loggerWarnMock.mock.calls])
    expect(serialized).not.toContain('a'.repeat(33))
    expect(serialized).not.toContain('field_09')
    expect(serialized).not.toContain('secret text')
  })

  it('cuts a reported key name on a whole character', async () => {
    const keyWithEmoji = `${'a'.repeat(31)}😀tail`
    resolveApiWith({ [keyWithEmoji]: 1 })
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(loggerWarnMock.mock.calls[0][1]).toMatchObject({ keys: [`${'a'.repeat(31)}😀`] })
  })

  it('does not report a well-formed failed refusal', async () => {
    resolveApiWith({ ok: false, reason: 'failed' })
    const { result } = renderHook(() => useEmailThreadSummary(INTERACTION_ID))

    act(() => result.current.toggle())
    await waitFor(() => expect(result.current.refusal).toBe('failed'))

    expect(reportErrorMock).not.toHaveBeenCalled()
    expect(loggerWarnMock).not.toHaveBeenCalled()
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
  ])('flags %s as malformed', (_label, payload) => {
    expect(parseEmailThreadSummaryResponse(payload)).toEqual({ ok: false, reason: 'failed', malformed: true })
  })

  it('keeps a well-formed failed refusal apart from a malformed body', () => {
    expect(parseEmailThreadSummaryResponse({ ok: false, reason: 'failed' })).toEqual({ ok: false, reason: 'failed' })
  })

  it('accepts a summary without the optional fields', () => {
    expect(parseEmailThreadSummaryResponse({ ok: true, summary: 'Short', sentiment: 'negative', messageCount: 2 })).toEqual({
      ok: true,
      summary: { summary: 'Short', sentiment: 'negative', messageCount: 2, generatedAt: null, cached: false },
    })
  })
})
