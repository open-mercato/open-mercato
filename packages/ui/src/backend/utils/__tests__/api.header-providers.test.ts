import { apiFetch, registerApiRequestHeaderProvider, withScopedApiHeaders } from '../api'

describe('registerApiRequestHeaderProvider', () => {
  const originalFetch = (globalThis as { fetch?: typeof fetch }).fetch
  let fetchMock: jest.Mock

  beforeEach(() => {
    fetchMock = jest.fn(async () => new Response('{}', { status: 200 }))
    ;(globalThis as { fetch?: jest.Mock }).fetch = fetchMock
  })

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
  })

  function sentHeaders(): Headers {
    const init = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1] as RequestInit | undefined
    return new Headers(init?.headers)
  }

  test('adds provider headers to every request until unregistered', async () => {
    const unregister = registerApiRequestHeaderProvider('test:provider', () => ({ 'x-test-provided': 'one' }))
    await apiFetch('/api/test')
    expect(sentHeaders().get('x-test-provided')).toBe('one')

    unregister()
    await apiFetch('/api/test')
    expect(sentHeaders().get('x-test-provided')).toBeNull()
  })

  test('scoped headers and explicit request headers win on conflict', async () => {
    const unregister = registerApiRequestHeaderProvider('test:conflict', () => ({
      'x-shared': 'provider',
      'x-explicit': 'provider',
    }))
    try {
      await withScopedApiHeaders({ 'x-shared': 'scoped' }, () => apiFetch('/api/test', { headers: { 'x-explicit': 'explicit' } }))
      expect(sentHeaders().get('x-shared')).toBe('scoped')
      expect(sentHeaders().get('x-explicit')).toBe('explicit')
    } finally {
      unregister()
    }
  })

  test('a provider returning null adds nothing and a stale unregister keeps the replacement', async () => {
    const unregisterFirst = registerApiRequestHeaderProvider('test:replace', () => ({ 'x-replace': 'first' }))
    const unregisterSecond = registerApiRequestHeaderProvider('test:replace', () => ({ 'x-replace': 'second' }))
    const unregisterNull = registerApiRequestHeaderProvider('test:null', () => null)
    try {
      unregisterFirst()
      await apiFetch('/api/test')
      expect(sentHeaders().get('x-replace')).toBe('second')
    } finally {
      unregisterSecond()
      unregisterNull()
    }
  })

  test('provider headers are not sent to other origins', async () => {
    const unregister = registerApiRequestHeaderProvider('test:cross-origin', () => ({ 'x-test-provided': 'one' }))
    try {
      await apiFetch('https://third-party.example.com/api/test')
      expect(sentHeaders().get('x-test-provided')).toBeNull()
    } finally {
      unregister()
    }
  })
})
