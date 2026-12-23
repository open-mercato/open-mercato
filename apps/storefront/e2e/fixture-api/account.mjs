import { randomUUID } from 'node:crypto'

/** Test-only buyer of the fixture API. The values exist nowhere else and open nothing real. */
export const FIXTURE_BUYER = {
  id: '6f1b1f58-52a8-4b57-9d0e-0000000000b2',
  email: 'ola@kawiarniabez.test',
  password: 'fixture-buyer-pass',
  displayName: 'Ola Nowak',
}

/** Test-only tokens standing in for the ones the API mails out. */
export const FIXTURE_TOKENS = { verify: 'fixture-verify-token', reset: 'fixture-reset-token' }

const PASSWORD_MIN_LENGTH = 8
const AUTH_PREFIX = 'b2b-fixture-'
const SESSION_PREFIX = 'fixture-refresh-'
const sessions = new Map()

function sessionCookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}

function readCookie(header, name) {
  const match = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))
  return match ? match.slice(name.length + 1) : null
}

function readSession(request) {
  const cookie = request.headers.cookie ?? ''
  const authToken = readCookie(cookie, 'customer_auth_token')
  const sessionToken = readCookie(cookie, 'customer_session_token')
  const authId = authToken?.startsWith(AUTH_PREFIX) ? authToken.slice(AUTH_PREFIX.length) : null
  const sessionId = sessionToken?.startsWith(SESSION_PREFIX) ? sessionToken.slice(SESSION_PREFIX.length) : null
  return { authId: authId && sessions.has(authId) ? authId : null, sessionId: sessionId && sessions.has(sessionId) ? sessionId : null }
}

/** A buyer counts as signed in only while the session behind the access cookie still exists. */
export function hasOpenSession(request) {
  return readSession(request).authId !== null
}

function profileBody(session) {
  return { id: FIXTURE_BUYER.id, email: FIXTURE_BUYER.email, displayName: session.displayName, emailVerified: true }
}

const ok = { status: 200, body: { ok: true } }
const unauthenticated = { status: 401, body: { ok: false, error: 'Authentication required' } }
const invalidToken = { status: 400, body: { ok: false, error: 'Invalid or expired token' } }

function isEmail(value) {
  return typeof value === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)
}

function isNewPassword(value) {
  return typeof value === 'string' && value.length >= PASSWORD_MIN_LENGTH && value.length <= 128
}

/**
 * Mirrors the customer account routes the storefront calls. Every sign-in opens its own session,
 * so tests that run side by side do not see each other's profile changes.
 */
export function handleAccountRequest(request, route, body) {
  const { authId, sessionId } = readSession(request)
  const method = request.method

  if (route === '/login' && method === 'POST') {
    if (typeof body?.email !== 'string' || typeof body?.password !== 'string') return { status: 400, body: { ok: false, error: 'Invalid credentials' } }
    if (body.email.toLowerCase() !== FIXTURE_BUYER.email || body.password !== FIXTURE_BUYER.password) {
      return { status: 401, body: { ok: false, error: 'Invalid email or password' } }
    }
    const id = randomUUID()
    const session = { displayName: FIXTURE_BUYER.displayName }
    sessions.set(id, session)
    return {
      status: 200,
      body: { ok: true, user: profileBody(session), resolvedFeatures: ['portal.account.*'] },
      setCookies: [sessionCookie('customer_auth_token', `${AUTH_PREFIX}${id}`, 60 * 60 * 8), sessionCookie('customer_session_token', `${SESSION_PREFIX}${id}`, 60 * 60 * 24 * 30)],
    }
  }
  if (route === '/signup' && method === 'POST') {
    const details = {}
    if (!isEmail(body?.email)) details.email = ['Invalid email']
    if (!isNewPassword(body?.password)) details.password = ['Too short']
    if (typeof body?.displayName !== 'string' || !body.displayName) details.displayName = ['Required']
    if (Object.keys(details).length) return { status: 400, body: { ok: false, error: 'Validation failed', details } }
    return { status: 202, body: { ok: true } }
  }
  if (route === '/email/verify' && method === 'POST') {
    return body?.token === FIXTURE_TOKENS.verify ? ok : invalidToken
  }
  if (route === '/password/reset-request' && method === 'POST') return ok
  if (route === '/password/reset-confirm' && method === 'POST') {
    if (!isNewPassword(body?.password)) return { status: 400, body: { ok: false, error: 'Validation failed' } }
    return body?.token === FIXTURE_TOKENS.reset ? ok : invalidToken
  }
  if (route === '/portal/sessions-refresh' && method === 'POST') {
    if (!sessionId) return { status: 401, body: { ok: false, error: 'Invalid or expired session' } }
    return { status: 200, body: { ok: true, resolvedFeatures: ['portal.account.*'] }, setCookies: [sessionCookie('customer_auth_token', `${AUTH_PREFIX}${sessionId}`, 60 * 60 * 8)] }
  }
  if (route === '/portal/logout' && method === 'POST') {
    if (authId) sessions.delete(authId)
    return { ...ok, setCookies: [sessionCookie('customer_auth_token', '', 0), sessionCookie('customer_session_token', '', 0)] }
  }
  if (route === '/portal/profile' && method === 'GET') {
    if (!authId) return unauthenticated
    return { status: 200, body: { ok: true, user: profileBody(sessions.get(authId)), roles: [], resolvedFeatures: ['portal.account.*'], isPortalAdmin: false } }
  }
  if (route === '/portal/profile' && method === 'PUT') {
    if (!authId) return unauthenticated
    if (typeof body?.displayName !== 'string' || !body.displayName) return { status: 400, body: { ok: false, error: 'Validation failed' } }
    const session = sessions.get(authId)
    session.displayName = body.displayName
    return { status: 200, body: { ok: true, user: profileBody(session) } }
  }
  if (route === '/portal/password-change' && method === 'POST') {
    if (!authId) return unauthenticated
    if (!isNewPassword(body?.newPassword)) return { status: 400, body: { ok: false, error: 'Validation failed' } }
    if (body?.currentPassword !== FIXTURE_BUYER.password) return { status: 400, body: { ok: false, error: 'Current password is incorrect' } }
    sessions.delete(authId)
    return ok
  }
  return { status: 404, body: { ok: false, error: 'not_found' } }
}
