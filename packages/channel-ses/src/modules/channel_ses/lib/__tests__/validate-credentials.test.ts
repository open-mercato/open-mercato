import { getSesChannelAdapter } from '../adapter'
import { SES_SERVER_IDENTITY_DISABLED_MESSAGE, SES_SERVER_IDENTITY_ENV_VAR } from '../credentials'

const validCredentials = {
  region: 'eu-west-2',
  fromAddress: 'no-reply@example.com',
}

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function validate(credentials: Record<string, unknown>) {
  return getSesChannelAdapter().validateCredentials!({
    providerKey: 'ses',
    credentials,
    scope,
  })
}

describe('SesChannelAdapter.validateCredentials', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env[SES_SERVER_IDENTITY_ENV_VAR]
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('rejects empty credentials with per-field errors', async () => {
    const result = await validate({})

    expect(result.ok).toBe(false)
    expect(Object.keys(result.errors ?? {}).sort()).toEqual(['fromAddress', 'region'])
  })

  it.each([
    'eu-west-2/evil',
    'EU-WEST-2',
    'eu west 2',
    'a',
    '-eu-west-2',
  ])('rejects malformed AWS region %s', async (region) => {
    process.env[SES_SERVER_IDENTITY_ENV_VAR] = 'true'
    const result = await validate({ ...validCredentials, region })

    expect(result.ok).toBe(false)
    expect(result.errors?.region).toBeDefined()
  })

  it('rejects a malformed fromAddress', async () => {
    process.env[SES_SERVER_IDENTITY_ENV_VAR] = 'true'
    const result = await validate({ ...validCredentials, fromAddress: 'not-an-email' })

    expect(result.ok).toBe(false)
    expect(result.errors?.fromAddress).toBeDefined()
  })

  it.each([undefined, 'false', '0', 'no'])('refuses valid credentials when server identity opt-in is %s', async (flagValue) => {
    if (flagValue === undefined) delete process.env[SES_SERVER_IDENTITY_ENV_VAR]
    else process.env[SES_SERVER_IDENTITY_ENV_VAR] = flagValue

    const result = await validate(validCredentials)

    expect(result).toEqual({
      ok: false,
      errors: { _form: SES_SERVER_IDENTITY_DISABLED_MESSAGE },
      errorCodes: { _form: 'server_identity_disabled' },
    })
  })

  it('accepts valid credentials once the operator enables OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY', async () => {
    process.env[SES_SERVER_IDENTITY_ENV_VAR] = 'true'

    await expect(validate({
      ...validCredentials,
      configurationSetName: 'transactional',
      connectedBy: 'admin-1',
    })).resolves.toEqual({ ok: true })
  })

  it('treats blank configurationSetName form input as omitted', async () => {
    process.env[SES_SERVER_IDENTITY_ENV_VAR] = 'true'

    await expect(validate({
      ...validCredentials,
      configurationSetName: '   ',
    })).resolves.toEqual({ ok: true })
  })
})
