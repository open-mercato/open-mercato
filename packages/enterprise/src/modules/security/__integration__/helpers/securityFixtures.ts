import { createHmac } from 'node:crypto'
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/types'
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const AUTH_COOKIE_NAME = 'auth_token'
const TOTP_STEP_MS = 30_000
const BUILT_IN_PROVIDER_TYPES = ['totp', 'passkey', 'otp_email'] as const

type JwtPayload = {
  sub?: string
  orgId?: string
  tenantId?: string
  email?: string
}

type LoginSuccessResponse = {
  ok: true
  token: string
  mfa_required?: boolean
  challenge_id?: string
  available_methods?: Array<{ type: string; label: string; icon: string }>
}

type CreateUserFixtureInput = {
  email?: string
  password?: string
  roles?: string[]
}

type UserFixture = {
  id: string
  email: string
  password: string
}

type TotpEnrollmentResult = {
  setupId: string
  secret: string
}

type OtpEmailEnrollmentResult = {
  setupId: string
}

type PasskeyEnrollmentResult = {
  setupId: string
  credentialId: string
  challenge: string
}

const fixturePasswords = new Map<string, string>()
const fixtureSudoTokens = new Map<string, string>()

export function registerFixturePassword(userId: string, password: string): void {
  fixturePasswords.set(userId, password)
}

export function clearFixtureCredentials(userId: string): void {
  fixturePasswords.delete(userId)
  fixtureSudoTokens.delete(userId)
}

export function decodeJwtPayload(token: string): JwtPayload {
  const [, payload] = token.split('.')
  if (!payload) {
    throw new Error('JWT payload segment is missing')
  }
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as JwtPayload
}

export async function createAdminApiToken(request: APIRequestContext): Promise<string> {
  return getAuthToken(request, 'admin')
}

export async function createSuperadminApiToken(request: APIRequestContext): Promise<string> {
  return getAuthToken(request, 'superadmin')
}

export async function createUserFixture(
  request: APIRequestContext,
  adminToken: string,
  input: CreateUserFixtureInput = {},
): Promise<UserFixture> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const email = input.email ?? `qa-sec-${stamp}@acme.com`
  const password = input.password ?? 'QaValid1!Pass'
  const { organizationId } = getTokenContext(adminToken)
  const response = await apiRequest(request, 'POST', '/api/auth/users', {
    token: adminToken,
    data: {
      email,
      password,
      organizationId,
      roles: input.roles ?? ['employee'],
    },
  })
  expect(response.status(), `failed to create user fixture for ${email}`).toBe(201)
  const body = (await response.json()) as { id?: string }
  expect(typeof body.id).toBe('string')
  fixturePasswords.set(body.id as string, password)
  return {
    id: body.id as string,
    email,
    password,
  }
}

export async function deleteUserFixture(
  request: APIRequestContext,
  adminToken: string | null,
  userId: string | null,
): Promise<void> {
  if (!adminToken || !userId) return
  clearFixtureCredentials(userId)
  await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
    token: adminToken,
  }).catch(() => undefined)
}

export async function loginViaApi(
  request: APIRequestContext,
  email: string,
  password: string,
): Promise<LoginSuccessResponse> {
  const response = await postForm(request, '/api/auth/login', { email, password })
  expect(response.status(), `login failed for ${email}`).toBe(200)
  const body = await response.json() as LoginSuccessResponse
  if (typeof body.token === 'string') {
    const userId = decodeJwtPayload(body.token).sub
    if (typeof userId === 'string' && userId.length > 0) {
      fixturePasswords.set(userId, password)
    }
  }
  return body
}

export async function setAuthCookie(target: BrowserContext | Page, token: string, baseUrl = BASE_URL): Promise<void> {
  const context = 'context' in target ? target.context() : target
  await context.addCookies([{
    name: AUTH_COOKIE_NAME,
    value: token,
    url: baseUrl,
    sameSite: 'Lax',
    httpOnly: true,
  }])
}

export async function clearAuthCookie(target: BrowserContext | Page): Promise<void> {
  const context = 'context' in target ? target.context() : target
  await context.addCookies([{
    name: AUTH_COOKIE_NAME,
    value: '',
    url: BASE_URL,
    sameSite: 'Lax',
    httpOnly: true,
    expires: 0,
  }])
}

export async function fetchJson<T>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: { token: string; data?: unknown; headers?: Record<string, string>; baseUrl?: string },
): Promise<{ status: number; body: T }> {
  const userId = decodeJwtPayload(options.token).sub
  const selfManagement = (method === 'PUT' && path.startsWith('/api/security/mfa/provider/'))
    || (method === 'DELETE' && path.startsWith('/api/security/mfa/methods/'))
    || (method === 'POST' && path === '/api/security/mfa/recovery-codes/regenerate')
  const explicitSudoHeader = Object.keys(options.headers ?? {}).some((key) => key.toLowerCase() === 'x-sudo-token')
  const cachedSudo = typeof userId === 'string' && selfManagement && !explicitSudoHeader
    ? fixtureSudoTokens.get(userId)
    : undefined
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.token}`,
    ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
    ...(cachedSudo ? { 'x-sudo-token': cachedSudo } : {}),
    ...(options.headers ?? {}),
  }
  const send = () => request.fetch(`${options.baseUrl ?? BASE_URL}${path}`, {
    method,
    headers,
    ...(options.data === undefined ? {} : { data: options.data }),
  })
  let response = await send()
  let body = await response.json() as T
  if (
    selfManagement
    && !explicitSudoHeader
    && response.status() === 403
    && typeof body === 'object'
    && body !== null
    && 'error' in body
    && body.error === 'sudo_required'
    && typeof userId === 'string'
  ) {
    fixtureSudoTokens.delete(userId)
    const password = fixturePasswords.get(userId)
    if (password) {
      const challenge = await fetchJson<{ sessionId: string; method: string }>(request, 'POST', '/api/security/sudo', {
        token: options.token,
        data: { targetIdentifier: 'security.mfa.self.manage' },
        baseUrl: options.baseUrl,
      })
      expect(challenge.status).toBe(200)
      expect(challenge.body.method, 'obtain fixture sudo before enrolling the first factor').toBe('password')
      const verified = await fetchJson<{ sudoToken: string }>(request, 'POST', '/api/security/sudo/verify', {
        token: options.token,
        data: {
          sessionId: challenge.body.sessionId,
          targetIdentifier: 'security.mfa.self.manage',
          methodType: 'password',
          payload: { password },
        },
        baseUrl: options.baseUrl,
      })
      expect(verified.status).toBe(200)
      fixtureSudoTokens.set(userId, verified.body.sudoToken)
      headers['x-sudo-token'] = verified.body.sudoToken
      response = await send()
      body = await response.json() as T
    }
  }
  return {
    status: response.status(),
    body,
  }
}

export async function enrollTotp(
  request: APIRequestContext,
  token: string,
): Promise<TotpEnrollmentResult> {
  const setup = await fetchJson<{
    setupId: string
    clientData?: { secret?: string }
  }>(request, 'POST', '/api/security/mfa/provider/totp', { token, data: {} })
  expect(setup.status).toBe(200)
  const secret = setup.body.clientData?.secret
  expect(typeof secret).toBe('string')
  const confirm = await fetchJson<{ ok: true }>(
    request,
    'PUT',
    '/api/security/mfa/provider/totp',
    {
      token,
      data: {
        setupId: setup.body.setupId,
        payload: {
          code: generateTotpCode(secret as string),
        },
      },
    },
  )
  expect(confirm.status).toBe(200)
  return {
    setupId: setup.body.setupId,
    secret: secret as string,
  }
}

export async function enrollOtpEmail(
  request: APIRequestContext,
  token: string,
): Promise<OtpEmailEnrollmentResult> {
  const setup = await fetchJson<{ setupId: string; clientData: { code?: string } }>(
    request,
    'POST',
    '/api/security/mfa/provider/otp_email',
    { token, data: {} },
  )
  expect(setup.status).toBe(200)
  const confirm = await fetchJson<{ ok: true }>(
    request,
    'PUT',
    '/api/security/mfa/provider/otp_email',
    {
      token,
      data: {
        setupId: setup.body.setupId,
        payload: { code: setup.body.clientData.code },
      },
    },
  )
  expect(confirm.status).toBe(200)
  return {
    setupId: setup.body.setupId,
  }
}

export async function createPasskeyAuthenticator(page: Page): Promise<() => Promise<void>> {
  const session = await page.context().newCDPSession(page)
  await session.send('WebAuthn.enable')
  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return async () => {
    try {
      await session.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
    } finally {
      await session.detach()
    }
  }
}

export async function enrollPasskey(
  request: APIRequestContext,
  token: string,
  page: Page,
  label = 'QA Passkey',
): Promise<PasskeyEnrollmentResult> {
  const baseUrl = new URL(page.url()).origin
  const setup = await fetchJson<{
    setupId: string
    clientData: PublicKeyCredentialCreationOptionsJSON
  }>(request, 'POST', '/api/security/mfa/provider/passkey', {
    token,
    data: { label },
    baseUrl,
  })
  expect(setup.status).toBe(200)
  const response = await page.evaluate(async (options) => {
    const credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    })
    if (!(credential instanceof PublicKeyCredential)) {
      throw new Error('Virtual authenticator did not create a public-key credential')
    }
    return credential.toJSON()
  }, setup.body.clientData)
  const confirm = await fetchJson<{ ok: true }>(request, 'PUT', '/api/security/mfa/provider/passkey', {
    token,
    data: { setupId: setup.body.setupId, payload: { response, label } },
    baseUrl,
  })
  expect(confirm.status).toBe(200)
  return {
    setupId: setup.body.setupId,
    credentialId: response.id,
    challenge: setup.body.clientData.challenge,
  }
}

export async function verifyPasskeyChallenge(
  request: APIRequestContext,
  pendingToken: string,
  challengeId: string,
  credentialPages: ReadonlyMap<string, Page>,
): Promise<{ status: number; body: { ok?: boolean; token?: string }; credentialId: string }> {
  const firstPage = credentialPages.values().next().value
  if (!firstPage) throw new Error('Passkey verification requires an enrolled virtual authenticator')
  const baseUrl = new URL(firstPage.url()).origin
  const prepared = await fetchJson<{ clientData: PublicKeyCredentialRequestOptionsJSON }>(
    request, 'POST', '/api/security/mfa/prepare', {
      token: pendingToken,
      data: { challengeId, methodType: 'passkey' },
      baseUrl,
    },
  )
  expect(prepared.status).toBe(200)
  const credentialId = prepared.body.clientData.allowCredentials?.[0]?.id
  const page = credentialId ? credentialPages.get(credentialId) : undefined
  expect(page, 'Prepared challenge must refer to an enrolled virtual authenticator').toBeTruthy()
  if (!page) throw new Error('No virtual authenticator for the prepared credential')
  const response = await page.evaluate(async (options) => {
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    })
    if (!(credential instanceof PublicKeyCredential)) {
      throw new Error('Virtual authenticator did not sign the passkey challenge')
    }
    return credential.toJSON()
  }, prepared.body.clientData)
  const verified = await fetchJson<{ ok?: boolean; token?: string }>(request, 'POST', '/api/security/mfa/verify', {
    token: pendingToken,
    data: { challengeId, methodType: 'passkey', payload: { response } },
    baseUrl,
  })
  return { ...verified, credentialId: response.id }
}

export async function prepareOtpEmailChallenge(
  request: APIRequestContext,
  pendingToken: string,
  challengeId: string,
): Promise<{ status: number; code: string | null; emailHint: string | null; error: string | null }> {
  const prepared = await fetchJson<{
    ok: true
    clientData?: { code?: string; emailHint?: string }
    error?: string
  }>(request, 'POST', '/api/security/mfa/prepare', {
    token: pendingToken,
    data: {
      challengeId,
      methodType: 'otp_email',
    },
  })
  return {
    status: prepared.status,
    code: typeof prepared.body.clientData?.code === 'string' ? prepared.body.clientData.code : null,
    emailHint: typeof prepared.body.clientData?.emailHint === 'string' ? prepared.body.clientData.emailHint : null,
    error: typeof prepared.body.error === 'string' ? prepared.body.error : null,
  }
}

export async function verifyTotpChallenge(
  request: APIRequestContext,
  pendingToken: string,
  challengeId: string,
  secret: string,
): Promise<{ status: number; body: { ok?: boolean; redirect?: string; token?: string; error?: string } }> {
  return fetchJson(request, 'POST', '/api/security/mfa/verify', {
    token: pendingToken,
    data: {
      challengeId,
      methodType: 'totp',
      payload: {
        code: generateNextTotpCode(secret),
      },
    },
  })
}

/**
 * Negative-path helper. It prepares a real passkey challenge and then submits the two values the
 * server already discloses — the credential id and the challenge — instead of a WebAuthn assertion.
 * Passkey verification must refuse this; accepting it was the second-factor bypass fixed in #3852.
 */
export async function attemptUnsignedPasskeyVerify(
  request: APIRequestContext,
  pendingToken: string,
  challengeId: string,
  credentialId: string,
): Promise<{ status: number; body: { ok?: boolean; redirect?: string; token?: string; error?: string } }> {
  const prepared = await fetchJson<{ ok: true; clientData?: { challenge?: string } }>(
    request,
    'POST',
    '/api/security/mfa/prepare',
    {
      token: pendingToken,
      data: {
        challengeId,
        methodType: 'passkey',
      },
    },
  )
  expect(prepared.status).toBe(200)
  const challenge = prepared.body.clientData?.challenge
  expect(typeof challenge).toBe('string')
  return fetchJson(request, 'POST', '/api/security/mfa/verify', {
    token: pendingToken,
    data: {
      challengeId,
      methodType: 'passkey',
      payload: {
        credentialId,
        challenge,
      },
    },
  })
}

export async function getBuiltInProviders(
  request: APIRequestContext,
  token: string,
): Promise<string[]> {
  const response = await fetchJson<{ providers: Array<{ type: string }> }>(
    request,
    'GET',
    '/api/security/mfa/providers',
    { token },
  )
  expect(response.status).toBe(200)
  return response.body.providers.map((provider) => provider.type)
}

export function getCustomProviderTypes(providerTypes: string[]): string[] {
  return providerTypes.filter((providerType) => !BUILT_IN_PROVIDER_TYPES.includes(providerType as (typeof BUILT_IN_PROVIDER_TYPES)[number]))
}

export function generateNextTotpCode(secret: string): string {
  return generateTotpCode(secret, Date.now() + TOTP_STEP_MS)
}

export function generateTotpCode(secret: string, timestamp = Date.now()): string {
  const normalized = secret.trim().replaceAll(' ', '').replaceAll('-', '').toUpperCase()
  const key = decodeBase32(normalized)
  const counter = Math.floor(timestamp / TOTP_STEP_MS)
  const counterBuffer = Buffer.alloc(8)
  counterBuffer.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac('sha1', key).update(counterBuffer).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 1_000_000).padStart(6, '0')
}

function decodeBase32(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const bytes: number[] = []

  for (const char of input) {
    const index = alphabet.indexOf(char)
    if (index === -1) {
      throw new Error(`invalid base32 character: ${char}`)
    }
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }

  return Buffer.from(bytes)
}
