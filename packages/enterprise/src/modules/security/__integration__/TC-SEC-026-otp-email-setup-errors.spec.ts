import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture as createScopedUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  clearFixtureCredentials,
  fetchJson,
  loginViaApi,
  registerFixturePassword,
} from './helpers/securityFixtures'

/**
 * TC-SEC-026: Email OTP setup error handling — localized wrong-code error,
 * attempts-exhausted message after 5 failures, and Cancel clearing errors.
 * Source: Issue #14234.
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'

type LocaleCode = 'en' | 'pl'

type LocaleCopy = {
  enableAction: string
  confirmAction: string
  cancelAction: string
  codeLabel: string
  sudoModalTitle: string
  sudoVerifyAction: string
  invalidCodeError: string
  attemptsExhaustedError: string
  sessionNotFoundError: string
  configuredBadge: string
}

const LOCALE_COPY: Record<LocaleCode, LocaleCopy> = {
  en: {
    enableAction: 'Enable email OTP',
    confirmAction: 'Confirm setup',
    cancelAction: 'Cancel',
    codeLabel: 'Verification code',
    sudoModalTitle: 'Confirm sensitive action',
    sudoVerifyAction: 'Verify',
    invalidCodeError: 'Invalid MFA verification code.',
    attemptsExhaustedError: 'Too many failed email OTP verification attempts. Request a new code.',
    sessionNotFoundError: 'Email OTP setup session not found.',
    configuredBadge: 'Configured',
  },
  pl: {
    enableAction: 'Włącz OTP e-mail',
    confirmAction: 'Potwierdź konfigurację',
    cancelAction: 'Anuluj',
    codeLabel: 'Kod weryfikacyjny',
    sudoModalTitle: 'Potwierdź wrażliwą akcję',
    sudoVerifyAction: 'Zweryfikuj',
    invalidCodeError: 'Nieprawidłowy kod weryfikacyjny MFA.',
    attemptsExhaustedError: 'Zbyt wiele nieudanych prób weryfikacji OTP e-mail. Poproś o nowy kod.',
    sessionNotFoundError: 'Nie znaleziono sesji konfiguracji OTP e-mail.',
    configuredBadge: 'Skonfigurowany',
  },
}

type TenantBoundActor = {
  userId: string
  roleId: string
  email: string
  password: string
  token: string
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
  expect(tenantId.length).toBeGreaterThan(0)
  expect(organizationId.length).toBeGreaterThan(0)
  return { superadminToken, tenantId, organizationId, userIds: [], roleIds: [] }
}

async function createTenantBoundActor(
  request: APIRequestContext,
  registry: ActorRegistry,
  label: string,
): Promise<TenantBoundActor> {
  const stamp = randomUUID().slice(0, 12)
  const roleName = `qa-otp-email-${label}-${stamp}`
  const email = `${roleName}@acme.com`
  const password = `QaValid1!${stamp}`

  const roleId = await createRoleFixture(request, registry.superadminToken, {
    name: roleName,
    tenantId: registry.tenantId,
  })
  registry.roleIds.push(roleId)

  await setRoleAclFeatures(request, registry.superadminToken, {
    roleId,
    features: ['security.profile.view', 'security.mfa.manage'],
    organizations: [registry.organizationId],
  })

  const userId = await createScopedUserFixture(request, registry.superadminToken, {
    email,
    password,
    organizationId: registry.organizationId,
    roles: [roleId],
    name: `QA ${label} ${stamp}`,
  })
  registry.userIds.push(userId)
  registerFixturePassword(userId, password)

  const loginResult = await loginViaApi(request, email, password)
  return { userId, roleId, email, password, token: loginResult.token }
}

async function teardownActorRegistry(
  request: APIRequestContext,
  registry: ActorRegistry,
): Promise<void> {
  for (const userId of [...registry.userIds].reverse()) {
    clearFixtureCredentials(userId)
    await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
      token: registry.superadminToken,
    }).catch(() => undefined)
  }
  for (const roleId of [...registry.roleIds].reverse()) {
    await apiRequest(request, 'DELETE', `/api/auth/roles?id=${encodeURIComponent(roleId)}`, {
      token: registry.superadminToken,
    }).catch(() => undefined)
  }
  registry.userIds.length = 0
  registry.roleIds.length = 0
}

function isOtpEmailProviderPut(response: Response): boolean {
  return new URL(response.url()).pathname === '/api/security/mfa/provider/otp_email'
    && response.request().method() === 'PUT'
}

function isOtpEmailProviderPost(response: Response): boolean {
  return new URL(response.url()).pathname === '/api/security/mfa/provider/otp_email'
    && response.request().method() === 'POST'
}

async function submitConfirmResolvingSudo(
  page: Page,
  copy: LocaleCopy,
  password: string,
): Promise<Response> {
  const finalResponsePromise = page.waitForResponse((response) => {
    if (!isOtpEmailProviderPut(response)) return false
    return response.status() !== 403
  })

  await page.getByRole('button', { name: copy.confirmAction, exact: true }).click()

  const dialog = page.getByRole('dialog', { name: copy.sudoModalTitle })
  const outcome = await Promise.race([
    finalResponsePromise.then((response) => ({ kind: 'response' as const, response })),
    dialog.waitFor({ state: 'visible', timeout: 10_000 }).then(() => ({ kind: 'sudo' as const })),
  ])

  if (outcome.kind === 'response') {
    return outcome.response
  }

  const passwordInput = dialog.locator('#sudo-password')
  await expect(passwordInput).toBeVisible()
  await passwordInput.fill(password)
  await dialog.getByRole('button', { name: copy.sudoVerifyAction, exact: true }).click()
  await expect(dialog).toBeHidden()
  return finalResponsePromise
}

async function startEmailOtpSetup(
  page: Page,
  copy: LocaleCopy,
): Promise<{ setupId: string; code?: string }> {
  const postPromise = page.waitForResponse(isOtpEmailProviderPost)
  await page.getByRole('button', { name: copy.enableAction, exact: true }).click()
  const postResponse = await postPromise
  expect(postResponse.status()).toBe(200)
  const payload = (await postResponse.json()) as {
    setupId?: string
    clientData?: { code?: string }
  }
  expect(typeof payload.setupId).toBe('string')
  return {
    setupId: payload.setupId as string,
    code: payload.clientData?.code,
  }
}

test.describe('TC-SEC-026: Email OTP setup wrong code, attempts exhausted, and cancel cleanup (#14234)', () => {
  for (const localeCode of ['pl', 'en'] as const) {
    const copy = LOCALE_COPY[localeCode]

    test(`wrong setup code shows localized MFA error and Cancel clears the error (${localeCode})`, async ({
      request,
      page,
      baseURL,
    }) => {
      const resolvedBaseUrl = baseURL ?? BASE_URL
      const registry = await createActorRegistry(request)

      try {
        const actor = await createTenantBoundActor(request, registry, `cancel-${localeCode}`)
        await setAuthSessionCookies(page, actor.token, {
          baseUrl: resolvedBaseUrl,
          locale: localeCode,
        })

        await page.goto('/backend/profile/security/mfa/otp_email')
        await expect(page.getByRole('button', { name: copy.enableAction, exact: true })).toBeVisible()

        const setup = await startEmailOtpSetup(page, copy)
        const wrongCode = setup.code === '000000' ? '111111' : '000000'

        const codeInput = page.getByLabel(copy.codeLabel, { exact: true })
        await expect(codeInput).toBeVisible()
        await codeInput.fill(wrongCode)

        const confirmResponse = await submitConfirmResolvingSudo(page, copy, actor.password)
        expect(confirmResponse.status()).toBe(400)
        const confirmBody = (await confirmResponse.json()) as { error?: string }
        expect(confirmBody.error).toBe(copy.invalidCodeError)

        await expect(page.getByText(copy.invalidCodeError, { exact: true })).toBeVisible()
        await expect(page.getByText('Nieprawidłowa ładunek.')).toHaveCount(0)
        await expect(codeInput).toBeVisible()

        const methodsAfterWrong = await fetchJson<{ methods: unknown[] }>(
          request,
          'GET',
          '/api/security/mfa/methods',
          { token: actor.token },
        )
        expect(methodsAfterWrong.status).toBe(200)
        expect(methodsAfterWrong.body.methods).toEqual([])

        await page.getByRole('button', { name: copy.cancelAction, exact: true }).click()
        await expect(codeInput).toBeHidden()
        await expect(page.getByText(copy.invalidCodeError, { exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: copy.enableAction, exact: true })).toBeEnabled()
      } finally {
        await teardownActorRegistry(request, registry)
      }
    })
  }

  test('five wrong setup codes show attempts-exhausted message, close the form, and allow requesting a fresh code (pl)', async ({
    request,
    page,
    baseURL,
  }) => {
    test.slow()
    const copy = LOCALE_COPY.pl
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const registry = await createActorRegistry(request)

    try {
      const actor = await createTenantBoundActor(request, registry, 'exhaust-pl')
      await setAuthSessionCookies(page, actor.token, {
        baseUrl: resolvedBaseUrl,
        locale: 'pl',
      })

      await page.goto('/backend/profile/security/mfa/otp_email')
      const firstSetup = await startEmailOtpSetup(page, copy)
      const wrongCode = firstSetup.code === '000000' ? '111111' : '000000'

      const codeInput = page.getByLabel(copy.codeLabel, { exact: true })
      await expect(codeInput).toBeVisible()

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        await codeInput.fill(wrongCode)
        const response = await submitConfirmResolvingSudo(page, copy, actor.password)
        expect(response.status(), `attempt ${attempt} should return 400`).toBe(400)
        const body = (await response.json()) as { error?: string }
        expect(body.error).toBe(copy.invalidCodeError)
        await expect(page.getByText(copy.invalidCodeError, { exact: true })).toBeVisible()
        await expect(codeInput).toBeVisible()
      }

      await codeInput.fill(wrongCode)
      const fifthResponse = await submitConfirmResolvingSudo(page, copy, actor.password)
      expect(fifthResponse.status()).toBe(429)
      const fifthBody = (await fifthResponse.json()) as { error?: string; code?: string }
      expect(fifthBody).toEqual({
        error: copy.attemptsExhaustedError,
        code: 'email_otp_setup_attempts_exhausted',
      })

      await expect(page.getByText(copy.attemptsExhaustedError, { exact: true })).toBeVisible()
      await expect(codeInput).toBeHidden()
      await expect(page.getByRole('button', { name: copy.enableAction, exact: true })).toBeEnabled()

      // The invalidated setup session must no longer accept even the original valid code
      if (firstSetup.code) {
        const replayAfterExhausted = await fetchJson<{ error?: string }>(
          request,
          'PUT',
          '/api/security/mfa/provider/otp_email',
          {
            token: actor.token,
            headers: { cookie: 'locale=pl' },
            data: { setupId: firstSetup.setupId, payload: { code: firstSetup.code } },
          },
        )
        expect(replayAfterExhausted.status).toBe(404)
        expect(replayAfterExhausted.body.error).toBe(copy.sessionNotFoundError)
      }

      // User can immediately request a new setup code and complete enrollment
      const secondSetup = await startEmailOtpSetup(page, copy)
      await expect(page.getByText(copy.attemptsExhaustedError, { exact: true })).toHaveCount(0)
      await expect(codeInput).toBeVisible()
      await expect(codeInput).toHaveValue('')

      if (secondSetup.code) {
        await codeInput.fill(secondSetup.code)
        const successResponse = await submitConfirmResolvingSudo(page, copy, actor.password)
        expect(successResponse.status()).toBe(200)
        await expect(page.getByText(copy.configuredBadge, { exact: true })).toBeVisible()
      }
    } finally {
      await teardownActorRegistry(request, registry)
    }
  })
})
