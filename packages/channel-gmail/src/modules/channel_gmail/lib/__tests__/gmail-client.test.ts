import { FetchTimeoutError } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import {
  classifyGmailQuota,
  decodeBase64Url,
  encodeBase64Url,
  getGmailApiClient,
  GMAIL_IMPORT_REQUEST_OPTIONS,
  GmailApiError,
  resolveRetryAt,
  setGmailApiClient,
} from '../gmail-client'

describe('base64url encoding helpers', () => {
  it('encodeBase64Url uses URL-safe alphabet without padding', () => {
    const buffer = Buffer.from('Hello, world?', 'utf-8')
    const encoded = encodeBase64Url(buffer)
    expect(encoded).not.toContain('+')
    expect(encoded).not.toContain('/')
    expect(encoded).not.toContain('=')
    expect(decodeBase64Url(encoded).toString('utf-8')).toBe('Hello, world?')
  })

  it('decodeBase64Url tolerates padded inputs', () => {
    const buffer = Buffer.from('1', 'utf-8')
    const encoded = buffer.toString('base64') // produces '1' → 'MQ=='
    expect(decodeBase64Url(encoded).toString('utf-8')).toBe('1')
  })

  it('round-trips arbitrary binary data', () => {
    const input = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255])
    expect(decodeBase64Url(encodeBase64Url(input))).toEqual(input)
  })
})

describe('GmailApiError', () => {
  it('captures status + detail for downstream classification', () => {
    const e = new GmailApiError('Gmail API GET /history failed: invalid_grant', 401, 'invalid_grant')
    expect(e.name).toBe('GmailApiError')
    expect(e.status).toBe(401)
    expect(e.detail).toBe('invalid_grant')
  })
})

describe('resolveRetryAt', () => {
  it('parses the retry time from a Gmail 429 body when Retry-After is absent', () => {
    const body = JSON.stringify({ error: { code: 429, message: 'User-rate limit exceeded.  Retry after 2026-11-20T10:15:00.000Z' } })
    expect(resolveRetryAt(null, body)).toEqual(new Date('2026-11-20T10:15:00.000Z'))
  })

  it('prefers the Retry-After header over the body', () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 10, 0, 0))
    expect(resolveRetryAt('30', 'Retry after 2026-11-21T00:00:00Z')).toEqual(new Date(Date.UTC(2026, 10, 20, 10, 0, 30)))
    jest.restoreAllMocks()
  })

  it('returns undefined when neither carries a retry time', () => {
    expect(resolveRetryAt(null, 'quota exceeded')).toBeUndefined()
  })
})

type FakeResponseInit = {
  ok?: boolean
  status: number
  statusText?: string
  body?: string
  headers?: Record<string, string>
}

function fakeResponse(init: FakeResponseInit): Response {
  const headerMap = new Map(
    Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  )
  return {
    ok: init.ok ?? (init.status >= 200 && init.status < 300),
    status: init.status,
    statusText: init.statusText ?? '',
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    // List and RAW reads go through the size-bounded stream reader.
    body: new Response(init.body ?? '').body,
    text: async () => init.body ?? '',
  } as unknown as Response
}

describe('FetchGmailApiClient.requestJson retry/backoff', () => {
  // Mirrors GMAIL_DEFAULT_REQUEST_TIMEOUT_MS in gmail-client.ts: the per-request
  // timeout `fetchWithTimeout` schedules when no OM_CHANNEL_GMAIL_REQUEST_TIMEOUT_MS
  // override is set (none of these tests set it).
  const GMAIL_DEFAULT_REQUEST_TIMEOUT_MS = 30_000
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalRandom = Math.random
  let capturedDelays: number[]

  beforeEach(() => {
    // Reset the cached singleton so each test gets the real FetchGmailApiClient
    // (other suites may have swapped in a mock via setGmailApiClient).
    setGmailApiClient(null)
    capturedDelays = []
    // Replace the backoff sleep with a synchronous no-wait shim that records the
    // requested delay and fires the callback immediately, so the retry loop runs
    // without real timers while we assert the computed wait durations. The
    // shared `fetchWithTimeout` helper also schedules a per-request timeout timer
    // (`GMAIL_DEFAULT_REQUEST_TIMEOUT_MS`); delegate that one to the real timer —
    // the helper clears it in its `finally` before the mocked fetch resolves, so
    // it never fires and never pollutes the recorded backoff delays.
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      if (ms === GMAIL_DEFAULT_REQUEST_TIMEOUT_MS) {
        return originalSetTimeout(callback, ms)
      }
      capturedDelays.push(typeof ms === 'number' ? ms : 0)
      callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as unknown as typeof globalThis.setTimeout
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    Math.random = originalRandom
    setGmailApiClient(null)
  })

  it('retries a 429 then succeeds on the following 200', async () => {
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      if (calls === 1) {
        return Promise.resolve(
          fakeResponse({ status: 429, statusText: 'Too Many Requests', body: '', headers: { 'retry-after': '2' } }),
        )
      }
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '7' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const profile = await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(calls).toBe(2)
    expect(profile.historyId).toBe('7')
    // Numeric Retry-After: `2` seconds → 2000ms, bounded by the 8s cap.
    expect(capturedDelays).toEqual([2000])
  })

  it('retries a transient 503 then succeeds, honoring computeBackoff when no Retry-After header', async () => {
    Math.random = () => 0 // strip jitter so the backoff is deterministic
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      if (calls <= 2) {
        return Promise.resolve(fakeResponse({ status: 503, statusText: 'Service Unavailable', body: '' }))
      }
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '9' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const profile = await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(calls).toBe(3)
    expect(profile.historyId).toBe('9')
    // computeBackoff(attempt) = 500 * 2^attempt (+0 jitter): attempt 0 → 500ms, attempt 1 → 1000ms.
    expect(capturedDelays).toEqual([500, 1000])
  })

  it('caps computeBackoff growth at the 8s ceiling across successive attempts', async () => {
    Math.random = () => 0
    // Always-5xx so the client exhausts all retries; this walks attempts 0..2 of
    // computeBackoff (the 4th call has no further retry). 500, 1000, 2000 — all
    // below the cap, but the doubling growth + ceiling math is exercised; assert
    // each step is min(500 * 2^attempt, 8000) and monotonically non-decreasing.
    globalThis.fetch = (() =>
      Promise.resolve(fakeResponse({ status: 500, statusText: 'Server Error', body: '' }))) as unknown as typeof globalThis.fetch

    await expect(getGmailApiClient().getProfile({ accessToken: 'token' })).rejects.toBeInstanceOf(GmailApiError)

    expect(capturedDelays).toEqual([500, 1000, 2000])
    for (const delay of capturedDelays) expect(delay).toBeLessThanOrEqual(8000)
    for (let i = 1; i < capturedDelays.length; i += 1) {
      expect(capturedDelays[i]).toBeGreaterThanOrEqual(capturedDelays[i - 1])
    }
  })

  it('carries the body retry time on the error thrown after exhausting retries', async () => {
    Math.random = () => 0
    const body = JSON.stringify({ error: { message: 'User-rate limit exceeded.  Retry after 2099-01-01T00:00:00.000Z' } })
    globalThis.fetch = (() =>
      Promise.resolve(fakeResponse({ status: 429, statusText: 'Too Many Requests', body }))) as unknown as typeof globalThis.fetch

    const thrown = await getGmailApiClient().getProfile({ accessToken: 'token' }).catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(GmailApiError)
    expect((thrown as GmailApiError).transient).toBe(true)
    expect((thrown as GmailApiError).retryAt).toEqual(new Date('2099-01-01T00:00:00.000Z'))
    expect(capturedDelays).toEqual([8000, 8000, 8000])
  })

  describe('HTTP-date Retry-After on a pinned clock', () => {
    // A whole-second epoch, so the HTTP-date round trip (which drops sub-second
    // precision) is lossless and the computed delay does not depend on how much
    // real time elapses on a contended CI runner (issue #6437).
    const PINNED_NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(PINNED_NOW)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    function mockRateLimitedOnce(retryAfter: string): () => number {
      let calls = 0
      globalThis.fetch = (() => {
        calls += 1
        if (calls === 1) {
          return Promise.resolve(
            fakeResponse({ status: 429, statusText: 'Too Many Requests', body: '', headers: { 'retry-after': retryAfter } }),
          )
        }
        return Promise.resolve(
          fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '1' }) }),
        )
      }) as unknown as typeof globalThis.fetch
      return () => calls
    }

    it('honors an HTTP-date Retry-After value, bounded by the 8s cap', async () => {
      const callCount = mockRateLimitedOnce(new Date(PINNED_NOW + 3_000).toUTCString())

      await getGmailApiClient().getProfile({ accessToken: 'token' })

      expect(callCount()).toBe(2)
      expect(capturedDelays).toEqual([3000])
    })

    it('clamps an HTTP-date Retry-After beyond the cap to 8s', async () => {
      const callCount = mockRateLimitedOnce(new Date(PINNED_NOW + 60_000).toUTCString())

      await getGmailApiClient().getProfile({ accessToken: 'token' })

      expect(callCount()).toBe(2)
      expect(capturedDelays).toEqual([8000])
    })

    it('falls back to computeBackoff when the HTTP-date Retry-After is already in the past', async () => {
      Math.random = () => 0
      const callCount = mockRateLimitedOnce(new Date(PINNED_NOW - 5_000).toUTCString())

      await getGmailApiClient().getProfile({ accessToken: 'token' })

      expect(callCount()).toBe(2)
      expect(capturedDelays).toEqual([500])
    })
  })

  it('throws GmailApiError carrying the upstream status after exhausting retries', async () => {
    Math.random = () => 0
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      return Promise.resolve(
        fakeResponse({ status: 503, statusText: 'Service Unavailable', body: JSON.stringify({ error: { message: 'backend overloaded' } }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const thrown = await getGmailApiClient()
      .getProfile({ accessToken: 'token' })
      .catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(GmailApiError)
    expect((thrown as GmailApiError).status).toBe(503)
    expect((thrown as GmailApiError).detail).toBe('backend overloaded')
    // GMAIL_MAX_RETRIES = 3 → 1 initial + 3 retries = 4 total attempts.
    expect(calls).toBe(4)
    expect(capturedDelays).toEqual([500, 1000, 2000])
  })

  it('does not retry a permanent 401 — fails fast with no backoff', async () => {
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      return Promise.resolve(
        fakeResponse({ status: 401, statusText: 'Unauthorized', body: JSON.stringify({ error: { message: 'invalid_grant' } }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const thrown = await getGmailApiClient()
      .getProfile({ accessToken: 'token' })
      .catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(GmailApiError)
    expect((thrown as GmailApiError).status).toBe(401)
    expect(calls).toBe(1)
    expect(capturedDelays).toEqual([])
  })

  it('attaches an AbortSignal to each request so a stalled connection cannot hang the worker (issue #2976)', async () => {
    let capturedSignal: unknown
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '1' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(capturedSignal).toBeInstanceOf(AbortSignal)
  })

  it('treats a timed-out (TimeoutError) fetch as transient and retries it (issue #2976)', async () => {
    Math.random = () => 0
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      if (calls === 1) {
        // `AbortSignal.timeout()` rejects fetch with a `TimeoutError` DOMException,
        // not an `AbortError` — exercise the real production failure shape.
        return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
      }
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '5' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const profile = await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(calls).toBe(2)
    expect(profile.historyId).toBe('5')
    // computeBackoff(0) = 500ms (jitter stripped) — the timeout took the retry path.
    expect(capturedDelays).toEqual([500])
  })

  it('treats a shared-helper FetchTimeoutError as transient and retries it (issue #3068)', async () => {
    Math.random = () => 0
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      if (calls === 1) {
        // After consolidating onto `fetchWithTimeout`, an elapsed per-request
        // timeout surfaces as `FetchTimeoutError` (a real Error subclass), not a
        // `TimeoutError` DOMException — exercise that production failure shape.
        return Promise.reject(new FetchTimeoutError('https://gmail.googleapis.com/gmail/v1/users/me/profile', 30_000))
      }
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '11' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const profile = await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(calls).toBe(2)
    expect(profile.historyId).toBe('11')
    expect(capturedDelays).toEqual([500])
  })

  it('also retries an externally-aborted (AbortError) fetch (issue #2976)', async () => {
    Math.random = () => 0
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      if (calls === 1) return Promise.reject(new DOMException('The operation was aborted', 'AbortError'))
      return Promise.resolve(
        fakeResponse({ status: 200, statusText: 'OK', body: JSON.stringify({ emailAddress: 'a@gmail.com', historyId: '7' }) }),
      )
    }) as unknown as typeof globalThis.fetch

    const profile = await getGmailApiClient().getProfile({ accessToken: 'token' })

    expect(calls).toBe(2)
    expect(profile.historyId).toBe('7')
    expect(capturedDelays).toEqual([500])
  })

  it('throws a GmailApiError after timeouts exhaust the retry budget (issue #2976)', async () => {
    Math.random = () => 0
    let calls = 0
    globalThis.fetch = (() => {
      calls += 1
      return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
    }) as unknown as typeof globalThis.fetch

    const thrown = await getGmailApiClient()
      .getProfile({ accessToken: 'token' })
      .catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(GmailApiError)
    expect((thrown as GmailApiError).status).toBe(599)
    // 1 initial + 3 retries = 4 attempts; backoff fired on the first 3.
    expect(calls).toBe(4)
    expect(capturedDelays).toEqual([500, 1000, 2000])
  })

  describe('quota classification and the import retry budget (#12271)', () => {
    function gmailError(status: number, reason: string, message = reason): string {
      return JSON.stringify({ error: { code: status, message, errors: [{ reason, message }] } })
    }

    function failThenSucceed(failures: FakeResponseInit[]): () => number {
      let calls = 0
      globalThis.fetch = (() => {
        const failure = failures[calls]
        calls += 1
        if (failure) return Promise.resolve(fakeResponse(failure))
        return Promise.resolve(fakeResponse({ status: 200, body: JSON.stringify({ messages: [] }) }))
      }) as unknown as typeof globalThis.fetch
      return () => calls
    }

    it('classifies rate limits, daily quotas and permission refusals', () => {
      expect(classifyGmailQuota(429, '')).toBe('rate_limit')
      expect(classifyGmailQuota(403, gmailError(403, 'rateLimitExceeded'))).toBe('rate_limit')
      expect(classifyGmailQuota(403, gmailError(403, 'userRateLimitExceeded'))).toBe('rate_limit')
      expect(
        classifyGmailQuota(403, gmailError(403, 'quotaExceeded', "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'")),
      ).toBe('rate_limit')
      expect(classifyGmailQuota(403, gmailError(403, 'dailyLimitExceeded'))).toBe('daily_limit')
      expect(classifyGmailQuota(429, gmailError(429, 'RESOURCE_EXHAUSTED', "Quota exceeded for quota metric 'Queries per day'"))).toBe('daily_limit')
      expect(classifyGmailQuota(403, gmailError(403, 'insufficientPermissions'))).toBeUndefined()
      expect(classifyGmailQuota(403, gmailError(403, 'forbidden', 'Delegation denied'))).toBeUndefined()
      expect(classifyGmailQuota(500, gmailError(500, 'backendError'))).toBeUndefined()
    })

    it('honours a Retry-After beyond 8 s for an import call', async () => {
      const calls = failThenSucceed([{ status: 429, headers: { 'retry-after': '20' } }])
      await getGmailApiClient().listMessages({ accessToken: 'token' }, {}, GMAIL_IMPORT_REQUEST_OPTIONS)
      expect(calls()).toBe(2)
      expect(capturedDelays).toEqual([20_000])
    })

    it('caps an import call wait at its budget', async () => {
      failThenSucceed([{ status: 429, headers: { 'retry-after': '600' } }])
      await getGmailApiClient().getMessageRaw({ accessToken: 'token' }, 'm1', GMAIL_IMPORT_REQUEST_OPTIONS)
      expect(capturedDelays).toEqual([60_000])
    })

    it('keeps the 8 s cap for calls without the import budget', async () => {
      failThenSucceed([{ status: 429, headers: { 'retry-after': '20' } }])
      await getGmailApiClient().listMessages({ accessToken: 'token' }, {})
      expect(capturedDelays).toEqual([8_000])
    })

    it('retries an import call more times before giving up', async () => {
      Math.random = () => 0
      const always = { status: 429, body: gmailError(429, 'rateLimitExceeded') }
      const calls = failThenSucceed(Array.from({ length: 10 }, () => always))
      const thrown = await getGmailApiClient()
        .listMessages({ accessToken: 'token' }, {}, GMAIL_IMPORT_REQUEST_OPTIONS)
        .catch((error: unknown) => error)
      expect(calls()).toBe(6)
      expect(capturedDelays).toEqual([500, 1000, 2000, 4000, 8000])
      expect(thrown).toBeInstanceOf(GmailApiError)
      expect((thrown as GmailApiError).quota).toBe('rate_limit')
    })

    it('retries a quota 403 that carries no rate-limit reason', async () => {
      Math.random = () => 0
      const calls = failThenSucceed([
        { status: 403, body: gmailError(403, 'quotaExceeded', "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'") },
      ])
      await getGmailApiClient().listMessages({ accessToken: 'token' }, {})
      expect(calls()).toBe(2)
    })

    it('does not retry a daily quota and marks the error with it', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 10, 0, 0))
      const calls = failThenSucceed([
        { status: 403, body: gmailError(403, 'dailyLimitExceeded'), headers: { 'retry-after': '3600' } },
      ])
      const thrown = await getGmailApiClient()
        .listMessages({ accessToken: 'token' }, {}, GMAIL_IMPORT_REQUEST_OPTIONS)
        .catch((error: unknown) => error)
      expect(calls()).toBe(1)
      expect(capturedDelays).toEqual([])
      expect((thrown as GmailApiError).quota).toBe('daily_limit')
      expect((thrown as GmailApiError).transient).toBe(false)
      expect((thrown as GmailApiError).retryAt).toEqual(new Date(Date.UTC(2026, 10, 20, 11, 0, 0)))
      jest.restoreAllMocks()
    })

    it('does not retry a permission 403 and leaves it without a quota kind', async () => {
      const calls = failThenSucceed([{ status: 403, body: gmailError(403, 'insufficientPermissions') }])
      const thrown = await getGmailApiClient()
        .listMessages({ accessToken: 'token' }, {}, GMAIL_IMPORT_REQUEST_OPTIONS)
        .catch((error: unknown) => error)
      expect(calls()).toBe(1)
      expect((thrown as GmailApiError).status).toBe(403)
      expect((thrown as GmailApiError).quota).toBeUndefined()
    })
  })
})

describe('FetchGmailApiClient.getMessageHeaders', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    setGmailApiClient(null)
  })

  it('requests only the named headers with format=metadata', async () => {
    setGmailApiClient(null)
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return fakeResponse({
        status: 200,
        body: JSON.stringify({
          id: 'gm-1',
          threadId: 'th-1',
          payload: { headers: [{ name: 'Message-ID', value: '<abc@mail.gmail.com>' }] },
        }),
      })
    }) as typeof fetch

    const client = getGmailApiClient()
    const result = await client.getMessageHeaders!({ accessToken: 'token' }, 'gm-1', ['Message-ID'])

    expect(urls).toHaveLength(1)
    const url = new URL(urls[0])
    expect(url.pathname).toBe('/gmail/v1/users/me/messages/gm-1')
    expect(url.searchParams.get('format')).toBe('metadata')
    expect(url.searchParams.getAll('metadataHeaders')).toEqual(['Message-ID'])
    expect(result.payload?.headers?.[0]?.value).toBe('<abc@mail.gmail.com>')
  })

  it('makes a single attempt when called with maxRetries 0, even on a transient failure', async () => {
    setGmailApiClient(null)
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return fakeResponse({ status: 503, statusText: 'Service Unavailable', body: '{"error":{"message":"busy"}}' })
    }) as typeof fetch

    const client = getGmailApiClient()
    await expect(
      client.getMessageHeaders!({ accessToken: 'token' }, 'gm-1', ['Message-ID'], { maxRetries: 0, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ name: 'GmailApiError', status: 503 })
    expect(calls).toBe(1)
  })
})

describe('FetchGmailApiClient.getProfile request options', () => {
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalRandom = Math.random

  afterEach(() => {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    Math.random = originalRandom
    setGmailApiClient(null)
  })

  it('applies the per-call retry cap and timeout', async () => {
    setGmailApiClient(null)
    Math.random = () => 0
    const scheduledDelays: number[] = []
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      scheduledDelays.push(typeof ms === 'number' ? ms : 0)
      return originalSetTimeout(callback, ms)
    }) as unknown as typeof globalThis.setTimeout
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return fakeResponse({ status: 503, statusText: 'Service Unavailable', body: '' })
    }) as typeof fetch

    await expect(
      getGmailApiClient().getProfile({ accessToken: 'token' }, { maxRetries: 1, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ name: 'GmailApiError', status: 503 })
    expect(calls).toBe(2)
    expect(scheduledDelays.filter((ms) => ms === 10_000)).toHaveLength(2)
  })
})

describe('FetchGmailApiClient inbound label requests', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    setGmailApiClient(null)
  })

  function capture(body: unknown) {
    const requests: Array<{ url: URL; body: unknown }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: new URL(String(input)), body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return new Response(JSON.stringify(body))
    }) as typeof fetch
    setGmailApiClient(null)
    return requests
  }

  it('keeps the default history request: labelId=INBOX and messageAdded only', async () => {
    const requests = capture({ historyId: '5' })
    await getGmailApiClient().listHistory({ accessToken: 't' }, { startHistoryId: '1' })
    expect(requests[0].url.searchParams.get('labelId')).toBe('INBOX')
    expect(requests[0].url.searchParams.getAll('historyTypes')).toEqual(['messageAdded'])
  })

  it('omits labelId and asks for labelAdded too when reading selected labels', async () => {
    const requests = capture({ historyId: '5' })
    await getGmailApiClient().listHistory(
      { accessToken: 't' },
      { startHistoryId: '1', labelId: null, historyTypes: ['messageAdded', 'labelAdded'] },
    )
    expect(requests[0].url.searchParams.has('labelId')).toBe(false)
    expect(requests[0].url.searchParams.getAll('historyTypes')).toEqual(['messageAdded', 'labelAdded'])
  })

  it('keeps the default watch body and sends labelFilterBehavior only when asked', async () => {
    const requests = capture({ historyId: '5', expiration: '1' })
    await getGmailApiClient().watchInbox({ accessToken: 't' }, { topicName: 'projects/p/topics/t', labelIds: ['INBOX'] })
    await getGmailApiClient().watchInbox(
      { accessToken: 't' },
      { topicName: 'projects/p/topics/t', labelIds: ['Label_1'], labelFilterBehavior: 'include' },
    )
    expect(requests[0].body).toEqual({ topicName: 'projects/p/topics/t', labelIds: ['INBOX'], labelFilterAction: 'include' })
    expect(requests[1].body).toEqual({ topicName: 'projects/p/topics/t', labelIds: ['Label_1'], labelFilterBehavior: 'include' })
  })

  it('lists labels', async () => {
    const requests = capture({ labels: [{ id: 'Label_1', name: 'Offers', type: 'user' }] })
    await expect(getGmailApiClient().listLabels!({ accessToken: 't' })).resolves.toEqual({
      labels: [{ id: 'Label_1', name: 'Offers', type: 'user' }],
    })
    expect(requests[0].url.pathname).toBe('/gmail/v1/users/me/labels')
  })
})
