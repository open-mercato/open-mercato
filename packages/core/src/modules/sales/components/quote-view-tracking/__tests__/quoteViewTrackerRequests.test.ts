/** @jest-environment jsdom */

import { requestQuoteViewObjection, requestQuoteViewStart } from '../quoteViewTrackerRequests'

const fetchMock = jest.fn()

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('quoteViewTrackerRequests against the real apiCall', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('maps a 403 start to a terminal failure instead of a retry', async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { error: 'Cross-site requests are not allowed.' }))
    await expect(requestQuoteViewStart('/api/sales/quote-views', { token: 'x' })).resolves.toEqual({ kind: 'failed' })
    const headers = new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers)
    expect(headers.get('x-om-forbidden-redirect')).toBe('0')
  })

  it('surfaces the 403 status of an objection', async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { error: 'Cross-site requests are not allowed.' }))
    await expect(requestQuoteViewObjection('/api/sales/quote-views/objections', { token: 'x' })).resolves.toBe(403)
  })

  it('still maps a network failure to a retry', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'))
    await expect(requestQuoteViewStart('/api/sales/quote-views', { token: 'x' })).resolves.toEqual({ kind: 'retry_later' })
  })
})
