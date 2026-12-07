/** @jest-environment node */
import { request as playwrightRequest, type APIRequestContext, type APIResponse } from '@playwright/test'
import { API_KEY_VERIFICATION_THROTTLE_HEADER } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { clearAuthTokenCache, getAuthToken, retryApiKeyVerification } from '../api'

jest.mock('@playwright/test', () => ({ request: { newContext: jest.fn() } }))

function response(status: number, headers: Record<string, string> = {}): APIResponse {
  return { status: () => status, headers: () => headers } as APIResponse
}

describe('retryApiKeyVerification', () => {
  afterEach(() => jest.useRealTimers())

  it('returns an unmarked quota response without retrying', async () => {
    const throttled = response(429, { 'retry-after': '1' })
    const send = jest.fn().mockResolvedValue(throttled)
    expect(await retryApiKeyVerification(send)).toBe(throttled)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('waits and retries a marked verification cooldown', async () => {
    jest.useFakeTimers()
    const throttled = response(429, {
      'retry-after': '1',
      [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1',
    })
    const success = response(200)
    const send = jest.fn().mockResolvedValueOnce(throttled).mockResolvedValueOnce(success)
    const pending = retryApiKeyVerification(send)
    await jest.advanceTimersByTimeAsync(999)
    expect(send).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(await pending).toBe(success)
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('getAuthToken', () => {
  const newContext = jest.mocked(playwrightRequest.newContext)

  function loginContext(token: string, cookieNames: string[] = []) {
    const post = jest.fn().mockResolvedValue({
      ok: () => true, status: () => 200, text: async () => JSON.stringify({ token }),
    })
    const storageState = jest.fn().mockResolvedValue({
      cookies: cookieNames.map((name) => ({ name, value: 'synthetic-value' })), origins: [],
    })
    const dispose = jest.fn().mockResolvedValue(undefined)
    return { post, dispose, context: { post, storageState, dispose } as unknown as APIRequestContext }
  }

  beforeEach(() => {
    clearAuthTokenCache()
    newContext.mockReset()
  })

  it('logs in outside a cookie jar that holds a selected organization', async () => {
    const caller = loginContext('caller-token', ['auth_token', 'om_selected_org'])
    const isolated = loginContext('isolated-token')
    newContext.mockResolvedValue(isolated.context)

    await expect(getAuthToken(caller.context, 'synthetic@example.test')).resolves.toBe('isolated-token')
    expect(caller.post).not.toHaveBeenCalled()
    expect(isolated.dispose).toHaveBeenCalledTimes(1)
    await expect(getAuthToken(caller.context, 'synthetic@example.test')).resolves.toBe('isolated-token')
    expect(isolated.post).toHaveBeenCalledTimes(1)
  })

  it('keeps signing in a cookie jar that has no selected organization', async () => {
    const caller = loginContext('caller-token', ['auth_token'])

    await expect(getAuthToken(caller.context, 'synthetic@example.test')).resolves.toBe('caller-token')
    expect(caller.post).toHaveBeenCalledTimes(1)
    expect(newContext).not.toHaveBeenCalled()
  })
})
