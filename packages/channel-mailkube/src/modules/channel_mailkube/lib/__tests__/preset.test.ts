import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { applyMailkubeEnvPreset, readMailkubeEnvPreset } from '../preset'

const mockWarn = jest.fn()
let mockTelemetryRuntime: { reportError: jest.Mock } | undefined

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => mockTelemetryRuntime,
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }

type Services = { save?: jest.Mock | null; upsert?: jest.Mock | null }

function createContainer(overrides: Services = {}) {
  const save = overrides.save === undefined ? jest.fn().mockResolvedValue(undefined) : overrides.save
  const upsert = overrides.upsert === undefined ? jest.fn().mockResolvedValue(undefined) : overrides.upsert
  const services: Record<string, unknown> = {
    ...(save ? { integrationCredentialsService: { save } } : {}),
    ...(upsert ? { integrationStateService: { upsert } } : {}),
  }
  const container = { resolve: (key: string) => services[key] } as never
  return { container, save, upsert }
}

function newChannelEm() {
  const channel = { id: 'channel-1' }
  const flush = jest.fn().mockResolvedValue(undefined)
  const persist = jest.fn().mockReturnValue({ flush })
  return { em: { create: jest.fn().mockReturnValue(channel), persist }, channel, persist }
}

describe('channel_mailkube env preset', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SYSTEM_EMAIL_PROVIDER: 'mailkube',
      OM_INTEGRATION_MAILKUBE_API_KEY: 'mk_operator',
      EMAIL_FROM: 'from@example.com',
    }
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    mockedFindOneWithDecryption.mockReset()
    mockWarn.mockClear()
    mockTelemetryRuntime = { reportError: jest.fn() }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('creates a tenant-scoped credential row and system channel', async () => {
    mockedFindOneWithDecryption.mockResolvedValue(null)
    const { em, channel, persist } = newChannelEm()
    const { container, save } = createContainer()

    await applyMailkubeEnvPreset({ em: em as never, container, ...scope })

    expect(save).toHaveBeenCalledWith(
      'channel_mailkube',
      { apiKey: 'mk_operator', fromAddress: 'from@example.com' },
      { ...scope, userId: null },
    )
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      ...scope,
      userId: null,
      providerKey: 'mailkube',
      displayName: 'Mailkube system email',
    }))
    expect(persist).toHaveBeenCalledWith(channel)
  })

  it('enables the integration state so Integrations does not read Disabled while email is live', async () => {
    mockedFindOneWithDecryption.mockResolvedValue(null)
    const { container, upsert } = createContainer()

    await applyMailkubeEnvPreset({ em: newChannelEm().em as never, container, ...scope })

    expect(upsert).toHaveBeenCalledWith('channel_mailkube', { isEnabled: true }, scope)
  })

  it('reports a failed state upsert and still seeds the system channel', async () => {
    mockedFindOneWithDecryption.mockResolvedValue(null)
    const { em, channel, persist } = newChannelEm()
    const failure = new Error('connection terminated')
    const { container } = createContainer({ upsert: jest.fn().mockRejectedValue(failure) })

    await expect(applyMailkubeEnvPreset({ em: em as never, container, ...scope })).resolves.toBeUndefined()

    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('Mailkube integration state'), expect.objectContaining(scope))
    expect(mockTelemetryRuntime?.reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'channel_mailkube',
      code: 'channel_mailkube.preset_state_upsert_failed',
    }))
    expect(persist).toHaveBeenCalledWith(channel)
  })

  it('still seeds the system channel after a failed upsert when no telemetry runtime is installed', async () => {
    mockTelemetryRuntime = undefined
    mockedFindOneWithDecryption.mockResolvedValue(null)
    const { em, persist } = newChannelEm()
    const { container } = createContainer({ upsert: jest.fn().mockRejectedValue(new Error('down')) })

    await expect(applyMailkubeEnvPreset({ em: em as never, container, ...scope })).resolves.toBeUndefined()
    expect(persist).toHaveBeenCalled()
  })

  it('reactivates the exactly scoped existing system channel', async () => {
    const existing = { isActive: false, status: 'error', lastError: 'failed' }
    mockedFindOneWithDecryption.mockResolvedValue(existing as never)
    const em = { flush: jest.fn().mockResolvedValue(undefined) }

    await applyMailkubeEnvPreset({ em: em as never, container: createContainer().container, ...scope })

    expect(mockedFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ ...scope, userId: null, providerKey: 'mailkube' }),
      undefined,
      scope,
    )
    expect(existing).toEqual(expect.objectContaining({ isActive: true, status: 'connected', lastError: null }))
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('still completes tenant seeding when the channel row cannot be written', async () => {
    mockedFindOneWithDecryption.mockRejectedValue(new Error('connection terminated'))
    const { container, save } = createContainer()

    await expect(applyMailkubeEnvPreset({ em: { flush: jest.fn() } as never, container, ...scope })).resolves.toBeUndefined()

    expect(save).toHaveBeenCalledTimes(1)
  })

  it('returns quietly when the integrations module is disabled', async () => {
    const { container, upsert } = createContainer({ save: null })
    const em = { create: jest.fn(), persist: jest.fn(), flush: jest.fn() }

    await expect(applyMailkubeEnvPreset({ em: em as never, container, ...scope })).resolves.toBeUndefined()

    expect(upsert).not.toHaveBeenCalled()
    expect(mockedFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('still seeds the system channel when the integration state service is not registered', async () => {
    mockedFindOneWithDecryption.mockResolvedValue(null)
    const { em, persist } = newChannelEm()
    const { container, save } = createContainer({ upsert: null })

    await applyMailkubeEnvPreset({ em: em as never, container, ...scope })

    expect(save).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalled()
  })

  it.each([
    ['no provider is selected, since resend is the default', undefined],
    ['another provider is selected', 'smtp'],
  ])('seeds nothing when %s', async (_label, provider) => {
    if (provider) process.env.SYSTEM_EMAIL_PROVIDER = provider
    else delete process.env.SYSTEM_EMAIL_PROVIDER
    const em = { create: jest.fn(), persist: jest.fn(), flush: jest.fn() }
    const { container, save, upsert } = createContainer()

    await applyMailkubeEnvPreset({ em: em as never, container, ...scope })

    expect(save).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  it('seeds nothing without a key', async () => {
    delete process.env.OM_INTEGRATION_MAILKUBE_API_KEY
    const { container, save } = createContainer()

    await applyMailkubeEnvPreset({ em: {} as never, container, ...scope })

    expect(readMailkubeEnvPreset()).toBeNull()
    expect(save).not.toHaveBeenCalled()
    expect(mockWarn).not.toHaveBeenCalled()
  })

  it('warns, without the key, when the key is set and no sender is', () => {
    delete process.env.EMAIL_FROM

    expect(readMailkubeEnvPreset()).toBeNull()
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('no from-address is configured'),
      { remedy: 'set NOTIFICATIONS_EMAIL_FROM, EMAIL_FROM, or ADMIN_EMAIL' },
    )
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('mk_operator')
  })
})
