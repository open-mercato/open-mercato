/**
 * @jest-environment jsdom
 */
jest.mock('../../FlashMessages', () => ({
  flash: jest.fn(),
}))
jest.mock('../../operations/store', () => ({
  getOperationStorageKey: jest.fn(),
  pushOperation: jest.fn(),
}))

import { flash } from '../../FlashMessages'
import { UnauthorizedError, apiFetch } from '../../utils/api'

function createMockResponse(status: number, body: unknown): Response {
  const serializedBody = JSON.stringify(body ?? {})
  const build = () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => JSON.parse(serializedBody),
      text: async () => serializedBody,
      clone: () => build(),
    }) as unknown as Response
  return build()
}

function mockOriginalFetch(response: Response): jest.Mock {
  const mock = jest.fn(async () => response)
  ;(window as unknown as Record<string, unknown>).__omOriginalFetch = mock
  return mock
}

// QueryProvider routes the global `window.fetch` through `apiFetch`, so these
// responses also reach any third-party SDK that calls `fetch` on a backend or
// frontend page. The session cookie is bound to the app's host, so a
// cross-origin 401/403 says nothing about the staff session and must reach the
// caller unchanged.
describe('apiFetch cross-origin auth responses', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    jest.useFakeTimers()
    window.history.pushState({}, '', '/backend/sales/documents')
    window.sessionStorage.clear()
  })

  afterEach(() => {
    ;(window as unknown as Record<string, unknown>).__omOriginalFetch = undefined
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('returns a cross-origin 401 to the caller without a session-refresh redirect', async () => {
    const response = createMockResponse(401, { error: 'invalid_api_key' })
    mockOriginalFetch(response)

    const result = await apiFetch('https://api.example.com/v1/geocode?q=x')

    expect(result).toBe(response)
    expect(flash).not.toHaveBeenCalled()
  })

  it('returns a cross-origin 403 to the caller without raising ForbiddenError', async () => {
    const response = createMockResponse(403, { error: 'Forbidden', requiredFeatures: ['x.y'] })
    mockOriginalFetch(response)

    const result = await apiFetch(new URL('https://storage.example.com/bucket/object'))

    expect(result).toBe(response)
    expect(flash).not.toHaveBeenCalled()
  })

  it('still treats an absolute same-origin 401 as an expired session', async () => {
    mockOriginalFetch(createMockResponse(401, { error: 'Unauthorized' }))

    await expect(apiFetch(`${window.location.origin}/api/private`)).rejects.toBeInstanceOf(UnauthorizedError)
    expect(flash).toHaveBeenCalledWith('Session expired. Redirecting to sign in…', 'warning')
  })
})
