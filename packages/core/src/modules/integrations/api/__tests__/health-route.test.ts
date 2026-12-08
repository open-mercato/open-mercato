/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import {
  resolveUserFeatures,
  runIntegrationMutationGuardAfterSuccess,
  runIntegrationMutationGuards,
} from '../guards'
import { POST } from '../[id]/health/route'
import { CredentialsEncryptionUnavailableError } from '../../lib/credentials-service'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/integrations/types'),
  getIntegration: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (key: string) => key })),
}))

jest.mock('../guards', () => ({
  resolveUserFeatures: jest.fn(() => []),
  runIntegrationMutationGuards: jest.fn(),
  runIntegrationMutationGuardAfterSuccess: jest.fn(),
}))

function buildRequest(): Request {
  return new Request('http://localhost/api/integrations/sync_akeneo/health', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  })
}

describe('integrations health POST route — mutation guard contract', () => {
  const runHealthCheckMock = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    runHealthCheckMock.mockReset()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationHealthService') {
          return { runHealthCheck: runHealthCheckMock }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it('blocks the health probe and after-success callbacks when a guard denies the mutation', async () => {
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({
      ok: false,
      errorStatus: 403,
      errorBody: { error: 'Blocked by guard' },
      afterSuccessCallbacks: [],
    })

    const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body).toEqual({ error: 'Blocked by guard' })
    expect(runHealthCheckMock).not.toHaveBeenCalled()
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('runs the probe and after-success callbacks when guards pass', async () => {
    const checkedAt = new Date('2026-06-19T00:00:00.000Z').toISOString()
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({
      ok: true,
      afterSuccessCallbacks: [{ guard: {}, metadata: null }],
    })
    runHealthCheckMock.mockResolvedValue({
      status: 'healthy',
      message: 'ok',
      details: { foo: 'bar' },
      latencyMs: 12,
      checkedAt,
    })

    const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({
      status: 'healthy',
      message: 'ok',
      details: { foo: 'bar' },
      latencyMs: 12,
      checkedAt,
    })
    expect(runHealthCheckMock).toHaveBeenCalledWith('sync_akeneo', { organizationId: 'o1', tenantId: 't1' })

    const guardCallOrder = (runIntegrationMutationGuards as jest.Mock).mock.invocationCallOrder[0]
    const probeCallOrder = runHealthCheckMock.mock.invocationCallOrder[0]
    const afterSuccessCallOrder = (runIntegrationMutationGuardAfterSuccess as jest.Mock).mock.invocationCallOrder[0]
    expect(guardCallOrder).toBeLessThan(probeCallOrder)
    expect(probeCallOrder).toBeLessThan(afterSuccessCallOrder)
    expect(runIntegrationMutationGuardAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('answers 503 and skips after-success callbacks when the credentials key is unavailable', async () => {
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({
      ok: true,
      afterSuccessCallbacks: [{ guard: {}, metadata: null }],
    })
    runHealthCheckMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))

    const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.unavailable',
      code: 'ENCRYPTION_UNAVAILABLE',
    })
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  describe('Retry-After on the credentials outage answer (D69)', () => {
    const savedEnv = { ...process.env }

    beforeEach(() => {
      ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
      runHealthCheckMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
      delete process.env.OM_KMS_DRIVER
    })

    afterEach(() => {
      process.env = { ...savedEnv }
    })

    it('sends Retry-After while Vault is configured, with the same body as the credentials route', async () => {
      process.env.VAULT_ADDR = 'http://vault.test'
      process.env.VAULT_TOKEN = 'token'
      process.env.VAULT_RECOVERY_COOLDOWN_MS = '5000'

      const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('5')
      await expect(response.json()).resolves.toEqual({
        error: 'integrations.credentials.errors.unavailable',
        code: 'ENCRYPTION_UNAVAILABLE',
      })
    })

    it('omits Retry-After when no remote key store is configured', async () => {
      delete process.env.VAULT_ADDR
      delete process.env.VAULT_TOKEN

      const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBeNull()
    })
  })

  it('answers 409 when the credentials were sealed and encryption is now off', async () => {
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({
      ok: true,
      afterSuccessCallbacks: [{ guard: {}, metadata: null }],
    })
    runHealthCheckMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'sealed-while-disabled'))

    const response = await POST(buildRequest(), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.sealedWhileDisabled',
      code: 'CREDENTIALS_SEALED_WHILE_DISABLED',
    })
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('does not swallow other probe failures', async () => {
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
    runHealthCheckMock.mockRejectedValue(new Error('boom'))

    await expect(POST(buildRequest(), { params: { id: 'sync_akeneo' } })).rejects.toThrow('boom')
  })
})
