import '@open-mercato/core/modules/directory/commands/tenants'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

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
      if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: true }) }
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

  it('fails through the command bus while the caller\'s own key is pinned and cached, and writes no tenant row', async () => {
    const callerTenant = '11111111-1111-4111-8111-111111111111'
    const key = Buffer.alloc(32, 4).toString('base64')
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (tenantId: string) => (tenantId === callerTenant ? { tenantId, key, fetchedAt: Date.now() } : null),
      createTenantDek: async (tenantId: string) => (tenantId === callerTenant ? { tenantId, key, fetchedAt: Date.now() } : null),
      getCachedTenantDek: () => null,
    }
    const createOrmEntity = jest.fn()
    const actionLog = jest.fn(async () => null)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      rbacService: asValue({ loadAcl: async () => ({ isSuperAdmin: true }) }),
      tenantEncryptionService: asValue(new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })),
      dataEngine: asValue({ createOrmEntity, flushOrmEntityChanges: jest.fn(async () => {}) }),
      actionLogService: asValue({ log: actionLog }),
    })

    await expect(new CommandBus().execute('directory.tenants.create', {
      input: { name: 'New tenant' },
      ctx: {
        container,
        auth: { sub: 'superadmin', tenantId: callerTenant, orgId: null, isSuperAdmin: true } as never,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
    })).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(createOrmEntity).not.toHaveBeenCalled()
    expect(actionLog).not.toHaveBeenCalled()
  })
})

describe('directory.tenants.create with a replacement service that implements only getDek/createDek (D42)', () => {
  const previous = { ...process.env }
  const key = Buffer.alloc(32, 5).toString('base64')

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.OM_KMS_DRIVER
  })
  afterEach(() => {
    process.env = { ...previous }
  })

  function setupReplacement(created: string | null) {
    const order: string[] = []
    const replacement = {
      isEnabled: () => true,
      getDek: jest.fn(async () => {
        order.push('getDek')
        return null
      }),
      createDek: jest.fn(async (tenantId: string) => {
        order.push('createDek')
        return created ? { tenantId, key: created, fetchedAt: 0 } : null
      }),
    }
    const dataEngine = {
      createOrmEntity: jest.fn(async ({ data }: { data: { id: string; name: string } }) => {
        order.push('createOrmEntity')
        return Object.assign(new Tenant(), data)
      }),
      setCustomFields: jest.fn(async () => {}),
      markOrmEntityChange: jest.fn(),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: true }) }
        if (name === 'dataEngine') return dataEngine
        if (name === 'tenantEncryptionService') return replacement
        throw new Error(`[internal] Unexpected DI key: ${name}`)
      },
    }
    const ctx = {
      container,
      auth: { sub: 'superadmin', tenantId: '11111111-1111-4111-8111-111111111111', orgId: null, isSuperAdmin: true },
    } as unknown as Parameters<CommandHandler['execute']>[1]
    const command = commandRegistry.get('directory.tenants.create') as CommandHandler
    return { order, replacement, dataEngine, run: () => command.execute({ name: 'New tenant' }, ctx) }
  }

  it('provisions the new tenant key through createDek before the tenant row', async () => {
    const { order, replacement, run } = setupReplacement(key)
    const tenant = (await run()) as Tenant
    expect(order).toEqual(['getDek', 'createDek', 'createOrmEntity'])
    expect(replacement.createDek).toHaveBeenCalledWith(tenant.id)
  })

  it('fails under reject when createDek returns no key and writes no tenant row', async () => {
    const { dataEngine, run } = setupReplacement(null)
    await expect(run()).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(dataEngine.createOrmEntity).not.toHaveBeenCalled()
  })

  it('creates the tenant under plaintext when createDek returns no key', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { dataEngine, run } = setupReplacement(null)
    await run()
    expect(dataEngine.createOrmEntity).toHaveBeenCalledTimes(1)
  })
})
