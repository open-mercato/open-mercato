import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CHANNEL-SES-001 — Amazon SES tenant-scope enforcement, credential
 * validation, and server AWS identity opt-in guard (#13915).
 *
 * `@open-mercato/channel-ses` uses the server's ambient AWS credential chain
 * rather than per-tenant secrets. It therefore declares `channelScope: 'tenant'`
 * and implements `validateCredentials` so:
 *  - employees (and admins) calling the per-user connect route are refused with
 *    403 (`provider_is_tenant_scoped`), matching the SMTP control;
 *  - employees calling the admin tenant connect route are refused with 403;
 *  - admins calling the tenant connect route with empty `{}` receive 422
 *    field-level validation errors (`region`, `fromAddress`);
 *  - admins calling the tenant connect route with valid fields are refused with
 *    422 naming `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY` unless the operator
 *    explicitly opted into server AWS identity.
 *
 * Every request here fails authorization or validation, so no channel row is
 * persisted and no teardown is needed.
 */
const TENANT_CONNECT = '/api/communication_channels/channels/connect/tenant-credentials'
const PER_USER_CONNECT = '/api/communication_channels/channels/connect/credentials'

const validSesPayload = {
  region: 'eu-west-1',
  fromAddress: 'me@example.test',
}

test.describe('TC-CHANNEL-SES-001: Amazon SES tenant scope and server identity guard', () => {
  test('employee per-user connect with providerKey=ses is refused (403, tenant-scoped), matching smtp control', async ({
    request,
  }) => {
    const employeeToken = await getAuthToken(request, 'employee')

    const sesResponse = await apiRequest(request, 'POST', PER_USER_CONNECT, {
      token: employeeToken,
      data: {
        providerKey: 'ses',
        displayName: 'Personal SES (should be refused)',
        credentials: validSesPayload,
      },
    })
    expect(sesResponse.status(), 'route should not 5xx').toBeLessThan(500)
    expect(sesResponse.status(), 'employee must not connect a personal SES channel').toBe(403)
    const sesBody = await readJsonSafe<{ code?: string }>(sesResponse)
    expect(sesBody?.code).toBe('provider_is_tenant_scoped')

    const smtpResponse = await apiRequest(request, 'POST', PER_USER_CONNECT, {
      token: employeeToken,
      data: {
        providerKey: 'smtp',
        displayName: 'Personal SMTP control (should be refused)',
        credentials: {
          host: 'smtp.example.com',
          port: 587,
          tls: 'starttls',
          user: 'mailer',
          password: 'not-a-real-password',
          fromAddress: 'me@example.test',
        },
      },
    })
    expect(smtpResponse.status(), 'smtp control stays 403').toBe(403)
    const smtpBody = await readJsonSafe<{ code?: string }>(smtpResponse)
    expect(smtpBody?.code).toBe('provider_is_tenant_scoped')
  })

  test('admin per-user connect with providerKey=ses is refused (403, tenant-scoped)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'POST', PER_USER_CONNECT, {
      token: adminToken,
      data: {
        providerKey: 'ses',
        displayName: 'Admin personal SES (should be refused)',
        credentials: validSesPayload,
      },
    })

    expect(response.status()).toBe(403)
    const body = await readJsonSafe<{ code?: string }>(response)
    expect(body?.code).toBe('provider_is_tenant_scoped')
  })

  test('employee cannot call tenant-credentials connect route (403)', async ({ request }) => {
    const employeeToken = await getAuthToken(request, 'employee')
    const response = await apiRequest(request, 'POST', TENANT_CONNECT, {
      token: employeeToken,
      data: {
        providerKey: 'ses',
        displayName: 'Employee tenant SES (should be refused)',
        credentials: validSesPayload,
      },
    })

    expect(response.status()).toBe(403)
  })

  test('tenant connect with empty credentials reaches validateCredentials (422)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'POST', TENANT_CONNECT, {
      token: adminToken,
      data: {
        providerKey: 'ses',
        displayName: 'SES — empty credentials',
        credentials: {},
      },
    })

    expect(response.status(), 'route should not 5xx').toBeLessThan(500)
    expect(response.status(), 'authenticated request should not 401').not.toBe(401)
    expect(response.status(), 'registered SES adapter should reject empty credentials').toBe(422)
    const body = await readJsonSafe<{ fieldErrors?: Record<string, string> }>(response)
    expect(Object.keys(body?.fieldErrors ?? {})).toEqual(
      expect.arrayContaining(['region', 'fromAddress']),
    )
  })

  test('tenant connect refuses valid SES credentials without the operator server-identity flag (422)', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'POST', TENANT_CONNECT, {
      token: adminToken,
      data: {
        providerKey: 'ses',
        displayName: 'SES — server identity disabled',
        credentials: validSesPayload,
      },
    })

    expect(response.status(), 'route should not 5xx').toBeLessThan(500)
    expect(response.status(), 'server AWS identity must require explicit operator opt-in').toBe(422)
    const body = await readJsonSafe<{
      fieldErrors?: Record<string, string>
      fieldErrorCodes?: Record<string, string>
    }>(response)
    expect(body?.fieldErrors?._form).toMatch(/OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY/)
    expect(body?.fieldErrorCodes?._form).toBe('server_identity_disabled')
  })

  test('both connect routes reject unauthenticated callers', async ({ request }) => {
    for (const url of [PER_USER_CONNECT, TENANT_CONNECT]) {
      const response = await apiRequest(request, 'POST', url, {
        token: '',
        data: { providerKey: 'ses', displayName: 'SES', credentials: validSesPayload },
      })
      expect(response.status(), `${url} must require authentication`).toBe(401)
    }
  })
})
