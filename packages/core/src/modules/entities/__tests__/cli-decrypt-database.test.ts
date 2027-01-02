/** @jest-environment node */
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import {
  TenantDataEncryptionError,
  TenantDataEncryptionErrorCode,
  decryptWithAesGcmStrict,
} from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerCliModules } from '@open-mercato/shared/modules/registry'

registerEntityIds({
  audit_logs: {
    access_log: 'audit_logs:access_log',
  },
  customers: {
    customer_entity: 'customers:customer_entity',
  },
} as any)

const execute = jest.fn()
const find = jest.fn()
const getAllMetadata = jest.fn()

jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(async () => ({ processed: 0, synchronized: 0, fieldChanges: 0, skipped: 0 })),
  getAggregatedCustomEntityConfigs: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/encryption/aes', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/aes')
  return {
    ...actual,
    decryptWithAesGcmStrict: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  resolveReadDeks: jest.requireActual('@open-mercato/shared/lib/encryption/kms').resolveReadDeks,
  createKmsService: jest.fn(() => ({
    isHealthy: () => true,
    getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'test-dek-base64', fetchedAt: Date.now() })),
    createTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'test-dek-base64', fetchedAt: Date.now() })),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  isTenantDataEncryptionEnabled: jest.fn(() => true),
  isEncryptionDebugEnabled: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => ({
      getConnection: () => ({ execute }),
      transactional: async (callback: (transaction: { getConnection: () => { execute: typeof execute }; getTransactionContext: () => undefined; find: typeof find }) => Promise<void>) => callback({ getConnection: () => ({ execute }), getTransactionContext: () => undefined, find }),
      getMetadata: () => ({
        getAll: () => getAllMetadata(),
      }),
      find: (...args: any[]) => find(...args),
    }),
  }),
}))

const accessLogMetadata = {
  className: 'AccessLog',
  name: 'AccessLog',
  tableName: 'access_logs',
  primaryKeys: ['id'],
  properties: {
    id: {
      name: 'id',
      fieldNames: ['id'],
      columnTypes: ['uuid'],
      type: 'uuid',
    },
    resourceId: {
      name: 'resourceId',
      fieldNames: ['resource_id'],
      columnTypes: ['text'],
      type: 'text',
    },
    emailHash: {
      name: 'emailHash',
      fieldNames: ['email_hash'],
      columnTypes: ['text'],
      type: 'text',
    },
  },
}

describe('entities decrypt-database CLI', () => {
  let cli: Array<{ command: string; run: (args: string[]) => Promise<void> }>
  const mockDecrypt = decryptWithAesGcmStrict as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    execute.mockReset()
    mockDecrypt.mockReset()
    getAllMetadata.mockReturnValue([accessLogMetadata])
    registerCliModules([{
      id: 'audit_logs',
      defaultEncryptionMaps: [{ entityId: 'audit_logs:access_log', fields: [{ field: 'resource_id', hashField: 'email_hash' }] }],
    }])
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    execute.mockImplementation(async (sql: string) => sql.includes('RETURNING') ? [{ id: 'row-1' }] : [])
    // Reset isTenantDataEncryptionEnabled to true so tests that mock it false don't pollute subsequent tests
    const togglesMock = require('@open-mercato/shared/lib/encryption/toggles')
    togglesMock.isTenantDataEncryptionEnabled.mockReturnValue(true)
    cli = require('@open-mercato/core/modules/entities/cli').default
  })

  const getCmd = () => cli.find((c: any) => c.command === 'decrypt-database')!

  function makeMap(overrides: any = {}): any {
    return {
      id: 'map-1',
      entityId: 'audit_logs:access_log',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fieldsJson: [{ field: 'resource_id', hashField: 'email_hash' }],
      deletedAt: null,
      isActive: true,
      ...overrides,
    }
  }

  function setupDefaultMapFind(maps: any[] = [makeMap()]) {
    find.mockImplementation(async (entity: any) => {
      if (entity === EncryptionMap) return maps
      return []
    })
  }

  function setupScopesAndRows(rows: any[]) {
    execute.mockImplementation(async (sql: string, parameters: unknown[] = []) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return undefined
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-1' }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) {
        if (parameters[1] === null) return []
        const isKeysetQuery = sql.includes('"id" >')
        if (isKeysetQuery) return []
        return rows
      }
      return []
    })
  }

  it('aborts when --tenant is missing', async () => {
    await expect(getCmd().run(['--confirm', 'tenant-1'])).rejects.toThrow('--tenant')
    expect(find).not.toHaveBeenCalled()
  })

  it('aborts when --confirm is missing', async () => {
    await expect(getCmd().run(['--tenant', 'tenant-1'])).rejects.toThrow('--confirm')
    expect(find).not.toHaveBeenCalled()
  })

  it('aborts when --confirm does not match --tenant', async () => {
    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'wrong-tenant']),
    ).rejects.toThrow('does not match')
    expect(find).not.toHaveBeenCalled()
  })

  it('aborts when TENANT_DATA_ENCRYPTION is disabled', async () => {
    const { isTenantDataEncryptionEnabled } = require('@open-mercato/shared/lib/encryption/toggles')
    isTenantDataEncryptionEnabled.mockReturnValue(false)
    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1']),
    ).rejects.toThrow('disabled')
  })

  it('fails before querying mapped rows when entity metadata is missing', async () => {
    setupDefaultMapFind()
    getAllMetadata.mockReturnValue(new Map())

    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1']),
    ).rejects.toThrow('audit_logs:access_log')

    expect(execute).not.toHaveBeenCalled()
  })

  // The operator has to clean up every offending map before the command can run at all, so
  // naming only the first one would turn that into an N-run guessing game. Each line also
  // carries the row id, because the remediation is a statement against that row.
  it('names every unresolvable map, with its row id, in one failure', async () => {
    setupDefaultMapFind([
      makeMap({ id: 'map-1' }),
      makeMap({ id: 'map-2', entityId: 'audit_logs:other_log' }),
    ])
    getAllMetadata.mockReturnValue(new Map())

    const error = await getCmd()
      .run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])
      .then(() => null, (e: Error) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('2 encryption map(s)')
    expect(error!.message).toContain('audit_logs:access_log (encryption_maps.id=map-1)')
    expect(error!.message).toContain('audit_logs:other_log (encryption_maps.id=map-2)')
    expect(error!.message).toContain('No rows were changed')
    expect(execute).not.toHaveBeenCalled()
  })

  // `fields_json` is nullable, and a map that declares no encrypted fields cannot leave
  // ciphertext behind — so it is a no-op to report, not a reason to refuse the whole run and
  // strand the operator on the command that exists to get their data back.
  it('skips a map that declares no encrypted fields instead of failing the run', async () => {
    setupDefaultMapFind([
      makeMap({ id: 'map-empty', entityId: 'audit_logs:other_log', fieldsJson: [] }),
      makeMap({ id: 'map-1' }),
    ])
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'old-hash' }])
    mockDecrypt.mockReturnValue('decrypted-value')

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()

    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('declares no encrypted fields'))
    // The resolvable map was still processed rather than taken down with it.
    const updateCalls = execute.mock.calls.filter(([sql]) => String(sql).match(/^update/i))
    expect(updateCalls.length).toBeGreaterThan(0)
    warnSpy.mockRestore()
  })

  it('--check mode: prints env value, map count, and sampling estimate without writes', async () => {
    setupDefaultMapFind()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-1' }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) {
        return [{ id: 'row-1', resource_id: 'iv:cipher:tag:v1' }]
      }
      return []
    })
    mockDecrypt.mockImplementationOnce(() => 'decrypted-value')

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--check'])
    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(output).toContain('TENANT_DATA_ENCRYPTION')
    expect(output).toContain('Active EncryptionMap records')
    expect(output).toContain('estimated encrypted candidates')
    expect(output).toContain('not a proof of absence')
    expect(execute).not.toHaveBeenCalledWith('BEGIN')
    expect(execute).not.toHaveBeenCalledWith('COMMIT')
    consoleSpy.mockRestore()
  })

  it('--check mode honors the legacy tenant and organization option aliases without writes', async () => {
    setupDefaultMapFind([makeMap({ organizationId: 'org-1' })])
    execute.mockResolvedValue([])

    const logSpy = jest.spyOn(console, 'log').mockImplementation()
    try {
      await getCmd().run(['--tenantId', 'tenant-1', '--organizationId', 'org-1', '--check'])

      const sampleQueries = execute.mock.calls.filter(([query]) => String(query).includes('LIMIT 100'))
      expect(sampleQueries).toHaveLength(1)
      expect(sampleQueries[0][1]).toEqual(['tenant-1', 'org-1'])
      const writes = execute.mock.calls.filter(([query]) => /^(?:UPDATE|DELETE|INSERT|BEGIN|COMMIT)\b/i.test(String(query)))
      expect(writes).toHaveLength(0)
    } finally {
      logSpy.mockRestore()
    }
  })

  it('--check mode: reports malformed payloads with warning when count > 0', async () => {
    setupDefaultMapFind()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-1' }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) {
        return [{ id: 'row-1', resource_id: 'bad:malformed:payload:v1' }]
      }
      return []
    })
    mockDecrypt.mockImplementationOnce(() => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD, 'bad payload')
    })

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--check'])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('malformed payloads (sampled): 1'))
    warnSpy.mockRestore()
  })

  // --check writes nothing, so an unreachable DEK is the diagnosis the operator is asking for.
  // Aborting mid-inspection removes the diagnostic and buys no safety; finish the sweep, then
  // make the incomplete run exit non-zero so automation cannot read it as a clean bill.
  it('--check mode: finishes the sweep when a DEK is unavailable, then fails as incomplete', async () => {
    setupDefaultMapFind()
    const kmsModule = require('@open-mercato/shared/lib/encryption/kms')
    ;(kmsModule.createKmsService as jest.Mock).mockReturnValueOnce({
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    })

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    const logSpy = jest.spyOn(console, 'log').mockImplementation()

    const error = await getCmd()
      .run(['--tenant', 'tenant-1', '--check'])
      .then(() => null, (e: Error) => e)

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('No DEK available for tenant tenant-1'))
    // It reached the closing summary rather than throwing out of the loop.
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(output).toContain('estimated encrypted candidates')
    expect(output).toContain('not a proof of absence')
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('Encryption check incomplete')
    expect(error!.message).toContain('audit_logs:access_log')
    expect(execute).not.toHaveBeenCalledWith('BEGIN')
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('--check mode: reports sample-query failures and exits as incomplete', async () => {
    setupDefaultMapFind()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-1' }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) {
        throw new Error('permission denied for table access_logs')
      }
      return []
    })

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    const logSpy = jest.spyOn(console, 'log').mockImplementation()

    const error = await getCmd()
      .run(['--tenant', 'tenant-1', '--check'])
      .then(() => null, (caughtError: Error) => caughtError)

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Could not sample audit_logs:access_log'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('permission denied'))
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n')
    expect(output).toContain('estimated encrypted candidates')
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('Sample queries failed for audit_logs:access_log')
    expect(execute).not.toHaveBeenCalledWith('BEGIN')
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('--dry-run: scans rows but does not execute UPDATE', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'old-hash' }])
    mockDecrypt.mockReturnValueOnce('decrypted@example.com')

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--dry-run'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(0)
    expect(execute).toHaveBeenCalledWith('BEGIN')
    expect(execute).toHaveBeenCalledWith('COMMIT')
  })

  it('decrypts fields and writes plaintext back to DB', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'old-hash' }])
    mockDecrypt.mockReturnValueOnce('decrypted@example.com')

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(1)
    const [sql, params] = updateCalls[0]
    expect(sql).toMatch(/UPDATE\s+"access_logs"/)
    expect(params).toContain('decrypted@example.com')
    expect(params).toContain(null) // hash field nulled
    expect(params).toContain('row-1')
  })

  it('clears hash fields only when rowDecrypted is true', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([
      { id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'hash-1' },
      { id: 'row-2', resource_id: 'already-plain', email_hash: 'hash-2' },
    ])
    mockDecrypt
      .mockReturnValueOnce('decrypted-value') // row-1 decrypted
      .mockImplementationOnce(() => {
        throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.AUTH_FAILED, 'plaintext')
      }) // row-2 is plaintext

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(1)
    const [, params] = updateCalls[0]
    expect(params).toContain('row-1')
    expect(params).toContain(null) // hash nulled for row-1
    expect(params).not.toContain('row-2')
  })

  it('decrypts an audit field the module declares even when the stored map does not list it', async () => {
    registerCliModules([{
      id: 'audit_logs',
      defaultEncryptionMaps: [{ entityId: 'audit_logs:access_log', fields: [{ field: 'resource_id' }, { field: 'action_label' }] }],
    }])
    getAllMetadata.mockReturnValue([{
      ...accessLogMetadata,
      properties: {
        ...accessLogMetadata.properties,
        actionLabel: { name: 'actionLabel', fieldNames: ['action_label'], columnTypes: ['text'], type: 'text' },
      },
    }])
    setupDefaultMapFind([makeMap({ fieldsJson: [{ field: 'resource_id' }] })])
    setupScopesAndRows([{ id: 'row-1', resource_id: 'sealed-resource', action_label: 'sealed-label' }])
    mockDecrypt.mockImplementation((value: string) => value.replace('sealed', 'plain'))

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((call) => String(call[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0][0]).toContain('"action_label" = ?')
    expect(updateCalls[0][1]).toEqual(expect.arrayContaining(['plain-resource', 'plain-label']))
  })

  it('leaves a column alone that a stored hash rule names but the audit module does not declare', async () => {
    registerCliModules([{
      id: 'audit_logs',
      defaultEncryptionMaps: [{ entityId: 'audit_logs:access_log', fields: [{ field: 'resource_id' }] }],
    }])
    setupDefaultMapFind([makeMap({ fieldsJson: [{ field: 'resource_id', hashField: 'email_hash' }] })])
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'kept' }])
    mockDecrypt.mockReturnValueOnce('decrypted-value')

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((call) => String(call[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0][0]).not.toContain('email_hash')
    expect(updateCalls[0][1]).toContain('decrypted-value')
  })

  it('skips NULL field values silently without warning or update', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: null, email_hash: null }])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    expect(mockDecrypt).not.toHaveBeenCalled()
    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(0)
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('null'))
    warnSpy.mockRestore()
  })

  it.each([
    { flags: [], plaintext: 'secret' },
    { flags: ['--check'], plaintext: 'secret' },
    { flags: [], plaintext: '' },
    { flags: ['--check'], plaintext: '' },
  ])('rejects real wrong-DEK envelopes with %j', async ({ flags, plaintext }) => {
    const actualAes = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/aes')>('@open-mercato/shared/lib/encryption/aes')
    const ciphertext = actualAes.encryptWithAesGcm(plaintext, Buffer.alloc(32, 61).toString('base64')).value
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: ciphertext, email_hash: 'original-hash' }])
    mockDecrypt.mockImplementation((value) => actualAes.decryptWithAesGcmStrict(value, Buffer.alloc(32, 27).toString('base64')))
    const logSpy = jest.spyOn(console, 'log').mockImplementation()
    await expect(getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', ...flags])).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.AUTH_FAILED })
    expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE'))).toHaveLength(0)
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Decryption complete')
  })

  describe('with a Vault key and a derived read key', () => {
    const actualAes = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/aes')>('@open-mercato/shared/lib/encryption/aes')
    const vaultKey = Buffer.alloc(32, 71).toString('base64')
    const derivedKey = Buffer.alloc(32, 83).toString('base64')

    function useTwoKeyKms() {
      const kmsModule = require('@open-mercato/shared/lib/encryption/kms')
      ;(kmsModule.createKmsService as jest.Mock).mockReturnValueOnce({
        isHealthy: () => true,
        getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: vaultKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
        getTenantReadDeks: jest.fn(async (tenantId: string) => [
          { tenantId, key: vaultKey, fetchedAt: Date.now() },
          { tenantId, key: derivedKey, fetchedAt: Date.now() },
        ]),
      })
      mockDecrypt.mockImplementation((value: string, key: string) => actualAes.decryptWithAesGcmStrict(value, key))
    }

    it('--check counts a derived-sealed value as encrypted', async () => {
      useTwoKeyKms()
      setupDefaultMapFind()
      setupScopesAndRows([{ id: 'row-1', resource_id: actualAes.encryptWithAesGcm('derived secret', derivedKey).value }])
      const logSpy = jest.spyOn(console, 'log').mockImplementation()

      await getCmd().run(['--tenant', 'tenant-1', '--check'])

      expect(logSpy.mock.calls.flat().join('\n')).toContain('estimated encrypted candidates (sampled): 1')
      logSpy.mockRestore()
    })

    it('decrypts Vault-sealed and derived-sealed values in one run', async () => {
      useTwoKeyKms()
      const vaultEnvelope = actualAes.encryptWithAesGcm('vault secret', vaultKey).value
      const derivedEnvelope = actualAes.encryptWithAesGcm('derived secret', derivedKey).value
      setupDefaultMapFind()
      setupScopesAndRows([
        { id: 'row-1', resource_id: vaultEnvelope, email_hash: 'hash-1' },
        { id: 'row-2', resource_id: derivedEnvelope, email_hash: 'hash-2' },
      ])
      const logSpy = jest.spyOn(console, 'log').mockImplementation()

      await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

      const updates = execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE'))
      expect(updates).toHaveLength(2)
      expect(updates[0][1]).toEqual(expect.arrayContaining(['vault secret', 'row-1']))
      expect(updates[1][1]).toEqual(expect.arrayContaining(['derived secret', 'row-2']))
      logSpy.mockRestore()
    })

    it('still rejects a value no read key opens', async () => {
      useTwoKeyKms()
      const foreignEnvelope = actualAes.encryptWithAesGcm('foreign', Buffer.alloc(32, 97).toString('base64')).value
      setupDefaultMapFind()
      setupScopesAndRows([{ id: 'row-1', resource_id: foreignEnvelope, email_hash: 'hash-1' }])
      jest.spyOn(console, 'log').mockImplementation()

      await expect(getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.AUTH_FAILED })
      expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE'))).toHaveLength(0)
    })
  })

  it('decrypts an authenticated empty value and continues the maintenance batch', async () => {
    const actualAes = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/aes')>('@open-mercato/shared/lib/encryption/aes')
    const key = Buffer.alloc(32, 43).toString('base64')
    const emptyEnvelope = actualAes.encryptWithAesGcm('', key).raw
    const nextEnvelope = actualAes.encryptWithAesGcm('next value', key).raw
    setupDefaultMapFind()
    setupScopesAndRows([
      { id: 'row-1', resource_id: emptyEnvelope, email_hash: 'empty-hash' },
      { id: 'row-2', resource_id: nextEnvelope, email_hash: 'next-hash' },
    ])
    mockDecrypt.mockImplementation((value: string) => actualAes.decryptWithAesGcmStrict(value, key))
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    const logSpy = jest.spyOn(console, 'log').mockImplementation()

    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updates = execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE'))
    expect(updates).toHaveLength(2)
    expect(updates[0][1]).toEqual(expect.arrayContaining(['', 'row-1', emptyEnvelope]))
    expect(updates[1][1]).toEqual(expect.arrayContaining(['next value', 'row-2', nextEnvelope]))
    expect(warnSpy).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith('COMMIT')
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('idempotency: AUTH_FAILED on all fields produces zero updates', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'already-plain', email_hash: null }])
    mockDecrypt.mockImplementation(() => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.AUTH_FAILED, 'plaintext')
    })

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(0)
  })

  it('MALFORMED_PAYLOAD: reports the incomplete run and leaves encryption maps active', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'bad:b64:!!:v1', email_hash: null }])
    mockDecrypt.mockImplementationOnce(() => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD, 'bad base64')
    })

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    const logSpy = jest.spyOn(console, 'log').mockImplementation()
    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1']),
    ).rejects.toThrow('ciphertext was malformed')

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('MALFORMED_PAYLOAD'))
    const summaryText = warnSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(summaryText).toContain('1 field value(s) returned MALFORMED_PAYLOAD')
    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(0)
    const deactivateCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('UPDATE encryption_maps'),
    )
    expect(deactivateCalls).toHaveLength(0)
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('KMS_UNAVAILABLE: rolls back current batch and rejects', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: null }])
    mockDecrypt.mockImplementationOnce(() => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, 'KMS down')
    })

    jest.spyOn(console, 'error').mockImplementation()
    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1']),
    ).rejects.toThrow()

    expect(execute).toHaveBeenCalledWith('ROLLBACK')
    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(0)
  })

  it('non-TenantDataEncryptionError: rolls back and rejects', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: null }])
    mockDecrypt.mockImplementationOnce(() => { throw new Error('Unexpected raw error') })

    jest.spyOn(console, 'error').mockImplementation()
    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1']),
    ).rejects.toThrow('Unexpected raw error')

    expect(execute).toHaveBeenCalledWith('ROLLBACK')
  })

  it('missing hashField column: fails before reading or updating rows', async () => {
    getAllMetadata.mockReturnValue([{ ...accessLogMetadata, className: 'CustomerEntity', name: 'CustomerEntity', tableName: 'customer_entities' }])
    setupDefaultMapFind([makeMap({
      entityId: 'customers:customer_entity',
      fieldsJson: [{ field: 'resource_id', hashField: 'nonexistent_hash' }],
    })])

    await expect(
      getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1']),
    ).rejects.toThrow('hash field "nonexistent_hash" was not found')

    expect(execute).not.toHaveBeenCalled()
  })

  it('--deactivate-maps: deactivates maps after decryption', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([])

    jest.spyOn(console, 'log').mockImplementation()
    jest.spyOn(console, 'warn').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1'])

    const deactivateCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('UPDATE encryption_maps') && String(c[0]).includes('is_active = false'),
    )
    expect(deactivateCalls).toHaveLength(1)
    expect(deactivateCalls[0][1]).toContain('tenant-1')
  })

  it('--deactivate-maps with --org: retires only the selected organization policy', async () => {
    setupDefaultMapFind([makeMap({ organizationId: 'org-1' })])
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return undefined
      if (sql.includes('SELECT') && sql.includes('access_logs')) return []
      return []
    })

    jest.spyOn(console, 'log').mockImplementation()
    jest.spyOn(console, 'warn').mockImplementation()
    await getCmd().run([
      '--tenant', 'tenant-1',
      '--confirm', 'tenant-1',
      '--org', 'org-1',
      '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1',
    ])

    const deactivateCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('UPDATE encryption_maps') && String(c[0]).includes('is_active = false'),
    )
    expect(deactivateCalls).toHaveLength(1)
    const [deactivateSql, parameters] = deactivateCalls[0]
    expect(deactivateSql).toContain('id IN (?)')
    expect(deactivateSql).not.toMatch(/organization_id\s+IS\s+NULL/)
    expect(parameters).toEqual(['tenant-1', 'map-1'])
  })

  it('--deactivate-maps with --dry-run: does not execute deactivation SQL', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([])

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1', '--dry-run'])

    const deactivateCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('UPDATE encryption_maps'),
    )
    expect(deactivateCalls).toHaveLength(0)
  })

  it.each([
    { exactPolicy: false, expectedCount: 0 },
    { exactPolicy: true, expectedCount: 1 },
  ])('previews only organization policies eligible for retirement (exactPolicy: $exactPolicy)', async ({ exactPolicy, expectedCount }) => {
    const maps = [makeMap({ id: 'fallback-map', organizationId: null })]
    if (exactPolicy) maps.push(makeMap({ id: 'exact-map', organizationId: 'org-1' }))
    setupDefaultMapFind(maps)
    setupScopesAndRows([])
    const log = jest.spyOn(console, 'log').mockImplementation()

    await getCmd().run(['--tenant', 'tenant-1', '--org', 'org-1', '--confirm', 'tenant-1', '--deactivate-maps', '--dry-run'])

    expect(log).toHaveBeenCalledWith(`[dry-run] Would deactivate ${expectedCount} EncryptionMap record(s).`)
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('UPDATE encryption_maps'))).toBe(false)
  })

  it('--batch-size: keyset pagination processes all rows across multiple batches', async () => {
    setupDefaultMapFind()
    let selectCallCount = 0
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return undefined
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-1' }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) {
        selectCallCount++
        if (selectCallCount === 1) {
          return [
            { id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: null },
            { id: 'row-2', resource_id: 'iv:cipher:tag:v1', email_hash: null },
          ]
        }
        if (selectCallCount === 2) {
          return [{ id: 'row-3', resource_id: 'iv:cipher:tag:v1', email_hash: null }]
        }
        return []
      }
      return []
    })
    mockDecrypt.mockReturnValue('decrypted-value')

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--batch-size', '2'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(3)
    // Second SELECT should include keyset id > condition
    const keysetCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('SELECT') && String(c[0]).includes('"id" >'),
    )
    expect(keysetCalls.length).toBeGreaterThan(0)
  })

  it('--entity filter: passes entityId to EncryptionMap find', async () => {
    find.mockImplementation(async (entity: any, where: any) => {
      if (entity === EncryptionMap && where.entityId === 'audit_logs:access_log') return [makeMap()]
      return []
    })
    setupScopesAndRows([])

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run([
      '--tenant', 'tenant-1',
      '--confirm', 'tenant-1',
      '--entity', 'audit_logs:access_log',
    ])

    const findCalls = find.mock.calls.filter((c) => c[0] === EncryptionMap)
    expect(findCalls.length).toBeGreaterThan(0)
    expect(findCalls[0][1]).toMatchObject({ entityId: 'audit_logs:access_log' })
  })

  it('--org filter: passes organizationId to EncryptionMap find and skips DISTINCT query', async () => {
    find.mockImplementation(async (entity: any, where: any) => {
      if (entity === EncryptionMap && where.organizationId === 'org-1') return [makeMap()]
      return []
    })
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return undefined
      if (sql.includes('SELECT') && sql.includes('access_logs')) return []
      return []
    })

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run([
      '--tenant', 'tenant-1',
      '--confirm', 'tenant-1',
      '--org', 'org-1',
    ])

    const findCalls = find.mock.calls.filter((c) => c[0] === EncryptionMap)
    expect(findCalls[0][1]).toMatchObject({ $or: [{ organizationId: 'org-1' }, { organizationId: null }] })
    // No DISTINCT query since org is explicit
    const distinctCalls = execute.mock.calls.filter((c) => String(c[0]).includes('DISTINCT organization_id'))
    expect(distinctCalls).toHaveLength(0)
  })

  it('prints post-step instructions with idempotency note on success', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([])

    const logSpy = jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(output).toContain('TENANT_DATA_ENCRYPTION=false')
    expect(output).toContain('query_index reindex')
    expect(output).toContain('idempotent')
    logSpy.mockRestore()
  })

  it('JSON.parse non-string result: writes raw decrypted string', async () => {
    setupDefaultMapFind([makeMap({ fieldsJson: [{ field: 'resource_id' }] })])
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1' }])
    // Returns a JSON-encoded object string
    mockDecrypt.mockReturnValueOnce('{"key":"value","num":42}')

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const updateCalls = execute.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE'))
    expect(updateCalls).toHaveLength(1)
    // Raw JSON string should be written (not the parsed object)
    expect(updateCalls[0][1]).toContain('{"key":"value","num":42}')
  })

  it('processes global (null org) records by including null scope', async () => {
    setupDefaultMapFind([makeMap({ organizationId: null })])
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return undefined
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: null }]
      if (sql.includes('SELECT') && sql.includes('access_logs')) return []
      return []
    })

    jest.spyOn(console, 'log').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])

    const selectCalls = execute.mock.calls.filter((c) =>
      String(c[0]).includes('SELECT') && String(c[0]).includes('access_logs'),
    )
    // Should have been called with null as the org scope parameter
    expect(selectCalls.some((c) => Array.isArray(c[1]) && c[1][1] === null)).toBe(true)
  })
  it('discovers global-policy scopes from actual data even when organizations have no policy rows', async () => {
    setupDefaultMapFind([makeMap({ organizationId: null })])
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('DISTINCT organization_id')) return [{ organization_id: 'org-unmapped' }, { organization_id: 'org-other' }]
      return []
    })
    await getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1'])
    const distinctCalls = execute.mock.calls.filter(([sql]) => String(sql).includes('DISTINCT organization_id'))
    expect(distinctCalls.every(([sql]) => String(sql).includes('FROM "access_logs"'))).toBe(true)
    const scopes = execute.mock.calls.filter(([sql]) => String(sql).includes('FROM "access_logs"') && !String(sql).includes('SELECT DISTINCT')).map(([, parameters]) => parameters[1])
    expect(scopes).toEqual(expect.arrayContaining([null, 'org-unmapped', 'org-other']))
    expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('LOCK TABLE encryption_maps'))).toBe(true)
  })

  it('retains tenant-wide fallback maps after an organization-only sweep', async () => {
    setupDefaultMapFind([makeMap({ organizationId: null })])
    setupScopesAndRows([])
    const warn = jest.spyOn(console, 'warn').mockImplementation()
    await getCmd().run(['--tenant', 'tenant-1', '--org', 'org-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1'])
    expect(find.mock.calls[0][1]).toMatchObject({ $or: [{ organizationId: 'org-1' }, { organizationId: null }] })
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('UPDATE encryption_maps'))).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fallback encryption maps remain active'))
  })

  it('fails the protected final sweep if a writer re-encrypted a row before locks were acquired', async () => {
    setupDefaultMapFind()
    const aes = jest.requireActual('@open-mercato/shared/lib/encryption/aes')
    const ciphertext = aes.encryptWithAesGcm('changed', Buffer.alloc(32, 9).toString('base64')).value
    let locked = false
    execute.mockImplementation(async (sql: string) => {
      if (sql.startsWith('LOCK TABLE')) locked = true
      if (locked && sql.startsWith('SELECT')) return [{ resource_id: ciphertext }]
      return []
    })
    await expect(getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps', '--confirm-offline-maintenance', 'tenant-1'])).rejects.toThrow('protected final sweep')
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('UPDATE encryption_maps'))).toBe(false)
  })

  it('does not overwrite a row changed between selection and decryption update', async () => {
    setupDefaultMapFind()
    setupScopesAndRows([{ id: 'row-1', resource_id: 'iv:cipher:tag:v1', email_hash: 'old-hash' }])
    const normalExecute = execute.getMockImplementation()!
    execute.mockImplementation(async (sql: string) => sql.includes('RETURNING') ? [] : normalExecute(sql))
    mockDecrypt.mockReturnValue('plaintext')
    await expect(getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1'])).rejects.toThrow('changed concurrently')
    const [sql, parameters] = execute.mock.calls.find(([sql]) => String(sql).includes('RETURNING'))!
    expect(sql).toContain('IS NOT DISTINCT FROM ?')
    expect(parameters).toEqual(expect.arrayContaining(['iv:cipher:tag:v1', 'old-hash']))
  })

  it('refuses online policy retirement before reading or changing data', async () => {
    await expect(getCmd().run(['--tenant', 'tenant-1', '--confirm', 'tenant-1', '--deactivate-maps'])).rejects.toThrow('--confirm-offline-maintenance')
    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

})
