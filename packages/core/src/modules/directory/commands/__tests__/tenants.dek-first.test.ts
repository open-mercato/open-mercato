import '@open-mercato/core/modules/directory/commands/tenants'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

type Call = { step: string; tenantId?: string }

function setup(requireWriteDek: (tenantId: string) => Promise<unknown>) {
  const calls: Call[] = []
  const dataEngine = {
    createOrmEntity: jest.fn(async ({ data }: { data: { id: string; name: string } }) => {
      calls.push({ step: 'createOrmEntity', tenantId: data.id })
      return Object.assign(new Tenant(), data)
    }),
    setCustomFields: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn(),
    emitOrmEntityEvent: jest.fn(async () => {}),
  }
  const service = {
    requireWriteDek: jest.fn(async (tenantId: string) => {
      calls.push({ step: 'requireWriteDek', tenantId })
      return requireWriteDek(tenantId)
    }),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'dataEngine') return dataEngine
      if (name === 'tenantEncryptionService') return service
      throw new Error(`[internal] Unexpected DI key: ${name}`)
    },
  }
  const ctx = {
    container,
    auth: { sub: 'superadmin', tenantId: '11111111-1111-4111-8111-111111111111', orgId: null, isSuperAdmin: true },
  } as unknown as Parameters<CommandHandler['execute']>[1]
  const command = commandRegistry.get('directory.tenants.create') as CommandHandler
  return { calls, dataEngine, service, run: () => command.execute({ name: 'New tenant' }, ctx) }
}

describe('directory.tenants.create provisions the DEK before the tenant row (D10, D14)', () => {
  const previous = { ...process.env }
  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  })
  afterEach(() => {
    process.env = { ...previous }
  })

  it('generates the tenant id, provisions its key, then writes the row with that id', async () => {
    const { calls, run } = setup(async (tenantId) => ({ tenantId, key: 'k', fetchedAt: 0 }))
    const tenant = (await run()) as Tenant
    expect(calls.map((call) => call.step)).toEqual(['requireWriteDek', 'createOrmEntity'])
    expect(calls[0].tenantId).toBe(calls[1].tenantId)
    expect(tenant.id).toBe(calls[0].tenantId)
  })

  it('fails under reject with no usable key and writes no tenant row', async () => {
    const { dataEngine, run } = setup(async () => {
      throw new EncryptionUnavailableError()
    })
    await expect(run()).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(dataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  it('creates the tenant under plaintext when no key is available', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { dataEngine, run } = setup(async () => null)
    await run()
    expect(dataEngine.createOrmEntity).toHaveBeenCalledTimes(1)
  })

  it('skips provisioning when encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { service, dataEngine, run } = setup(async () => null)
    await run()
    expect(service.requireWriteDek).not.toHaveBeenCalled()
    expect(dataEngine.createOrmEntity).toHaveBeenCalledTimes(1)
  })
})
