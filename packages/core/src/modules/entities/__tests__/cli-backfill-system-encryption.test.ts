/** @jest-environment node */
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

registerEntityIds({
  onboarding: {
    onboarding_request: 'onboarding:onboarding_request',
  },
} as any)

const execute = jest.fn()
const isEnabled = jest.fn(() => true)
const encryptEntityPayload = jest.fn()
const getDek = jest.fn()
const defaultGetDek = async (keyId: string) => ({ tenantId: keyId, key: 'system-key', fetchedAt: 0 })
const systemMaps = [
  {
    entityId: 'onboarding:onboarding_request',
    keyScope: 'system',
    fields: [
      { field: 'email', hashField: 'email_hash' },
      { field: 'first_name', hashField: null },
    ],
  },
]

jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(async () => ({ processed: 0, synchronized: 0, fieldChanges: 0, skipped: 0 })),
  getAggregatedCustomEntityConfigs: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  getCliModules: () => [{ id: 'onboarding' }],
  getDefaultEncryptionMaps: () => systemMaps,
}))

jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    isEnabled: () => isEnabled(),
    getWriteDek: (...args: unknown[]) => getDek(...args),
    encryptEntityPayload: (...args: unknown[]) => encryptEntityPayload(...args),
  })),
  parseDecryptedFieldValue: (decrypted: string) => decrypted,
  resolveEncryptionKeyId: (entityId: string, keyScope: string | undefined, tenantId: string | null | undefined) =>
    (keyScope === 'system' ? `system:${entityId}` : tenantId ?? null),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => ({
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
            firstName: { name: 'firstName', fieldNames: ['first_name'], columnTypes: ['text'], type: 'text' },
          },
        }]),
      }),
      find: jest.fn(async () => []),
    }),
  }),
}))

// A shape-valid `<iv>:<ct>:<tag>:v1` envelope look-alike. The CLI guard
// (`isEncryptedPayloadShape`) validates decoded byte lengths, not just segment count, so a
// fixture must carry a real 12-byte IV / 16-byte tag to read as "already encrypted".
const ciphertext = (value: string) => {
  const iv = Buffer.alloc(12, 7).toString('base64')
  const tag = Buffer.alloc(16, 9).toString('base64')
  return `${iv}:${Buffer.from(value).toString('base64')}:${tag}:v1`
}

function queueSelects(...batches: Array<Array<Record<string, unknown>>>) {
  let index = 0
  execute.mockImplementation(async (sql: string) => {
    if (String(sql).startsWith('update')) return []
    const batch = batches[index] ?? []
    index += 1
    return batch
  })
}

function loadCommand() {
  const cli = require('@open-mercato/core/modules/entities/cli').default as Array<{ command: string; run: (args: string[]) => Promise<void> }>
  return cli.find((entry) => entry.command === 'backfill-system-encryption')!
}

describe('entities backfill-system-encryption CLI', () => {
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    isEnabled.mockReturnValue(true)
    getDek.mockImplementation(defaultGetDek)
    encryptEntityPayload.mockImplementation(async (_entityId: string, payload: Record<string, unknown>) => {
      const next: Record<string, unknown> = { ...payload }
      for (const rule of systemMaps[0]!.fields) {
        const value = payload[rule.field]
        // The CLI's own guard (`isEncryptedPayloadShape`) is what decides "already encrypted"
        // before a field ever reaches this call, so the mock always encrypts what it is given
        // rather than re-deciding via a naive shape check of its own.
        if (typeof value !== 'string') continue
        next[rule.field] = ciphertext(value)
        if (rule.hashField) next[rule.hashField] = `hash(${value})`
      }
      return next
    })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('encrypts plaintext rows and backfills the lookup hash column', async () => {
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run([])

    const updateCalls = execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))
    expect(updateCalls).toHaveLength(1)
    const [updateSql, updateParams] = updateCalls[0]!
    expect(updateSql).toContain('"onboarding_requests"')
    expect(updateSql).toContain('"email" = ?')
    expect(updateSql).toContain('"email_hash" = ?')
    expect(updateSql).toContain('"first_name" = ?')
    expect(updateParams).toEqual([
      ciphertext('ada@example.com'),
      'hash(ada@example.com)',
      ciphertext('Ada'),
      'row-1',
    ])
  })

  it('skips rows that are already encrypted', async () => {
    queueSelects([{ id: 'row-1', email: ciphertext('ada@example.com'), email_hash: 'hash(ada@example.com)', first_name: ciphertext('Ada') }])

    await loadCommand().run([])

    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
  })

  // Regression: a real plaintext value that merely looks like an encrypted envelope (four
  // colon-separated segments ending in "v1", e.g. user-supplied text with colons in it) must
  // still be encrypted. The loose `isEncryptedPayload` check the backfill used to gate on only
  // counted segments — it could not tell this apart from real ciphertext — so it silently
  // dropped the field from the payload and the backfill reported the row as successfully
  // encrypted while the column stayed plaintext at rest. The strict `isEncryptedPayloadShape`
  // check (validated IV/tag byte lengths) tells them apart correctly.
  it('encrypts a plaintext value that only looks like an encrypted envelope', async () => {
    const looksEncryptedButIsnt = 'user:supplied:colon:v1'
    queueSelects([{ id: 'row-1', email: null, email_hash: null, first_name: looksEncryptedButIsnt }])

    await loadCommand().run([])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'onboarding:onboarding_request',
      expect.objectContaining({ first_name: looksEncryptedButIsnt }),
      null,
      null,
      expect.objectContaining({ createMissingDek: true, recordId: 'row-1' }),
    )
    const updateCalls = execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]![1]).toContain(ciphertext(looksEncryptedButIsnt))
  })

  it('writes nothing in dry-run mode but still reports the rows it would encrypt', async () => {
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run(['--dry-run'])

    expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
    expect(logSpy.mock.calls.flat().join('\n')).toContain('[dry-run] onboarding:onboarding_request: scanned 1, encrypted 1')
  })

  // Regression for #5950: encrypting is what provisions the system DEK, so a dry run
  // against an entity that has none must not reach the encrypt call at all.
  it('provisions no system DEK on --dry-run, and still reports the rows it would encrypt', async () => {
    getDek.mockResolvedValue(null)
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run(['--dry-run'])

    expect(getDek).toHaveBeenCalledWith('system:onboarding:onboarding_request')
    expect(encryptEntityPayload).not.toHaveBeenCalled()
    expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('no key material was provisioned')
    expect(logSpy.mock.calls.flat().join('\n')).toContain('[dry-run] onboarding:onboarding_request: scanned 1, encrypted 1')
  })

  it('asks the encryption service not to create a missing system DEK while dry-running', async () => {
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run(['--dry-run'])

    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'onboarding:onboarding_request',
      expect.anything(),
      null,
      null,
      expect.objectContaining({ createMissingDek: false, recordId: 'row-1' }),
    )
  })

  it('allows system DEK provisioning on a real run', async () => {
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run([])

    expect(getDek).not.toHaveBeenCalled() // no probe needed when provisioning is allowed
    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'onboarding:onboarding_request',
      expect.anything(),
      null,
      null,
      expect.objectContaining({ createMissingDek: true, recordId: 'row-1' }),
    )
  })

  it('pages through rows with a keyset cursor', async () => {
    queueSelects(
      [{ id: 'row-1', email: 'a@example.com', email_hash: null, first_name: 'A' }],
      [{ id: 'row-2', email: 'b@example.com', email_hash: null, first_name: 'B' }],
    )

    await loadCommand().run(['--batch-size', '1'])

    const selectCalls = execute.mock.calls.filter(([sql]) => String(sql).startsWith('select'))
    expect(selectCalls).toHaveLength(3)
    expect(selectCalls[0]![0]).not.toContain('where')
    expect(selectCalls[1]![0]).toContain('where "id" > ?')
    expect(selectCalls[1]![1]).toEqual(['row-1', 1])
    expect(selectCalls[2]![1]).toEqual(['row-2', 1])
  })

  it('warns instead of silently succeeding when the system DEK is unavailable', async () => {
    encryptEntityPayload.mockImplementation(async (_entityId: string, payload: Record<string, unknown>) => payload)
    queueSelects([{ id: 'row-1', email: 'ada@example.com', email_hash: null, first_name: 'Ada' }])

    await loadCommand().run([])

    expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
    expect(warnSpy.mock.calls.flat().join('\n')).toContain('the system DEK was unavailable')
  })

  it('aborts without touching the database when encryption is disabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'

    await loadCommand().run([])

    expect(execute).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('TENANT_DATA_ENCRYPTION is disabled')
  })

  it('aborts without touching the database when the KMS is unhealthy', async () => {
    isEnabled.mockReturnValue(false)

    await loadCommand().run([])

    expect(execute).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('Encryption service is not enabled')
  })

  it('rejects an unknown --entity instead of backfilling everything', async () => {
    await loadCommand().run(['--entity', 'onboarding:unknown'])

    expect(execute).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('No system-scoped encryption map declared for entity "onboarding:unknown"')
  })

  it('refuses to overwrite rotated ciphertext with plaintext if the current system DEK is unavailable', async () => {
    const { encryptWithAesGcm } = require('@open-mercato/shared/lib/encryption/aes')
    const { createDerivedKeyKmsService } = require('@open-mercato/shared/lib/encryption/kms')
    const oldRoot = 'fixture-old-root-secret-0123456789abcdef'
    const oldDek = await createDerivedKeyKmsService(oldRoot).getTenantDek('system:onboarding:onboarding_request')
    const oldEmail = encryptWithAesGcm('ada@example.com', oldDek.key).value
    const savedOldKey = process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot
    getDek.mockResolvedValue(null)
    encryptEntityPayload.mockImplementation(async (_entityId: string, payload: Record<string, unknown>) => payload)
    queueSelects([{ id: 'row-1', email: oldEmail, email_hash: null, first_name: null }])

    try {
      await expect(loadCommand().run([])).rejects.toThrow('refusing to overwrite ciphertext with plaintext')
      expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
    } finally {
      if (savedOldKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      else process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = savedOldKey
    }
  })

  it('provisions no system DEK on --dry-run with TENANT_DATA_ENCRYPTION_OLD_KEY when none exists yet', async () => {
    const { encryptWithAesGcm } = require('@open-mercato/shared/lib/encryption/aes')
    const { createDerivedKeyKmsService } = require('@open-mercato/shared/lib/encryption/kms')
    const oldRoot = 'fixture-old-root-secret-0123456789abcdef'
    const oldDek = await createDerivedKeyKmsService(oldRoot).getTenantDek('system:onboarding:onboarding_request')
    const oldEmail = encryptWithAesGcm('ada@example.com', oldDek.key).value
    const savedOldKey = process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot
    getDek.mockResolvedValue(null)
    queueSelects([{ id: 'row-1', email: oldEmail, email_hash: null, first_name: null }])

    try {
      await loadCommand().run(['--dry-run'])

      expect(getDek).toHaveBeenCalledWith('system:onboarding:onboarding_request')
      expect(encryptEntityPayload).not.toHaveBeenCalled()
      expect(execute.mock.calls.filter(([sql]) => String(sql).startsWith('update'))).toHaveLength(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain('[dry-run] onboarding:onboarding_request: scanned 1, encrypted 1')
    } finally {
      if (savedOldKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      else process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = savedOldKey
    }
  })
})
