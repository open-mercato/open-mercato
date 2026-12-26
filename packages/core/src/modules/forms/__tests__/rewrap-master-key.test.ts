import { randomBytes, randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { FormsEncryptionKey } from '../data/entities'
import {
  DevDeterministicKmsAdapter,
  EnvMasterKeyKmsAdapter,
  FormsEncryptionError,
  FormsEncryptionService,
  setKmsAdapterFactory,
  type KmsAdapter,
} from '../services/encryption-service'
import {
  FORMS_ENCRYPTION_MASTER_KEY_ENV,
  FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV,
  FormsRewrapUnreadableKeysError,
  resolveRewrapKmsAdapters,
  rewrapFormsMasterKeys,
} from '../lib/rewrap-master-key'

const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

import formsCli, { parseRewrapMasterKeyCliArgs } from '../cli'

type KeyRow = {
  id: string
  organizationId: string
  keyVersion: number
  wrappedDek: Buffer
  createdAt: Date
  retiredAt: Date | null
}

class TransactionalFakeEntityManager {
  rows: KeyRow[] = []
  transactionalCalls = 0
  nativeUpdateCalls = 0
  persistCalls = 0
  flushCalls = 0
  failOnNativeUpdateCall: number | null = null
  returnZeroOnNativeUpdateCall: number | null = null

  seed(row: KeyRow): KeyRow {
    const copy: KeyRow = {
      ...row,
      wrappedDek: Buffer.from(row.wrappedDek),
    }
    this.rows.push(copy)
    return copy
  }

  snapshot(): KeyRow[] {
    return this.rows.map((row) => ({
      ...row,
      wrappedDek: Buffer.from(row.wrappedDek),
      createdAt: new Date(row.createdAt.getTime()),
      retiredAt: row.retiredAt ? new Date(row.retiredAt.getTime()) : null,
    }))
  }

  private createScopedClient(backing: KeyRow[]): EntityManager {
    const self = this
    const client = {
      async find(_entity: unknown, where: Record<string, unknown> = {}): Promise<KeyRow[]> {
        return backing
          .filter((row) => matchesWhere(row, where))
          .sort((a, b) =>
            a.organizationId.localeCompare(b.organizationId)
            || a.keyVersion - b.keyVersion
            || a.id.localeCompare(b.id),
          )
          .map((row) => ({
            ...row,
            wrappedDek: Buffer.from(row.wrappedDek),
          }))
      },
      async findOne(
        _entity: unknown,
        where: Record<string, unknown> = {},
        opts?: { orderBy?: Record<string, 'asc' | 'desc'> },
      ): Promise<KeyRow | null> {
        const matches = backing.filter((row) => matchesWhere(row, where))
        if (!matches.length) return null
        if (opts?.orderBy) {
          const [key, dir] = Object.entries(opts.orderBy)[0]
          matches.sort((a, b) => {
            const av = (a as Record<string, unknown>)[key] as number
            const bv = (b as Record<string, unknown>)[key] as number
            return dir === 'desc' ? bv - av : av - bv
          })
        }
        return matches[0]
      },
      create(_entity: unknown, data: Record<string, unknown>): KeyRow {
        return {
          id: (data.id as string | undefined) ?? randomUUID(),
          organizationId: data.organizationId as string,
          keyVersion: data.keyVersion as number,
          wrappedDek: Buffer.from(data.wrappedDek as Buffer),
          createdAt: (data.createdAt as Date | undefined) ?? new Date(),
          retiredAt: (data.retiredAt as Date | null | undefined) ?? null,
        }
      },
      persist(entity: KeyRow) {
        self.persistCalls += 1
        const idx = backing.findIndex(
          (row) => row.organizationId === entity.organizationId && row.keyVersion === entity.keyVersion,
        )
        if (idx >= 0) backing[idx] = entity
        else backing.push(entity)
      },
      async flush() {
        self.flushCalls += 1
      },
      async nativeUpdate(
        _entity: unknown,
        where: Record<string, unknown>,
        data: { wrappedDek: Buffer },
      ): Promise<number> {
        self.nativeUpdateCalls += 1
        if (self.failOnNativeUpdateCall === self.nativeUpdateCalls) {
          throw new Error('simulated database failure during nativeUpdate')
        }
        if (self.returnZeroOnNativeUpdateCall === self.nativeUpdateCalls) {
          return 0
        }
        let affected = 0
        for (const row of backing) {
          if (matchesWhere(row, where)) {
            row.wrappedDek = Buffer.from(data.wrappedDek)
            affected += 1
          }
        }
        return affected
      },
      async transactional<T>(callback: (tx: EntityManager) => Promise<T>): Promise<T> {
        self.transactionalCalls += 1
        const staged = backing.map((row) => ({
          ...row,
          wrappedDek: Buffer.from(row.wrappedDek),
        }))
        const tx = self.createScopedClient(staged)
        const result = await callback(tx)
        backing.splice(0, backing.length, ...staged)
        return result
      },
    }
    return client as unknown as EntityManager
  }

  asEntityManager(): EntityManager {
    return this.createScopedClient(this.rows)
  }
}

function matchesWhere(row: KeyRow, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    const actual = (row as Record<string, unknown>)[key]
    if (value === null) {
      if (actual !== null && actual !== undefined) return false
      continue
    }
    if (Buffer.isBuffer(value)) {
      if (!Buffer.isBuffer(actual) || !actual.equals(value)) return false
      continue
    }
    if (actual !== value) return false
  }
  return true
}

function ephemeralKeyPair() {
  const oldBytes = randomBytes(32)
  const newBytes = randomBytes(32)
  return {
    oldBytes,
    newBytes,
    oldHex: oldBytes.toString('hex'),
    oldBase64: oldBytes.toString('base64'),
    newHex: newBytes.toString('hex'),
    newBase64: newBytes.toString('base64'),
    oldKms: new EnvMasterKeyKmsAdapter(oldBytes),
    currentKms: new EnvMasterKeyKmsAdapter(newBytes),
  }
}

describe('resolveRewrapKmsAdapters', () => {
  afterEach(() => {
    setKmsAdapterFactory(null)
  })

  it('resolves distinct ephemeral hex and base64 master keys', () => {
    const keys = ephemeralKeyPair()
    const { currentKms, oldKms } = resolveRewrapKmsAdapters({
      [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: keys.oldHex,
      [FORMS_ENCRYPTION_MASTER_KEY_ENV]: keys.newBase64,
    })
    expect(currentKms).toBeInstanceOf(EnvMasterKeyKmsAdapter)
    expect(oldKms).toBeInstanceOf(EnvMasterKeyKmsAdapter)
  })

  it('rejects missing or invalid old master key without leaking key material or length', () => {
    const keys = ephemeralKeyPair()
    expect(() =>
      resolveRewrapKmsAdapters({
        [FORMS_ENCRYPTION_MASTER_KEY_ENV]: keys.newBase64,
      }),
    ).toThrow(FormsEncryptionError)

    const shortSecret = randomBytes(16).toString('hex')
    let caught: unknown
    try {
      resolveRewrapKmsAdapters({
        [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: shortSecret,
        [FORMS_ENCRYPTION_MASTER_KEY_ENV]: keys.newBase64,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FormsEncryptionError)
    const message = (caught as Error).message
    expect(message).toContain(FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV)
    expect(message).not.toContain(shortSecret)
    expect(message).not.toContain('got 16')
  })

  it('refuses to fall back to DevDeterministicKmsAdapter when FORMS_ENCRYPTION_MASTER_KEY is unset', () => {
    const keys = ephemeralKeyPair()
    let caught: unknown
    try {
      resolveRewrapKmsAdapters({
        [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: keys.oldBase64,
        FORMS_ENCRYPTION_KMS_KEY_ID: 'dev-only-seed',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FormsEncryptionError)
    expect((caught as FormsEncryptionError).code).toBe('MASTER_KEY_REQUIRED')
    expect((caught as Error).message).not.toContain(keys.oldBase64)
  })

  it('rejects identical old and current master keys even across hex vs base64 encodings', () => {
    const sameBytes = randomBytes(32)
    const hex = sameBytes.toString('hex')
    const base64 = sameBytes.toString('base64')
    let caught: unknown
    try {
      resolveRewrapKmsAdapters({
        [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: hex,
        [FORMS_ENCRYPTION_MASTER_KEY_ENV]: base64,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FormsEncryptionError)
    expect((caught as FormsEncryptionError).code).toBe('MASTER_KEY_UNCHANGED')
    expect((caught as Error).message).not.toContain(hex)
    expect((caught as Error).message).not.toContain(base64)
  })

  it('supports an operator-registered custom KMS adapter factory as the current target', () => {
    const keys = ephemeralKeyPair()
    const customTarget: KmsAdapter = {
      wrap: (dek) => keys.currentKms.wrap(dek),
      unwrap: (wrapped) => keys.currentKms.unwrap(wrapped),
    }
    setKmsAdapterFactory(() => customTarget)
    const { currentKms, oldKms } = resolveRewrapKmsAdapters({
      [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: keys.oldHex,
    })
    expect(currentKms).toBe(customTarget)
    expect(oldKms).toBeInstanceOf(EnvMasterKeyKmsAdapter)
  })

  it('rejects a custom factory returning DevDeterministicKmsAdapter', () => {
    const keys = ephemeralKeyPair()
    setKmsAdapterFactory(() => new DevDeterministicKmsAdapter('dev-seed'))
    expect(() =>
      resolveRewrapKmsAdapters({
        [FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]: keys.oldHex,
      }),
    ).toThrow(FormsEncryptionError)
  })
})

describe('rewrapFormsMasterKeys', () => {
  it('dry-run inspects rows without starting a transaction or issuing any writes', async () => {
    const keys = ephemeralKeyPair()
    const fakeEm = new TransactionalFakeEntityManager()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const dekA1 = randomBytes(32)
    const dekA2 = randomBytes(32)
    const dekB1 = randomBytes(32)

    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(dekA1),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      retiredAt: new Date('2026-02-01T00:00:00Z'),
    })
    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 2,
      wrappedDek: await keys.currentKms.wrap(dekA2),
      createdAt: new Date('2026-02-01T00:00:00Z'),
      retiredAt: null,
    })
    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgB,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(dekB1),
      createdAt: new Date('2026-03-01T00:00:00Z'),
      retiredAt: null,
    })

    const before = fakeEm.snapshot()
    const result = await rewrapFormsMasterKeys(
      fakeEm.asEntityManager(),
      { currentKms: keys.currentKms, oldKms: keys.oldKms },
      { dryRun: true },
    )

    expect(result).toEqual({
      dryRun: true,
      scanned: 3,
      rewrapped: 2,
      alreadyCurrent: 1,
      unreadable: [],
    })
    expect(fakeEm.transactionalCalls).toBe(0)
    expect(fakeEm.nativeUpdateCalls).toBe(0)
    expect(fakeEm.persistCalls).toBe(0)
    expect(fakeEm.flushCalls).toBe(0)
    expect(fakeEm.snapshot()).toEqual(before)
  })

  it('rewraps both active and retired key versions, preserves metadata, and is idempotent on retry', async () => {
    const keys = ephemeralKeyPair()
    const fakeEm = new TransactionalFakeEntityManager()
    const orgId = randomUUID()

    const oldService = new FormsEncryptionService({
      emFactory: () => fakeEm.asEntityManager(),
      kmsAdapter: keys.oldKms,
    })
    const payloadV1 = Buffer.from(JSON.stringify({ answer: 'v1-data' }), 'utf8')
    const payloadV2 = Buffer.from(JSON.stringify({ answer: 'v2-data' }), 'utf8')
    const ctV1 = await oldService.encrypt(orgId, payloadV1)
    await oldService.rotate(orgId)
    const ctV2 = await oldService.encrypt(orgId, payloadV2)

    const beforeRows = fakeEm.snapshot()
    expect(beforeRows).toHaveLength(2)
    expect(beforeRows.find((r) => r.keyVersion === 1)?.retiredAt).not.toBeNull()
    expect(beforeRows.find((r) => r.keyVersion === 2)?.retiredAt).toBeNull()

    const first = await rewrapFormsMasterKeys(
      fakeEm.asEntityManager(),
      { currentKms: keys.currentKms, oldKms: keys.oldKms },
    )
    expect(first).toEqual({
      dryRun: false,
      scanned: 2,
      rewrapped: 2,
      alreadyCurrent: 0,
      unreadable: [],
    })
    expect(fakeEm.nativeUpdateCalls).toBe(2)

    const afterFirst = fakeEm.snapshot()
    for (const prev of beforeRows) {
      const next = afterFirst.find((r) => r.id === prev.id)!
      expect(next.organizationId).toBe(prev.organizationId)
      expect(next.keyVersion).toBe(prev.keyVersion)
      expect(next.createdAt).toEqual(prev.createdAt)
      expect(next.retiredAt).toEqual(prev.retiredAt)
      expect(next.wrappedDek.equals(prev.wrappedDek)).toBe(false)
    }

    // Second run is a pure no-op: zero UPDATEs and exact same wrappedDek bytes.
    const updatesBeforeRetry = fakeEm.nativeUpdateCalls
    const second = await rewrapFormsMasterKeys(
      fakeEm.asEntityManager(),
      { currentKms: keys.currentKms, oldKms: keys.oldKms },
    )
    expect(second).toEqual({
      dryRun: false,
      scanned: 2,
      rewrapped: 0,
      alreadyCurrent: 2,
      unreadable: [],
    })
    expect(fakeEm.nativeUpdateCalls).toBe(updatesBeforeRetry)
    expect(fakeEm.snapshot()).toEqual(afterFirst)

    // Fresh service with ONLY the new master key decrypts both retired v1 and active v2.
    const newService = new FormsEncryptionService({
      emFactory: () => fakeEm.asEntityManager(),
      kmsAdapter: keys.currentKms,
    })
    expect((await newService.decrypt(orgId, ctV1)).toString('utf8')).toBe(payloadV1.toString('utf8'))
    expect((await newService.decrypt(orgId, ctV2)).toString('utf8')).toBe(payloadV2.toString('utf8'))

    // Old master key can no longer unwrap either version.
    oldService.resetCache()
    await expect(oldService.decrypt(orgId, ctV1)).rejects.toBeInstanceOf(FormsEncryptionError)
    await expect(oldService.decrypt(orgId, ctV2)).rejects.toBeInstanceOf(FormsEncryptionError)
  })

  it('targets exact organizationId and keyVersion scope without modifying out-of-scope rows', async () => {
    const keys = ephemeralKeyPair()
    const fakeEm = new TransactionalFakeEntityManager()
    const orgA = randomUUID()
    const orgB = randomUUID()

    const rowA1 = fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: new Date(),
    })
    const rowA2 = fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 2,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })
    const rowB1 = fakeEm.seed({
      id: randomUUID(),
      organizationId: orgB,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })

    // Target ONLY orgA version 1.
    const scoped = await rewrapFormsMasterKeys(
      fakeEm.asEntityManager(),
      { currentKms: keys.currentKms, oldKms: keys.oldKms },
      { organizationId: orgA, keyVersion: 1 },
    )
    expect(scoped).toEqual({
      dryRun: false,
      scanned: 1,
      rewrapped: 1,
      alreadyCurrent: 0,
      unreadable: [],
    })
    const afterScoped = fakeEm.snapshot()
    expect(afterScoped.find((r) => r.id === rowA1.id)!.wrappedDek.equals(rowA1.wrappedDek)).toBe(false)
    expect(afterScoped.find((r) => r.id === rowA2.id)!.wrappedDek.equals(rowA2.wrappedDek)).toBe(true)
    expect(afterScoped.find((r) => r.id === rowB1.id)!.wrappedDek.equals(rowB1.wrappedDek)).toBe(true)

    // Target orgA (all versions): v1 is alreadyCurrent (bytes untouched), v2 is rewrapped, orgB untouched.
    const a1RewrappedBytes = Buffer.from(afterScoped.find((r) => r.id === rowA1.id)!.wrappedDek)
    const orgAResult = await rewrapFormsMasterKeys(
      fakeEm.asEntityManager(),
      { currentKms: keys.currentKms, oldKms: keys.oldKms },
      { organizationId: orgA },
    )
    expect(orgAResult).toEqual({
      dryRun: false,
      scanned: 2,
      rewrapped: 1,
      alreadyCurrent: 1,
      unreadable: [],
    })
    const afterOrgA = fakeEm.snapshot()
    expect(afterOrgA.find((r) => r.id === rowA1.id)!.wrappedDek.equals(a1RewrappedBytes)).toBe(true)
    expect(afterOrgA.find((r) => r.id === rowA2.id)!.wrappedDek.equals(rowA2.wrappedDek)).toBe(false)
    expect(afterOrgA.find((r) => r.id === rowB1.id)!.wrappedDek.equals(rowB1.wrappedDek)).toBe(true)
  })

  it('prevents partial writes when any row is unreadable under both keys', async () => {
    const keys = ephemeralKeyPair()
    const thirdKey = new EnvMasterKeyKmsAdapter(randomBytes(32))
    const fakeEm = new TransactionalFakeEntityManager()
    const orgA = randomUUID()
    const orgB = randomUUID()

    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })
    const badKeyRow = fakeEm.seed({
      id: randomUUID(),
      organizationId: orgB,
      keyVersion: 1,
      wrappedDek: await thirdKey.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })
    const corruptRow = fakeEm.seed({
      id: randomUUID(),
      organizationId: orgB,
      keyVersion: 2,
      wrappedDek: Buffer.from('corrupt-short-blob'),
      createdAt: new Date(),
      retiredAt: null,
    })

    const before = fakeEm.snapshot()

    let caught: unknown
    try {
      await rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: keys.currentKms, oldKms: keys.oldKms },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FormsRewrapUnreadableKeysError)
    const err = caught as FormsRewrapUnreadableKeysError
    expect(err.result.scanned).toBe(3)
    expect(err.result.rewrapped).toBe(1)
    expect(err.result.alreadyCurrent).toBe(0)
    expect(err.result.unreadable).toEqual(
      expect.arrayContaining([
        { id: badKeyRow.id, organizationId: orgB, keyVersion: 1 },
        { id: corruptRow.id, organizationId: orgB, keyVersion: 2 },
      ]),
    )
    expect(fakeEm.nativeUpdateCalls).toBe(0)
    expect(fakeEm.snapshot()).toEqual(before)

    // Dry-run also reports unreadable rows and writes nothing.
    await expect(
      rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: keys.currentKms, oldKms: keys.oldKms },
        { dryRun: true },
      ),
    ).rejects.toBeInstanceOf(FormsRewrapUnreadableKeysError)
    expect(fakeEm.nativeUpdateCalls).toBe(0)
    expect(fakeEm.snapshot()).toEqual(before)
  })

  it('rolls back all updates if a mid-transaction write or conflict occurs', async () => {
    const keys = ephemeralKeyPair()
    const fakeEm = new TransactionalFakeEntityManager()
    const orgA = randomUUID()
    const orgB = randomUUID()

    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgA,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })
    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgB,
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })

    const before = fakeEm.snapshot()

    // Failure on second write rolls back first write.
    fakeEm.failOnNativeUpdateCall = 2
    await expect(
      rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: keys.currentKms, oldKms: keys.oldKms },
      ),
    ).rejects.toThrow('simulated database failure')
    expect(fakeEm.snapshot()).toEqual(before)

    // Conflict (affected === 0) on second write also rolls back first write.
    fakeEm.failOnNativeUpdateCall = null
    fakeEm.nativeUpdateCalls = 0
    fakeEm.returnZeroOnNativeUpdateCall = 2
    await expect(
      rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: keys.currentKms, oldKms: keys.oldKms },
      ),
    ).rejects.toMatchObject({ code: 'REWRAP_CONFLICT' })
    expect(fakeEm.snapshot()).toEqual(before)
  })

  it('aborts with zero writes when round-trip verification fails or beforeWrite rejects', async () => {
    const keys = ephemeralKeyPair()
    const fakeEm = new TransactionalFakeEntityManager()
    fakeEm.seed({
      id: randomUUID(),
      organizationId: randomUUID(),
      keyVersion: 1,
      wrappedDek: await keys.oldKms.wrap(randomBytes(32)),
      createdAt: new Date(),
      retiredAt: null,
    })
    const before = fakeEm.snapshot()

    const brokenTarget: KmsAdapter = {
      wrap: async () => randomBytes(60),
      unwrap: (wrapped) => keys.currentKms.unwrap(wrapped),
    }
    await expect(
      rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: brokenTarget, oldKms: keys.oldKms },
      ),
    ).rejects.toMatchObject({ code: 'REWRAP_VERIFICATION_FAILED' })
    expect(fakeEm.nativeUpdateCalls).toBe(0)
    expect(fakeEm.snapshot()).toEqual(before)

    await expect(
      rewrapFormsMasterKeys(
        fakeEm.asEntityManager(),
        { currentKms: keys.currentKms, oldKms: keys.oldKms },
        {
          beforeWrite: async () => {
            throw new Error('maintenance hold lost')
          },
        },
      ),
    ).rejects.toThrow('maintenance hold lost')
    expect(fakeEm.nativeUpdateCalls).toBe(0)
    expect(fakeEm.snapshot()).toEqual(before)
  })
})

describe('forms cli rewrap-master-key', () => {
  const originalMasterKey = process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV]
  const originalOldMasterKey = process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]

  afterEach(() => {
    mockCreateRequestContainer.mockReset()
    setKmsAdapterFactory(null)
    if (originalMasterKey === undefined) delete process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV]
    else process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV] = originalMasterKey
    if (originalOldMasterKey === undefined) delete process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]
    else process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV] = originalOldMasterKey
  })

  it('exports the rewrap-master-key command with maintenance database access', () => {
    expect(Array.isArray(formsCli)).toBe(true)
    const cmd = formsCli.find((entry) => entry.command === 'rewrap-master-key')
    expect(cmd).toBeDefined()
    expect(cmd?.databaseAccess).toBe('maintenance')
  })

  it('parses valid CLI options strictly and rejects typos or secret flags', () => {
    const orgId = randomUUID().toUpperCase()
    expect(parseRewrapMasterKeyCliArgs([])).toEqual({
      dryRun: false,
      organizationId: null,
      keyVersion: null,
      enterMaintenance: false,
      exitMaintenance: false,
    })
    expect(
      parseRewrapMasterKeyCliArgs([
        '--dry-run',
        '--org',
        orgId,
        '--key-version=3',
        '--enter-maintenance',
      ]),
    ).toEqual({
      dryRun: true,
      organizationId: orgId.toLowerCase(),
      keyVersion: 3,
      enterMaintenance: true,
      exitMaintenance: false,
    })
    expect(parseRewrapMasterKeyCliArgs(['--dry-run=false'])).toMatchObject({ dryRun: false })

    // Typos, positional args, secret flags, and invalid scope values are rejected.
    expect(() => parseRewrapMasterKeyCliArgs(['--dryrun'])).toThrow(/Unknown option/)
    expect(() => parseRewrapMasterKeyCliArgs(['--old-key', 'secret'])).toThrow(/Unknown option/)
    expect(() => parseRewrapMasterKeyCliArgs(['unexpected'])).toThrow(/Unexpected argument/)
    expect(() => parseRewrapMasterKeyCliArgs(['--org', 'not-a-uuid'])).toThrow(/Invalid organization UUID/)
    expect(() => parseRewrapMasterKeyCliArgs(['--key-version', '0'])).toThrow(/Invalid --key-version/)
    expect(() => parseRewrapMasterKeyCliArgs(['--key-version', '70000'])).toThrow(/Invalid --key-version/)
    expect(() => parseRewrapMasterKeyCliArgs(['--org', randomUUID(), '--org', randomUUID()])).toThrow(/Conflicting values/)
  })

  it('runs dry-run, live rewrap, idempotent retry, and unreadable failure without ever printing key data', async () => {
    const keys = ephemeralKeyPair()
    const dek = randomBytes(32)
    const fakeEm = new TransactionalFakeEntityManager()
    const orgId = randomUUID()
    const wrappedInitial = await keys.oldKms.wrap(dek)
    fakeEm.seed({
      id: randomUUID(),
      organizationId: orgId,
      keyVersion: 1,
      wrappedDek: wrappedInitial,
      createdAt: new Date(),
      retiredAt: null,
    })

    process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV] = keys.oldHex
    process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV] = keys.newBase64

    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return fakeEm.asEntityManager()
        return undefined
      },
    })

    const logs: string[] = []
    const errors: string[] = []
    const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '))
    })
    const errSpy = jest.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args.map(String).join(' '))
    })

    try {
      const cmd = formsCli.find((entry) => entry.command === 'rewrap-master-key')!

      // Dry-run writes nothing
      await cmd.run(['--dry-run'])
      expect(fakeEm.nativeUpdateCalls).toBe(0)
      expect(logs.at(-1)).toContain('[dry-run]')
      expect(logs.at(-1)).toContain('scanned=1, to rewrap=1, alreadyCurrent=0, unreadable=0')

      // Live run rewraps the row
      await cmd.run([])
      expect(fakeEm.nativeUpdateCalls).toBe(1)
      expect(logs.at(-1)).toContain('scanned=1, rewrapped=1, alreadyCurrent=0, unreadable=0')

      // Idempotent retry skips it with zero writes
      await cmd.run([])
      expect(fakeEm.nativeUpdateCalls).toBe(1)
      expect(logs.at(-1)).toContain('scanned=1, rewrapped=0, alreadyCurrent=1, unreadable=0')

      // Unreadable row prints safe identifiers only and throws
      const corruptId = randomUUID()
      const corruptBlob = Buffer.from('unreadable-bytes')
      fakeEm.seed({
        id: corruptId,
        organizationId: orgId,
        keyVersion: 2,
        wrappedDek: corruptBlob,
        createdAt: new Date(),
        retiredAt: null,
      })
      await expect(cmd.run([])).rejects.toBeInstanceOf(FormsRewrapUnreadableKeysError)
      expect(errors.join('\n')).toContain(`id=${corruptId}`)
      expect(errors.join('\n')).toContain(`organizationId=${orgId}`)
      expect(errors.join('\n')).toContain('keyVersion=2')

      // Assert zero leakage of master keys, DEK, or wrapped blobs anywhere in stdout/stderr.
      const combinedOutput = [...logs, ...errors].join('\n')
      const sensitiveTokens = [
        keys.oldHex,
        keys.oldBase64,
        keys.newHex,
        keys.newBase64,
        dek.toString('hex'),
        dek.toString('base64'),
        wrappedInitial.toString('hex'),
        wrappedInitial.toString('base64'),
        corruptBlob.toString('utf8'),
        corruptBlob.toString('hex'),
      ]
      for (const secret of sensitiveTokens) {
        expect(combinedOutput).not.toContain(secret)
      }
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
