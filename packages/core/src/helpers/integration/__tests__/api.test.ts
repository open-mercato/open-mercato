/** @jest-environment node */
import type { APIResponse } from '@playwright/test'
import { API_KEY_VERIFICATION_THROTTLE_HEADER } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { retryApiKeyVerification } from '../api'

jest.mock('@playwright/test', () => ({ request: {} }))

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
