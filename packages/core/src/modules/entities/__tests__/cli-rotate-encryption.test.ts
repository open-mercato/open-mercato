/** @jest-environment node */
import { CustomFieldDef, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { decryptWithAesGcm, hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import type { RotationProtectionService, RotationKeyProviders } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerCliModules } from '@open-mercato/shared/modules/registry'

const scopeTenantId = 'a0000000-0000-4000-8000-000000000001'
const scopeOrganizationId = 'b0000000-0000-4000-8000-000000000001'

// Register mock entity IDs for the test
registerEntityIds({
  audit_logs: {
    access_log: 'audit_logs:access_log',
  },
} as any)

let mockProtectionService: RotationProtectionService | undefined
const execute = jest.fn()
const find = jest.fn()
const getAllMetadata = jest.fn()

jest.mock('../lib/rotate-unmapped-stores', () => ({
  rotateUnmappedStores: jest.fn(async () => 0),
}))

jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(async () => ({ processed: 0, synchronized: 0, fieldChanges: 0, skipped: 0 })),
  getAggregatedCustomEntityConfigs: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/encryption/aes', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/aes')
  return {
    ...actual,
    decryptWithAesGcm: jest.fn(),
  }
})

// A shape-valid `<iv>:<ct>:<tag>:v1` envelope look-alike: the guard the CLI now uses
// (`isEncryptedPayloadShape`) validates decoded byte lengths, so a fixture like the old
// literal `'iv:cipher:tag:v1'` no longer reads as "already encrypted".
const shapeValidCiphertext = (value: string) => {
  const iv = Buffer.alloc(12, 7).toString('base64')
  const tag = Buffer.alloc(16, 9).toString('base64')
  return `${iv}:${Buffer.from(value).toString('base64')}:${tag}:v1`
}

const getDek = jest.fn()
const requireWriteDek = jest.fn()
const encryptEntityPayload = jest.fn()

const defaultGetDek = async (tenantId: string) => ({ tenantId, key: 'new-key', fetchedAt: 0 })
const defaultEncryptEntityPayload = async (_entityId: string, payload: Record<string, unknown>) => {
  const next: Record<string, unknown> = { ...payload }
  Object.entries(payload).forEach(([key, value]) => {
    if (typeof value === 'string') {
      next[key] = `enc:${value}`
    } else {
      next[key] = `enc:${JSON.stringify(value)}`
    }
  })
  return next
}

jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  parseDecryptedFieldValue: jest.requireActual('@open-mercato/shared/lib/encryption/tenantDataEncryptionService').parseDecryptedFieldValue,
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    isEnabled: () => true,
    getWriteDek: (...args: unknown[]) => getDek(...args),
    requireWriteDek: (...args: unknown[]) => requireWriteDek(...args),
    encryptEntityPayload: (...args: unknown[]) => encryptEntityPayload(...args),
  })),
  resolveEncryptionKeyId: (entityId: string, keyScope: string | undefined, tenantId: string | null | undefined) =>
    (keyScope === 'system' ? `system:${entityId}` : tenantId ?? null),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'rotationProtectionService' ? mockProtectionService : ({
      getConnection: () => ({ execute }),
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
    resourceId: {
      name: 'resourceId',
      fieldNames: ['resource_id'],
      columnTypes: ['text'],
      type: 'text',
    },
    contextJson: {
      name: 'contextJson',
      fieldNames: ['context_json'],
      columnTypes: ['jsonb'],
      type: 'jsonb',
    },
  },
}

const TenantDataEncryptionServiceMock = TenantDataEncryptionService as unknown as jest.Mock

describe('entities rotate-encryption-key CLI', () => {
  let cli: Array<{ command: string; run: (args: string[]) => Promise<void> }>

  beforeEach(() => {
    jest.clearAllMocks()
    registerCliModules([])
    mockProtectionService = undefined
    execute.mockReset()
    execute.mockImplementation(async (sql: string) => sql.includes('RETURNING') ? [{ id: 'row-1' }] : [])
    getAllMetadata.mockReturnValue([accessLogMetadata])
    getDek.mockImplementation(defaultGetDek)
    requireWriteDek.mockImplementation(defaultGetDek)
    encryptEntityPayload.mockImplementation(defaultEncryptEntityPayload)
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    cli = require('@open-mercato/core/modules/entities/cli').default
  })

  it.each([
    [['--tenant', 'bad'], '--tenant'],
    [['--tenantId'], '--tenant'],
    [['--org='], '--org'],
    [['--organization', 'b000-0000000040008000000000000001}'], '--org'],
    [['--organizationId', 'b-0000000000040008000000000000001'], '--org'],
  ] as const)('rejects invalid scope arguments %j before database queries', async (args, flag) => {
    await expect(cli.find(command => command.command === 'rotate-encryption-key')!
      .run([...args, '--dry-run'])).rejects.toThrow(`${flag} requires a UUID`)
    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps all-tenant and deprecated-key warnings plus guard refusal as existing-schema NDJSON', async () => {
    const previous = process.env.OM_ROTATION_PROGRESS
    process.env.OM_ROTATION_PROGRESS = 'json'
    const warnings: string[] = []
    const warn = jest.spyOn(console, 'warn').mockImplementation(value => { warnings.push(String(value)) })
    const error = jest.spyOn(console, 'error').mockImplementation(value => { warnings.push(String(value)) })
    try {
      await expect(cli.find(command => command.command === 'rotate-encryption-key')!.run(['--allow-unsafe-old-key', '--old-key', 'synthetic-never-display'])).rejects.toThrow('explicitly accept')
      expect(warnings).toHaveLength(3)
      const events = warnings.map(value => JSON.parse(value))
      expect(events.every(event => event.schemaVersion === 1 && event.type === 'phase.changed')).toBe(true)
      expect(events.some(event => event.phase === 'rotation.warning' && event.entity.includes('--tenant'))).toBe(true)
      expect(events.some(event => event.phase === 'rotation.unprotected')).toBe(true)
      expect(warnings.join('')).not.toContain('synthetic-never-display')
      expect(warnings.join('')).not.toContain('\u001b')
      expect(warnings.join('')).not.toContain('⚠')
      expect(execute).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore(); error.mockRestore()
      if (previous === undefined) delete process.env.OM_ROTATION_PROGRESS
      else process.env.OM_ROTATION_PROGRESS = previous
    }
  })

  const singleMapFixture = () => {
    find.mockImplementation(async (entity: any) => {
      if (entity === EncryptionMap) {
        return [{
          entityId: 'audit_logs:access_log',
          tenantId: scopeTenantId,
          organizationId: scopeOrganizationId,
          fieldsJson: [{ field: 'resource_id' }, { field: 'context_json' }],
          deletedAt: null,
        }]
      }
      if (entity === Organization) return [{ id: scopeOrganizationId, tenantId: scopeTenantId }]
      return []
    })
  }

  it('rotates mapped fields with old key and updates rows', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    const encryptedValue = shapeValidCiphertext('cipher')

    singleMapFixture()

    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: encryptedValue, context_json: JSON.stringify(encryptedValue) },
    ])
    ;(decryptWithAesGcm as jest.Mock)
      .mockReturnValueOnce('resource-value')
      .mockReturnValueOnce('{"note":"hello"}')

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenantId', '{A0000000000040008000000000000001}', '--organizationId', 'B000-0000-0000-4000-8000-0000-0000-0001'])

    expect(decryptWithAesGcm).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(3)
    const updateCall = execute.mock.calls[2]
    expect(updateCall[0]).toMatch(/UPDATE\s+"access_logs"/)
    expect(updateCall[0]).toContain('"context_json" IS NOT DISTINCT FROM ?::jsonb')
    expect(updateCall[1]).toEqual([
      'enc:resource-value',
      '"enc:{\\"note\\":\\"hello\\"}"',
      'row-1',
      scopeTenantId,
      scopeOrganizationId,
      encryptedValue,
      JSON.stringify(encryptedValue),
    ])
  })

  it.each([
    '{"number":9007199254740993}',
    '[9007199254740993]',
    '{"number":0.123456789012345678901234567890}',
    ' { "number": 9007199254740993 } ',
  ])('preserves the original decrypted JSON text during rotation: %s', async (plaintext) => {
    const rotate = cli.find((candidate) => candidate.command === 'rotate-encryption-key')!
    const ciphertext = shapeValidCiphertext('cipher')
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: null, context_json: JSON.stringify(ciphertext) },
    ])
    jest.mocked(decryptWithAesGcm).mockReturnValueOnce(plaintext)

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      { context_json: plaintext },
      scopeTenantId,
      scopeOrganizationId,
      { createMissingDek: true },
    )
    expect(execute.mock.calls[2][1][0]).toBe(JSON.stringify(`enc:${plaintext}`))
  })

  it('uses a protected previous KMS to rotate Vault source rows without a previous derived root', async () => {
    singleMapFixture()
    const previous = { isHealthy: () => true, getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'vault-source-fixture-key', fetchedAt: 0 })), createTenantDek: jest.fn() }
    const target = { isHealthy: () => true, getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'target-fixture-key', fetchedAt: 0 })), createTenantDek: jest.fn() }
    mockProtectionService = { protect: async (context, operation) => {
      expect(context.previousKey).toBeNull()
      await operation({ kms: target, previousKms: previous })
    } }
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: shapeValidCiphertext('old'), context_json: null }]).mockResolvedValueOnce([{ id: 'row-1' }]).mockResolvedValueOnce([{ verified: '1' }])
    ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('retained logical value')
    await cli.find(command => command.command === 'rotate-encryption-key')!.run(['--tenant', scopeTenantId, '--org', scopeOrganizationId])
    expect(previous.getTenantDek).toHaveBeenCalledWith(scopeTenantId)
    expect(encryptEntityPayload.mock.calls[0]![1]).toEqual({ resource_id: 'retained logical value' })
    expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(true)
    expect(previous.createTenantDek).not.toHaveBeenCalled()
    expect(target.createTenantDek).not.toHaveBeenCalled()
    expect(TenantDataEncryptionServiceMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kms: target, strictProvider: true }))
  })

  it('builds a strictProvider service on the configured provider for an unprotected rotation (D41)', async () => {
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    await cli.find(command => command.command === 'rotate-encryption-key')!.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])
    expect(TenantDataEncryptionServiceMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ strictProvider: true, isolatedKeyCache: false }))
  })

  it('aborts without overwriting a sealed row when the key is lost mid-run under plaintext (D41)', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    try {
      singleMapFixture()
      const previous = { isHealthy: () => true, getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'vault-source-fixture-key', fetchedAt: 0 })), createTenantDek: jest.fn() }
      const target = { isHealthy: () => true, getTenantDek: jest.fn(async (tenantId: string) => ({ tenantId, key: 'target-fixture-key', fetchedAt: 0 })), createTenantDek: jest.fn() }
      mockProtectionService = { protect: async (_context, operation) => { await operation({ kms: target, previousKms: previous }) } }
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: shapeValidCiphertext('old'), context_json: null }])
      ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('retained logical value')
      encryptEntityPayload.mockRejectedValueOnce(Object.assign(new Error('[internal] encryption unavailable'), { status: 503 }))
      await expect(cli.find(command => command.command === 'rotate-encryption-key')!.run(['--tenant', scopeTenantId, '--org', scopeOrganizationId])).rejects.toBeDefined()
      expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
    } finally {
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    }
  })

  it.each([
    '{"number":9007199254740993}',
    '[9007199254740993]',
    '{"number":0.123456789012345678901234567890}',
    ' { "number": 9007199254740993 } ',
  ])('preserves structured plaintext JSON during initial encryption: %s', async (plaintext) => {
    const encrypt = cli.find((candidate) => candidate.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: null, context_json: plaintext },
    ])

    await encrypt.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(execute.mock.calls[2][1]).toContain(JSON.stringify(`enc:${plaintext.trim()}`))
  })

  // Regression for #5951: a row sealed under neither --old-key nor the current tenant key
  // used to be handed to the encrypt path verbatim, which wrapped the ciphertext in a second
  // envelope and wrote the result. Skip and report the row instead of corrupting it.
  it('skips a row whose ciphertext opens under neither the old nor the current key', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: shapeValidCiphertext('cipher'), context_json: null },
    ])
    // Neither key opens it.
    ;(decryptWithAesGcm as jest.Mock).mockReturnValue(null)
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', scopeTenantId, '--org', scopeOrganizationId]),
    ).rejects.toThrow('could not be rotated')

    // The unopenable field must not reach the encrypt path at all.
    expect(encryptEntityPayload.mock.calls[0][1]).not.toHaveProperty('resource_id')
    // Only the select ran — no UPDATE re-wrapped the ciphertext.
    expect(execute).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('opens under neither the previous nor the current tenant key'))

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('keeps an already-rotated row in the payload so the service skips it', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    const alreadyRotated = shapeValidCiphertext('cipher')
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: alreadyRotated, context_json: null },
    ])
    // The old key fails, the current key succeeds: this row was rotated by an earlier,
    // interrupted run. It must be left alone rather than reported as unrecoverable.
    ;(decryptWithAesGcm as jest.Mock)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce('already-rotated')
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(encryptEntityPayload.mock.calls[0][1]).toHaveProperty('resource_id', alreadyRotated)
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('opens under neither'))

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  // Regression: a real plaintext value that merely looks like an encrypted envelope (four
  // colon-separated segments ending in "v1") must never enter rotation at all — the loose
  // `isEncryptedPayload` check used to treat it as ciphertext, find that neither key opens
  // it, and falsely warn "opens under neither ... key" for a value that was never encrypted.
  // The strict `isEncryptedPayloadShape` check excludes it up front instead.
  it('never enters a plaintext value that only looks like an encrypted envelope', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    const looksEncryptedButIsnt = 'user:supplied:colon:v1'
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: looksEncryptedButIsnt, context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(decryptWithAesGcm).not.toHaveBeenCalled()
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('opens under neither'))
    // No update was issued for the untouched plaintext row — only the select ran.
    expect(execute).toHaveBeenCalledTimes(2)

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  // Regression for #5951: in encrypt mode (no --old-key) a column already holding a
  // shape-valid envelope sealed under a *different* key used to reach encryptEntityPayload
  // verbatim, where the real service throws WRONG_KEY and aborts the whole run with no
  // try/catch anywhere in the call chain. The guard must exclude any shape-valid envelope
  // from the payload in encrypt mode, the same way rotate mode excludes plaintext.
  it('never enters a shape-valid envelope into the payload in encrypt mode (no --old-key)', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    const foreignDekEnvelope = shapeValidCiphertext('cipher')
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: foreignDekEnvelope, context_json: JSON.stringify('plain text') },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(encryptEntityPayload).toHaveBeenCalledTimes(1)
    expect(encryptEntityPayload.mock.calls[0][1]).not.toHaveProperty('resource_id')
    expect(encryptEntityPayload.mock.calls[0][1]).toHaveProperty('context_json', 'plain text')

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  // Regression for #5950: encryptEntityPayload provisions a tenant DEK in KMS/Vault
  // the first time it runs for a tenant, so a dry run against a tenant that has none
  // used to create real key material as a side effect.
  it('provisions no DEK on --dry-run when the tenant has none, and still reports the pending rows', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    getDek.mockResolvedValue(null)
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(2) // the select only — no update was issued
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no key material was provisioned'))
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[dry-run] Encrypted 1 record(s)'))

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('asks the encryption service not to create a missing DEK while dry-running', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      expect.anything(),
      scopeTenantId,
      scopeOrganizationId,
      { createMissingDek: false },
    )
    expect(execute).toHaveBeenCalledTimes(2) // still no update on a dry run

    logSpy.mockRestore()
  })

  it('allows DEK provisioning on a real run', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      expect.anything(),
      scopeTenantId,
      scopeOrganizationId,
      { createMissingDek: true },
    )
    expect(execute).toHaveBeenCalledTimes(3) // select + update

    logSpy.mockRestore()
  })

  it('reads the previous key from the environment without requiring it in argv', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-secret'
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 'row-1', resource_id: shapeValidCiphertext('cipher'), context_json: null },
    ])
    ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('resource-value')

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(decryptWithAesGcm).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('warns when the legacy --old-key argument carries key material', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TENANT_DATA_ENCRYPTION_OLD_KEY'))
    warnSpy.mockRestore()
  })

  it('rejects conflicting environment and argv keys before accessing data', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'environment-secret'

    await expect(
      rotate.run(['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', 'argument-secret', '--tenant', scopeTenantId]),
    ).rejects.toThrow('contain different values')

    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects disabled encryption instead of returning a successful result', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION = 'no'

    await expect(
      rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId]),
    ).rejects.toThrow('TENANT_DATA_ENCRYPTION is disabled')

    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not print key-derived fingerprints in debug mode', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-secret'
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--debug'])

    const output = logSpy.mock.calls.flat().map(String).join('\n').toLowerCase()
    expect(output).not.toContain('fingerprint')
    expect(getDek).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('fails before querying mapped rows when entity metadata is missing', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    getAllMetadata.mockReturnValue(new Map())

    const error = await rotate
      .run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])
      .then(() => null, (e: Error) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('audit_logs:access_log')
    expect(error!.message).toContain('No rows were changed')
    // The remediation has to be in the message: rotation has no --entity flag to route around a
    // stale map with, so an operator who cannot act on this text cannot rotate at all.
    expect(error!.message).toContain('is the module that owns it still enabled?')
    expect(error!.message).toContain('encryption_maps')
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses invalid ORM maps before loading custom document definitions', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    singleMapFixture()
    getAllMetadata.mockReturnValue(new Map())

    await expect(
      rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run']),
    ).rejects.toThrow('No rows were changed')

    expect(find.mock.calls.map((call) => call[0])).not.toContain(CustomFieldDef)
    expect(execute).not.toHaveBeenCalled()
  })

  // A map with no mapped fields has nothing to rotate, so skipping it cannot silently leave a
  // field sealed under the old key — the failure mode the preflight exists to prevent.
  it('skips a map that declares no encrypted fields instead of failing the run', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    find.mockImplementation(async (entity: any) => {
      if (entity === EncryptionMap) {
        return [
          {
            id: 'map-empty',
            entityId: 'audit_logs:other_log',
            tenantId: scopeTenantId,
            organizationId: scopeOrganizationId,
            fieldsJson: [],
            deletedAt: null,
          },
          {
            id: 'map-1',
            entityId: 'audit_logs:access_log',
            tenantId: scopeTenantId,
            organizationId: scopeOrganizationId,
            fieldsJson: [{ field: 'resource_id' }],
            deletedAt: null,
          },
        ]
      }
      if (entity === Organization) return [{ id: scopeOrganizationId, tenantId: scopeTenantId }]
      return []
    })
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('declares no encrypted fields'))
    expect(execute).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  // encryption.mdx ("Backfilling system-scoped records") states that these commands walk
  // encryption_maps and skip every row without a tenant, because a tenant key cannot open
  // system-scoped ciphertext. A preflight that aborts on one would contradict the shipped docs
  // and leave the operator no way to rotate the rest of the scope.
  it('skips a tenantless map, as the system-scoped backfill docs promise, instead of failing', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    find.mockImplementation(async (entity: any) => {
      if (entity === EncryptionMap) {
        return [
          {
            id: 'map-systemish',
            entityId: 'audit_logs:other_log',
            tenantId: null,
            organizationId: null,
            fieldsJson: [{ field: 'resource_id' }],
            deletedAt: null,
          },
          {
            id: 'map-1',
            entityId: 'audit_logs:access_log',
            tenantId: scopeTenantId,
            organizationId: scopeOrganizationId,
            fieldsJson: [{ field: 'resource_id' }],
            deletedAt: null,
          },
        ]
      }
      if (entity === Organization) return [{ id: scopeOrganizationId, tenantId: scopeTenantId }]
      return []
    })
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('backfill-system-encryption'))
    expect(execute).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
  it('previews custom entity documents even when no ORM encryption maps exist', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    find.mockImplementation(async (entity: unknown) => entity === CustomFieldDef ? [{
      isActive: true,
      entityId: 'user:private_record',
      key: 'secret',
      kind: 'text',
      tenantId: scopeTenantId,
      organizationId: scopeOrganizationId,
      configJson: { encrypted: true },
      updatedAt: new Date(),
    }] : [])
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{
      id: 'document-1',
      entity_type: 'user:private_record',
      tenant_id: scopeTenantId,
      organization_id: scopeOrganizationId,
      doc: { 'cf:secret': 'legacy' },
    }])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[0][0]).toContain('from custom_entities_storage')
    expect(logSpy).toHaveBeenCalledWith('[dry-run] Encrypted 1 custom entity document(s).')
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('rejects legacy argv key material unless the unsafe compatibility bridge is explicit', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    await expect(rotate.run(['--acknowledge-unprotected-key-rotation', '--old-key', 'old-secret', '--tenant', scopeTenantId])).rejects.toThrow('--allow-unsafe-old-key')
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not overwrite a concurrently changed value during rotation', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }]).mockResolvedValueOnce([])
    await expect(rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])).rejects.toThrow('changed concurrently')
    expect(execute.mock.calls[2][0]).toContain('IS NOT DISTINCT FROM ?')
    expect(execute.mock.calls[2][1]).toContain('plain-value')
  })

  it('resumes the mapped native cursor and checkpoints only after committed batch readback',async()=>{
    singleMapFixture()
    const checkpointBatch=jest.fn(async()=>{
      expect(execute.mock.calls[execute.mock.calls.length-1]![0]).toContain('count(*)::text AS verified')
    })
    const kms={isHealthy:()=>true,getTenantDek:async()=>({tenantId:scopeTenantId,key:'new-key',fetchedAt:0}),createTenantDek:async()=>null}
    const providers:RotationKeyProviders={kms,previousKms:null,resumeCursor:async()=>['row-000'],checkpointBatch}
    mockProtectionService={protect:async(_context,operation)=>operation(providers)}
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id:'row-002',resource_id:'plain-value',context_json:null}]).mockResolvedValueOnce([{id:'row-002'}]).mockResolvedValueOnce([{verified:'1'}])
    await cli.find(entry=>entry.command==='rotate-encryption-key')!.run(['--tenant',scopeTenantId,'--org',scopeOrganizationId])
    expect(execute.mock.calls[1]![1]).toContain('row-000')
    expect(checkpointBatch).toHaveBeenCalledWith(expect.objectContaining({cursor:['row-002'],readRows:1,writtenRows:1}))
  })

  it.each(['1.0000000000000000001','1.0','1e0'])('protected mapped JSON preserves numeric token %s while retaining legacy lookup normalization',async token=>{
    const plaintext=`{"n":${token}}`,ciphertext=shapeValidCiphertext('old-json')
    registerCliModules([{id:'audit_logs',defaultEncryptionMaps:[{entityId:'audit_logs:access_log',fields:[{field:'contextJson',hashField:'contextHash'}]}]}])
    getAllMetadata.mockReturnValue([{...accessLogMetadata,properties:{...accessLogMetadata.properties,contextHash:{name:'contextHash',fieldNames:['context_hash'],columnTypes:['text'],type:'text'}}}])
    find.mockImplementation(async(entity:unknown)=>entity===EncryptionMap?[{id:'precision-map',entityId:'audit_logs:access_log',tenantId:scopeTenantId,organizationId:scopeOrganizationId,fieldsJson:[{field:'contextJson',hashField:'contextHash'}],deletedAt:null}]:[])
    const kms={isHealthy:()=>true,getTenantDek:async()=>({tenantId:scopeTenantId,key:'old-key',fetchedAt:0}),createTenantDek:async()=>null}
    mockProtectionService={protect:async(_context,operation)=>operation({kms,previousKms:kms})}
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id:'row-1',context_json:JSON.stringify(ciphertext),context_hash:'legacy-old'}]).mockResolvedValueOnce([{id:'row-1'}]).mockResolvedValueOnce([{verified:'1'}])
    ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce(plaintext)
    await cli.find(entry=>entry.command==='rotate-encryption-key')!.run(['--allow-unsafe-old-key','--old-key','old-secret','--tenant',scopeTenantId,'--org',scopeOrganizationId])
    const payload=encryptEntityPayload.mock.calls[0]![1] as Record<string,unknown>
    expect(JSON.stringify(payload.contextJson)).toBe(plaintext)
    const update=execute.mock.calls.find(([sql])=>String(sql).startsWith('UPDATE'))!
    expect(update[1]).toContain(JSON.stringify(`enc:${plaintext}`))
    expect(update[1]).toContain(hashForLookup('{"n":1}'))
  })
  it('preserves the writer’s cleared digest during protected rotation', async () => {
    const ciphertext = shapeValidCiphertext('old-address')
    registerCliModules([{ id: 'audit_logs', defaultEncryptionMaps: [{ entityId: 'audit_logs:access_log', fields: [{ field: 'resourceId', hashField: 'resourceHash' }] }] }])
    const field = { name: 'resourceHash', fieldNames: ['resource_hash'], columnTypes: ['text'], type: 'text' }
    getAllMetadata.mockReturnValue([{ ...accessLogMetadata, properties: { ...accessLogMetadata.properties, resourceHash: field } }])
    find.mockImplementation(async (entity: unknown) => entity === EncryptionMap ? [{
      id: 'keyed-map', entityId: 'audit_logs:access_log', tenantId: scopeTenantId, organizationId: scopeOrganizationId,
      fieldsJson: [{ field: 'resourceId', hashField: 'resourceHash' }], deletedAt: null,
    }] : [])
    const kms = { isHealthy: () => true, getTenantDek: defaultGetDek, createTenantDek: async () => null }
    mockProtectionService = { protect: async (_context, operation) => operation({ kms, previousKms: kms }) }
    execute.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'row-1', resource_id: ciphertext, resource_hash: 'previous-hash' }])
      .mockResolvedValueOnce([{ id: 'row-1' }]).mockResolvedValueOnce([{ verified: '1' }])
    jest.mocked(decryptWithAesGcm).mockReturnValueOnce('user@example.com')
    encryptEntityPayload.mockResolvedValueOnce({ resourceId: 'encrypted-value', resourceHash: null })

    await cli.find((entry) => entry.command === 'rotate-encryption-key')!.run(['--tenant', scopeTenantId, '--org', scopeOrganizationId])

    const update = execute.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))
    expect(update?.[1]).toContain(null)
    expect(update?.[1]).not.toContain(hashForLookup('user@example.com'))
  })
  it('rotates an audit value without writing a hash column the module does not declare', async () => {
    const ciphertext = shapeValidCiphertext('old-address')
    const field = { name: 'resourceHash', fieldNames: ['resource_hash'], columnTypes: ['text'], type: 'text' }
    getAllMetadata.mockReturnValue([{ ...accessLogMetadata, properties: { ...accessLogMetadata.properties, resourceHash: field } }])
    find.mockImplementation(async (entity: unknown) => entity === EncryptionMap ? [{
      id: 'stored-map', entityId: 'audit_logs:access_log', tenantId: scopeTenantId, organizationId: scopeOrganizationId,
      fieldsJson: [{ field: 'resourceId', hashField: 'resourceHash' }], deletedAt: null,
    }] : [])
    const kms = { isHealthy: () => true, getTenantDek: defaultGetDek, createTenantDek: async () => null }
    mockProtectionService = { protect: async (_context, operation) => operation({ kms, previousKms: kms }) }
    execute.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'row-1', resource_id: ciphertext, resource_hash: 'kept' }])
      .mockResolvedValueOnce([{ id: 'row-1' }]).mockResolvedValueOnce([{ verified: '1' }])
    jest.mocked(decryptWithAesGcm).mockReturnValueOnce('user@example.com')
    encryptEntityPayload.mockResolvedValueOnce({ resourceId: 'encrypted-value', resourceHash: 'replaced' })

    await cli.find((entry) => entry.command === 'rotate-encryption-key')!.run(['--tenant', scopeTenantId, '--org', scopeOrganizationId])

    const update = execute.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))
    expect(update?.[1]).toContain('encrypted-value')
    expect(String(update?.[0])).not.toContain('resource_hash')
  })
  it('rotates an audit field the module declares even when the stored map does not list it', async () => {
    registerCliModules([{ id: 'audit_logs', defaultEncryptionMaps: [{ entityId: 'audit_logs:access_log', fields: [{ field: 'resourceId' }] }] }])
    const ciphertext = shapeValidCiphertext('old-value')
    find.mockImplementation(async (entity: unknown) => entity === EncryptionMap ? [{
      id: 'stored-map', entityId: 'audit_logs:access_log', tenantId: scopeTenantId, organizationId: scopeOrganizationId,
      fieldsJson: [{ field: 'contextJson' }], isActive: true, deletedAt: null,
    }] : [])
    const kms = { isHealthy: () => true, getTenantDek: defaultGetDek, createTenantDek: async () => null }
    mockProtectionService = { protect: async (_context, operation) => operation({ kms, previousKms: kms }) }
    getAllMetadata.mockReturnValue([{
      ...accessLogMetadata,
      properties: {
        ...accessLogMetadata.properties,
        tenantId: { name: 'tenantId', fieldNames: ['tenant_id'], columnTypes: ['uuid'], type: 'uuid' },
        organizationId: { name: 'organizationId', fieldNames: ['organization_id'], columnTypes: ['uuid'], type: 'uuid' },
      },
    }])
    const coverageQueries: string[] = []
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM encryption_maps AS map')) {
        coverageQueries.push(sql)
        return []
      }
      if (sql.includes('RETURNING')) return [{ id: 'row-1' }]
      if (sql.includes('count(')) return [{ verified: '1' }]
      if (sql.includes('AS maintenance_rows')) return [{ id: 'row-1', resource_id: ciphertext, context_json: null }]
      return []
    })
    jest.mocked(decryptWithAesGcm).mockReturnValueOnce('plain-value')

    await cli.find((entry) => entry.command === 'rotate-encryption-key')!.run(['--tenant', scopeTenantId, '--org', scopeOrganizationId])

    expect(coverageQueries).toHaveLength(1)
    expect(coverageQueries[0]).not.toContain('fields_json')
    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log', { resourceId: 'plain-value' }, scopeTenantId, scopeOrganizationId, { createMissingDek: true },
    )
  })
  it.each(['{hello','[Street]foo','1.0',''])('protected mapped TEXT %s retains the existing plaintext heuristic',async plaintext=>{
    const ciphertext=plaintext === '' ? `${Buffer.alloc(12).toString('base64')}::${Buffer.alloc(16).toString('base64')}:v1` : shapeValidCiphertext('old-text')
    find.mockImplementation(async(entity:unknown)=>entity===EncryptionMap?[{id:'text-map',entityId:'audit_logs:access_log',tenantId:scopeTenantId,organizationId:scopeOrganizationId,fieldsJson:[{field:'resourceId'}],deletedAt:null}]:[])
    const kms={isHealthy:()=>true,getTenantDek:async()=>({tenantId:scopeTenantId,key:'old-key',fetchedAt:0}),createTenantDek:async()=>null}
    mockProtectionService={protect:async(_context,operation)=>operation({kms,previousKms:kms})}
    execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id:'row-1',resource_id:ciphertext}]).mockResolvedValueOnce([{id:'row-1'}]).mockResolvedValueOnce([{verified:'1'}])
    ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce(plaintext)
    await cli.find(entry=>entry.command==='rotate-encryption-key')!.run(['--allow-unsafe-old-key','--old-key','old-secret','--tenant',scopeTenantId,'--org',scopeOrganizationId])
    expect(encryptEntityPayload.mock.calls[0]![1]).toEqual({resourceId:plaintext})
    expect(execute.mock.calls.find(([sql])=>String(sql).startsWith('UPDATE'))![1]).toContain(`enc:${plaintext}`)
  })

  describe('with Vault write keys and the env fallback key as the previous key (Phase 3, D60, D67)', () => {
    const fallbackSecret = 'b7c1e9f04d2a6e8135c7a9d0f2b4e6a8c0d2f4b6'
    const vaultKey = Buffer.alloc(32, 5).toString('base64')
    const actualAes = jest.requireActual('@open-mercato/shared/lib/encryption/aes')
    const vaultEnv = { VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: 'rotation-token', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret }
    const saved: Record<string, string | undefined> = {}

    beforeEach(() => {
      for (const [name, value] of Object.entries(vaultEnv)) {
        saved[name] = process.env[name]
        process.env[name] = value
      }
      jest.mocked(decryptWithAesGcm).mockImplementation((value: string, key: string) => actualAes.decryptWithAesGcm(value, key))
      getDek.mockResolvedValue({ tenantId: scopeTenantId, key: vaultKey, fetchedAt: 0 })
      requireWriteDek.mockResolvedValue({ tenantId: scopeTenantId, key: vaultKey, fetchedAt: 0 })
    })

    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      jest.mocked(decryptWithAesGcm).mockReset()
    })

    const derivedKey = async () => {
      const { createDerivedKeyKmsService } = jest.requireActual('@open-mercato/shared/lib/encryption/kms')
      return (await createDerivedKeyKmsService(fallbackSecret).getTenantDek(scopeTenantId)).key as string
    }
    const rotate = () => cli.find((entry) => entry.command === 'rotate-encryption-key')!

    it('does not count a derived-sealed value as current and re-seals it under the Vault write key', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      const sealed = actualAes.encryptWithAesGcm('derived-value', await derivedKey()).value
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: sealed, context_json: null }])

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

      expect(encryptEntityPayload).toHaveBeenCalledWith('audit_logs:access_log', { resource_id: 'derived-value' }, scopeTenantId, scopeOrganizationId, { createMissingDek: true })
      const update = execute.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))
      expect(update?.[1]).toContain('enc:derived-value')
    })

    it('leaves a value already sealed with the Vault write key in the payload so the service skips it', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      const sealed = actualAes.encryptWithAesGcm('vault-value', vaultKey).value
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: sealed, context_json: null }])

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

      expect(encryptEntityPayload.mock.calls[0][1]).toEqual({ resource_id: sealed })
    })

    it('reports and skips a derived-sealed value when the previous key is another key, and fails the run', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'a-different-previous-secret-0123456789abcdef'
      const sealed = actualAes.encryptWithAesGcm('derived-value', await derivedKey()).value
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: sealed, context_json: null }])
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

      await expect(rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])).rejects.toThrow('could not be rotated')

      expect(encryptEntityPayload.mock.calls[0][1]).not.toHaveProperty('resource_id')
      expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('opens under neither the previous nor the current tenant key'))
      warnSpy.mockRestore()
    })

    it('dry run: reports a tenant without a Vault key as created on the real run and provisions nothing', async () => {
      getDek.mockResolvedValue(null)
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value', context_json: null }])
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('has no Vault key yet, created on the real run'))
      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute).toHaveBeenCalledTimes(2)
      warnSpy.mockRestore(); logSpy.mockRestore()
    })

    it('dry run: reports no write key when Vault refuses the lookup and writes nothing', async () => {
      getDek.mockRejectedValue(new Error('[internal] Vault denied the tenant key read (HTTP 403)'))
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value', context_json: null }])
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no write key available (Vault unreachable or denied)'))
      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute).toHaveBeenCalledTimes(2)
      warnSpy.mockRestore(); logSpy.mockRestore()
    })

    it('dry run: reports no write key when Vault refuses the lookup across mapped and unmapped stores and writes nothing', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      getDek.mockRejectedValue(new Error('[internal] Vault denied the tenant key read (HTTP 403)'))
      const { rotateUnmappedStores } = require('../lib/rotate-unmapped-stores') as { rotateUnmappedStores: jest.Mock }
      let resolvedUnmappedTarget: string | undefined = 'sentinel'
      rotateUnmappedStores.mockImplementationOnce(async (options: { targetKey: (id: string) => Promise<string | undefined> }) => {
        resolvedUnmappedTarget = await options.targetKey(scopeTenantId)
        return 1
      })
      const sealed = actualAes.encryptWithAesGcm('derived-value', await derivedKey()).value
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: sealed, context_json: null }])
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

      expect(resolvedUnmappedTarget).toBeUndefined()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`Tenant ${scopeTenantId}: no write key available (Vault unreachable or denied)`))
      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
      warnSpy.mockRestore(); logSpy.mockRestore()
    })

    it('real run: provisions a missing Vault write key via requireWriteDek for unmapped stores', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      getDek.mockResolvedValue(null)
      requireWriteDek.mockResolvedValue({ tenantId: scopeTenantId, key: vaultKey, fetchedAt: 0 })
      const { rotateUnmappedStores } = require('../lib/rotate-unmapped-stores') as { rotateUnmappedStores: jest.Mock }
      let resolvedUnmappedTarget: string | undefined
      rotateUnmappedStores.mockImplementationOnce(async (options: { targetKey: (id: string) => Promise<string | undefined> }) => {
        resolvedUnmappedTarget = await options.targetKey(scopeTenantId)
        return 1
      })
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

      await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])

      expect(resolvedUnmappedTarget).toBe(vaultKey)
      expect(requireWriteDek).toHaveBeenCalledWith(scopeTenantId, { createIfMissing: true })
      logSpy.mockRestore()
    })

    it('dry run: never provisions a missing Vault write key for unmapped stores and passes createIfMissing: false when present', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      const { rotateUnmappedStores } = require('../lib/rotate-unmapped-stores') as { rotateUnmappedStores: jest.Mock }
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        getDek.mockResolvedValue(null)
        let missingTarget: string | undefined = 'sentinel'
        rotateUnmappedStores.mockImplementationOnce(async (options: { targetKey: (id: string) => Promise<string | undefined> }) => {
          missingTarget = await options.targetKey(scopeTenantId)
          return 1
        })
        singleMapFixture()
        execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])

        await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

        expect(missingTarget).toBeUndefined()
        expect(requireWriteDek).not.toHaveBeenCalled()

        getDek.mockResolvedValue({ tenantId: scopeTenantId, key: vaultKey, fetchedAt: 0 })
        let existingTarget: string | undefined
        rotateUnmappedStores.mockImplementationOnce(async (options: { targetKey: (id: string) => Promise<string | undefined> }) => {
          existingTarget = await options.targetKey(scopeTenantId)
          return 1
        })
        execute.mockResolvedValueOnce([]).mockResolvedValueOnce([])

        await rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId, '--dry-run'])

        expect(existingTarget).toBe(vaultKey)
        expect(requireWriteDek).toHaveBeenCalledWith(scopeTenantId, { createIfMissing: false })
      } finally {
        logSpy.mockRestore()
        warnSpy.mockRestore()
      }
    })

    it('real run: a 403 on the write key stops the run with no update and no derived write', async () => {
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = fallbackSecret
      getDek.mockRejectedValue(new Error('[internal] Vault denied the tenant key read (HTTP 403)'))
      const sealed = actualAes.encryptWithAesGcm('derived-value', await derivedKey()).value
      singleMapFixture()
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'row-1', resource_id: sealed, context_json: null }])

      await expect(rotate().run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId, '--org', scopeOrganizationId])).rejects.toThrow('HTTP 403')

      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
    })
  })

  describe('derived vector:vector_search map handling (GDPR WP3 prerequisite a)', () => {
    const vectorStockFields = [
      { field: 'links' },
      { field: 'payload' },
      { field: 'result_title' },
      { field: 'result_subtitle' },
      { field: 'result_icon' },
      { field: 'result_badge' },
      { field: 'result_snapshot' },
      { field: 'primary_link_href' },
      { field: 'primary_link_label' },
    ]

    it('rotates a tenant carrying vector:vector_search, exits 0, and prints the explicit vector reindex command', async () => {
      const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-old-root-secret-0123456789abcdef'
      const encryptedValue = shapeValidCiphertext('cipher')
      find.mockImplementation(async (entity: unknown) => {
        if (entity === EncryptionMap) {
          return [
            {
              id: 'map-vector',
              entityId: 'vector:vector_search',
              tenantId: scopeTenantId,
              organizationId: null,
              fieldsJson: vectorStockFields,
              isActive: true,
              deletedAt: null,
            },
            {
              id: 'map-access',
              entityId: 'audit_logs:access_log',
              tenantId: scopeTenantId,
              organizationId: scopeOrganizationId,
              fieldsJson: [{ field: 'resource_id' }],
              isActive: true,
              deletedAt: null,
            },
          ]
        }
        if (entity === Organization) return [{ id: scopeOrganizationId, tenantId: scopeTenantId }]
        return []
      })
      execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { id: 'row-1', resource_id: encryptedValue },
      ])
      ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('rotated-value')

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId])

        const logs = logSpy.mock.calls.flat().map(String).join('\n')
        const warns = warnSpy.mock.calls.flat().map(String).join('\n')
        expect(logs).toContain(`vector entries are rebuilt, not rotated: run \`mercato search reindex --tenant ${scopeTenantId} --purgeFirst\``)
        expect(warns).toContain('Skipping vector:vector_search')
        expect(warns).toContain(`mercato search reindex --tenant ${scopeTenantId} --purgeFirst`)
        expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(true)
      } finally {
        logSpy.mockRestore()
        warnSpy.mockRestore()
      }
    })

    it('rotates cleanly when vector:vector_search is the only map for the tenant and prints the reindex instruction', async () => {
      const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-old-root-secret-0123456789abcdef'
      find.mockImplementation(async (entity: unknown) => {
        if (entity === EncryptionMap) {
          return [{
            id: 'map-vector-only',
            entityId: 'vector:vector_search',
            tenantId: scopeTenantId,
            organizationId: null,
            fieldsJson: vectorStockFields,
            isActive: true,
            deletedAt: null,
          }]
        }
        return []
      })

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId])

        const logs = logSpy.mock.calls.flat().map(String).join('\n')
        expect(logs).toContain(`vector entries are rebuilt, not rotated: run \`mercato search reindex --tenant ${scopeTenantId} --purgeFirst\``)
        expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false)
      } finally {
        logSpy.mockRestore()
        warnSpy.mockRestore()
      }
    })

    it('continues failing before modifying rows when an unknown unresolvable map is present alongside vector:vector_search', async () => {
      const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-old-root-secret-0123456789abcdef'
      find.mockImplementation(async (entity: unknown) => {
        if (entity === EncryptionMap) {
          return [
            {
              id: 'map-vector',
              entityId: 'vector:vector_search',
              tenantId: scopeTenantId,
              organizationId: null,
              fieldsJson: vectorStockFields,
              isActive: true,
              deletedAt: null,
            },
            {
              id: 'map-unknown',
              entityId: 'unknown:ghost_entity',
              tenantId: scopeTenantId,
              organizationId: null,
              fieldsJson: [{ field: 'secret' }],
              isActive: true,
              deletedAt: null,
            },
          ]
        }
        return []
      })

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const error = await rotate
          .run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId])
          .then(() => null, (caught: Error) => caught)

        expect(error).toBeInstanceOf(Error)
        expect(error!.message).toContain('unknown:ghost_entity')
        expect(error!.message).toContain('No rows were changed')
        expect(execute).not.toHaveBeenCalled()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('fails before modifying rows when vector:vector_search contains an unknown non-projection field', async () => {
      const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
      find.mockImplementation(async (entity: unknown) => {
        if (entity === EncryptionMap) {
          return [{
            id: 'map-vector-custom',
            entityId: 'vector:vector_search',
            tenantId: scopeTenantId,
            organizationId: null,
            fieldsJson: [{ field: 'custom_secret_field' }],
            isActive: true,
            deletedAt: null,
          }]
        }
        return []
      })

      await expect(
        rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId]),
      ).rejects.toThrow('vector:vector_search')
      expect(execute).not.toHaveBeenCalled()
    })

    it('succeeds once dropped agent_orchestrator:agent_run_session encryption_maps rows are soft-deleted', async () => {
      const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
      const encryptedValue = shapeValidCiphertext('cipher')
      process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-old-root-secret-0123456789abcdef'

      const rows = [
        {
          id: 'map-access-log',
          entityId: 'audit_logs:access_log',
          tenantId: scopeTenantId,
          organizationId: scopeOrganizationId,
          fieldsJson: [{ field: 'resource_id' }],
          isActive: true,
          deletedAt: null as Date | null,
        },
        {
          id: 'map-dropped-session',
          entityId: 'agent_orchestrator:agent_run_session',
          tenantId: scopeTenantId,
          organizationId: scopeOrganizationId,
          fieldsJson: [{ field: 'outcome' }],
          isActive: true,
          deletedAt: null as Date | null,
        },
      ]

      find.mockImplementation(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === EncryptionMap) {
          return rows.filter((row) => {
            if (where && 'deletedAt' in where && where.deletedAt === null && row.deletedAt !== null) return false
            if (where && 'isActive' in where && where.isActive === true && row.isActive !== true) return false
            return true
          })
        }
        if (entity === Organization) return [{ id: scopeOrganizationId, tenantId: scopeTenantId }]
        return []
      })

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // While live, the orphaned dropped-table map blocks rotation before any row is touched.
        await expect(
          rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId]),
        ).rejects.toThrow('agent_orchestrator:agent_run_session')
        expect(execute).not.toHaveBeenCalled()

        // After the drop migration soft-deletes live rows for agent_orchestrator:agent_run_session:
        rows[1].deletedAt = new Date()
        rows[1].isActive = false

        execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
          { id: 'row-1', resource_id: encryptedValue },
        ])
        ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('resource-value')

        await expect(
          rotate.run(['--acknowledge-unprotected-key-rotation', '--tenant', scopeTenantId]),
        ).resolves.toBeUndefined()
        expect(decryptWithAesGcm).toHaveBeenCalledTimes(1)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

})
