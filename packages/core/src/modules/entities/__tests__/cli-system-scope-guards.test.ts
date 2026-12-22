/** @jest-environment node */
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

const scopeTenantId = 'a0000000-0000-4000-8000-000000000001'
const scopeOrganizationId = 'b0000000-0000-4000-8000-000000000001'

registerEntityIds({
  onboarding: {
    onboarding_request: 'onboarding:onboarding_request',
  },
} as any)

let protectionService: { protect: jest.Mock } | undefined
const execute = jest.fn(async () => [])
const find = jest.fn()
const create = jest.fn((_entity: unknown, data: Record<string, unknown>) => data)
const persist = jest.fn(() => ({ flush: jest.fn(async () => {}) }))
const findOne = jest.fn(async () => null)
const invalidateMap = jest.fn(async () => undefined)

const declaredMaps = [
  {
    entityId: 'onboarding:onboarding_request',
    keyScope: 'system',
    fields: [{ field: 'email', hashField: 'email_hash' }],
  },
  {
    entityId: 'customers:person',
    keyScope: 'tenant',
    fields: [{ field: 'email', hashField: 'email_hash' }],
  },
]

jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(async () => ({ processed: 0, synchronized: 0, fieldChanges: 0, skipped: 0 })),
  getAggregatedCustomEntityConfigs: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  getCliModules: () => [{ id: 'onboarding' }],
  getDefaultEncryptionMaps: () => declaredMaps,
}))

const getWriteDek = jest.fn(async (tenantId: string) => ({ tenantId, key: 'tenant-key', fetchedAt: 0 }))

jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    isEnabled: () => true,
    getWriteDek: (keyId: string) => getWriteDek(keyId),
    encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload),
  })),
  parseDecryptedFieldValue: (decrypted: string) => decrypted,
  resolveEncryptionKeyId: (entityId: string, keyScope: string | undefined, tenantId: string | null | undefined) =>
    (keyScope === 'system' ? `system:${entityId}` : tenantId ?? null),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'rotationProtectionService' ? protectionService : name === 'tenantEncryptionService' ? { invalidateMap } : ({
      execute,
      getConnection: () => ({ execute }),
      getMetadata: () => ({
        getAll: () => ([{
          className: 'OnboardingRequest',
          name: 'OnboardingRequest',
          tableName: 'onboarding_requests',
          primaryKeys: ['id'],
          properties: {
            id: { name: 'id', fieldNames: ['id'], columnTypes: ['uuid'], type: 'uuid' },
            email: { name: 'email', fieldNames: ['email'], columnTypes: ['text'], type: 'text' },
            emailHash: { name: 'emailHash', fieldNames: ['email_hash'], columnTypes: ['text'], type: 'text' },
          },
        }]),
      }),
      find: (...args: unknown[]) => find(...args),
      findOne: (...args: unknown[]) => findOne(...(args as [])),
      create: (...args: unknown[]) => create(...(args as [unknown, Record<string, unknown>])),
      persist: (...args: unknown[]) => persist(...(args as [])),
    }),
  }),
}))

function loadCommand(name: string) {
  const cli = require('@open-mercato/core/modules/entities/cli').default as Array<{ command: string; run: (args: string[]) => Promise<void> }>
  return cli.find((entry) => entry.command === name)!
}

describe('entities CLI system-scope guards', () => {
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    protectionService = undefined
    getWriteDek.mockReset()
    getWriteDek.mockImplementation(async (tenantId: string) => ({ tenantId, key: 'tenant-key', fetchedAt: 0 }))
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('rotate-encryption-key refuses to re-wrap a system-scoped entity under a tenant key', async () => {
    find.mockImplementation(async (entity: unknown) => {
      if (entity === EncryptionMap) {
        return [{
          entityId: 'onboarding:onboarding_request',
          tenantId: scopeTenantId,
          organizationId: scopeOrganizationId,
          fieldsJson: [{ field: 'email', hashField: 'email_hash' }],
          deletedAt: null,
        }]
      }
      return []
    })

    await loadCommand('rotate-encryption-key').run(['--acknowledge-unprotected-key-rotation', '--old-key', 'old-secret', '--allow-unsafe-old-key', '--tenant', scopeTenantId])

    expect(execute.mock.calls).toEqual([
      ['SELECT to_regclass(?)::text AS relation', ['public.custom_field_values']],
      ['SELECT to_regclass(?)::text AS relation', ['public.api_keys']],
      ['SELECT to_regclass(?)::text AS relation', ['public.module_configs']],
    ])
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('Skipping onboarding:onboarding_request: system-scoped entity')
    expect(logSpy.mock.calls.flat().join('\n')).toContain('No encryption maps found for the selected scope.')
  })

  it('passes the frozen CLI-only system registry to protected verification and reuses it for filtering', async () => {
    protectionService = { protect: jest.fn(async (_context, operation) => operation({ kms: {}, previousKms: null })) }
    find.mockImplementation(async (entity: unknown) => entity === EncryptionMap ? [{ entityId: 'onboarding:onboarding_request', tenantId: scopeTenantId, organizationId: null, fieldsJson: [{ field: 'email' }], isActive: true, deletedAt: null }] : [])
    await loadCommand('rotate-encryption-key').run(['--old-key', 'old-secret', '--allow-unsafe-old-key', '--tenant', scopeTenantId])
    expect(protectionService.protect.mock.calls[0]![0]).toMatchObject({
      systemScopedEntityIds: ['onboarding:onboarding_request'],
      systemRotationMaps: [],
    })
    expect(execute).not.toHaveBeenCalled()
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('Skipping onboarding:onboarding_request: system-scoped entity')
  })

  it('keeps system rotation off by default for unscoped runs and enables it only with --include-system', async () => {
    protectionService = { protect: jest.fn(async (_context, operation) => operation({ kms: {}, previousKms: null })) }
    find.mockResolvedValue([])

    await loadCommand('rotate-encryption-key').run(['--old-key', 'old-secret', '--allow-unsafe-old-key'])
    expect(protectionService.protect.mock.calls[0]![0]).toMatchObject({
      systemScopedEntityIds: ['onboarding:onboarding_request'],
      systemRotationMaps: [],
    })

    await loadCommand('rotate-encryption-key').run(['--old-key', 'old-secret', '--allow-unsafe-old-key', '--include-system'])
    expect(protectionService.protect.mock.calls[1]![0]).toMatchObject({
      systemScopedEntityIds: ['onboarding:onboarding_request'],
      systemRotationMaps: [expect.objectContaining({ entityId: 'onboarding:onboarding_request', keyScope: 'system' })],
    })
  })

  it('rejects --include-system when combined with --tenant or --org', async () => {
    await expect(
      loadCommand('rotate-encryption-key').run(['--acknowledge-unprotected-key-rotation', '--include-system', '--tenant', scopeTenantId]),
    ).rejects.toThrow('--include-system cannot be combined with --tenant or --org')
    await expect(
      loadCommand('rotate-encryption-key').run(['--acknowledge-unprotected-key-rotation', '--include-system', '--org', scopeOrganizationId]),
    ).rejects.toThrow('--include-system cannot be combined with --tenant or --org')
    expect(execute).not.toHaveBeenCalled()
  })

  it('dry run with --include-system reports an unreachable Vault system key without Tenant wording and writes nothing', async () => {
    const savedAddr = process.env.VAULT_ADDR
    const savedToken = process.env.VAULT_TOKEN
    const savedOldKey = process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    process.env.VAULT_ADDR = 'https://vault.example.test'
    process.env.VAULT_TOKEN = 'rotation-token'
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-secret'
    getWriteDek.mockRejectedValue(new Error('[internal] Vault denied the key read (HTTP 403)'))
    find.mockResolvedValue([])
    const { encryptWithAesGcm } = require('@open-mercato/shared/lib/encryption/aes')
    const { createDerivedKeyKmsService } = require('@open-mercato/shared/lib/encryption/kms')
    const oldSystemDek = await createDerivedKeyKmsService('old-secret').getTenantDek('system:onboarding:onboarding_request')
    const sealedEmail = encryptWithAesGcm('alice@example.com', oldSystemDek.key).value
    let returnedSystemBatch = false
    execute.mockImplementation(async (sql: unknown) => {
      const statement = String(sql)
      if (statement.includes('SELECT DISTINCT tenant_id')) return [{ tenantId: null, organizationId: null }]
      if (statement.includes('onboarding_requests') && statement.includes('ORDER BY') && !returnedSystemBatch) {
        returnedSystemBatch = true
        return [{ id: 'req-1', email: sealedEmail, email_hash: null }]
      }
      return []
    })
    try {
      await loadCommand('rotate-encryption-key').run(['--acknowledge-unprotected-key-rotation', '--include-system', '--dry-run'])
      const notices = warnSpy.mock.calls.flat().join('\n')
      expect(notices).toContain('[dry-run] System key system:onboarding:onboarding_request: no write key available (Vault unreachable or denied)')
      expect(notices).not.toContain('Tenant system:onboarding:onboarding_request')
      expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
    } finally {
      if (savedAddr === undefined) delete process.env.VAULT_ADDR
      else process.env.VAULT_ADDR = savedAddr
      if (savedToken === undefined) delete process.env.VAULT_TOKEN
      else process.env.VAULT_TOKEN = savedToken
      if (savedOldKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      else process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = savedOldKey
    }
  })
  it('decrypt-database leaves system-scoped rows untouched', async () => {
    find.mockImplementation(async (entity: unknown) => {
      if (entity === EncryptionMap) {
        return [{
          entityId: 'onboarding:onboarding_request',
          tenantId: scopeTenantId,
          organizationId: null,
          fieldsJson: [{ field: 'email', hashField: 'email_hash' }],
          isActive: true,
          deletedAt: null,
        }]
      }
      return []
    })

    await loadCommand('decrypt-database').run(['--tenant', scopeTenantId, '--confirm', scopeTenantId])

    expect(execute).not.toHaveBeenCalled()
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('Skipping onboarding:onboarding_request: system-scoped entity')
    expect(logSpy.mock.calls.flat().join('\n')).toContain('No active encryption maps found for the selected scope.')
  })

  it('seed-encryption persists tenant-scoped maps only', async () => {
    execute.mockResolvedValue([{ id: 'map-1', updated_at: new Date('2020-01-01T00:00:00.000Z') }])

    await loadCommand('seed-encryption').run(['--tenant', scopeTenantId])

    const seedCalls = execute.mock.calls.filter(([sql]) => String(sql).includes('insert into "encryption_maps"'))
    expect(seedCalls).toHaveLength(1)
    expect(seedCalls[0]?.[1]?.[0]).toBe('customers:person')
    expect(String(seedCalls[0]?.[0])).toContain('on conflict ("entity_id", "tenant_id", "organization_id")')
    expect(invalidateMap).toHaveBeenCalledWith('customers:person', scopeTenantId, null)
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Skipping onboarding:onboarding_request: system-scoped map')
  })

  it('invalidates every completed autocommit before a later map fails', async () => {
    declaredMaps.push({
      entityId: 'customers:company',
      keyScope: 'tenant',
      fields: [{ field: 'name' }],
    })
    let upserts = 0
    execute.mockImplementation(async (sql: unknown) => {
      if (!String(sql).includes('insert into "encryption_maps"')) return []
      upserts += 1
      if (upserts === 2) throw new Error('second map failed')
      return [{ id: 'map-1', updated_at: new Date('2020-01-01T00:00:00.000Z') }]
    })

    try {
      await expect(loadCommand('seed-encryption').run(['--tenant', scopeTenantId]))
        .rejects.toThrow('second map failed')
    } finally {
      declaredMaps.pop()
    }

    const statements = execute.mock.calls.map(([sql]) => String(sql))
    expect(statements.filter((sql) => sql.includes('insert into "encryption_maps"'))).toHaveLength(2)
    expect(statements.filter((sql) => sql.includes('update "encryption_maps"'))).toHaveLength(1)
    expect(invalidateMap.mock.calls).toEqual([
      ['customers:person', scopeTenantId, null],
    ])
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Seeded encryption map for customers:person')
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Seeded encryption map for customers:company')
  })
})
