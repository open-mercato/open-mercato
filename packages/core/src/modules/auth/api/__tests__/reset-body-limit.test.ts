/** @jest-environment node */
const mockCheckAuthRateLimit = jest.fn()
const mockContainerResolve = jest.fn()

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockContainerResolve })),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/config', () => ({
  readEndpointRateLimitConfig: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  rateLimitErrorSchema: {},
}))

jest.mock('@open-mercato/core/modules/auth/notifications', () => ({
  __esModule: true,
  default: [],
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

import { POST as resetPost } from '@open-mercato/core/modules/auth/api/reset'
import { POST as resetConfirmPost } from '@open-mercato/core/modules/auth/api/reset/confirm'
import { POST as resetValidatePost } from '@open-mercato/core/modules/auth/api/reset/validate'

const BODY_LIMIT_BYTES = 16 * 1024

const endpoints = [
  ['AC-1', '/api/auth/reset', resetPost],
  ['AC-2', '/api/auth/reset/confirm', resetConfirmPost],
  ['AC-3', '/api/auth/reset/validate', resetValidatePost],
] as const

function makeStreamingBody() {
  const cancel = jest.fn()
  let consumedChunks = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      consumedChunks += 1
      if (consumedChunks > 64) controller.close()
      else controller.enqueue(new Uint8Array(4096).fill(97))
    },
    cancel,
  }, { highWaterMark: 0 })
  return { body, cancel, consumed: () => consumedChunks }
}

describe('password reset endpoints bound the request body', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
  })

  test.each(endpoints)('%s: %s rejects an over-limit declared body with 413 before rate limiting', async (_id, path, post) => {
    const response = await post(new Request(`https://app.example.com${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(BODY_LIMIT_BYTES + 1),
      },
      body: '',
    }))

    expect(response.status).toBe(413)
    expect(mockCheckAuthRateLimit).not.toHaveBeenCalled()
    expect(mockContainerResolve).not.toHaveBeenCalled()
  })

  test.each(endpoints)('%s: %s stops reading a streamed body past the limit', async (_id, path, post) => {
    const stream = makeStreamingBody()
    const response = await post(new Request(`https://app.example.com${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: stream.body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }))

    expect(response.status).toBe(413)
    expect(stream.consumed()).toBeLessThanOrEqual(BODY_LIMIT_BYTES / 4096 + 1)
    expect(stream.cancel).toHaveBeenCalledTimes(1)
    expect(mockCheckAuthRateLimit).not.toHaveBeenCalled()
  })
})
