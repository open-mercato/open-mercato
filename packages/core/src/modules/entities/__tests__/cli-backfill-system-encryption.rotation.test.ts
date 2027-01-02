/** @jest-environment node */
import { randomBytes } from 'node:crypto'
import {
  decryptWithAesGcm,
  encryptWithAesGcm,
  hashForLookup,
  legacyHashForLookup,
} from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'

registerEntityIds({
  onboarding: {
    onboarding_request: 'onboarding:onboarding_request',
  },
} as any)

type StoredRow = {
  id: string
  email: string | null
  email_hash: string | null
  first_name: string | null
}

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

const execute = jest.fn()

jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(async () => ({ processed: 0, synchronized: 0, fieldChanges: 0, skipped: 0 })),
  getAggregatedCustomEntityConfigs: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/modules/registry', () => ({
  getCliModules: () => [{ id: 'onboarding' }],
  getDefaultEncryptionMaps: () => systemMaps,
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => (name === 'em' ? {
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
            firstName: { name: 'firstName', fieldNames: ['first_name'], columnTypes: ['text'], type: 'text' },
          },
        }]),
      }),
      find: jest.fn(async () => []),
    } : undefined),
  }),
}))

function loadCommand() {
  const cli = require('@open-mercato/core/modules/entities/cli').default as Array<{ command: string; run: (args: string[]) => Promise<void> }>
  return cli.find((entry) => entry.command === 'backfill-system-encryption')!
}

/**
 * Recording connection fixture backed by an in-memory row table.
 * Handles keyset-paginated `select ... from "onboarding_requests"` and `update "onboarding_requests"`
 * plus `encryption_maps` policy lookups (returning empty so system default maps apply).
 */
function createRecordingConnection(initialRows: StoredRow[]) {
  const rows = new Map<string, StoredRow>(initialRows.map((row) => [row.id, { ...row }]))
  const updates: Array<{ id: string; set: Record<string, unknown>; sql: string }> = []

  execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const normalized = String(sql).trim().toLowerCase()
    if (normalized.includes('from encryption_maps')) {
      return []
    }
    if (normalized.startsWith('select') && normalized.includes('"onboarding_requests"')) {
      const sorted = Array.from(rows.values()).sort((a, b) => a.id.localeCompare(b.id))
      if (normalized.includes('where "id" > ?')) {
        const cursor = String(params[0])
        const limit = Number(params[1])
        return sorted.filter((row) => row.id > cursor).slice(0, limit).map((row) => ({ ...row }))
      }
      const limit = Number(params[0])
      return sorted.slice(0, limit).map((row) => ({ ...row }))
    }
    if (normalized.startsWith('update') && normalized.includes('"onboarding_requests"')) {
      const id = String(params[params.length - 1])
      const match = String(sql).match(/set\s+(.+?)\s+where\s+"id"\s*=\s*\?/i)
      const assignments = match ? match[1]!.split(',').map((part) => part.trim()) : []
      const setRecord: Record<string, unknown> = {}
      const target = rows.get(id)
      assignments.forEach((assignment, idx) => {
        const colMatch = assignment.match(/^"([^"]+)"\s*=\s*\?$/)
        if (!colMatch) return
        const col = colMatch[1]! as keyof StoredRow
        setRecord[col] = params[idx]
        if (target) (target as Record<string, unknown>)[col] = params[idx]
      })
      updates.push({ id, set: setRecord, sql: String(sql) })
      return []
    }
    return []
  })

  return { rows, updates }
}

describe('entities backfill-system-encryption historical key rotation (GDPR WP3 prerequisite b)', () => {
  const envKeys = [
    'TENANT_DATA_ENCRYPTION',
    'TENANT_DATA_ENCRYPTION_KEY',
    'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
    'TENANT_DATA_ENCRYPTION_OLD_KEY',
    'LOOKUP_HASH_PEPPER',
    'VAULT_ADDR',
    'VAULT_TOKEN',
    'VAULT_TOKEN_FILE',
    'OM_KMS_DRIVER',
  ] as const
  const savedEnv: Record<string, string | undefined> = {}
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    for (const key of envKeys) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    logSpy.mockRestore()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('reseals old-root ciphertext, recomputes lookup hash, preserves current ciphertext, and fails closed on unreadable rows', async () => {
    const oldRoot = randomBytes(32).toString('hex')
    const newRoot = randomBytes(32).toString('hex')
    const unknownRoot = randomBytes(32).toString('hex')
    const lookupPepper = randomBytes(32).toString('hex')

    const keyId = 'system:onboarding:onboarding_request'
    const oldSystemDek = (await createDerivedKeyKmsService(oldRoot).getTenantDek(keyId))!.key
    const newSystemDek = (await createDerivedKeyKmsService(newRoot).getTenantDek(keyId))!.key
    const unknownSystemDek = (await createDerivedKeyKmsService(unknownRoot).getTenantDek(keyId))!.key

    const oldRowEmail = encryptWithAesGcm('old-user@example.test', oldSystemDek).value!
    const oldRowName = encryptWithAesGcm('Ada', oldSystemDek).value!
    const staleLegacyHash = legacyHashForLookup('old-user@example.test')

    const currentRowEmail = encryptWithAesGcm('current-user@example.test', newSystemDek).value!
    const currentRowName = encryptWithAesGcm('Grace', newSystemDek).value!

    const unreadableEmail = encryptWithAesGcm('unknown-key@example.test', unknownSystemDek).value!
    const unreadableName = encryptWithAesGcm('Mystery', unknownSystemDek).value!

    const mixedOldEmail = encryptWithAesGcm('mixed@example.test', oldSystemDek).value!
    const mixedCurrentName = encryptWithAesGcm('Linus', newSystemDek).value!

    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = newRoot
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot
    process.env.LOOKUP_HASH_PEPPER = lookupPepper

    const expectedCurrentHash = hashForLookup('current-user@example.test')
    const expectedOldHash = hashForLookup('old-user@example.test')
    const expectedMixedHash = hashForLookup('mixed@example.test')

    const { rows, updates } = createRecordingConnection([
      { id: 'row-1-old', email: oldRowEmail, email_hash: staleLegacyHash, first_name: oldRowName },
      { id: 'row-2-current', email: currentRowEmail, email_hash: expectedCurrentHash, first_name: currentRowName },
      { id: 'row-3-mixed', email: mixedOldEmail, email_hash: null, first_name: mixedCurrentName },
      { id: 'row-4-unreadable', email: unreadableEmail, email_hash: 'keep-stale-hash', first_name: unreadableName },
    ])

    await expect(loadCommand().run([])).rejects.toThrow('2 system-encrypted field value(s) could not be decrypted')

    // Old-root row was resealed under the current system DEK and its lookup hash recomputed.
    const rotatedOld = rows.get('row-1-old')!
    const oldEmailAad = { tenantId: keyId, entityId: 'onboarding:onboarding_request', field: 'email', recordId: 'row-1-old' }
    const oldNameAad = { tenantId: keyId, entityId: 'onboarding:onboarding_request', field: 'first_name', recordId: 'row-1-old' }
    expect(rotatedOld.email).not.toBe(oldRowEmail)
    expect(decryptWithAesGcm(rotatedOld.email!, newSystemDek, { aad: oldEmailAad })).toBe('old-user@example.test')
    expect(decryptWithAesGcm(rotatedOld.email!, oldSystemDek, { aad: oldEmailAad })).toBeNull()
    expect(rotatedOld.email_hash).toBe(expectedOldHash)
    expect(decryptWithAesGcm(rotatedOld.first_name!, newSystemDek, { aad: oldNameAad })).toBe('Ada')
    expect(decryptWithAesGcm(rotatedOld.first_name!, oldSystemDek, { aad: oldNameAad })).toBeNull()

    // Current-key row was left completely untouched (no UPDATE issued for it).
    expect(updates.some((u) => u.id === 'row-2-current')).toBe(false)
    expect(rows.get('row-2-current')).toEqual({
      id: 'row-2-current',
      email: currentRowEmail,
      email_hash: expectedCurrentHash,
      first_name: currentRowName,
    })

    // Mixed row resealed only the old-key field + recomputed its hash, preserving the current-key field verbatim.
    const rotatedMixed = rows.get('row-3-mixed')!
    expect(decryptWithAesGcm(rotatedMixed.email!, newSystemDek, {
      aad: { tenantId: keyId, entityId: 'onboarding:onboarding_request', field: 'email', recordId: 'row-3-mixed' },
    })).toBe('mixed@example.test')
    expect(rotatedMixed.email_hash).toBe(expectedMixedHash)
    expect(rotatedMixed.first_name).toBe(mixedCurrentName)
    const mixedUpdate = updates.find((u) => u.id === 'row-3-mixed')!
    expect(Object.keys(mixedUpdate.set).sort()).toEqual(['email', 'email_hash'])

    // Unreadable row was left completely untouched (fail closed, no double encryption, no hash overwrite).
    expect(updates.some((u) => u.id === 'row-4-unreadable')).toBe(false)
    expect(rows.get('row-4-unreadable')).toEqual({
      id: 'row-4-unreadable',
      email: unreadableEmail,
      email_hash: 'keep-stale-hash',
      first_name: unreadableName,
    })

    // Summary and warnings reported the unreadable count.
    expect(logSpy.mock.calls.flat().map(String).join('\n')).toContain('Unreadable fields: 2')
    expect(warnSpy.mock.calls.flat().map(String).join('\n')).toContain('2 field value(s) could not be opened')
  })

  it('exits 0 when all rows are readable under old or current keys, and is idempotent on re-run', async () => {
    const oldRoot = randomBytes(32).toString('hex')
    const newRoot = randomBytes(32).toString('hex')
    const keyId = 'system:onboarding:onboarding_request'
    const oldSystemDek = (await createDerivedKeyKmsService(oldRoot).getTenantDek(keyId))!.key
    const newSystemDek = (await createDerivedKeyKmsService(newRoot).getTenantDek(keyId))!.key

    // Pin LOOKUP_HASH_PEPPER to oldRoot (matching the runbook step 1 contract).
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = newRoot
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot
    process.env.LOOKUP_HASH_PEPPER = oldRoot

    const pinnedHash = hashForLookup('operator@example.test')
    const oldEmail = encryptWithAesGcm('operator@example.test', oldSystemDek).value!
    const currentEmail = encryptWithAesGcm('already-new@example.test', newSystemDek).value!
    const currentHash = hashForLookup('already-new@example.test')

    const { rows, updates } = createRecordingConnection([
      { id: 'row-1', email: oldEmail, email_hash: pinnedHash, first_name: 'PlaintextName' },
      { id: 'row-2', email: currentEmail, email_hash: currentHash, first_name: null },
    ])

    await loadCommand().run([])

    expect(updates).toHaveLength(1)
    expect(updates[0]!.id).toBe('row-1')
    expect(decryptWithAesGcm(rows.get('row-1')!.email!, newSystemDek, {
      aad: { tenantId: keyId, entityId: 'onboarding:onboarding_request', field: 'email', recordId: 'row-1' },
    })).toBe('operator@example.test')
    expect(decryptWithAesGcm(rows.get('row-1')!.first_name!, newSystemDek, {
      aad: { tenantId: keyId, entityId: 'onboarding:onboarding_request', field: 'first_name', recordId: 'row-1' },
    })).toBe('PlaintextName')
    expect(rows.get('row-1')!.email_hash).toBe(pinnedHash)
    expect(rows.get('row-2')!.email).toBe(currentEmail)

    // Re-running with the same keys is a complete no-op.
    updates.length = 0
    await loadCommand().run([])
    expect(updates).toHaveLength(0)
  })

  it('dry-run with TENANT_DATA_ENCRYPTION_OLD_KEY writes nothing and still fails closed on unreadable rows', async () => {
    const oldRoot = randomBytes(32).toString('hex')
    const newRoot = randomBytes(32).toString('hex')
    const unknownRoot = randomBytes(32).toString('hex')
    const keyId = 'system:onboarding:onboarding_request'
    const oldSystemDek = (await createDerivedKeyKmsService(oldRoot).getTenantDek(keyId))!.key
    const unknownSystemDek = (await createDerivedKeyKmsService(unknownRoot).getTenantDek(keyId))!.key

    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = newRoot
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot

    const oldEmail = encryptWithAesGcm('dry@example.test', oldSystemDek).value!
    const unreadableEmail = encryptWithAesGcm('bad@example.test', unknownSystemDek).value!

    const { rows, updates } = createRecordingConnection([
      { id: 'row-1', email: oldEmail, email_hash: null, first_name: null },
      { id: 'row-2', email: unreadableEmail, email_hash: null, first_name: null },
    ])

    await expect(loadCommand().run(['--dry-run'])).rejects.toThrow('1 system-encrypted field value(s) could not be decrypted')

    expect(updates).toHaveLength(0)
    expect(rows.get('row-1')!.email).toBe(oldEmail)
    expect(rows.get('row-2')!.email).toBe(unreadableEmail)
    expect(logSpy.mock.calls.flat().map(String).join('\n')).toContain('[dry-run] onboarding:onboarding_request: scanned 2, encrypted 1')
  })
})
