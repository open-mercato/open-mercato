/** @jest-environment node */

import type { IntegrationCredentialsSchema } from '@open-mercato/shared/modules/integrations/types'

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitIntegrationsEvent } from '../../events'
import {
  resolveUserFeatures,
  runIntegrationMutationGuardAfterSuccess,
  runIntegrationMutationGuards,
} from '../guards'
import { GET, PUT, openApi } from '../[id]/credentials/route'
import { MASKED_SECRET_VALUE } from '../../lib/credentials-masking'
import { CredentialsEncryptionUnavailableError } from '../../lib/credentials-service'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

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
  resolveTranslations: jest.fn(async () => ({
    t: (key: string) => key,
    translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
      const template = fallback ?? key
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => null),
}))

jest.mock('../../events', () => ({
  emitIntegrationsEvent: jest.fn(),
}))

jest.mock('../guards', () => ({
  resolveUserFeatures: jest.fn(() => []),
  runIntegrationMutationGuards: jest.fn(),
  runIntegrationMutationGuardAfterSuccess: jest.fn(),
}))

const akeneoSchema: IntegrationCredentialsSchema = {
  fields: [
    { key: 'apiUrl', label: 'Akeneo URL', type: 'url', required: true },
    { key: 'clientId', label: 'Client ID', type: 'text', required: true },
  ],
}

function buildRequest(
  credentials: Record<string, unknown>,
  unchangedSecretFields?: string[],
): Request {
  return new Request('http://localhost/api/integrations/sync_akeneo/credentials', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credentials, unchangedSecretFields }),
  })
}

describe('integrations credentials PUT route — URL validation', () => {
  const saveMock = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => akeneoSchema, save: saveMock, resolve: jest.fn().mockResolvedValue(null), resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it('rejects a script fragment in a url field with 422 and does not persist', async () => {
    const response = await PUT(buildRequest({ apiUrl: '<script>alert(1)</script>', clientId: 'abc' }), {
      params: { id: 'sync_akeneo' },
    })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors.apiUrl).toBe('Akeneo URL must be a valid http(s) URL.')
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('rejects a malformed url with embedded markup', async () => {
    const response = await PUT(
      buildRequest({ apiUrl: 'http://example.com<script>alert(1)</script>', clientId: 'abc' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(422)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('persists a valid http(s) url', async () => {
    const response = await PUT(
      buildRequest({ apiUrl: 'https://your-instance.cloud.akeneo.com', clientId: 'abc' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ ok: true })
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://your-instance.cloud.akeneo.com', clientId: 'abc' },
      { organizationId: 'o1', tenantId: 't1' },
    )
    expect(runIntegrationMutationGuardAfterSuccess).toHaveBeenCalled()
  })
})

const secretSchema: IntegrationCredentialsSchema = {
  fields: [
    { key: 'apiUrl', label: 'Akeneo URL', type: 'url', required: true },
    { key: 'clientSecret', label: 'Client Secret', type: 'secret', required: true },
  ],
}

describe('integrations credentials route — secret masking (issue #2253)', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => secretSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it('GET never returns the decrypted secret in plaintext', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'top-secret-value' })
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.credentials.apiUrl).toBe('https://akeneo.example')
    expect(body.credentials.clientSecret).toBe(MASKED_SECRET_VALUE)
    expect(JSON.stringify(body)).not.toContain('top-secret-value')
    expect(body.secretFieldsConfigured).toEqual({ clientSecret: true })
  })

  it('GET never returns credentials embedded in a legacy URL', async () => {
    resolveMock.mockResolvedValue({
      apiUrl: 'https://user:legacy-token@akeneo.example/path',
      clientSecret: 'top-secret-value',
    })
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.credentials.apiUrl).toBe('https://akeneo.example/path')
    expect(JSON.stringify(body)).not.toContain('legacy-token')
    expect(JSON.stringify(body)).not.toContain('top-secret-value')
  })

  it('PUT preserves the stored secret when the masked sentinel is round-tripped', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' })
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: MASKED_SECRET_VALUE }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it('PUT writes a rotated secret when the user changes it', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' })
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'rotated-secret' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientSecret: 'rotated-secret' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it('PUT preserves a listed omitted secret without changing plain omission semantics', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' })
    const preserveResponse = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example' }, ['clientSecret']),
      { params: { id: 'sync_akeneo' } },
    )
    expect(preserveResponse.status).toBe(200)
    expect(saveMock).toHaveBeenLastCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' },
      { organizationId: 'o1', tenantId: 't1' },
    )

    saveMock.mockClear()
    const clearResponse = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(clearResponse.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it.each([
    { credentials: { apiUrl: 'https://attacker.example', clientSecret: MASKED_SECRET_VALUE } },
    { credentials: { apiUrl: 'https://attacker.example' }, unchangedSecretFields: ['clientSecret'] },
    { credentials: { clientSecret: MASKED_SECRET_VALUE } },
  ])('PUT rejects retained secrets after destination changes without side effects: %j', async (payload) => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://trusted.example', clientSecret: 'stored-secret' })
    const response = await PUT(buildRequest(payload.credentials, payload.unchangedSecretFields), {
      params: { id: 'sync_akeneo' },
    })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors.clientSecret).toBe('integrations.credentials.errors.destinationChanged')
    expect(JSON.stringify(body)).not.toContain('stored-secret')
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
    expect(resolveMock).toHaveBeenCalledWith('sync_akeneo', { organizationId: 'o1', tenantId: 't1' })
  })

  it('PUT validates the final destination after mutation-guard transformations', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://trusted.example', clientSecret: 'stored-secret' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({
      ok: true,
      modifiedPayload: { credentials: { apiUrl: 'https://attacker.example', clientSecret: MASKED_SECRET_VALUE } },
    })
    const response = await PUT(buildRequest({ apiUrl: 'https://trusted.example', clientSecret: MASKED_SECRET_VALUE }), {
      params: { id: 'sync_akeneo' },
    })
    expect(response.status).toBe(422)
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('PUT allows a new destination with an explicitly re-entered secret', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://trusted.example', clientSecret: 'stored-secret' })
    const response = await PUT(buildRequest({ apiUrl: 'https://new.example', clientSecret: 'new-secret' }, ['clientSecret']), {
      params: { id: 'sync_akeneo' },
    })
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith('sync_akeneo', {
      apiUrl: 'https://new.example', clientSecret: 'new-secret',
    }, { organizationId: 'o1', tenantId: 't1' })
  })

  it('PUT rejects explicit empty, whitespace, or null values for a required secret field (#13941)', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'stored-secret' })
    for (const invalidSecret of ['', '   ', null]) {
      const response = await PUT(
        buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: invalidSecret }),
        { params: { id: 'sync_akeneo' } },
      )
      expect(response.status).toBe(422)
      const body = await response.json()
      expect(body.details.fieldErrors.clientSecret).toBe('Client Secret is required.')
    }

    const withUnchangedList = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: '' }, ['clientSecret']),
      { params: { id: 'sync_akeneo' } },
    )
    expect(withUnchangedList.status).toBe(422)
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('PUT rejects masked or unchanged required secret when no non-blank stored secret exists (#13941)', async () => {
    for (const stored of [null, { apiUrl: 'https://akeneo.example', clientSecret: '' }, { apiUrl: 'https://akeneo.example', clientSecret: '   ' }]) {
      resolveMock.mockResolvedValue(stored)
      const maskedRes = await PUT(
        buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: MASKED_SECRET_VALUE }),
        { params: { id: 'sync_akeneo' } },
      )
      expect(maskedRes.status).toBe(422)
      expect((await maskedRes.json()).details.fieldErrors.clientSecret).toBe('Client Secret is required.')

      const unchangedRes = await PUT(
        buildRequest({ apiUrl: 'https://akeneo.example' }, ['clientSecret']),
        { params: { id: 'sync_akeneo' } },
      )
      expect(unchangedRes.status).toBe(422)
      expect((await unchangedRes.json()).details.fieldErrors.clientSecret).toBe('Client Secret is required.')
    }
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('PUT keeps explicit empty-string clearing for optional secret fields', async () => {
    const optionalSecretSchema: IntegrationCredentialsSchema = {
      fields: [
        { key: 'apiUrl', label: 'Akeneo URL', type: 'url', required: true },
        { key: 'optionalToken', label: 'Optional Token', type: 'secret', required: false },
      ],
    }
    ;(createRequestContainer as jest.Mock).mockResolvedValueOnce({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => optionalSecretSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', optionalToken: 'stored-secret' })
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', optionalToken: '' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', optionalToken: '' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })
})

/**
 * Credentials sealed while `TENANT_DATA_ENCRYPTION` was on, read back after it was switched off.
 * No key can open that blob, and no command unseals it — `mercato entities decrypt-database`
 * decrypts the columns an encryption map covers, while this envelope sits inside the decrypted
 * value. Re-entering the credentials is the only remedy, so both halves of the admin round-trip
 * have to survive the error: a 503 on the read and a 503 on the save would leave the integration
 * unfixable from the UI forever.
 *
 * A KMS that is merely unreachable is the opposite case and must keep failing closed.
 */
describe('integrations credentials route — credentials sealed before the encryption toggle flipped', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()

  function sealedWhileDisabled(): CredentialsEncryptionUnavailableError {
    return new CredentialsEncryptionUnavailableError('t1', 'sealed-while-disabled')
  }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => secretSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it('GET loads the form as unconfigured instead of failing the page', async () => {
    resolveMock.mockRejectedValue(sealedWhileDisabled())
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.credentials).toEqual({})
    expect(body.secretFieldsConfigured).toEqual({ clientSecret: false })
  })

  it('PUT stores the re-entered credentials rather than 503-ing on the merge read', async () => {
    resolveMock.mockRejectedValue(sealedWhileDisabled())
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it('GET still fails closed when encryption is on and the KMS is unreachable', async () => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(503)
  })

  it('PUT still fails closed when encryption is on and the KMS is unreachable', async () => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(503)
    expect(saveMock).not.toHaveBeenCalled()
  })
})

/**
 * A key outage answers one 503 on every credentials path: the translated message, the
 * `ENCRYPTION_UNAVAILABLE` code and `Retry-After`, including on the optimistic-lock read, where the
 * generic CRUD-error branch used to return the raw i18n key without headers (QA N2).
 */
describe('integrations credentials route — key outage answer (QA N2)', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()
  const resolveUpdatedAtMock = jest.fn()
  const savedEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset().mockResolvedValue(null)
    resolveUpdatedAtMock.mockReset().mockResolvedValue(null)
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '5000'
    delete process.env.OM_KMS_DRIVER
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => secretSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: resolveUpdatedAtMock }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  afterEach(() => {
    process.env = { ...savedEnv }
  })

  async function expectOutageAnswer(response: Response) {
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(await response.json()).toEqual({
      error: 'integrations.credentials.errors.unavailable',
      code: 'ENCRYPTION_UNAVAILABLE',
    })
  }

  it.each([
    ['CredentialsEncryptionUnavailableError', () => new CredentialsEncryptionUnavailableError('t1', 'no-dek')],
    ['EncryptionUnavailableError', () => new EncryptionUnavailableError({ retryAfterSeconds: 5 })],
  ])('PUT answers the outage from the optimistic-lock read (%s), not the generic CRUD error body', async (_label, error) => {
    resolveUpdatedAtMock.mockRejectedValue(error())
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: 'sync_akeneo' } },
    )
    await expectOutageAnswer(response)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('PUT answers the outage from the save', async () => {
    saveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: 'sync_akeneo' } },
    )
    await expectOutageAnswer(response)
  })

  it('GET answers the outage from the read', async () => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    await expectOutageAnswer(response)
  })

  it('GET answers the outage when the version read after an unreadable blob hits it', async () => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'sealed-while-disabled'))
    resolveUpdatedAtMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    await expectOutageAnswer(response)
  })

  it('omits Retry-After when no remote key store is configured', async () => {
    delete process.env.VAULT_ADDR
    delete process.env.VAULT_TOKEN
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeNull()
  })
})

/**
 * Credentials no available key opens although the tenant's current key was in hand (a changed or
 * wrong key, spec 2026-11-25 Phase 1). The form loads empty and a full replacement is saved; a merge
 * of masked secrets onto the unreadable blob is refused with 409 and leaves it unchanged.
 */
describe('integrations credentials route — credentials no read key opens (undecryptable)', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()
  const reportError = jest.fn()

  function undecryptable(): CredentialsEncryptionUnavailableError {
    return new CredentialsEncryptionUnavailableError('t1', 'undecryptable')
  }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset()
    reportError.mockReset()
    ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => secretSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it('GET loads the form empty and reports the error', async () => {
    resolveMock.mockRejectedValue(undecryptable())
    const response = await GET(
      new Request('http://localhost/api/integrations/sync_akeneo/credentials'),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.credentials).toEqual({})
    expect(body.secretFieldsConfigured).toEqual({ clientSecret: false })
    expect(reportError).toHaveBeenCalledWith(
      expect.any(CredentialsEncryptionUnavailableError),
      expect.objectContaining({ module: 'integrations', code: 'integrations.credentials_undecryptable' }),
    )
  })

  it('PUT saves a full replacement over the unreadable blob', async () => {
    resolveMock.mockRejectedValue(undecryptable())
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: 'sync_akeneo' } },
    )
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it.each([
    { credentials: { apiUrl: 'https://akeneo.example', clientSecret: MASKED_SECRET_VALUE } },
    { credentials: { apiUrl: 'https://akeneo.example' }, unchangedSecretFields: ['clientSecret'] },
  ])('PUT refuses a masked merge with 409 and leaves the blob unchanged: %j', async (payload) => {
    resolveMock.mockRejectedValue(undecryptable())
    const response = await PUT(buildRequest(payload.credentials, payload.unchangedSecretFields), {
      params: { id: 'sync_akeneo' },
    })
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.undecryptable',
      code: 'CREDENTIALS_UNDECRYPTABLE',
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })
})

/**
 * Review follow-ups on the unreadable-blob path: a "full replacement" must carry the whole credential
 * set, the read tells the UI that something is stored but unreadable, and an open admin form does not
 * report the same unreadable blob to telemetry on every load.
 */
describe('integrations credentials route — full replacement, unreadable flag and report-once', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()
  const reportError = jest.fn()
  let schema: IntegrationCredentialsSchema = secretSchema
  let integrationId = 'sync_akeneo'

  function undecryptable(): CredentialsEncryptionUnavailableError {
    return new CredentialsEncryptionUnavailableError('t1', 'undecryptable')
  }

  function getCredentials(): Promise<Response> {
    return GET(
      new Request(`http://localhost/api/integrations/${integrationId}/credentials`),
      { params: { id: integrationId } },
    )
  }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset()
    reportError.mockReset()
    schema = secretSchema
    integrationId = 'sync_akeneo'
    ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockImplementation((id: string) => ({ id, title: 'Registered' }))
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => schema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it.each([
    { name: 'an empty payload', credentials: {} },
    { name: 'only blank values', credentials: { apiUrl: '', clientSecret: null } },
    { name: 'a payload missing a required secret', credentials: { apiUrl: 'https://akeneo.example' } },
    { name: 'a payload with a blank required secret', credentials: { apiUrl: 'https://akeneo.example', clientSecret: '' } },
    { name: 'a whitespace-only required secret', credentials: { apiUrl: 'https://akeneo.example', clientSecret: '   ' } },
    { name: 'a boolean in place of a required secret', credentials: { apiUrl: 'https://akeneo.example', clientSecret: true } },
    { name: 'a number in place of a required secret', credentials: { apiUrl: 'https://akeneo.example', clientSecret: 12345 } },
  ])('PUT refuses $name over an unreadable blob with 409 and leaves it unchanged', async ({ credentials }) => {
    resolveMock.mockRejectedValue(undecryptable())
    const response = await PUT(buildRequest(credentials), { params: { id: integrationId } })
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.undecryptable',
      code: 'CREDENTIALS_UNDECRYPTABLE',
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('PUT does not demand a required field that its visibleWhen condition hides', async () => {
    schema = {
      fields: [
        { key: 'authMode', label: 'Auth mode', type: 'select', required: true, options: [{ value: 'keys', label: 'Keys' }, { value: 'role', label: 'Role' }] },
        { key: 'secretKey', label: 'Secret key', type: 'secret', required: true, visibleWhen: { field: 'authMode', equals: 'keys' } },
      ],
    }
    resolveMock.mockRejectedValue(undecryptable())

    const hidden = await PUT(buildRequest({ authMode: 'role' }), { params: { id: integrationId } })
    expect(hidden.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(integrationId, { authMode: 'role' }, { organizationId: 'o1', tenantId: 't1' })

    saveMock.mockClear()
    const shown = await PUT(buildRequest({ authMode: 'keys' }), { params: { id: integrationId } })
    expect(shown.status).toBe(409)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('PUT ignores keys the schema does not declare', async () => {
    schema = { fields: [{ key: 'accessToken', label: 'Token', type: 'secret', required: false }] }
    resolveMock.mockRejectedValue(undecryptable())

    const response = await PUT(buildRequest({ foo: false }), { params: { id: integrationId } })

    expect(response.status).toBe(409)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('PUT requires a valid explicit mode when it controls required credentials', async () => {
    schema = {
      fields: [
        { key: 'authMode', label: 'Auth mode', type: 'select', options: [{ value: 'keys', label: 'Keys' }, { value: 'role', label: 'Role' }] },
        { key: 'secretKey', label: 'Secret key', type: 'secret', required: true, visibleWhen: { field: 'authMode', equals: 'keys' } },
        { key: 'bucket', label: 'Bucket', type: 'text', required: true },
      ],
    }
    resolveMock.mockRejectedValue(undecryptable())

    for (const credentials of [{ bucket: 'uploads' }, { authMode: 'invalid', bucket: 'uploads' }]) {
      const response = await PUT(buildRequest(credentials), { params: { id: integrationId } })
      expect(response.status).toBe(409)
    }
    expect(saveMock).not.toHaveBeenCalled()

    const response = await PUT(buildRequest({ authMode: 'role', bucket: 'uploads' }), { params: { id: integrationId } })
    expect(response.status).toBe(200)
  })

  it('PUT needs a secret when no field is required but a secret field is shown', async () => {
    schema = {
      fields: [
        { key: 'label', label: 'Label', type: 'text', required: false },
        { key: 'accessToken', label: 'Token', type: 'secret', required: false },
      ],
    }
    resolveMock.mockRejectedValue(undecryptable())

    const withoutSecret = await PUT(buildRequest({ label: 'push' }), { params: { id: integrationId } })
    expect(withoutSecret.status).toBe(409)

    for (const accessToken of [true, false, 0, 42, '   ']) {
      const invalidSecret = await PUT(buildRequest({ label: 'push', accessToken }), { params: { id: integrationId } })
      expect(invalidSecret.status).toBe(409)
    }
    expect(saveMock).not.toHaveBeenCalled()

    const withSecret = await PUT(buildRequest({ accessToken: 'fresh' }), { params: { id: integrationId } })
    expect(withSecret.status).toBe(200)
  })

  it.each(['oauth', 'ssh_keypair'] as const)('PUT counts a %s field as a secret', async (type) => {
    schema = {
      fields: [
        { key: 'label', label: 'Label', type: 'text', required: false },
        { key: 'credential', label: 'Credential', type, required: false },
      ],
    }
    resolveMock.mockRejectedValue(undecryptable())

    const response = await PUT(buildRequest({ label: 'only' }), { params: { id: integrationId } })

    expect(response.status).toBe(409)
  })

  it('PUT accepts any declared value when no field is required and none is secret', async () => {
    schema = { fields: [{ key: 'notify', label: 'Notify', type: 'boolean', required: false }] }
    resolveMock.mockRejectedValue(undecryptable())

    const response = await PUT(buildRequest({ notify: false }), { params: { id: integrationId } })

    expect(response.status).toBe(200)
  })

  it.each(['GET', 'PUT'] as const)('%s answers a translated 503 with its code during a key outage', async (method) => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'no-dek'))

    const response = method === 'GET'
      ? await getCredentials()
      : await PUT(buildRequest({ apiUrl: 'https://akeneo.example' }), { params: { id: integrationId } })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({
      error: 'integrations.credentials.errors.unavailable',
      code: 'ENCRYPTION_UNAVAILABLE',
    })
  })

  it.each(['undecryptable', 'sealed-while-disabled'] as const)('GET names the reason %s', async (reason) => {
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', reason))

    await expect((await getCredentials()).json()).resolves.toMatchObject({
      storedCredentialsUnreadable: true,
      storedCredentialsUnreadableReason: reason,
    })
  })

  it('PUT still accepts an empty payload when the stored credentials are readable', async () => {
    resolveMock.mockResolvedValue({ apiUrl: 'https://akeneo.example', clientSecret: 'stored' })
    const response = await PUT(buildRequest({}), { params: { id: integrationId } })
    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(integrationId, {}, { organizationId: 'o1', tenantId: 't1' })
  })

  it('GET flags stored credentials no key opens, and those sealed before the toggle flipped', async () => {
    resolveMock.mockRejectedValue(undecryptable())
    expect((await (await getCredentials()).json()).storedCredentialsUnreadable).toBe(true)

    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'sealed-while-disabled'))
    expect((await (await getCredentials()).json()).storedCredentialsUnreadable).toBe(true)
  })

  it.each([
    { name: 'readable credentials', stored: { apiUrl: 'https://akeneo.example', clientSecret: 'stored' } },
    { name: 'no stored credentials', stored: null },
  ])('GET does not flag $name', async ({ stored }) => {
    resolveMock.mockResolvedValue(stored)
    const response = await getCredentials()
    expect(response.status).toBe(200)
    expect((await response.json()).storedCredentialsUnreadable).toBe(false)
  })

  it('GET reports an unreadable blob to telemetry once, not on every form load', async () => {
    integrationId = 'report_once_probe'
    resolveMock.mockRejectedValue(undecryptable())

    for (let load = 0; load < 3; load += 1) {
      expect((await getCredentials()).status).toBe(200)
    }

    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(CredentialsEncryptionUnavailableError),
      expect.objectContaining({ code: 'integrations.credentials_undecryptable' }),
    )
  })

  it('GET reports separately per organization and again after a replacement was saved', async () => {
    integrationId = 'report_rearm_probe'
    resolveMock.mockRejectedValue(undecryptable())

    await getCredentials()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o2', sub: 'u1' })
    await getCredentials()
    expect(reportError).toHaveBeenCalledTimes(2)

    reportError.mockClear()
    const replaced = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientSecret: 'freshly-typed' }),
      { params: { id: integrationId } },
    )
    expect(replaced.status).toBe(200)
    expect(reportError).not.toHaveBeenCalled()

    await getCredentials()
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('PUT reports every refused save, also after the read was already reported', async () => {
    integrationId = 'report_refused_probe'
    resolveMock.mockRejectedValue(undecryptable())
    await getCredentials()
    reportError.mockClear()

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await PUT(buildRequest({}), { params: { id: integrationId } })
      expect(response.status).toBe(409)
    }
    expect(reportError).toHaveBeenCalledTimes(2)
  })

  it('documents the 409 and the 503 in the openApi export', () => {
    const errorsOf = (method: 'GET' | 'PUT') => openApi.methods[method]?.errors ?? []
    const describe503 = (method: 'GET' | 'PUT') => errorsOf(method).find((entry) => entry.status === 503)?.description

    expect(errorsOf('PUT').find((entry) => entry.status === 409)?.description).toContain('CREDENTIALS_UNDECRYPTABLE')
    expect(describe503('GET')).toContain('temporarily unavailable')
    expect(describe503('PUT')).toContain('temporarily unavailable')
  })
})

/**
 * The `__oauth_grant` suffix is reserved for OAuth grant rows: the admin credentials route must never
 * address one, even when an integration whose id ends in the suffix is registered.
 */
describe('integrations credentials route — reserved __oauth_grant ids', () => {
  const saveMock = jest.fn()
  const resolveMock = jest.fn()
  const reservedIds = ['test_oauth_grant__oauth_grant', 'rogue__oauth_grant']
  const containerResolve = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset()
    resolveMock.mockResolvedValue(null)
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockImplementation((id: string) => ({ id, title: 'Registered' }))
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    containerResolve.mockReset().mockImplementation((key: string) => {
      if (key === 'integrationCredentialsService') {
        return { getSchema: () => akeneoSchema, save: saveMock, resolve: resolveMock, resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
      }
      throw new Error(`unexpected resolve(${key})`)
    })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({ resolve: containerResolve })
  })

  it.each(reservedIds)('GET answers 404 for %s, even when it is registered, without reading credentials', async (id) => {
    const response = await GET(
      new Request(`http://localhost/api/integrations/${id}/credentials`),
      { params: { id } },
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Integration not found' })
    expect(getIntegration).not.toHaveBeenCalled()
    expect(containerResolve).not.toHaveBeenCalledWith('integrationCredentialsService')
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it.each(reservedIds)('PUT answers 404 for %s, even when it is registered, without guards or a write', async (id) => {
    const response = await PUT(
      buildRequest({ apiUrl: 'https://akeneo.example', clientId: 'abc' }),
      { params: { id } },
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Integration not found' })
    expect(getIntegration).not.toHaveBeenCalled()
    expect(runIntegrationMutationGuards).not.toHaveBeenCalled()
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('keeps serving an id that only contains the suffix', async () => {
    const id = 'x__oauth_grant_v2'
    const getResponse = await GET(new Request(`http://localhost/api/integrations/${id}/credentials`), { params: { id } })
    const putResponse = await PUT(buildRequest({ apiUrl: 'https://akeneo.example', clientId: 'abc' }), { params: { id } })

    expect(getResponse.status).toBe(200)
    expect(putResponse.status).toBe(200)
    expect(getIntegration).toHaveBeenCalledWith(id)
    expect(saveMock).toHaveBeenCalledWith(id, { apiUrl: 'https://akeneo.example', clientId: 'abc' }, { organizationId: 'o1', tenantId: 't1' })
  })

  it('exports no DELETE handler', async () => {
    const routeModule: Record<string, unknown> = await import('../[id]/credentials/route')

    expect(routeModule.DELETE).toBeUndefined()
    expect(Object.keys(routeModule.metadata as Record<string, unknown>).sort()).toEqual(['GET', 'PUT'])
  })
})

describe('integrations credentials route — organization the route acts in (#12014)', () => {
  const HOME_ORG_ID = '00000000-0000-4000-8000-0000000000a1'
  const ORG_B_ID = '00000000-0000-4000-8000-0000000000b2'
  const saveMock = jest.fn()

  function useScopedContainer(accessibleOrganizationIds: string[]) {
    const em = {
      find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
        (where.id?.$in ?? []).map((id) => ({ id, descendantIds: [] }))),
    }
    const rbacService = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['integrations.credentials.manage'],
        organizations: accessibleOrganizationIds,
      })),
    }
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return rbacService
        if (key === 'integrationCredentialsService') {
          return { getSchema: () => akeneoSchema, save: saveMock, resolve: jest.fn().mockResolvedValue(null), resolveUpdatedAt: jest.fn().mockResolvedValue(null) }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  }

  function scopedPutRequest(selectedOrganizationId?: string): Request {
    return new Request('http://localhost/api/integrations/sync_akeneo/credentials', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...(selectedOrganizationId ? { cookie: `om_selected_org=${selectedOrganizationId}` } : {}),
      },
      body: JSON.stringify({ credentials: { apiUrl: 'https://akeneo.example', clientId: 'abc' } }),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: HOME_ORG_ID, sub: 'u1' })
    ;(getIntegration as jest.Mock).mockReturnValue({ id: 'sync_akeneo', title: 'Akeneo PIM' })
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
  })

  it('replaces the credentials of the selected organization, not the home organization', async () => {
    useScopedContainer([HOME_ORG_ID, ORG_B_ID])

    const response = await PUT(scopedPutRequest(ORG_B_ID), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientId: 'abc' },
      { organizationId: ORG_B_ID, tenantId: 't1' },
    )
    expect(saveMock).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ organizationId: HOME_ORG_ID }))
  })

  it('writes to the only allowed organization when the home organization is not accessible', async () => {
    useScopedContainer([ORG_B_ID])

    const response = await PUT(scopedPutRequest(), { params: { id: 'sync_akeneo' } })

    expect(response.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'sync_akeneo',
      { apiUrl: 'https://akeneo.example', clientId: 'abc' },
      { organizationId: ORG_B_ID, tenantId: 't1' },
    )
  })

  it('refuses with 422 and writes nothing when the selected organization is not accessible', async () => {
    useScopedContainer([ORG_B_ID])

    await expect(PUT(scopedPutRequest(HOME_ORG_ID), { params: { id: 'sync_akeneo' } }))
      .rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect(runIntegrationMutationGuards).not.toHaveBeenCalled()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('answers 404 for a reserved __oauth_grant id before resolving the organization', async () => {
    useScopedContainer([ORG_B_ID])
    const reservedId = 'sync_akeneo__oauth_grant'

    const getResponse = await GET(
      new Request(`http://localhost/api/integrations/${reservedId}/credentials`, { headers: { cookie: `om_selected_org=${HOME_ORG_ID}` } }),
      { params: { id: reservedId } },
    )
    const putResponse = await PUT(scopedPutRequest(HOME_ORG_ID), { params: { id: reservedId } })

    expect(getResponse.status).toBe(404)
    expect(putResponse.status).toBe(404)
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(saveMock).not.toHaveBeenCalled()
  })
})

describe('integrations credentials PUT route — schema validation (issue #5815)', () => {
  const sesSchema: IntegrationCredentialsSchema = {
    fields: [
      { key: 'region', label: 'AWS region', type: 'text', required: true },
      { key: 'fromAddress', label: 'From address', type: 'text', required: true },
      { key: 'configurationSetName', label: 'Configuration set', type: 'text', required: false },
    ],
  }
  const resendSchema: IntegrationCredentialsSchema = {
    fields: [
      { key: 'apiKey', label: 'API key', type: 'secret', required: true },
      { key: 'fromAddress', label: 'From address', type: 'text', required: true },
    ],
  }
  const mixedSchema: IntegrationCredentialsSchema = {
    fields: [
      {
        key: 'tls',
        label: 'Transport security',
        type: 'select',
        required: true,
        options: [
          { value: 'starttls', label: 'STARTTLS' },
          { value: 'tls', label: 'TLS' },
        ],
      },
      { key: 'sandbox', label: 'Sandbox', type: 'boolean', required: true },
      { key: 'fromAddress', label: 'From address', type: 'text', required: true },
    ],
  }

  const saveMock = jest.fn()
  const resolveMock = jest.fn()
  const reportError = jest.fn()
  let activeSchema: IntegrationCredentialsSchema = sesSchema
  let activeId = 'channel_ses'

  function putForActive(credentials: Record<string, unknown>, unchangedSecretFields?: string[]): Promise<Response> {
    return PUT(
      new Request(`http://localhost/api/integrations/${activeId}/credentials`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentials, unchangedSecretFields }),
      }),
      { params: { id: activeId } },
    )
  }

  beforeEach(() => {
    jest.clearAllMocks()
    saveMock.mockReset()
    resolveMock.mockReset().mockResolvedValue(null)
    reportError.mockReset()
    activeSchema = sesSchema
    activeId = 'channel_ses'
    ;(getTelemetryRuntime as jest.Mock).mockReturnValue({ reportError })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: 't1', orgId: 'o1', sub: 'u1' })
    ;(getIntegration as jest.Mock).mockImplementation((id: string) => ({ id, title: id }))
    ;(runIntegrationMutationGuards as jest.Mock).mockResolvedValue({ ok: true })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') {
          return {
            getSchema: () => activeSchema,
            save: saveMock,
            resolve: resolveMock,
            resolveUpdatedAt: jest.fn().mockResolvedValue(null),
          }
        }
        throw new Error(`unexpected resolve(${key})`)
      },
    })
  })

  it.each([
    'NOT-AN-EMAIL-1234',
    ' ok@example.com ',
    'Sender <ok@example.com>',
    'bad@domain',
  ])('rejects invalid fromAddress %j with 422 and does not persist or leak the value', async (invalidEmail) => {
    const response = await putForActive({ region: 'eu-west-2', fromAddress: invalidEmail })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body).toEqual({
      error: 'Invalid credentials payload',
      details: { fieldErrors: { fromAddress: 'From address must be a valid email address.' } },
    })
    expect(JSON.stringify(body)).not.toContain(invalidEmail)
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('localizes server-side field validation errors for non-English locales', async () => {
    const { resolveTranslations } = jest.requireMock('@open-mercato/shared/lib/i18n/server') as {
      resolveTranslations: jest.Mock
    }
    const polishDictionary: Record<string, string> = {
      'integrations.detail.credentials.validation.email': 'Pole „{field}” musi zawierać prawidłowy adres e-mail.',
    }
    resolveTranslations.mockResolvedValueOnce({
      t: (key: string) => polishDictionary[key] ?? key,
      translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
        const template = polishDictionary[key] ?? fallback ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name: string) =>
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
        )
      },
    })
    const response = await putForActive({ region: 'eu-west-2', fromAddress: 'not-an-email' })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors.fromAddress).toBe(
      'Pole „From address” musi zawierać prawidłowy adres e-mail.',
    )
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('localizes server-side url field validation errors for non-English locales', async () => {
    const { resolveTranslations } = jest.requireMock('@open-mercato/shared/lib/i18n/server') as {
      resolveTranslations: jest.Mock
    }
    const polishDictionary: Record<string, string> = {
      'integrations.detail.credentials.validation.url': 'Pole „{field}” musi zawierać prawidłowy adres URL http(s).',
    }
    resolveTranslations.mockResolvedValueOnce({
      t: (key: string) => polishDictionary[key] ?? key,
      translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
        const template = polishDictionary[key] ?? fallback ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name: string) =>
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
        )
      },
    })
    activeId = 'sync_akeneo'
    activeSchema = {
      fields: [
        { key: 'apiUrl', label: 'Akeneo URL', type: 'url', required: true },
      ],
    }
    const response = await putForActive({ apiUrl: 'javascript:alert(1)' })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors.apiUrl).toBe(
      'Pole „Akeneo URL” musi zawierać prawidłowy adres URL http(s).',
    )
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('accepts valid channel_ses credentials', async () => {
    const response = await putForActive({ region: 'eu-west-2', fromAddress: 'ok@example.com' })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(saveMock).toHaveBeenCalledWith(
      'channel_ses',
      { region: 'eu-west-2', fromAddress: 'ok@example.com' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it.each([
    { name: 'blank required region', credentials: { region: '', fromAddress: 'ok@example.com' }, field: 'region' },
    { name: 'whitespace-only fromAddress', credentials: { region: 'eu-west-2', fromAddress: '   ' }, field: 'fromAddress' },
    { name: 'null required fromAddress', credentials: { region: 'eu-west-2', fromAddress: null }, field: 'fromAddress' },
  ])('rejects $name with 422 field error', async ({ credentials, field }) => {
    const response = await putForActive(credentials)
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors[field]).toBeTruthy()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('preserves untouched masked secrets on valid update and never leaks them on invalid email', async () => {
    activeId = 'channel_resend'
    activeSchema = resendSchema
    const storedSecret = 're_super_secret_value_do_not_leak'
    resolveMock.mockResolvedValue({ apiKey: storedSecret, fromAddress: 'old@example.com' })

    const invalidResponse = await putForActive({ apiKey: MASKED_SECRET_VALUE, fromAddress: 'NOT-AN-EMAIL-1234' })
    expect(invalidResponse.status).toBe(422)
    const invalidBody = await invalidResponse.json()
    expect(invalidBody.details.fieldErrors.fromAddress).toBe('From address must be a valid email address.')
    expect(JSON.stringify(invalidBody)).not.toContain(storedSecret)
    expect(saveMock).not.toHaveBeenCalled()

    const invalidOmitted = await putForActive({ fromAddress: 'NOT-AN-EMAIL-1234' }, ['apiKey'])
    expect(invalidOmitted.status).toBe(422)
    expect(JSON.stringify(await invalidOmitted.json())).not.toContain(storedSecret)
    expect(saveMock).not.toHaveBeenCalled()

    const validMasked = await putForActive({ apiKey: MASKED_SECRET_VALUE, fromAddress: 'new@example.com' })
    expect(validMasked.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(
      'channel_resend',
      { apiKey: storedSecret, fromAddress: 'new@example.com' },
      { organizationId: 'o1', tenantId: 't1' },
    )
  })

  it('enforces select options, boolean types, and string field types on readable credentials', async () => {
    activeId = 'mixed_schema_probe'
    activeSchema = mixedSchema

    const bad = await putForActive({ tls: 'plaintext', sandbox: 'yes', fromAddress: 42 })
    expect(bad.status).toBe(422)
    const badBody = await bad.json()
    expect(badBody.details.fieldErrors).toEqual({
      tls: 'Select one of the available options.',
      sandbox: 'Select a valid value.',
      fromAddress: 'Enter a valid value.',
    })
    expect(saveMock).not.toHaveBeenCalled()

    const good = await putForActive({ tls: 'tls', sandbox: true, fromAddress: 'ok@example.com' })
    expect(good.status).toBe(200)
    expect(saveMock).toHaveBeenCalled()
  })

  it('rejects a full replacement with an invalid email over undecryptable credentials without overwriting', async () => {
    activeId = 'undecryptable_email_probe'
    activeSchema = sesSchema
    resolveMock.mockRejectedValue(new CredentialsEncryptionUnavailableError('t1', 'undecryptable'))

    const response = await putForActive({ region: 'eu-west-2', fromAddress: 'NOT-AN-EMAIL-1234' })
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.details.fieldErrors.fromAddress).toBe('From address must be a valid email address.')
    expect(saveMock).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
  })

  it('ignores prototype keys in unchangedSecretFields without polluting Object.prototype', async () => {
    const response = await putForActive(
      { region: 'eu-west-2', fromAddress: 'ok@example.com' },
      ['__proto__', 'constructor', 'toString'],
    )
    expect(response.status).toBe(200)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, '__proto__')).toBe(true)
    expect(saveMock).toHaveBeenCalled()
  })
})
