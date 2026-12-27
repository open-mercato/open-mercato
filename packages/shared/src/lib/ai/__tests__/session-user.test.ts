import type { AuthContext } from '../../auth/server'
import { bindVerifiedReadUser, resolveAiToolUserId, resolveSessionReadUserId } from '../session-user'

const session = { userId: 'api_key:session-1', principalApiKeyId: 'session-1', apiKeyUserId: 'staff-1' }

function sessionAuth(overrides: Partial<NonNullable<AuthContext>> = {}): NonNullable<AuthContext> {
  return {
    tenantId: 'tenant-1', orgId: 'org-1',
    sub: 'api_key:session-1', isApiKey: true, keyId: 'session-1', userId: 'staff-1',
    ...overrides,
  }
}

describe('personal reads for AI tools', () => {
  it('distinguishes a staff session from a key that has an owner', () => {
    expect(resolveAiToolUserId({ userId: 'staff-1' })).toBe('staff-1')
    expect(resolveAiToolUserId({ userId: 'staff-1', apiKeyId: 'key-1' })).toBeNull()
    expect(resolveAiToolUserId({ userId: 'staff-1', principalApiKeyId: 'key-1' })).toBeNull()
    expect(resolveAiToolUserId({ userId: 'api_key:key-1' })).toBeNull()
    expect(resolveAiToolUserId({ userId: null })).toBeNull()
  })

  it('uses the verified viewer in both tool representations of a session', () => {
    expect(resolveAiToolUserId(session)).toBe('staff-1')
    expect(resolveAiToolUserId({ ...session, userId: 'staff-1' })).toBe('staff-1')
    expect(resolveAiToolUserId({ ...session, apiKeyId: 'session-1' })).toBe('staff-1')
  })

  it.each([
    { userId: null },
    { userId: 'api_key:other' },
    { apiKeyId: 'other' },
    { principalApiKeyId: undefined, apiKeyId: 'session-1' },
    { apiKeyUserId: undefined },
    { apiKeyUserId: 'api_key:other' },
  ])('refuses incomplete or inconsistent session details %j', (overrides) => {
    expect(resolveAiToolUserId({ ...session, ...overrides })).toBeNull()
  })

  it('uses the ordinary staff subject for an interactive route', () => {
    expect(resolveSessionReadUserId({ sub: 'staff-2', tenantId: 'tenant-1', orgId: 'org-1' })).toBe('staff-2')
    expect(resolveSessionReadUserId(sessionAuth({ isApiKey: false }))).toBeNull()
    expect(resolveSessionReadUserId(sessionAuth({ sub: 'staff-1' }))).toBeNull()
  })

  it('binds only the in-process viewer, without changing the route principal or copying the binding', () => {
    const auth = sessionAuth()
    expect(resolveSessionReadUserId(auth)).toBeNull()
    bindVerifiedReadUser(auth, session)
    expect(resolveSessionReadUserId(auth)).toBe('staff-1')
    expect(auth).toMatchObject({ sub: session.userId, keyId: session.principalApiKeyId, isApiKey: true })
    expect(resolveSessionReadUserId({ ...auth })).toBeNull()
  })

  it.each([
    { userId: 'staff-2' },
    { keyId: 'session-2' },
    { keyId: undefined },
    { sub: 'api_key:session-2' },
  ])('stops resolving the viewer when the route identity changes %j', (update) => {
    const auth = sessionAuth()
    bindVerifiedReadUser(auth, session)
    Object.assign(auth, update)
    expect(resolveSessionReadUserId(auth)).toBeNull()
  })

  it.each([
    { isApiKey: false },
    { userId: 'staff-2' },
    { userId: undefined },
    { keyId: undefined },
    { keyId: 'session-2', sub: 'api_key:session-2' },
    { sub: 'api_key:other' },
  ])('does not bind a viewer to an unrelated route identity %j', (overrides) => {
    // Even non-enumerable state must stay untouched on someone else's route.
    const auth = Object.freeze(sessionAuth(overrides))
    bindVerifiedReadUser(auth, session)
    expect(resolveSessionReadUserId(auth)).toBeNull()
  })

  it('requires a verified user even when the route has the expected key and owner', () => {
    const auth = Object.freeze(sessionAuth())
    bindVerifiedReadUser(auth, { userId: 'staff-1', principalApiKeyId: 'session-1' })
    expect(resolveSessionReadUserId(auth)).toBeNull()
  })
})
