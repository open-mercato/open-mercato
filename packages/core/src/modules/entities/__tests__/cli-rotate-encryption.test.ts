/** @jest-environment node */
import { CustomFieldDef, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

// Register mock entity IDs for the test
registerEntityIds({
  audit_logs: {
    access_log: 'audit_logs:access_log',
  },
  integrations: {
    integration_credentials: 'integrations:integration_credentials',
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
const createDek = jest.fn()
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
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    isEnabled: () => true,
    getDek: (...args: unknown[]) => getDek(...args),
    createDek: (...args: unknown[]) => createDek(...args),
    encryptEntityPayload: (...args: unknown[]) => encryptEntityPayload(...args),
  })),
  resolveEncryptionKeyId: (entityId: string, keyScope: string | undefined, tenantId: string | null | undefined) =>
    (keyScope === 'system' ? `system:${entityId}` : tenantId ?? null),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => ({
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

describe('entities rotate-encryption-key CLI', () => {
  let cli: Array<{ command: string; run: (args: string[]) => Promise<void> }>

  beforeEach(() => {
    jest.clearAllMocks()
    execute.mockReset()
    execute.mockImplementation(async (sql: string) => sql.includes('RETURNING') ? [{ id: 'row-1' }] : [])
    getAllMetadata.mockReturnValue([accessLogMetadata])
    getDek.mockImplementation(defaultGetDek)
    createDek.mockImplementation(async () => null)
    encryptEntityPayload.mockImplementation(defaultEncryptEntityPayload)
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    cli = require('@open-mercato/core/modules/entities/cli').default
  })

  const singleMapFixture = () => {
    find.mockImplementation(async (entity: any) => {
      if (entity === EncryptionMap) {
        return [{
          entityId: 'audit_logs:access_log',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          fieldsJson: [{ field: 'resource_id' }, { field: 'context_json' }],
          deletedAt: null,
        }]
      }
      if (entity === Organization) return [{ id: 'org-1', tenantId: 'tenant-1' }]
      return []
    })
  }

  it('rotates mapped fields with old key and updates rows', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    const encryptedValue = shapeValidCiphertext('cipher')

    singleMapFixture()

    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: encryptedValue, context_json: JSON.stringify(encryptedValue) },
    ])
    ;(decryptWithAesGcm as jest.Mock)
      .mockReturnValueOnce('resource-value')
      .mockReturnValueOnce('{"note":"hello"}')

    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])

    expect(decryptWithAesGcm).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(2)
    const updateCall = execute.mock.calls[1]
    expect(updateCall[0]).toMatch(/UPDATE\s+"access_logs"/)
    expect(updateCall[0]).toContain('"context_json" IS NOT DISTINCT FROM ?::jsonb')
    expect(updateCall[1]).toEqual([
      'enc:resource-value',
      '"enc:{\\"note\\":\\"hello\\"}"',
      'row-1',
      'tenant-1',
      'org-1',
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
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: null, context_json: JSON.stringify(ciphertext) },
    ])
    jest.mocked(decryptWithAesGcm).mockReturnValueOnce(plaintext)

    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      { context_json: plaintext },
      'tenant-1',
      'org-1',
      { createMissingDek: true },
    )
    expect(execute.mock.calls[1][1][0]).toBe(JSON.stringify(`enc:${plaintext}`))
  })

  it.each([
    '{"number":9007199254740993}',
    '[9007199254740993]',
    '{"number":0.123456789012345678901234567890}',
    ' { "number": 9007199254740993 } ',
  ])('preserves structured plaintext JSON during initial encryption: %s', async (plaintext) => {
    const encrypt = cli.find((candidate) => candidate.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: null, context_json: plaintext },
    ])

    await encrypt.run(['--tenant', 'tenant-1', '--org', 'org-1'])

    expect(execute.mock.calls[1][1]).toContain(JSON.stringify(`enc:${plaintext.trim()}`))
  })

  // Regression for #5951: a row sealed under neither --old-key nor the current tenant key
  // used to be handed to the encrypt path verbatim, which wrapped the ciphertext in a second
  // envelope and wrote the result. Skip and report the row instead of corrupting it.
  it('skips a row whose ciphertext opens under neither the old nor the current key', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: shapeValidCiphertext('cipher'), context_json: null },
    ])
    // Neither key opens it.
    ;(decryptWithAesGcm as jest.Mock).mockReturnValue(null)
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1']),
    ).rejects.toThrow('could not be rotated')

    // The unopenable field must not reach the encrypt path at all.
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    // Only the select ran — no UPDATE re-wrapped the ciphertext.
    expect(execute).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('opens under neither the previous nor the current tenant key'))

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('keeps an already-rotated row in the payload so the service skips it', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    const alreadyRotated = shapeValidCiphertext('cipher')
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: alreadyRotated, context_json: null },
    ])
    // The old key fails, the current key succeeds: this row was rotated by an earlier,
    // interrupted run. It must be left alone rather than reported as unrecoverable.
    ;(decryptWithAesGcm as jest.Mock)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce('already-rotated')
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])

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
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: looksEncryptedButIsnt, context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])

    expect(decryptWithAesGcm).not.toHaveBeenCalled()
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('opens under neither'))
    // No update was issued for the untouched plaintext row — only the select ran.
    expect(execute).toHaveBeenCalledTimes(1)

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
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: foreignDekEnvelope, context_json: JSON.stringify('plain text') },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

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
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1', '--dry-run'])

    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1) // the select only — no update was issued
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no key material was provisioned'))
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[dry-run] Encrypted 1 record(s)'))

    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('asks the encryption service not to create a missing DEK while dry-running', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1', '--dry-run'])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      expect.anything(),
      'tenant-1',
      'org-1',
      { createMissingDek: false },
    )
    expect(execute).toHaveBeenCalledTimes(1) // still no update on a dry run

    logSpy.mockRestore()
  })

  it('allows DEK provisioning on a real run', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: 'plain-value', context_json: null },
    ])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'audit_logs:access_log',
      expect.anything(),
      'tenant-1',
      'org-1',
      { createMissingDek: true },
    )
    expect(execute).toHaveBeenCalledTimes(2) // select + update

    logSpy.mockRestore()
  })

  it('reads the previous key from the environment without requiring it in argv', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-secret'
    singleMapFixture()
    execute.mockResolvedValueOnce([
      { id: 'row-1', resource_id: shapeValidCiphertext('cipher'), context_json: null },
    ])
    ;(decryptWithAesGcm as jest.Mock).mockReturnValueOnce('resource-value')

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

    expect(decryptWithAesGcm).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('warns when the legacy --old-key argument carries key material', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([])
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TENANT_DATA_ENCRYPTION_OLD_KEY'))
    warnSpy.mockRestore()
  })

  it('rejects conflicting environment and argv keys before accessing data', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'environment-secret'

    await expect(
      rotate.run(['--allow-unsafe-old-key', '--old-key', 'argument-secret', '--tenant', 'tenant-1']),
    ).rejects.toThrow('contain different values')

    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects disabled encryption instead of returning a successful result', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION = 'no'

    await expect(
      rotate.run(['--tenant', 'tenant-1']),
    ).rejects.toThrow('TENANT_DATA_ENCRYPTION is disabled')

    expect(find).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not print key-derived fingerprints in debug mode', async () => {
    const rotate = cli.find((c: any) => c.command === 'rotate-encryption-key')!
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-secret'
    singleMapFixture()
    execute.mockResolvedValueOnce([])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1', '--debug'])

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
      .run(['--tenant', 'tenant-1', '--org', 'org-1'])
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
      rotate.run(['--tenant', 'tenant-1', '--org', 'org-1', '--dry-run']),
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
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            fieldsJson: [],
            deletedAt: null,
          },
          {
            id: 'map-1',
            entityId: 'audit_logs:access_log',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            fieldsJson: [{ field: 'resource_id' }],
            deletedAt: null,
          },
        ]
      }
      if (entity === Organization) return [{ id: 'org-1', tenantId: 'tenant-1' }]
      return []
    })
    execute.mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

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
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            fieldsJson: [{ field: 'resource_id' }],
            deletedAt: null,
          },
        ]
      }
      if (entity === Organization) return [{ id: 'org-1', tenantId: 'tenant-1' }]
      return []
    })
    execute.mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()
    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('backfill-system-encryption'))
    expect(execute).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
  it('previews custom entity documents even when no ORM encryption maps exist', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    find.mockImplementation(async (entity: unknown) => entity === CustomFieldDef ? [{
      entityId: 'user:private_record',
      key: 'secret',
      kind: 'text',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      configJson: { encrypted: true },
      updatedAt: new Date(),
    }] : [])
    execute.mockResolvedValueOnce([{
      id: 'document-1',
      entity_type: 'user:private_record',
      tenant_id: 'tenant-1',
      organization_id: 'org-1',
      doc: { 'cf:secret': 'legacy' },
    }])
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1', '--dry-run'])

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0]).toContain('from custom_entities_storage')
    expect(logSpy).toHaveBeenCalledWith('[dry-run] Encrypted 1 custom entity document(s).')
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('rejects legacy argv key material unless the unsafe compatibility bridge is explicit', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    await expect(rotate.run(['--old-key', 'old-secret', '--tenant', 'tenant-1'])).rejects.toThrow('--allow-unsafe-old-key')
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not overwrite a concurrently changed value during rotation', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    singleMapFixture()
    execute.mockResolvedValueOnce([{ id: 'row-1', resource_id: 'plain-value' }]).mockResolvedValueOnce([])
    await expect(rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])).rejects.toThrow('changed concurrently')
    expect(execute.mock.calls[1][0]).toContain('IS NOT DISTINCT FROM ?')
    expect(execute.mock.calls[1][1]).toContain('plain-value')
  })

  it('refuses rotation before custom document or row writes when encrypted integration credentials lack an active scoped map', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    getAllMetadata.mockReturnValue([
      accessLogMetadata,
      {
        className: 'IntegrationCredentials',
        name: 'IntegrationCredentials',
        tableName: 'integration_credentials',
        primaryKeys: ['id'],
        properties: {
          id: { name: 'id', fieldNames: ['id'], columnTypes: ['uuid'], type: 'uuid' },
          tenantId: { name: 'tenantId', fieldNames: ['tenant_id'], columnTypes: ['uuid'], type: 'uuid' },
          organizationId: { name: 'organizationId', fieldNames: ['organization_id'], columnTypes: ['uuid'], type: 'uuid' },
          credentials: { name: 'credentials', fieldNames: ['credentials'], columnTypes: ['json'], type: 'json' },
        },
      },
    ])
    find.mockImplementation(async (entity: unknown) => entity === EncryptionMap ? [] : [])
    execute.mockResolvedValueOnce([{ '?column?': 1 }])

    await expect(
      rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1']),
    ).rejects.toThrow('lack an active, scoped encryption map')

    expect(find.mock.calls.map((call) => call[0])).not.toContain(CustomFieldDef)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0]).toContain('integration_credentials')
    expect(execute.mock.calls[0][0]).toContain('map.is_active = true')
    expect(execute.mock.calls[0][0]).toContain('map.deleted_at IS NULL')
  })

  it('ignores inactive encryption maps and scopes tenant-wide maps to --org', async () => {
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!
    find.mockImplementation(async (entity: unknown) => {
      if (entity === EncryptionMap) {
        return [
          {
            id: 'map-inactive',
            entityId: 'audit_logs:access_log',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            fieldsJson: [{ field: 'resource_id' }],
            isActive: false,
            deletedAt: null,
          },
          {
            id: 'map-tenant-wide',
            entityId: 'audit_logs:access_log',
            tenantId: 'tenant-1',
            organizationId: null,
            fieldsJson: [{ field: 'resource_id' }],
            isActive: true,
            deletedAt: null,
          },
        ]
      }
      if (entity === Organization) {
        return [
          { id: 'org-1', tenantId: 'tenant-1' },
          { id: 'org-2', tenantId: 'tenant-1' },
        ]
      }
      return []
    })
    execute.mockResolvedValueOnce([])

    await rotate.run(['--tenant', 'tenant-1', '--org', 'org-1'])

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][1]).toEqual(['tenant-1', 'org-1'])
  })

  it('rejects malformed outer UTF-8 in integration credentials without falling back to lossy rotation', async () => {
    const crypto = await import('node:crypto')
    const actualAes = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/aes')>(
      '@open-mercato/shared/lib/encryption/aes',
    )
    const { ENCRYPTED_CREDENTIALS_BLOB_KEY } = await import('../../integrations/lib/credentials-envelope')
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!

    const oldKey = crypto.pbkdf2Sync(
      crypto.createHash('sha256').update('old-secret').digest(),
      'tenant-1',
      310_000,
      32,
      'sha512',
    ).toString('base64')
    const inner = actualAes.encryptWithAesGcm('{"apiKey":"keep-me"}', oldKey).raw
    const malformedOuterBytes = Buffer.concat([
      Buffer.from(`{"${ENCRYPTED_CREDENTIALS_BLOB_KEY}":${JSON.stringify(inner)},"meta":"`),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ])
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(oldKey, 'base64'), iv)
    const ct = Buffer.concat([cipher.update(malformedOuterBytes), cipher.final()])
    const malformedOuterCiphertext = [
      iv.toString('base64'),
      ct.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      'v1',
    ].join(':')

    ;(decryptWithAesGcm as jest.Mock).mockImplementation(actualAes.decryptWithAesGcm)
    getAllMetadata.mockReturnValue([
      {
        className: 'IntegrationCredentials',
        name: 'IntegrationCredentials',
        tableName: 'integration_credentials',
        primaryKeys: ['id'],
        properties: {
          id: { name: 'id', fieldNames: ['id'], columnTypes: ['uuid'], type: 'uuid' },
          tenantId: { name: 'tenantId', fieldNames: ['tenant_id'], columnTypes: ['uuid'], type: 'uuid' },
          organizationId: { name: 'organizationId', fieldNames: ['organization_id'], columnTypes: ['uuid'], type: 'uuid' },
          credentials: { name: 'credentials', fieldNames: ['credentials'], columnTypes: ['json'], type: 'json' },
        },
      },
    ])
    find.mockImplementation(async (entity: unknown) => {
      if (entity === EncryptionMap) {
        return [{
          id: 'map-creds',
          entityId: 'integrations:integration_credentials',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          fieldsJson: [{ field: 'credentials' }],
          isActive: true,
          deletedAt: null,
        }]
      }
      if (entity === Organization) return [{ id: 'org-1', tenantId: 'tenant-1' }]
      return []
    })
    execute
      .mockResolvedValueOnce([]) // preflight check: no unmapped integration_credentials rows
      .mockResolvedValueOnce([{ id: 'cred-bad-utf8', credentials: JSON.stringify(malformedOuterCiphertext) }])
      .mockResolvedValueOnce([])

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(
        rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1']),
      ).rejects.toThrow('could not be rotated')

      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute.mock.calls.some(([sql]) => typeof sql === 'string' && sql.toLowerCase().includes('update '))).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('cred-bad-utf8'))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('provisions a missing target DEK via createDek during real credential rotation and fails closed when unavailable', async () => {
    const crypto = await import('node:crypto')
    const actualAes = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/aes')>(
      '@open-mercato/shared/lib/encryption/aes',
    )
    const { ENCRYPTED_CREDENTIALS_BLOB_KEY } = await import('../../integrations/lib/credentials-envelope')
    const rotate = cli.find((entry) => entry.command === 'rotate-encryption-key')!

    const oldKey = crypto.pbkdf2Sync(
      crypto.createHash('sha256').update('old-secret').digest(),
      'tenant-1',
      310_000,
      32,
      'sha512',
    ).toString('base64')
    const provisionedKey = Buffer.alloc(32, 42).toString('base64')
    const inner = actualAes.encryptWithAesGcm('{"apiKey":"provisioned"}', oldKey).raw
    const outer = actualAes.encryptWithAesGcm(JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: inner }), oldKey).raw

    ;(decryptWithAesGcm as jest.Mock).mockImplementation(actualAes.decryptWithAesGcm)
    getAllMetadata.mockReturnValue([
      {
        className: 'IntegrationCredentials',
        name: 'IntegrationCredentials',
        tableName: 'integration_credentials',
        primaryKeys: ['id'],
        properties: {
          id: { name: 'id', fieldNames: ['id'], columnTypes: ['uuid'], type: 'uuid' },
          tenantId: { name: 'tenantId', fieldNames: ['tenant_id'], columnTypes: ['uuid'], type: 'uuid' },
          organizationId: { name: 'organizationId', fieldNames: ['organization_id'], columnTypes: ['uuid'], type: 'uuid' },
          credentials: { name: 'credentials', fieldNames: ['credentials'], columnTypes: ['json'], type: 'json' },
        },
      },
    ])
    find.mockImplementation(async (entity: unknown) => {
      if (entity === EncryptionMap) {
        return [{
          id: 'map-creds',
          entityId: 'integrations:integration_credentials',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          fieldsJson: [{ field: 'credentials' }],
          isActive: true,
          deletedAt: null,
        }]
      }
      if (entity === Organization) return [{ id: 'org-1', tenantId: 'tenant-1' }]
      return []
    })

    // Dry-run must not call createDek when no DEK exists yet.
    getDek.mockResolvedValue(null)
    execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'cred-1', credentials: JSON.stringify(outer) }])
    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1', '--dry-run'])
    expect(createDek).not.toHaveBeenCalled()

    // Real run provisions the missing target DEK via createDek and rotates both layers.
    let storedDek: { tenantId: string; key: string; fetchedAt: number } | null = null
    getDek.mockImplementation(async () => storedDek)
    createDek.mockImplementation(async (requestedTenantId: string) => {
      storedDek = { tenantId: requestedTenantId, key: provisionedKey, fetchedAt: 0 }
      return storedDek
    })
    execute.mockReset()
    execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'cred-1', credentials: JSON.stringify(outer) }])
      .mockResolvedValueOnce([{ id: 'cred-1' }])
    await rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1'])
    expect(createDek).toHaveBeenCalledTimes(1)
    expect(createDek).toHaveBeenCalledWith('tenant-1')
    const updateCall = execute.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('UPDATE '))
    expect(updateCall).toBeDefined()
    const writtenOuter = JSON.parse(updateCall![1][0] as string)
    const wrapper = JSON.parse(actualAes.decryptWithAesGcm(writtenOuter, provisionedKey)!)
    expect(actualAes.decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], provisionedKey)).toBe('{"apiKey":"provisioned"}')

    // Real run fails closed without writes when neither getDek nor createDek can supply a key.
    getDek.mockResolvedValue(null)
    createDek.mockResolvedValue(null)
    execute.mockReset()
    execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'cred-1', credentials: JSON.stringify(outer) }])
    await expect(
      rotate.run(['--allow-unsafe-old-key', '--old-key', 'old-secret', '--tenant', 'tenant-1', '--org', 'org-1']),
    ).rejects.toThrow('No target data-encryption key available for tenant tenant-1')
    expect(execute.mock.calls.some(([sql]) => typeof sql === 'string' && sql.includes('UPDATE '))).toBe(false)
  })

})
