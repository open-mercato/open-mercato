/** @jest-environment jsdom */
import { apiFetch } from '../api'

describe('apiFetch OM_BASE_PATH handling', () => {
  const originalEnv = { ...process.env }
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    process.env = { ...originalEnv, NEXT_PUBLIC_OM_BASE_PATH: '/app' }
    delete process.env.OM_BASE_PATH
    window.history.replaceState(null, '', '/app/backend/customers')
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    globalThis.fetch = originalFetch
  })

  it('prefixes app-relative string URLs once and leaves already-prefixed and absolute URLs unchanged', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await apiFetch('/api/customers/people')
    await apiFetch('/app/api/customers/people')
    await apiFetch('https://external.example/api/ping')

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/app/api/customers/people')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/app/api/customers/people')
    expect(fetchMock.mock.calls[2]?.[0]).toBe('https://external.example/api/ping')
  })

  it('treats /app/login as a login pathname via stripBasePath so 401 does not redirect', async () => {
    window.history.replaceState(null, '', '/app/login')
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await apiFetch('/api/auth/feature-check', { method: 'POST' })
    expect(res.status).toBe(401)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/app/api/auth/feature-check')
  })
})
