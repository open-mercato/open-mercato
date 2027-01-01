/** @jest-environment node */

// #4976 moved recipient validation off the route's zod schema and onto the
// resolved adapter's `capabilities.recipientFormat`. The helper has its own unit
// tests, but the helper was never the bug — the route's schema was, so the wiring
// that replaced it is what needs pinning. The sibling integration cases in
// TC-CHANNEL-EMAIL-HUB-001 cover the same ground against a seeded channel, but
// they are gated on `OM_ENABLE_TEST_CHANNEL_SEEDING` and skip wherever it is
// unset, CI included. These run everywhere.

const getAuthFromRequestMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const loadAclMock = jest.fn()
const resolveFeatureOrganizationAccessMock = jest.fn()
const assertCanManageChannelMock = jest.fn()
const getChannelAdapterMock = jest.fn()
const validateRouteMutationGuardMock = jest.fn()
const refreshCredentialsIfNeededMock = jest.fn()
const afterSuccessMock = jest.fn()
const reserveExternalEmailBudgetMock = jest.fn()

class ChannelAccessDeniedErrorMock extends Error {}

const em = {
  fork: () => em,
  find: async () => [{ id: ORGANIZATION_ID, descendantIds: [] }],
}

let credentialsService: { resolve: jest.Mock; resolveById?: jest.Mock } | null = null
let externalEmailBudgetService: { reserve: jest.Mock } | null = {
  reserve: reserveExternalEmailBudgetMock,
}

const container = {
  resolve: jest.fn((name: string, options?: { allowUnregistered?: boolean }) => {
    if (name === 'em') return em
    if (name === 'rbacService') {
      return {
        loadAcl: loadAclMock,
        resolveFeatureOrganizationAccess: resolveFeatureOrganizationAccessMock,
      }
    }
    if (name === 'integrationCredentialsService' && credentialsService) return credentialsService
    if (name === 'externalEmailBudget') {
      if (externalEmailBudgetService) return externalEmailBudgetService
      if (options?.allowUnregistered) return undefined
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('../../../../../../lib/access-control', () => ({
  ChannelAccessDeniedError: ChannelAccessDeniedErrorMock,
  assertCanManageChannel: (...args: unknown[]) => assertCanManageChannelMock(...args),
  channelOrgScopeWhere: () => ({}),
  channelOrgScopeWhereFromFilter: () => ({}),
}))

jest.mock('../../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => getChannelAdapterMock(...args),
}))

jest.mock('../../../../../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: (...args: unknown[]) => refreshCredentialsIfNeededMock(...args),
}))

jest.mock('../../../../../../lib/route-mutation-guard', () => ({
  validateRouteMutationGuard: (...args: unknown[]) => validateRouteMutationGuardMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../../../../../../i18n/pl.json'
import { registerSystemEmailProviderConfigResolver } from '../../../../../../lib/system-email-provider-config'
import { TEST_SEED_PROVIDER_KEY } from '../../../../../../lib/test-seed'
import { POST } from '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'
const DISCORD_SNOWFLAKE = '1534331920463433771'
const emailChannel = {
  id: CHANNEL_ID,
  providerKey: 'imap',
  channelType: 'email',
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
  isActive: true,
  status: 'connected',
  credentialsRef: null,
}
const testCaptureEnv = {
  OM_TEST_MODE: '1',
  OM_ENABLE_TEST_CHANNEL_SEEDING: 'true',
  OM_ENABLE_TEST_EMAIL_CAPTURE_DELIVERY: 'true',
  SYSTEM_EMAIL_PROVIDER: TEST_SEED_PROVIDER_KEY,
}

function buildAdapter(
  recipientFormat: 'email' | 'provider-native' | undefined,
  extras: { channelType?: string; channelScope?: 'tenant' | 'user' } = {},
) {
  return {
    ...extras,
    capabilities: recipientFormat ? { recipientFormat } : {},
    convertOutbound: jest.fn(async () => ({ content: 'converted' })),
    sendMessage: jest.fn(async () => ({ status: 'sent', externalMessageId: 'ext-1' })),
  }
}

function invoke(to: unknown) {
  const request = new Request(
    `http://localhost/api/communication_channels/channels/${CHANNEL_ID}/test-send`,
    { method: 'POST', body: JSON.stringify({ to }) },
  )
  return POST(request, { params: { id: CHANNEL_ID } })
}

// Distinct from `invoke(undefined)` on purpose: this is the request shape the
// Discord spec's outbound smoke test documents — a body that names no recipient
// at all, so the adapter posts to its configured default channel.
function invokeWithoutRecipient() {
  const request = new Request(
    `http://localhost/api/communication_channels/channels/${CHANNEL_ID}/test-send`,
    { method: 'POST', body: JSON.stringify({ body: 'Ping from QA' }) },
  )
  return POST(request, { params: { id: CHANNEL_ID } })
}

describe('POST /api/communication_channels/channels/[id]/test-send — recipient validation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    credentialsService = null
    externalEmailBudgetService = { reserve: reserveExternalEmailBudgetMock }
    reserveExternalEmailBudgetMock.mockResolvedValue(null)
    getAuthFromRequestMock.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      email: 'caller@example.com',
    })
    loadAclMock.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    assertCanManageChannelMock.mockImplementation(() => {})
    findOneWithDecryptionMock.mockResolvedValue(emailChannel)
    validateRouteMutationGuardMock.mockResolvedValue({ afterSuccess: afterSuccessMock })
    refreshCredentialsIfNeededMock.mockResolvedValue({ credentials: {} })
  })

  describe('email delivery policy', () => {
    let env: NodeJS.ProcessEnv

    beforeEach(() => {
      env = { ...process.env, OM_DISABLE_EMAIL_DELIVERY: '0', OM_TEST_MODE: '0' }
      jest.replaceProperty(process, 'env', env)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it.each([
      ['delivery is explicitly disabled', 'imap', { OM_DISABLE_EMAIL_DELIVERY: '1' }],
      ['test mode does not opt into capture', 'imap', { OM_TEST_MODE: 'on', OM_ENABLE_TEST_EMAIL_CAPTURE_DELIVERY: '0' }],
      ['capture is configured for a different provider', 'imap', testCaptureEnv],
      ['explicit disable takes precedence over capture', TEST_SEED_PROVIDER_KEY, { ...testCaptureEnv, OM_DISABLE_EMAIL_DELIVERY: '1' }],
    ])('refuses email before adapter work when %s', async (_label, providerKey, policyEnv) => {
      Object.assign(env, policyEnv)
      findOneWithDecryptionMock.mockResolvedValue({ ...emailChannel, providerKey })

      const response = await invoke('qa@example.test')

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({ error: 'Email delivery is disabled' })
      expect(validateRouteMutationGuardMock).toHaveBeenCalledTimes(1)
      expect(getChannelAdapterMock).not.toHaveBeenCalled()
      expect(refreshCredentialsIfNeededMock).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })

    it('allows the configured test capture adapter', async () => {
      Object.assign(env, testCaptureEnv)
      findOneWithDecryptionMock.mockResolvedValue({ ...emailChannel, providerKey: TEST_SEED_PROVIDER_KEY })
      const adapter = buildAdapter('email')
      getChannelAdapterMock.mockReturnValue(adapter)

      expect((await invoke('qa@example.test')).status).toBe(200)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    })

    it('allows non-email delivery when email is disabled', async () => {
      env.OM_DISABLE_EMAIL_DELIVERY = '1'
      findOneWithDecryptionMock.mockResolvedValue({ ...emailChannel, providerKey: 'discord', channelType: 'discord' })
      const adapter = buildAdapter('provider-native')
      getChannelAdapterMock.mockReturnValue(adapter)

      expect((await invoke(DISCORD_SNOWFLAKE)).status).toBe(200)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  describe('an email-format provider', () => {
    it.each([
      ['declared explicitly', 'email' as const],
      ['left to the default', undefined],
    ])('rejects a provider-native id with 422 when recipientFormat is %s', async (_label, format) => {
      const adapter = buildAdapter(format)
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke(DISCORD_SNOWFLAKE)

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toEqual({
        error: 'Recipient must be a valid email address',
      })
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })

    it('still sends to a valid address', async () => {
      const adapter = buildAdapter('email')
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(200)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage.mock.calls[0][0].metadata.to).toBe('qa@example.com')
    })
  })

  describe('a provider-native provider', () => {
    it('passes a Discord channel snowflake through to the adapter', async () => {
      const adapter = buildAdapter('provider-native')
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke(DISCORD_SNOWFLAKE)

      expect(response.status).toBe(200)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage.mock.calls[0][0].metadata.to).toBe(DISCORD_SNOWFLAKE)
    })

    it.each([
      ['a percent-encoded path separator', 'C123%2Fmessages'],
      ['a raw path separator', 'C123/messages'],
    ])('rejects %s with 422 before the adapter is called', async (_label, recipient) => {
      const adapter = buildAdapter('provider-native')
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke(recipient)

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toEqual({
        error: 'Recipient may only contain letters, digits, and the characters . _ : @ + -',
      })
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })
  })

  // The half of #4976 that #5261 did not reach: the route made `to` mandatory,
  // so the smoke test the spec documents — no recipient, adapter posts to
  // `defaultChannelId` — had no request shape and 422'd at the schema.
  describe('a request that names no recipient', () => {
    it('reaches a provider-native adapter with no `metadata.to` at all', async () => {
      const adapter = buildAdapter('provider-native')
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invokeWithoutRecipient()

      expect(response.status).toBe(200)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      const metadata = adapter.sendMessage.mock.calls[0][0].metadata as Record<string, unknown>
      expect('to' in metadata).toBe(false)
      expect(afterSuccessMock).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['declared explicitly', 'email' as const],
      ['left to the default', undefined],
    ])('is still refused with 422 when recipientFormat is %s', async (_label, format) => {
      const adapter = buildAdapter(format)
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invokeWithoutRecipient()

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toEqual({ error: 'Recipient is required' })
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })
  })

  it('refuses a CR/LF recipient at the schema, before the channel is looked up', async () => {
    getChannelAdapterMock.mockReturnValue(buildAdapter('provider-native'))

    const response = await invoke('qa@example.com\r\nBcc: attacker@example.com')

    expect(response.status).toBe(422)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(validateRouteMutationGuardMock).not.toHaveBeenCalled()
  })

  describe('external email budget and tenant-scoped provider guard (#13915)', () => {
    it('reserves the external email budget before sending on an email channel', async () => {
      const adapter = buildAdapter('email', { channelType: 'email' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(200)
      expect(externalEmailBudgetService?.reserve).toHaveBeenCalledWith(
        { tenantId: TENANT_ID, userId: USER_ID },
        'qa@example.com',
      )
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    })

    it('returns 429 from externalEmailBudget without invoking the provider adapter', async () => {
      externalEmailBudgetService = {
        reserve: jest.fn(async () =>
          Response.json(
            { error: 'Daily external recipient limit reached. Try again tomorrow.' },
            { status: 429, headers: { 'Retry-After': '3600' } },
          ),
        ),
      }
      const adapter = buildAdapter('email', { channelType: 'email' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('limited@example.com')

      expect(response.status).toBe(429)
      expect(response.headers.get('Retry-After')).toBe('3600')
      await expect(response.json()).resolves.toEqual({
        error: 'Daily external recipient limit reached. Try again tomorrow.',
      })
      expect(adapter.convertOutbound).not.toHaveBeenCalled()
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })

    it('fails closed with 503 when externalEmailBudget is unavailable for an email channel', async () => {
      externalEmailBudgetService = null
      const adapter = buildAdapter('email', { channelType: 'email' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(503)
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })

    it('uses keyId when an API key authenticates with a non-UUID sub', async () => {
      const apiKeyId = '55555555-5555-4555-8555-555555555555'
      getAuthFromRequestMock.mockResolvedValue({
        sub: `api_key:${apiKeyId}`,
        isApiKey: true,
        keyId: apiKeyId,
        tenantId: TENANT_ID,
        orgId: ORGANIZATION_ID,
      })
      const adapter = buildAdapter('email', { channelType: 'email' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(200)
      expect(externalEmailBudgetService?.reserve).toHaveBeenCalledWith(
        { tenantId: TENANT_ID, userId: apiKeyId },
        'qa@example.com',
      )
    })

    it('does not charge externalEmailBudget for non-email channels', async () => {
      findOneWithDecryptionMock.mockResolvedValue({
        ...emailChannel,
        providerKey: 'discord',
        channelType: 'discord',
      })
      const adapter = buildAdapter('provider-native', { channelType: 'discord' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke(DISCORD_SNOWFLAKE)

      expect(response.status).toBe(200)
      expect(externalEmailBudgetService?.reserve).not.toHaveBeenCalled()
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    })

    it('refuses a legacy personal channel belonging to a tenant-scoped provider with 403', async () => {
      findOneWithDecryptionMock.mockResolvedValue({
        ...emailChannel,
        providerKey: 'ses',
        channelType: 'email',
        userId: USER_ID,
      })
      const adapter = buildAdapter('email', { channelType: 'email', channelScope: 'tenant' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ code: 'provider_is_tenant_scoped' }),
      )
      expect(externalEmailBudgetService?.reserve).not.toHaveBeenCalled()
      expect(adapter.sendMessage).not.toHaveBeenCalled()
      expect(afterSuccessMock).not.toHaveBeenCalled()
    })

    it('allows a tenant-wide channel belonging to a tenant-scoped provider', async () => {
      findOneWithDecryptionMock.mockResolvedValue({
        ...emailChannel,
        providerKey: 'ses',
        channelType: 'email',
        userId: null,
      })
      const adapter = buildAdapter('email', { channelType: 'email', channelScope: 'tenant' })
      getChannelAdapterMock.mockReturnValue(adapter)

      const response = await invoke('qa@example.com')

      expect(response.status).toBe(200)
      expect(externalEmailBudgetService?.reserve).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    })
  })
})

// #6454: the system email env preset creates a tenant-wide channel with no
// `credentials_ref` and saves the credentials separately under
// `channel_<provider>`. The route skipped resolution for it, so the adapter got
// `{}` and the test-send 502'd with a raw zod dump.
describe('POST /api/communication_channels/channels/[id]/test-send — credential resolution', () => {
  const SMTP_CREDENTIALS = { host: 'smtp.example.com', port: 587, fromAddress: 'noreply@example.com' }

  beforeEach(() => {
    jest.clearAllMocks()
    credentialsService = { resolve: jest.fn(async () => SMTP_CREDENTIALS), resolveById: jest.fn(async () => SMTP_CREDENTIALS) }
    externalEmailBudgetService = { reserve: reserveExternalEmailBudgetMock }
    reserveExternalEmailBudgetMock.mockResolvedValue(null)
    getAuthFromRequestMock.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      email: 'caller@example.com',
    })
    loadAclMock.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    assertCanManageChannelMock.mockImplementation(() => {})
    validateRouteMutationGuardMock.mockResolvedValue({ afterSuccess: afterSuccessMock })
    refreshCredentialsIfNeededMock.mockImplementation(async ({ credentials }) => ({ credentials }))
  })

  function mockChannel(overrides: Record<string, unknown>) {
    findOneWithDecryptionMock.mockResolvedValue({
      id: CHANNEL_ID,
      providerKey: 'smtp',
      channelType: 'email',
      organizationId: ORGANIZATION_ID,
      userId: null,
      isActive: true,
      status: 'connected',
      credentialsRef: null,
      ...overrides,
    })
  }

  it('resolves provider credentials for a preset-created tenant-wide channel with no credentialsRef', async () => {
    mockChannel({})
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('qa@example.com')

    expect(response.status).toBe(200)
    expect(credentialsService?.resolve).toHaveBeenCalledWith('channel_smtp', {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      userId: null,
    })
    expect(adapter.sendMessage.mock.calls[0][0].credentials).toEqual(SMTP_CREDENTIALS)
  })

  it('keys a tenant-wide channel with a NULL organization on the tenant id', async () => {
    mockChannel({ organizationId: null })
    getChannelAdapterMock.mockReturnValue(buildAdapter('email'))

    await invoke('qa@example.com')

    expect(credentialsService?.resolve).toHaveBeenCalledWith('channel_smtp', {
      tenantId: TENANT_ID,
      organizationId: TENANT_ID,
      userId: null,
    })
  })

  it('does not resolve credentials for a user-owned channel without a credentialsRef', async () => {
    mockChannel({ providerKey: 'imap', userId: USER_ID })
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    await invoke('qa@example.com')

    expect(credentialsService?.resolve).not.toHaveBeenCalled()
    expect(credentialsService?.resolveById).not.toHaveBeenCalled()
    expect(adapter.sendMessage.mock.calls[0][0].credentials).toEqual({})
  })

  it('still resolves credentials for a user-owned channel that carries a credentialsRef', async () => {
    mockChannel({ providerKey: 'gmail', userId: USER_ID, credentialsRef: 'cred-1' })
    getChannelAdapterMock.mockReturnValue(buildAdapter('email'))

    await invoke('qa@example.com')

    expect(credentialsService?.resolve).not.toHaveBeenCalled()
    expect(credentialsService?.resolveById).toHaveBeenCalledWith('cred-1', 'channel_gmail', {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
    })
  })

  it('localizes 409 responses when the channel is disabled or not connected', async () => {
    const t = createTranslator(polish)
    jest.mocked(resolveTranslations).mockResolvedValue({ locale: 'pl', dict: polish, t, translate: t })

    mockChannel({ isActive: false, status: 'connected' })
    const disabledResponse = await invoke('qa@example.com')
    expect(disabledResponse.status).toBe(409)
    await expect(disabledResponse.json()).resolves.toEqual({ error: 'Kanał jest wyłączony.' })

    mockChannel({ isActive: true, status: 'error' })
    const errorStatusResponse = await invoke('qa@example.com')
    expect(errorStatusResponse.status).toBe(409)
    await expect(errorStatusResponse.json()).resolves.toEqual({
      error: 'Kanał ma status „Błąd” i nie jest połączony.',
    })
  })
})

describe('POST /api/communication_channels/channels/[id]/test-send — external email budget and operator-credential policy', () => {
  const REGISTRY_SYMBOL = Symbol.for(
    'open-mercato.communication-channels.system-email-provider-config',
  )
  type RegistryGlobal = typeof globalThis & {
    [REGISTRY_SYMBOL]?: Map<string, unknown>
  }
  const originalEnv = process.env
  let savedRegistry: Array<[string, unknown]> = []

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, EMAIL_FROM: 'noreply@operator.example' }
    const registry = (globalThis as RegistryGlobal)[REGISTRY_SYMBOL]
    savedRegistry = registry ? Array.from(registry.entries()) : []
    registry?.clear()

    credentialsService = null
    externalEmailBudgetService = { reserve: reserveExternalEmailBudgetMock }
    reserveExternalEmailBudgetMock.mockResolvedValue(null)
    jest.mocked(resolveTranslations).mockResolvedValue({
      t: (_key: string, fallback: string) => fallback,
      translate: (_key: string, fallback: string) => fallback,
    } as never)
    getAuthFromRequestMock.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      email: 'caller@example.com',
    })
    loadAclMock.mockResolvedValue({ isSuperAdmin: false, features: ['communication_channels.manage'], organizations: null })
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true })
    assertCanManageChannelMock.mockImplementation(() => {})
    findOneWithDecryptionMock.mockResolvedValue(emailChannel)
    validateRouteMutationGuardMock.mockResolvedValue({ afterSuccess: afterSuccessMock })
    refreshCredentialsIfNeededMock.mockImplementation(async ({ credentials }) => ({ credentials }))
  })

  afterEach(() => {
    process.env = originalEnv
    const registry = (globalThis as RegistryGlobal)[REGISTRY_SYMBOL]
    if (registry) {
      registry.clear()
      for (const [key, value] of savedRegistry) {
        registry.set(key, value)
      }
    }
  })

  it('reserves externalEmailBudget before sending on an email channel', async () => {
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('external@example.com')

    expect(response.status).toBe(200)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledTimes(1)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, userId: USER_ID },
      'external@example.com',
    )
    expect(reserveExternalEmailBudgetMock.mock.invocationCallOrder[0]).toBeLessThan(
      adapter.sendMessage.mock.invocationCallOrder[0],
    )
  })

  it('returns 429 from externalEmailBudget without calling the adapter or afterSuccess', async () => {
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)
    reserveExternalEmailBudgetMock.mockResolvedValueOnce(
      Response.json(
        { error: 'Daily external recipient limit reached. Try again tomorrow.' },
        { status: 429, headers: { 'Retry-After': '3600' } },
      ),
    )

    const response = await invoke('limit-exceeded@example.com')

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('3600')
    await expect(response.json()).resolves.toEqual({
      error: 'Daily external recipient limit reached. Try again tomorrow.',
    })
    expect(adapter.convertOutbound).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(afterSuccessMock).not.toHaveBeenCalled()
  })

  it('fails closed with 503 when externalEmailBudget is unavailable on an email channel', async () => {
    externalEmailBudgetService = null
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('external@example.com')

    expect(response.status).toBe(503)
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(afterSuccessMock).not.toHaveBeenCalled()
  })

  it('fails closed with 503 when externalEmailBudget.reserve throws unexpectedly', async () => {
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)
    reserveExternalEmailBudgetMock.mockRejectedValueOnce(new Error('db connection dropped'))

    const response = await invoke('external@example.com')

    expect(response.status).toBe(503)
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(afterSuccessMock).not.toHaveBeenCalled()
  })

  it('uses api-key userId or keyId as the budget subject and fails closed when non-UUID', async () => {
    const KEY_ID = '55555555-5555-4555-8555-555555555555'
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: `api_key:${KEY_ID}`,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      isApiKey: true,
      keyId: KEY_ID,
    })
    const okRes = await invoke('external@example.com')
    expect(okRes.status).toBe(200)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, userId: KEY_ID },
      'external@example.com',
    )

    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: 'api_key:not-a-uuid',
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      isApiKey: true,
      keyId: 'not-a-uuid',
    })
    const badRes = await invoke('external@example.com')
    expect(badRes.status).toBe(503)
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('skips externalEmailBudget for provider-native non-email channels', async () => {
    externalEmailBudgetService = null
    findOneWithDecryptionMock.mockResolvedValue({
      ...emailChannel,
      providerKey: 'discord',
      channelType: 'discord',
    })
    const adapter = buildAdapter('provider-native')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke(DISCORD_SNOWFLAKE)

    expect(response.status).toBe(200)
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('rejects third-party recipients with 403 on operator-credential channels before charging budget', async () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ apiKey: 're_operator_key', fromAddress }),
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ apiKey: 're_operator_key', fromAddress: 'noreply@operator.example' })),
    }
    findOneWithDecryptionMock.mockResolvedValue({
      ...emailChannel,
      providerKey: 'resend',
      userId: null,
      credentialsRef: null,
    })
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('victim@external.example')

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Test sends on channels using operator email credentials may only be addressed to your own email address.',
    })
    expect(reserveExternalEmailBudgetMock).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(afterSuccessMock).not.toHaveBeenCalled()
  })

  it('allows caller own email (case-insensitive) on operator-credential channels and still charges budget', async () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ apiKey: 're_operator_key', fromAddress }),
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ apiKey: 're_operator_key', fromAddress: 'noreply@operator.example' })),
    }
    findOneWithDecryptionMock.mockResolvedValue({
      ...emailChannel,
      providerKey: 'resend',
      userId: null,
      credentialsRef: null,
    })
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('CALLER@Example.com')

    expect(response.status).toBe(200)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, userId: USER_ID },
      'CALLER@Example.com',
    )
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('resolves caller email from User table when auth.email is absent and rejects unowned API keys on operator channels', async () => {
    const KEY_ID = '55555555-5555-4555-8555-555555555555'
    registerSystemEmailProviderConfigResolver({
      providerKey: 'smtp',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ password: 'op-password', fromAddress }),
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ password: 'op-password', fromAddress: 'noreply@operator.example' })),
    }
    const operatorChannel = {
      ...emailChannel,
      providerKey: 'smtp',
      userId: null,
      credentialsRef: null,
    }
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    // User-bound API key (no auth.email, has auth.userId): loads User record.
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: `api_key:${KEY_ID}`,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      isApiKey: true,
      keyId: KEY_ID,
      userId: USER_ID,
    })
    findOneWithDecryptionMock
      .mockResolvedValueOnce(operatorChannel)
      .mockResolvedValueOnce({ id: USER_ID, email: 'bound-user@example.com' })

    const allowedRes = await invoke('bound-user@example.com')
    expect(allowedRes.status).toBe(200)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, userId: USER_ID },
      'bound-user@example.com',
    )

    // Unowned API key (no auth.email, no auth.userId): rejected with 403.
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: `api_key:${KEY_ID}`,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      isApiKey: true,
      keyId: KEY_ID,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce(operatorChannel)

    const deniedRes = await invoke('anyone@example.com')
    expect(deniedRes.status).toBe(403)
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('allows third-party recipients on tenant-owned system provider credentials while still charging budget', async () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ apiKey: 're_operator_key', fromAddress }),
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ apiKey: 're_tenant_own_key', fromAddress: 'mail@tenant.example' })),
    }
    findOneWithDecryptionMock.mockResolvedValue({
      ...emailChannel,
      providerKey: 'resend',
      userId: null,
      credentialsRef: null,
    })
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    const response = await invoke('recipient@external.example')

    expect(response.status).toBe(200)
    expect(reserveExternalEmailBudgetMock).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, userId: USER_ID },
      'recipient@external.example',
    )
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('localizes 403 operator-credential rejection message', async () => {
    const t = createTranslator(polish)
    jest.mocked(resolveTranslations).mockResolvedValue({ locale: 'pl', dict: polish, t, translate: t })
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ apiKey: 're_operator_key', fromAddress }),
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ apiKey: 're_operator_key', fromAddress: 'noreply@operator.example' })),
    }
    findOneWithDecryptionMock.mockResolvedValue({
      ...emailChannel,
      providerKey: 'resend',
      userId: null,
      credentialsRef: null,
    })
    getChannelAdapterMock.mockReturnValue(buildAdapter('email'))

    const response = await invoke('victim@external.example')
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: polish['communication_channels.errors.testSendOperatorOwnEmailOnly'],
    })
  })

  it('rejects third-party recipients on SES even when extra keys exist and returns 503 if caller email lookup fails', async () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'ses',
      isConfigured: () => false,
      resolveCredentials: ({ fromAddress }) => ({ fromAddress }),
      usesOperatorCredentials: () => true,
    })
    credentialsService = {
      resolve: jest.fn(async () => ({ region: 'us-east-1', fromAddress: 'a@b.com', apiKey: 'injected-dummy' })),
    }
    const sesChannel = {
      ...emailChannel,
      providerKey: 'ses',
      userId: null,
      credentialsRef: null,
    }
    const adapter = buildAdapter('email')
    getChannelAdapterMock.mockReturnValue(adapter)

    findOneWithDecryptionMock.mockResolvedValueOnce(sesChannel)
    const denied = await invoke('victim@external.example')
    expect(denied.status).toBe(403)
    expect(reserveExternalEmailBudgetMock).not.toHaveBeenCalled()

    // Transient failure looking up caller email returns 503 fail-closed.
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
    })
    findOneWithDecryptionMock
      .mockResolvedValueOnce(sesChannel)
      .mockRejectedValueOnce(new Error('kms unavailable'))
    const lookupFailed = await invoke('caller@example.com')
    expect(lookupFailed.status).toBe(503)
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })
})
