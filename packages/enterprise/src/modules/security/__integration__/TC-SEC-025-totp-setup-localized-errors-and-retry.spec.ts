import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type APIRequestContext, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture as createScopedUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  clearFixtureCredentials,
  createPasskeyAuthenticator,
  enrollOtpEmail,
  enrollPasskey,
  enrollTotp,
  fetchJson,
  generateNextTotpCode,
  generateTotpCode,
  getBuiltInProviders,
  getCustomProviderTypes,
  loginViaApi,
  prepareOtpEmailChallenge,
  registerFixturePassword,
  verifyPasskeyChallenge,
} from './helpers/securityFixtures'

/**
 * TC-SEC-025: Localized TOTP setup error handling, valid retry, negative controls,
 * removal/re-enrollment lifecycle, and explicit passkey/email/custom-provider coverage.
 * Source: Issue #10105 (follow-up from #10074 / #10016).
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const TOTP_SETUP_TTL_MS = 10 * 60 * 1000
const TOTP_STEP_MS = 30_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

type LocaleCode = 'en' | 'pl'

type LocaleCopy = {
  locale: LocaleCode
  backToList: string
  methodsDescription: string
  totpTitle: string
  scanTitle: string
  qrAlt: string
  manualHint: string
  showManual: string
  hideManual: string
  verifyTitle: string
  codePlaceholder: string
  saveAction: string
  cancelAction: string
  deleteAction: string
  configuredBadge: string
  registeredLessThanMinute: string
  lastUsedNever: string
  lastUsedLessThanMinute: string
  invalidTotpCodeError: string
  missingSetupError: string
  missingTotpSetupError: string
  expiredTotpSetupError: string
  methodNotFoundError: string
  sudoModalTitle: string
  sudoVerifyAction: string
  removeDialogTitle: string
  removeDialogText: string
  loginPasswordLabel: string
  loginSubmitAction: string
  loginMfaHeading: string
  loginMfaDescription: string
  loginMfaCodeLabel: string
  loginMfaVerifyAction: string
  loginMfaMoreOptions: string
  loginMfaRecoveryOption: string
  accessDeniedTitle: string
}

const LOCALE_COPY: Record<LocaleCode, LocaleCopy> = {
  en: {
    locale: 'en',
    backToList: 'Back to MFA settings',
    methodsDescription: 'Manage your MFA methods for this provider.',
    totpTitle: 'Authenticator app',
    scanTitle: 'Scan the QR code',
    qrAlt: 'TOTP QR code',
    manualHint: 'Unable to scan? You can use a setup key to configure your authenticator app.',
    showManual: 'Use manual setup instead',
    hideManual: 'Hide manual setup',
    verifyTitle: 'Verify the code from the app',
    codePlaceholder: 'Enter 6-digit code',
    saveAction: 'Save',
    cancelAction: 'Cancel',
    deleteAction: 'Delete',
    configuredBadge: 'Configured',
    registeredLessThanMinute: 'Registered: less than a minute ago',
    lastUsedNever: 'Last used: Never used',
    lastUsedLessThanMinute: 'Last used: less than a minute ago',
    invalidTotpCodeError: 'Invalid TOTP code.',
    missingSetupError: 'MFA setup session not found.',
    missingTotpSetupError: 'TOTP setup session not found.',
    expiredTotpSetupError: 'TOTP setup session expired.',
    methodNotFoundError: 'MFA method not found.',
    sudoModalTitle: 'Confirm sensitive action',
    sudoVerifyAction: 'Verify',
    removeDialogTitle: 'Remove MFA method?',
    removeDialogText: 'This removes the selected MFA method. Continue?',
    loginPasswordLabel: 'Password',
    loginSubmitAction: 'Sign in',
    loginMfaHeading: 'Two-factor authentication',
    loginMfaDescription: 'Enter the code from your two-factor authentication app or browser extension below.',
    loginMfaCodeLabel: 'Verification code',
    loginMfaVerifyAction: 'Verify',
    loginMfaMoreOptions: 'More options',
    loginMfaRecoveryOption: '2FA recovery code',
    accessDeniedTitle: 'Access Denied',
  },
  pl: {
    locale: 'pl',
    backToList: 'Powrót do ustawień MFA',
    methodsDescription: 'Zarządzaj metodami MFA dla tego providera.',
    totpTitle: 'Aplikacja uwierzytelniająca',
    scanTitle: 'Zeskanuj kod QR',
    qrAlt: 'Kod QR TOTP',
    manualHint: 'Nie możesz zeskanować kodu? Użyj klucza konfiguracji, aby skonfigurować aplikację uwierzytelniającą.',
    showManual: 'Użyj zamiast tego ręcznej konfiguracji',
    hideManual: 'Ukryj ręczną konfigurację',
    verifyTitle: 'Zweryfikuj kod z aplikacji',
    codePlaceholder: 'Wpisz 6-cyfrowy kod',
    saveAction: 'Zapisz',
    cancelAction: 'Anuluj',
    deleteAction: 'Usuń',
    configuredBadge: 'Skonfigurowany',
    registeredLessThanMinute: 'Zarejestrowano: mniej niż minutę temu',
    lastUsedNever: 'Ostatnio używana: Nigdy nie używana',
    lastUsedLessThanMinute: 'Ostatnio używana: mniej niż minutę temu',
    invalidTotpCodeError: 'Nieprawidłowy kod TOTP.',
    missingSetupError: 'Nie znaleziono sesji konfiguracji MFA.',
    missingTotpSetupError: 'Nie znaleziono sesji konfiguracji TOTP.',
    expiredTotpSetupError: 'Sesja konfiguracji TOTP wygasła.',
    methodNotFoundError: 'Nie znaleziono metody MFA.',
    sudoModalTitle: 'Potwierdź wrażliwą akcję',
    sudoVerifyAction: 'Zweryfikuj',
    removeDialogTitle: 'Usunąć metodę MFA?',
    removeDialogText: 'To usuwa wybraną metodę MFA. Kontynuować?',
    loginPasswordLabel: 'Hasło',
    loginSubmitAction: 'Zaloguj się',
    loginMfaHeading: 'Uwierzytelnianie dwuskładnikowe',
    loginMfaDescription: 'Wpisz poniżej kod z aplikacji do uwierzytelniania dwuskładnikowego lub rozszerzenia przeglądarki.',
    loginMfaCodeLabel: 'Kod weryfikacyjny',
    loginMfaVerifyAction: 'Zweryfikuj',
    loginMfaMoreOptions: 'Więcej opcji',
    loginMfaRecoveryOption: 'Kod odzyskiwania 2FA',
    accessDeniedTitle: 'Brak dostępu',
  },
}

type ReturnedMfaMethod = {
  id: string
  type: string
  label: string | null
  providerMetadata: Record<string, unknown> | null
  lastUsedAt: string | null
  createdAt: string
}

type ReturnedUserRecord = Record<string, unknown> & {
  id: string
  email: string
  roles?: string[]
  roleIds?: string[]
}

type UserProfileSnapshot = Record<string, unknown> & {
  email: string
  roles?: string[]
}

type ActorSnapshot = {
  user: ReturnedUserRecord
  profile: UserProfileSnapshot
}

type TenantBoundActor = {
  userId: string
  roleId: string
  roleName: string
  email: string
  password: string
  name: string
  token: string
  tenantId: string
  organizationId: string
}

type ActorRegistry = {
  superadminToken: string
  tenantId: string
  organizationId: string
  userIds: string[]
  roleIds: string[]
}

async function createActorRegistry(request: APIRequestContext): Promise<ActorRegistry> {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  expect(tenantId.length > 0, 'Tenant id must be resolved from admin token').toBe(true)
  expect(organizationId.length > 0, 'Organization id must be resolved from admin token').toBe(true)
  return { superadminToken, tenantId, organizationId, userIds: [], roleIds: [] }
}

async function createTenantBoundActor(
  request: APIRequestContext,
  registry: ActorRegistry,
  input: { label: string; features: string[] },
): Promise<TenantBoundActor> {
  const { tenantId, organizationId, superadminToken } = registry

  const stamp = randomUUID().slice(0, 12)
  const roleName = `qa-totp-${input.label}-${stamp}`
  const email = `${roleName}@acme.com`
  const password = `QaValid1!${stamp}`
  const name = `QA ${input.label} ${stamp}`

  const roleId = await createRoleFixture(request, superadminToken, {
    name: roleName,
    tenantId,
  })
  registry.roleIds.push(roleId)

  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: input.features,
    organizations: [organizationId],
  })

  const userId = await createScopedUserFixture(request, superadminToken, {
    email,
    password,
    organizationId,
    roles: [roleId],
    name,
  })
  registry.userIds.push(userId)
  registerFixturePassword(userId, password)

  const loginResult = await loginViaApi(request, email, password)
  expect(loginResult.mfa_required).toBeFalsy()
  const claims = getTokenContext(loginResult.token)
  expect(claims.tenantId).toBe(tenantId)
  expect(claims.organizationId).toBe(organizationId)

  return {
    userId,
    roleId,
    roleName,
    email,
    password,
    name,
    token: loginResult.token,
    tenantId,
    organizationId,
  }
}

async function teardownActorRegistry(
  request: APIRequestContext,
  registry: ActorRegistry,
): Promise<void> {
  const failures: string[] = []
  for (const userId of [...registry.userIds].reverse()) {
    clearFixtureCredentials(userId)
    try {
      const response = await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
        token: registry.superadminToken,
      })
      if (response.status() !== 200) {
        failures.push(`DELETE /api/auth/users?id=${userId}: HTTP ${response.status()}`)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(`DELETE /api/auth/users?id=${userId}: ${reason}`)
    }
  }
  for (const roleId of [...registry.roleIds].reverse()) {
    try {
      const response = await apiRequest(request, 'DELETE', `/api/auth/roles?id=${encodeURIComponent(roleId)}`, {
        token: registry.superadminToken,
      })
      if (response.status() !== 200) {
        failures.push(`DELETE /api/auth/roles?id=${roleId}: HTTP ${response.status()}`)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(`DELETE /api/auth/roles?id=${roleId}: ${reason}`)
    }
  }
  registry.userIds.length = 0
  registry.roleIds.length = 0
  expect(failures, 'All created user and role fixtures must be removed cleanly').toEqual([])
}

function normalizeRecordForComparison<T extends Record<string, unknown>>(record: T): T {
  const normalized: Record<string, unknown> = { ...record }
  for (const arrayKey of ['roles', 'roleIds'] as const) {
    const value = normalized[arrayKey]
    if (Array.isArray(value)) {
      normalized[arrayKey] = [...value].sort()
    }
  }
  return normalized as T
}

async function readActorSnapshot(
  request: APIRequestContext,
  adminToken: string,
  actor: Pick<TenantBoundActor, 'userId' | 'token'>,
): Promise<ActorSnapshot> {
  const usersResponse = await apiRequest(
    request,
    'GET',
    `/api/auth/users?id=${encodeURIComponent(actor.userId)}`,
    { token: adminToken },
  )
  expect(usersResponse.status()).toBe(200)
  const usersBody = await readJsonSafe<{ items?: ReturnedUserRecord[] }>(usersResponse)
  const user = usersBody?.items?.find((item) => item.id === actor.userId)
  expect(user, 'User record must be returned by GET /api/auth/users').toBeTruthy()

  const profileResponse = await apiRequest(request, 'GET', '/api/auth/profile', {
    token: actor.token,
  })
  expect(profileResponse.status()).toBe(200)
  const profileBody = await readJsonSafe<UserProfileSnapshot>(profileResponse)
  expect(profileBody, 'Profile record must be returned by GET /api/auth/profile').toBeTruthy()

  return {
    user: normalizeRecordForComparison(user!),
    profile: normalizeRecordForComparison(profileBody!),
  }
}

function stripUpdatedAt<T extends Record<string, unknown>>(record: T): Omit<T, 'updatedAt'> {
  const copy: Record<string, unknown> = { ...record }
  delete copy.updatedAt
  return copy as Omit<T, 'updatedAt'>
}

function assertActorSnapshotUnchanged(
  actual: ActorSnapshot,
  expected: ActorSnapshot,
  options?: { allowUpdatedAtAdvance?: boolean },
): void {
  if (!options?.allowUpdatedAtAdvance) {
    expect(actual).toEqual(expected)
    return
  }
  expect(stripUpdatedAt(actual.user)).toEqual(stripUpdatedAt(expected.user))
  expect(stripUpdatedAt(actual.profile)).toEqual(stripUpdatedAt(expected.profile))
  expect(actual.user.updatedAt).toMatch(ISO_DATE_PATTERN)
  expect(actual.profile.updatedAt).toBe(actual.user.updatedAt)
  if (typeof expected.user.updatedAt === 'string' && typeof actual.user.updatedAt === 'string') {
    expect(Date.parse(actual.user.updatedAt)).toBeGreaterThanOrEqual(Date.parse(expected.user.updatedAt))
  }
}

async function listActorMethods(
  request: APIRequestContext,
  token: string,
): Promise<ReturnedMfaMethod[]> {
  const response = await fetchJson<{ methods: ReturnedMfaMethod[] }>(
    request,
    'GET',
    '/api/security/mfa/methods',
    { token },
  )
  expect(response.status).toBe(200)
  return response.body.methods
}

function assertReturnedMethodFields(
  method: ReturnedMfaMethod,
  expected: {
    type: string
    label: string | null
    expectLastUsed: boolean
    expectTotpTimeStep?: boolean
    expectEmail?: string
    expectCredentialId?: string
  },
): void {
  expect(Object.keys(method).sort()).toEqual([
    'createdAt',
    'id',
    'label',
    'lastUsedAt',
    'providerMetadata',
    'type',
  ])
  expect(method.id).toMatch(UUID_PATTERN)
  expect(method.type).toBe(expected.type)
  expect(method.label).toBe(expected.label)
  expect(method.createdAt).toMatch(ISO_DATE_PATTERN)

  if (expected.expectLastUsed) {
    expect(method.lastUsedAt).toMatch(ISO_DATE_PATTERN)
  } else {
    expect(method.lastUsedAt).toBeNull()
  }

  if (method.providerMetadata !== null) {
    expect(method.providerMetadata).not.toHaveProperty('secret')
    expect(method.providerMetadata).not.toHaveProperty('code')
  }

  if (expected.expectTotpTimeStep) {
    expect(method.providerMetadata).toBeTruthy()
    expect(typeof method.providerMetadata?.lastAcceptedTimeStep).toBe('number')
  }

  if (expected.expectEmail !== undefined) {
    expect(method.providerMetadata).toMatchObject({ email: expected.expectEmail })
  }

  if (expected.expectCredentialId !== undefined) {
    expect(method.providerMetadata).toMatchObject({ credentialId: expected.expectCredentialId })
  }
}

function generateInvalidTotpCode(secret: string): string {
  const now = Date.now()
  const blocked = new Set([
    generateTotpCode(secret, now - 2 * TOTP_STEP_MS),
    generateTotpCode(secret, now - TOTP_STEP_MS),
    generateTotpCode(secret, now),
    generateTotpCode(secret, now + TOTP_STEP_MS),
    generateTotpCode(secret, now + 2 * TOTP_STEP_MS),
  ])
  for (let candidate = 111_111; candidate <= 999_999; candidate += 1) {
    const code = String(candidate).padStart(6, '0')
    if (!blocked.has(code)) return code
  }
  throw new Error('Unable to generate an invalid 6-digit TOTP code')
}

async function obtainPasswordSudoToken(
  request: APIRequestContext,
  actor: Pick<TenantBoundActor, 'token' | 'password'>,
): Promise<string> {
  const challenge = await fetchJson<{ required: boolean; sessionId?: string; method?: string }>(
    request,
    'POST',
    '/api/security/sudo',
    {
      token: actor.token,
      data: { targetIdentifier: 'security.mfa.self.manage' },
    },
  )
  expect(challenge.status).toBe(200)
  expect(challenge.body.required).toBe(true)
  expect(challenge.body.method).toBe('password')
  expect(typeof challenge.body.sessionId).toBe('string')

  const verified = await fetchJson<{ sudoToken: string }>(
    request,
    'POST',
    '/api/security/sudo/verify',
    {
      token: actor.token,
      data: {
        sessionId: challenge.body.sessionId,
        targetIdentifier: 'security.mfa.self.manage',
        methodType: 'password',
        payload: { password: actor.password },
      },
    },
  )
  expect(verified.status).toBe(200)
  expect(typeof verified.body.sudoToken).toBe('string')
  return verified.body.sudoToken
}

function matchesEphemeralEnvironment(baseURL: string | undefined): baseURL is string {
  const databaseUrl = process.env.DATABASE_URL
  if (process.env.OM_INTEGRATION_TEST !== 'true' || !baseURL || !databaseUrl) return false
  try {
    const appRoot = process.env.OM_TEST_APP_ROOT || process.cwd()
    const state: { status?: unknown; baseUrl?: unknown; databaseUrl?: unknown } = JSON.parse(
      readFileSync(join(appRoot, '.ai', 'qa', 'ephemeral-env.json'), 'utf8'),
    )
    return state?.status === 'running' && state.baseUrl === baseURL && state.databaseUrl === databaseUrl
  } catch {
    return false
  }
}

function readSetupTokenSecretFromEnv(): string | null {
  for (const key of ['OM_SECURITY_MFA_SETUP_SECRET', 'AUTH_JWT_SECRET', 'AUTH_SECRET', 'JWT_SECRET'] as const) {
    const value = process.env[key]?.trim()
    if (value) return value
  }
  return null
}

function buildExpiredSetupToken(
  originalSetupId: string,
  expectedUserId: string,
  expectedSecret: string,
  signingSecret: string,
): string {
  const parts = originalSetupId.split('.')
  expect(parts).toHaveLength(2)
  const decoded = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
    u: string
    s: string
    c: number
  }
  expect(decoded.u).toBe(expectedUserId)
  expect(decoded.s).toBe(expectedSecret)
  expect(typeof decoded.c).toBe('number')

  const expiredPayload = {
    u: decoded.u,
    s: decoded.s,
    c: decoded.c - TOTP_SETUP_TTL_MS - 5_000,
  }
  const encodedPayload = Buffer.from(JSON.stringify(expiredPayload)).toString('base64url')
  const signature = createHmac('sha256', signingSecret)
    .update(encodedPayload)
    .digest('base64url')
  return `${encodedPayload}.${signature}`
}

async function awaitResponseResolvingSudo(
  page: Page,
  responsePromise: Promise<Response>,
  copy: LocaleCopy,
  credentials: { password?: string; totpCode?: string },
): Promise<Response> {
  const dialog = page.getByRole('dialog', { name: copy.sudoModalTitle })
  const outcome = await Promise.race([
    responsePromise.then((response) => ({ kind: 'response' as const, response })),
    dialog.waitFor({ state: 'visible' }).then(() => ({ kind: 'sudo' as const })),
  ])
  if (outcome.kind === 'response') {
    return outcome.response
  }

  const passwordInput = dialog.locator('#sudo-password')
  if (await passwordInput.isVisible().catch(() => false)) {
    if (!credentials.password) throw new Error('Password sudo challenge appeared without password credential')
    await passwordInput.fill(credentials.password)
    await dialog.getByRole('button', { name: copy.sudoVerifyAction, exact: true }).click()
  } else {
    const totpInput = dialog.locator('#totp-code')
    await expect(totpInput).toBeVisible()
    if (!credentials.totpCode) throw new Error('MFA sudo challenge appeared without TOTP credential')
    await totpInput.fill(credentials.totpCode)
    await dialog.getByRole('button', { name: copy.sudoVerifyAction, exact: true }).click()
  }
  await expect(dialog).toBeHidden()
  return responsePromise
}

function isTotpProviderPut(response: Response): boolean {
  return new URL(response.url()).pathname === '/api/security/mfa/provider/totp'
    && response.request().method() === 'PUT'
}

type TotpSetupTracker = {
  readonly inFlight: number
  readonly completedCount: number
  dispose: () => void
}

function createTotpSetupTracker(page: Page): TotpSetupTracker {
  let inFlight = 0
  let completedCount = 0

  const isTotpSetupPost = (url: string, method: string): boolean => {
    try {
      return method === 'POST' && new URL(url).pathname === '/api/security/mfa/provider/totp'
    } catch {
      return false
    }
  }

  const onRequest = (req: { url: () => string; method: () => string }) => {
    if (isTotpSetupPost(req.url(), req.method())) {
      inFlight += 1
    }
  }

  const onRequestFinished = (req: { url: () => string; method: () => string }) => {
    if (isTotpSetupPost(req.url(), req.method())) {
      inFlight = Math.max(0, inFlight - 1)
      completedCount += 1
    }
  }

  const onRequestFailed = (req: { url: () => string; method: () => string }) => {
    if (isTotpSetupPost(req.url(), req.method())) {
      inFlight = Math.max(0, inFlight - 1)
    }
  }

  page.on('request', onRequest)
  page.on('requestfinished', onRequestFinished)
  page.on('requestfailed', onRequestFailed)

  return {
    get inFlight() {
      return inFlight
    },
    get completedCount() {
      return completedCount
    },
    dispose() {
      page.off('request', onRequest)
      page.off('requestfinished', onRequestFinished)
      page.off('requestfailed', onRequestFailed)
    },
  }
}

async function readActiveManualTotpSecret(
  page: Page,
  copy: LocaleCopy,
  tracker: TotpSetupTracker,
  afterCompletedCount: number,
): Promise<string> {
  await expect(page.getByRole('img', { name: copy.qrAlt, exact: true })).toBeVisible()
  const showManualButton = page.getByRole('button', { name: copy.showManual, exact: true })
  const secretCode = page.locator('section code').first()
  let stableSecret = ''
  let stableCompletedCount = -1

  await expect.poll(async () => {
    if (tracker.completedCount <= afterCompletedCount || tracker.inFlight > 0) {
      stableSecret = ''
      stableCompletedCount = -1
      return false
    }
    const countBeforeRead = tracker.completedCount
    if (await showManualButton.isVisible().catch(() => false)) {
      await showManualButton.click()
    }
    const text = (await secretCode.textContent().catch(() => ''))?.trim() ?? ''
    if (
      tracker.inFlight > 0
      || tracker.completedCount !== countBeforeRead
      || !/^[A-Z2-7]{16,}$/.test(text)
    ) {
      stableSecret = ''
      stableCompletedCount = -1
      return false
    }
    if (text === stableSecret && countBeforeRead === stableCompletedCount) return true
    stableSecret = text
    stableCompletedCount = countBeforeRead
    return false
  }, { intervals: [150, 250, 250, 500], timeout: 10_000 }).toBe(true)

  await page.getByRole('button', { name: copy.hideManual, exact: true }).click()
  await expect(secretCode).toBeHidden()
  return stableSecret
}

test.describe('TC-SEC-025: Localized TOTP setup errors, retry, negative controls, and MFA lifecycle (#10105)', () => {
  for (const localeCode of ['en', 'pl'] as const) {
    const copy = LOCALE_COPY[localeCode]

    test(`wrong-code 400 renders translated alert without activation, valid retry succeeds, and login MFA challenge is localized (${localeCode})`, async ({
      request,
      page,
      browser,
      baseURL,
    }) => {
      const resolvedBaseUrl = baseURL ?? BASE_URL
      const registry = await createActorRegistry(request)
      const { superadminToken } = registry
      const totpSetupTracker = createTotpSetupTracker(page)
      let loginContext: Awaited<ReturnType<typeof browser.newContext>> | null = null

      try {
        const manager = await createTenantBoundActor(request, registry, {
          label: `totp-ui-${localeCode}`,
          features: ['security.profile.view', 'security.mfa.manage'],
        })
        const initialSnapshot = await readActorSnapshot(request, superadminToken, manager)
        expect(await listActorMethods(request, manager.token)).toEqual([])

        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })

        const setupCountBeforeGoto = totpSetupTracker.completedCount
        await page.goto('/backend/profile/security/mfa/totp')

        await expect(page.getByRole('link', { name: copy.backToList, exact: true })).toBeVisible()
        await expect(page.getByRole('heading', { level: 1, name: copy.totpTitle, exact: true })).toBeVisible()
        await expect(page.getByText(copy.methodsDescription, { exact: true })).toBeVisible()
        await expect(page.getByRole('heading', { name: copy.scanTitle, exact: true })).toBeVisible()
        await expect(page.getByText(copy.manualHint, { exact: true })).toBeVisible()
        await expect(page.getByRole('heading', { name: copy.verifyTitle, exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: copy.cancelAction, exact: true })).toBeVisible()

        const setupSecret = await readActiveManualTotpSecret(page, copy, totpSetupTracker, setupCountBeforeGoto)

        const pageText = await page.locator('main').innerText()
        expect(pageText).not.toContain('security.profile.mfa.')
        expect(pageText).not.toContain('ui.actions.')

        const codeInput = page.getByPlaceholder(copy.codePlaceholder, { exact: true })
        const saveButton = page.getByRole('button', { name: copy.saveAction, exact: true })
        const wrongCode = generateInvalidTotpCode(setupSecret)

        await codeInput.fill(wrongCode)
        const firstWrongPutPromise = page.waitForResponse(
          (response) => isTotpProviderPut(response) && response.status() !== 403,
        )
        await saveButton.click()
        const firstWrongPut = await awaitResponseResolvingSudo(page, firstWrongPutPromise, copy, {
          password: manager.password,
        })
        expect(firstWrongPut.status()).toBe(400)
        expect(await firstWrongPut.json()).toEqual({ error: copy.invalidTotpCodeError })

        const errorAlert = page.locator('section p[role="alert"]')
        await expect(errorAlert).toBeVisible()
        await expect(errorAlert).toHaveText(copy.invalidTotpCodeError)
        expect(await listActorMethods(request, manager.token)).toEqual([])
        expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)

        const repeatWrongPutPromise = page.waitForResponse(
          (response) => isTotpProviderPut(response) && response.status() !== 403,
        )
        await saveButton.click()
        const repeatWrongPut = await repeatWrongPutPromise
        expect(repeatWrongPut.status()).toBe(400)
        expect(await repeatWrongPut.json()).toEqual({ error: copy.invalidTotpCodeError })
        await expect(errorAlert).toHaveText(copy.invalidTotpCodeError)
        expect(await listActorMethods(request, manager.token)).toEqual([])

        await codeInput.fill(generateTotpCode(setupSecret))
        const validPutPromise = page.waitForResponse(
          (response) => isTotpProviderPut(response) && response.status() !== 403,
        )
        await saveButton.click()
        const validPut = await validPutPromise
        expect(validPut.status()).toBe(200)
        expect(await validPut.json()).toEqual({ ok: true })

        await expect(page.getByText(copy.configuredBadge, { exact: true })).toBeVisible()
        await expect(errorAlert).toBeHidden()
        await expect(page.getByText(copy.registeredLessThanMinute)).toBeVisible()
        if (localeCode === 'pl') {
          await expect(page.locator('article')).not.toContainText('ago')
        }

        await page.reload()
        await expect(page.getByRole('heading', { level: 1, name: copy.totpTitle, exact: true })).toBeVisible()
        await expect(page.getByText(copy.configuredBadge, { exact: true })).toBeVisible()
        await expect(page.getByText(copy.registeredLessThanMinute)).toBeVisible()
        await expect(errorAlert).toBeHidden()

        const methodsAfterEnroll = await listActorMethods(request, manager.token)
        expect(methodsAfterEnroll).toHaveLength(1)
        const enrolledMethod = methodsAfterEnroll[0]!
        assertReturnedMethodFields(enrolledMethod, {
          type: 'totp',
          label: null,
          expectLastUsed: false,
          expectTotpTimeStep: true,
        })
        expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)

        loginContext = await browser.newContext({ baseURL: resolvedBaseUrl })
        const loginPage = await loginContext.newPage()
        await acknowledgeGlobalNotices(loginPage, resolvedBaseUrl)
        await loginContext.addCookies([{ name: 'locale', value: localeCode, url: resolvedBaseUrl, sameSite: 'Lax' }])
        await loginPage.goto('/login')
        await loginPage.waitForSelector('form[data-auth-ready="1"]', { state: 'visible' })
        await loginPage.getByLabel('Email', { exact: true }).fill(manager.email)
        await loginPage.getByLabel(copy.loginPasswordLabel, { exact: true }).fill(manager.password)
        const loginResponsePromise = loginPage.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/auth/login' && response.request().method() === 'POST',
        )
        await loginPage.getByRole('button', { name: copy.loginSubmitAction, exact: true }).click()
        const loginResponse = await loginResponsePromise
        expect(loginResponse.status()).toBe(200)
        expect(await loginResponse.json()).toMatchObject({
          ok: true,
          mfa_required: true,
          challenge_id: expect.any(String),
        })

        const challengePanel = loginPage.getByTestId('security-mfa-challenge-panel')
        await expect(challengePanel).toBeVisible()
        await expect(challengePanel.getByRole('heading', { name: copy.loginMfaHeading, exact: true })).toBeVisible()
        await expect(challengePanel.getByText(copy.loginMfaDescription, { exact: true })).toBeVisible()
        const challengeCodeInput = challengePanel.getByLabel(copy.loginMfaCodeLabel, { exact: true })
        await expect(challengeCodeInput).toBeVisible()
        const moreOptionsButton = challengePanel.getByRole('button', { name: copy.loginMfaMoreOptions, exact: true })
        await expect(moreOptionsButton).toBeVisible()
        const recoveryOptionButton = challengePanel.getByRole('button', {
          name: copy.loginMfaRecoveryOption,
          exact: true,
        })
        await expect(recoveryOptionButton).toBeHidden()
        await moreOptionsButton.click()
        await expect(recoveryOptionButton).toBeVisible()
        const challengeText = await challengePanel.innerText()
        expect(challengeText).not.toContain('security.login.mfaChallenge.')
        await moreOptionsButton.click()
        await expect(recoveryOptionButton).toBeHidden()

        const verifyResponsePromise = loginPage.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/security/mfa/verify' && response.request().method() === 'POST',
        )
        await challengeCodeInput.fill(generateNextTotpCode(setupSecret))
        await challengePanel.getByRole('button', { name: copy.loginMfaVerifyAction, exact: true }).click()
        const verifyResponse = await verifyResponsePromise
        expect(verifyResponse.status()).toBe(200)
        await expect(loginPage).toHaveURL(/\/backend(?:[/?#]|$)/)

        const methodsAfterLogin = await listActorMethods(request, manager.token)
        expect(methodsAfterLogin).toHaveLength(1)
        const verifiedMethod = methodsAfterLogin[0]!
        assertReturnedMethodFields(verifiedMethod, {
          type: 'totp',
          label: null,
          expectLastUsed: true,
          expectTotpTimeStep: true,
        })
        expect(verifiedMethod.id).toBe(enrolledMethod.id)
        expect(verifiedMethod.createdAt).toBe(enrolledMethod.createdAt)
        assertActorSnapshotUnchanged(
          await readActorSnapshot(request, superadminToken, manager),
          initialSnapshot,
          { allowUpdatedAtAdvance: true },
        )
      } finally {
        totpSetupTracker.dispose()
        await loginContext?.close().catch(() => undefined)
        await teardownActorRegistry(request, registry)
      }
    })
  }

  test('removal supports Escape cancel and Ctrl+Enter confirm, repeated deletion returns 404, and re-enrollment produces exactly one method', async ({
    request,
    page,
    baseURL,
  }) => {
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const registry = await createActorRegistry(request)
    const { superadminToken } = registry
    const totpSetupTracker = createTotpSetupTracker(page)
    const copy = LOCALE_COPY.en

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'totp-lifecycle',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const initialSnapshot = await readActorSnapshot(request, superadminToken, manager)
      const firstEnrollment = await enrollTotp(request, manager.token)
      const methodsBeforeRemove = await listActorMethods(request, manager.token)
      expect(methodsBeforeRemove).toHaveLength(1)
      const firstMethod = methodsBeforeRemove[0]!
      assertReturnedMethodFields(firstMethod, {
        type: 'totp',
        label: null,
        expectLastUsed: false,
        expectTotpTimeStep: true,
      })

      await setAuthSessionCookies(page, manager.token, {
        baseUrl: resolvedBaseUrl,
        locale: 'en',
      })
      await page.goto('/backend/profile/security/mfa/totp')
      await expect(page.getByText(copy.configuredBadge, { exact: true })).toBeVisible()
      await expect(page.getByText(copy.registeredLessThanMinute)).toBeVisible()

      const deleteButton = page.getByRole('button', { name: copy.deleteAction, exact: true })
      const confirmDialog = page.getByRole('alertdialog', { name: copy.removeDialogTitle })
      await deleteButton.click()
      await expect(confirmDialog).toBeVisible()
      await expect(confirmDialog.getByText(copy.removeDialogTitle, { exact: true })).toBeVisible()
      await expect(confirmDialog.getByText(copy.removeDialogText, { exact: true })).toBeVisible()

      await page.keyboard.press('Escape')
      await expect(confirmDialog).toBeHidden()
      expect(await listActorMethods(request, manager.token)).toEqual(methodsBeforeRemove)
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)

      await deleteButton.click()
      await expect(confirmDialog).toBeVisible()
      const setupCountBeforeDelete = totpSetupTracker.completedCount
      const deleteResponsePromise = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/security/mfa/methods/${firstMethod.id}`
          && response.request().method() === 'DELETE'
          && response.status() !== 403,
      )
      await page.keyboard.press('Control+Enter')
      await expect(confirmDialog).toBeHidden()
      const deleteResponse = await awaitResponseResolvingSudo(page, deleteResponsePromise, copy, {
        totpCode: generateNextTotpCode(firstEnrollment.secret),
      })
      expect(deleteResponse.status()).toBe(200)
      expect(await deleteResponse.json()).toEqual({ ok: true })
      expect(await listActorMethods(request, manager.token)).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)

      const sudoTokenForRepeatDelete = await obtainPasswordSudoToken(request, manager)
      for (const localeCode of ['en', 'pl'] as const) {
        const repeatedDelete = await fetchJson<{ error?: string }>(
          request,
          'DELETE',
          `/api/security/mfa/methods/${firstMethod.id}`,
          {
            token: manager.token,
            headers: {
              'x-sudo-token': sudoTokenForRepeatDelete,
              cookie: `locale=${localeCode}`,
            },
          },
        )
        expect(repeatedDelete.status).toBe(404)
        expect(repeatedDelete.body).toEqual({ error: LOCALE_COPY[localeCode].methodNotFoundError })
      }
      expect(await listActorMethods(request, manager.token)).toEqual([])

      const secondSecret = await readActiveManualTotpSecret(page, copy, totpSetupTracker, setupCountBeforeDelete)

      const codeInput = page.getByPlaceholder(copy.codePlaceholder, { exact: true })
      await expect(codeInput).toBeVisible()
      await codeInput.fill(generateTotpCode(secondSecret))
      const reenrollPutPromise = page.waitForResponse(
        (response) => isTotpProviderPut(response) && response.status() !== 403,
      )
      await page.getByRole('button', { name: copy.saveAction, exact: true }).click()
      const reenrollPut = await awaitResponseResolvingSudo(page, reenrollPutPromise, copy, {
        password: manager.password,
      })
      expect(reenrollPut.status()).toBe(200)
      expect(await reenrollPut.json()).toEqual({ ok: true })

      await expect(page.getByText(copy.configuredBadge, { exact: true })).toBeVisible()
      const methodsAfterReenroll = await listActorMethods(request, manager.token)
      expect(methodsAfterReenroll).toHaveLength(1)
      const secondMethod = methodsAfterReenroll[0]!
      expect(secondMethod.id).not.toBe(firstMethod.id)
      assertReturnedMethodFields(secondMethod, {
        type: 'totp',
        label: null,
        expectLastUsed: false,
        expectTotpTimeStep: true,
      })
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)
    } finally {
      totpSetupTracker.dispose()
      await teardownActorRegistry(request, registry)
    }
  })

  test('missing 404, cross-user 404, and denied 403/401 controls leave no active method or unrelated user mutation', async ({
    request,
    page,
    baseURL,
  }) => {
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const registry = await createActorRegistry(request)
    const { superadminToken } = registry

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'totp-neg-owner',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const otherManager = await createTenantBoundActor(request, registry, {
        label: 'totp-neg-other',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const noFeatureActor = await createTenantBoundActor(request, registry, {
        label: 'totp-neg-nofeat',
        features: [],
      })

      const managerInitial = await readActorSnapshot(request, superadminToken, manager)
      const otherInitial = await readActorSnapshot(request, superadminToken, otherManager)
      const noFeatureInitial = await readActorSnapshot(request, superadminToken, noFeatureActor)

      const managerSudoToken = await obtainPasswordSudoToken(request, manager)

      for (const localeCode of ['en', 'pl'] as const) {
        const missingResponse = await fetchJson<{ error?: string }>(
          request,
          'PUT',
          '/api/security/mfa/provider/totp',
          {
            token: manager.token,
            headers: {
              'x-sudo-token': managerSudoToken,
              cookie: `locale=${localeCode}`,
            },
            data: {
              setupId: `missing-setup-${randomUUID()}`,
              payload: { code: '123456' },
            },
          },
        )
        expect(missingResponse.status).toBe(404)
        expect(missingResponse.body).toEqual({ error: LOCALE_COPY[localeCode].missingSetupError })
      }
      expect(await listActorMethods(request, manager.token)).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(managerInitial)

      const otherSetup = await fetchJson<{ setupId: string; clientData?: { secret?: string } }>(
        request,
        'POST',
        '/api/security/mfa/provider/totp',
        { token: otherManager.token, data: {} },
      )
      expect(otherSetup.status).toBe(200)
      const otherSecret = otherSetup.body.clientData?.secret
      expect(typeof otherSecret).toBe('string')

      for (const localeCode of ['en', 'pl'] as const) {
        const crossUserConfirm = await fetchJson<{ error?: string }>(
          request,
          'PUT',
          '/api/security/mfa/provider/totp',
          {
            token: manager.token,
            headers: {
              'x-sudo-token': managerSudoToken,
              cookie: `locale=${localeCode}`,
            },
            data: {
              setupId: otherSetup.body.setupId,
              payload: { code: generateTotpCode(otherSecret!) },
            },
          },
        )
        expect(crossUserConfirm.status).toBe(404)
        expect(crossUserConfirm.body).toEqual({ error: LOCALE_COPY[localeCode].missingSetupError })
      }
      expect(await listActorMethods(request, manager.token)).toEqual([])
      expect(await listActorMethods(request, otherManager.token)).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(managerInitial)
      expect(await readActorSnapshot(request, superadminToken, otherManager)).toEqual(otherInitial)

      const otherSudoToken = await obtainPasswordSudoToken(request, otherManager)
      const ownerConfirmAfterCrossUser = await fetchJson<{ ok?: boolean }>(
        request,
        'PUT',
        '/api/security/mfa/provider/totp',
        {
          token: otherManager.token,
          headers: { 'x-sudo-token': otherSudoToken },
          data: {
            setupId: otherSetup.body.setupId,
            payload: { code: generateTotpCode(otherSecret!) },
          },
        },
      )
      expect(ownerConfirmAfterCrossUser.status).toBe(200)
      expect(ownerConfirmAfterCrossUser.body).toEqual({ ok: true })
      const otherMethods = await listActorMethods(request, otherManager.token)
      expect(otherMethods).toHaveLength(1)
      assertReturnedMethodFields(otherMethods[0]!, {
        type: 'totp',
        label: null,
        expectLastUsed: false,
        expectTotpTimeStep: true,
      })

      const deniedPost = await apiRequest(request, 'POST', '/api/security/mfa/provider/totp', {
        token: noFeatureActor.token,
        data: {},
      })
      expect(deniedPost.status()).toBe(403)
      expect(await readJsonSafe<{ error?: string }>(deniedPost)).toEqual({ error: 'Forbidden' })

      const deniedPut = await apiRequest(request, 'PUT', '/api/security/mfa/provider/totp', {
        token: noFeatureActor.token,
        data: { setupId: otherSetup.body.setupId, payload: { code: '123456' } },
      })
      expect(deniedPut.status()).toBe(403)
      expect(await readJsonSafe<{ error?: string }>(deniedPut)).toEqual({ error: 'Forbidden' })

      const deniedDelete = await apiRequest(
        request,
        'DELETE',
        `/api/security/mfa/methods/${otherMethods[0]!.id}`,
        { token: noFeatureActor.token },
      )
      expect(deniedDelete.status()).toBe(403)
      const deniedDeleteBody = await readJsonSafe<{ error?: string }>(deniedDelete)
      expect(deniedDeleteBody?.error).toBe('Forbidden')

      const noFeatureMfaStatus = await fetchJson<{ enrolled: boolean; methods: unknown[] }>(
        request,
        'GET',
        `/api/security/users/${noFeatureActor.userId}/mfa/status`,
        { token: superadminToken },
      )
      expect(noFeatureMfaStatus.status).toBe(200)
      expect(noFeatureMfaStatus.body.enrolled).toBe(false)
      expect(noFeatureMfaStatus.body.methods).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, noFeatureActor)).toEqual(noFeatureInitial)
      expect(await listActorMethods(request, otherManager.token)).toEqual(otherMethods)

      await withCredentialIsolatedRequest(async (anonymousRequest) => {
        const unauthPost = await anonymousRequest.post('/api/security/mfa/provider/totp', { data: {} })
        expect(unauthPost.status()).toBe(401)
        const unauthPut = await anonymousRequest.put('/api/security/mfa/provider/totp', {
          data: { setupId: otherSetup.body.setupId, payload: { code: '123456' } },
        })
        expect(unauthPut.status()).toBe(401)
        const unauthDelete = await anonymousRequest.delete(`/api/security/mfa/methods/${otherMethods[0]!.id}`)
        expect(unauthDelete.status()).toBe(401)
      })

      for (const localeCode of ['en', 'pl'] as const) {
        await setAuthSessionCookies(page, noFeatureActor.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })
        await page.goto('/backend/profile/security/mfa/totp')
        await expect(page.getByText(LOCALE_COPY[localeCode].accessDeniedTitle, { exact: true })).toBeVisible()
        await expect(page.getByPlaceholder(LOCALE_COPY[localeCode].codePlaceholder)).toHaveCount(0)
      }
      expect(await readActorSnapshot(request, superadminToken, noFeatureActor)).toEqual(noFeatureInitial)
    } finally {
      await teardownActorRegistry(request, registry)
    }
  })

  test('natural expiry 400 and provider-missing 404 reject localized requests without activating a method', async ({
    request,
    baseURL,
  }) => {
    const setupTokenSecret = readSetupTokenSecretFromEnv()
    if (!matchesEphemeralEnvironment(baseURL) || !setupTokenSecret) {
      test.skip(
        true,
        'Requires the ephemeral integration runtime with shared DATABASE_URL and MFA setup signing secret.',
      )
      return
    }

    const registry = await createActorRegistry(request)
    const { superadminToken } = registry

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'totp-expiry',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const initialSnapshot = await readActorSnapshot(request, superadminToken, manager)
      const sudoToken = await obtainPasswordSudoToken(request, manager)

      const pendingSetup = await fetchJson<{ setupId: string; clientData?: { secret?: string } }>(
        request,
        'POST',
        '/api/security/mfa/provider/totp',
        { token: manager.token, data: {} },
      )
      expect(pendingSetup.status).toBe(200)
      const setupSecret = pendingSetup.body.clientData?.secret
      expect(typeof setupSecret).toBe('string')

      const expiredSetupId = buildExpiredSetupToken(
        pendingSetup.body.setupId,
        manager.userId,
        setupSecret!,
        setupTokenSecret,
      )
      await withClient(async (client) => {
        const updated = await client.query(
          `update user_mfa_methods
              set secret = $1, secret_hash = null
            where user_id = $2
              and type = 'totp'
              and is_active = false
              and deleted_at is null`,
          [expiredSetupId, manager.userId],
        )
        expect(updated.rowCount, 'Pending TOTP row must exist in disposable database').toBe(1)
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const expiredResponse = await fetchJson<{ error?: string }>(
          request,
          'PUT',
          '/api/security/mfa/provider/totp',
          {
            token: manager.token,
            headers: {
              'x-sudo-token': sudoToken,
              cookie: `locale=${localeCode}`,
            },
            data: {
              setupId: expiredSetupId,
              payload: { code: generateTotpCode(setupSecret!) },
            },
          },
        )
        expect(expiredResponse.status).toBe(400)
        expect(expiredResponse.body).toEqual({ error: LOCALE_COPY[localeCode].expiredTotpSetupError })
      }
      expect(await listActorMethods(request, manager.token)).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)

      const invalidProviderSetupId = `tampered.${randomUUID()}`
      await withClient(async (client) => {
        const updated = await client.query(
          `update user_mfa_methods
              set secret = $1, secret_hash = null
            where user_id = $2
              and type = 'totp'
              and is_active = false
              and deleted_at is null`,
          [invalidProviderSetupId, manager.userId],
        )
        expect(updated.rowCount).toBe(1)
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const providerMissingResponse = await fetchJson<{ error?: string }>(
          request,
          'PUT',
          '/api/security/mfa/provider/totp',
          {
            token: manager.token,
            headers: {
              'x-sudo-token': sudoToken,
              cookie: `locale=${localeCode}`,
            },
            data: {
              setupId: invalidProviderSetupId,
              payload: { code: generateTotpCode(setupSecret!) },
            },
          },
        )
        expect(providerMissingResponse.status).toBe(404)
        expect(providerMissingResponse.body).toEqual({ error: LOCALE_COPY[localeCode].missingTotpSetupError })
      }
      expect(await listActorMethods(request, manager.token)).toEqual([])
      expect(await readActorSnapshot(request, superadminToken, manager)).toEqual(initialSnapshot)
    } finally {
      await teardownActorRegistry(request, registry)
    }
  })

  test('populated passkey registration and last-used timestamps render in EN and PL', async ({
    request,
    page,
    browserName,
    baseURL,
  }) => {
    test.skip(
      browserName !== 'chromium',
      'Passkey virtual authenticator registration requires Chromium CDP WebAuthn support.',
    )

    const resolvedBaseUrl = new URL(baseURL ?? BASE_URL)
    if (resolvedBaseUrl.hostname === '127.0.0.1') {
      resolvedBaseUrl.hostname = 'localhost'
    }
    const registry = await createActorRegistry(request)
    const { superadminToken } = registry
    let removeAuthenticator: (() => Promise<void>) | undefined

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'passkey-times',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const initialSnapshot = await readActorSnapshot(request, superadminToken, manager)
      await setAuthSessionCookies(page, manager.token, {
        baseUrl: resolvedBaseUrl.origin,
        locale: 'en',
      })
      await page.goto(new URL('/backend/profile/security/mfa/passkey', resolvedBaseUrl).href)
      removeAuthenticator = await createPasskeyAuthenticator(page)

      const label = 'QA Primary Key'
      const enrolled = await enrollPasskey(request, manager.token, page, label)
      const methodsBeforeLogin = await listActorMethods(request, manager.token)
      expect(methodsBeforeLogin).toHaveLength(1)
      assertReturnedMethodFields(methodsBeforeLogin[0]!, {
        type: 'passkey',
        label,
        expectLastUsed: false,
        expectCredentialId: enrolled.credentialId,
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const copy = LOCALE_COPY[localeCode]
        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl.origin,
          locale: localeCode,
        })
        await page.goto(new URL('/backend/profile/security/mfa/passkey', resolvedBaseUrl).href)
        const methodArticle = page.locator('article', { hasText: label })
        await expect(methodArticle).toBeVisible()
        await expect(methodArticle).toContainText(copy.registeredLessThanMinute)
        await expect(methodArticle).toContainText(copy.lastUsedNever)
      }

      const pendingLogin = await loginViaApi(request, manager.email, manager.password)
      expect(pendingLogin.mfa_required).toBe(true)
      const verified = await verifyPasskeyChallenge(
        request,
        pendingLogin.token,
        pendingLogin.challenge_id as string,
        new Map([[enrolled.credentialId, page]]),
      )
      expect(verified.status).toBe(200)
      expect(verified.body.ok).toBe(true)

      const methodsAfterLogin = await listActorMethods(request, manager.token)
      expect(methodsAfterLogin).toHaveLength(1)
      assertReturnedMethodFields(methodsAfterLogin[0]!, {
        type: 'passkey',
        label,
        expectLastUsed: true,
        expectCredentialId: enrolled.credentialId,
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const copy = LOCALE_COPY[localeCode]
        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl.origin,
          locale: localeCode,
        })
        await page.goto(new URL('/backend/profile/security/mfa/passkey', resolvedBaseUrl).href)
        const methodArticle = page.locator('article', { hasText: label })
        await expect(methodArticle).toBeVisible()
        await expect(methodArticle).toContainText(copy.registeredLessThanMinute)
        await expect(methodArticle).toContainText(copy.lastUsedLessThanMinute)
        await expect(methodArticle).not.toContainText(copy.lastUsedNever)
        if (localeCode === 'pl') {
          await expect(methodArticle).not.toContainText('ago')
        }
      }
      assertActorSnapshotUnchanged(
        await readActorSnapshot(request, superadminToken, manager),
        initialSnapshot,
        { allowUpdatedAtAdvance: true },
      )
    } finally {
      await removeAuthenticator?.().catch(() => undefined)
      await teardownActorRegistry(request, registry)
    }
  })

  test('populated Email OTP never-used and post-login last-used timestamps render in EN and PL', async ({
    request,
    page,
    baseURL,
  }) => {
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const registry = await createActorRegistry(request)
    const { superadminToken } = registry

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'email-otp-times',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const initialSnapshot = await readActorSnapshot(request, superadminToken, manager)
      await enrollOtpEmail(request, manager.token)

      const methodsBeforeLogin = await listActorMethods(request, manager.token)
      expect(methodsBeforeLogin).toHaveLength(1)
      assertReturnedMethodFields(methodsBeforeLogin[0]!, {
        type: 'otp_email',
        label: 'Email OTP',
        expectLastUsed: false,
        expectEmail: manager.email,
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const copy = LOCALE_COPY[localeCode]
        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })
        await page.goto('/backend/profile/security/mfa/otp_email')
        const methodArticle = page.locator('article', { hasText: manager.email })
        await expect(methodArticle).toBeVisible()
        await expect(methodArticle).toContainText(copy.lastUsedNever)
      }

      const pendingLogin = await loginViaApi(request, manager.email, manager.password)
      expect(pendingLogin.mfa_required).toBe(true)
      const prepared = await prepareOtpEmailChallenge(
        request,
        pendingLogin.token,
        pendingLogin.challenge_id as string,
      )
      test.skip(
        prepared.status === 500,
        prepared.error ?? 'Email OTP challenge delivery is unavailable in this environment; post-use timestamp remains unexercised.',
      )
      expect(prepared.status).toBe(200)
      expect(typeof prepared.code).toBe('string')

      const verified = await fetchJson<{ ok?: boolean }>(
        request,
        'POST',
        '/api/security/mfa/verify',
        {
          token: pendingLogin.token,
          data: {
            challengeId: pendingLogin.challenge_id,
            methodType: 'otp_email',
            payload: { code: prepared.code },
          },
        },
      )
      expect(verified.status).toBe(200)
      expect(verified.body.ok).toBe(true)

      const methodsAfterLogin = await listActorMethods(request, manager.token)
      expect(methodsAfterLogin).toHaveLength(1)
      assertReturnedMethodFields(methodsAfterLogin[0]!, {
        type: 'otp_email',
        label: 'Email OTP',
        expectLastUsed: true,
        expectEmail: manager.email,
      })

      for (const localeCode of ['en', 'pl'] as const) {
        const copy = LOCALE_COPY[localeCode]
        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })
        await page.goto('/backend/profile/security/mfa/otp_email')
        const methodArticle = page.locator('article', { hasText: manager.email })
        await expect(methodArticle).toBeVisible()
        await expect(methodArticle).toContainText(copy.lastUsedLessThanMinute)
        await expect(methodArticle).not.toContainText(copy.lastUsedNever)
        if (localeCode === 'pl') {
          await expect(methodArticle).not.toContainText('ago')
        }
      }
      assertActorSnapshotUnchanged(
        await readActorSnapshot(request, superadminToken, manager),
        initialSnapshot,
        { allowUpdatedAtAdvance: true },
      )
    } finally {
      await teardownActorRegistry(request, registry)
    }
  })

  test('configured custom-provider fallback renders provider label in EN and PL when registered', async ({
    request,
    page,
    baseURL,
  }) => {
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const registry = await createActorRegistry(request)

    try {
      const manager = await createTenantBoundActor(request, registry, {
        label: 'custom-provider',
        features: ['security.profile.view', 'security.mfa.manage'],
      })
      const providerTypes = await getBuiltInProviders(request, manager.token)
      const customProviderTypes = getCustomProviderTypes(providerTypes)
      test.skip(
        customProviderTypes.length === 0,
        'No custom MFA provider is registered in this app; custom-provider fallback remains explicitly unexercised.',
      )

      const providersResponse = await fetchJson<{ providers: Array<{ type: string; label: string }> }>(
        request,
        'GET',
        '/api/security/mfa/providers',
        { token: manager.token },
      )
      expect(providersResponse.status).toBe(200)
      const customProvider = providersResponse.body.providers.find(
        (provider) => provider.type === customProviderTypes[0],
      )
      expect(customProvider).toBeTruthy()

      for (const localeCode of ['en', 'pl'] as const) {
        await setAuthSessionCookies(page, manager.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })
        await page.goto(`/backend/profile/security/mfa/${encodeURIComponent(customProvider!.type)}`)
        await expect(page.getByRole('heading', { level: 1, name: customProvider!.label, exact: true })).toBeVisible()
      }
    } finally {
      await teardownActorRegistry(request, registry)
    }
  })
})
