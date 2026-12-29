import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'

test('enforces auth on the staff SSE stream and sends the connection handshake', async ({ request }) => {
  const unauthStream = await request.get(EVENTS_STREAM_PATH)
  expect(unauthStream.status()).toBe(401)

  const token = await getAuthToken(request, 'superadmin')
  const streamController = new AbortController()
  const streamTimer = setTimeout(() => streamController.abort(), 10_000)
  try {
    const liveRes = await fetch(`${BASE_URL}${EVENTS_STREAM_PATH}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
      signal: streamController.signal,
    })
    expect(liveRes.status).toBe(200)
    expect(liveRes.headers.get('content-type') ?? '').toContain('text/event-stream')
    const reader = liveRes.body!.getReader()
    const firstChunk = await reader.read()
    expect(firstChunk.done).toBe(false)
    expect(new TextDecoder().decode(firstChunk.value)).toContain(': connected')
    await reader.cancel().catch(() => undefined)
  } finally {
    clearTimeout(streamTimer)
    streamController.abort()
  }
})
