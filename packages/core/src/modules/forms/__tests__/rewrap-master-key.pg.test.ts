/**
 * Real PostgreSQL integration coverage for `forms rewrap-master-key`
 * (GDPR WP3 Phase 1 step 4, prerequisite (c)).
 *
 * Uses only fresh ephemeral synthetic 32-byte keys in a disposable isolated
 * PostgreSQL container (started via testcontainers, stopped in `afterAll`) or
 * an explicit throwaway `OM_FORMS_PG_URL`. Never targets development or
 * production databases.
 *
 * Run with:
 *   OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core jest src/modules/forms/__tests__/rewrap-master-key.pg.test.ts
 */
import 'reflect-metadata'
import { randomBytes, randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { FormsEncryptionKey } from '../data/entities'
import {
  EnvMasterKeyKmsAdapter,
  FormsEncryptionError,
  FormsEncryptionService,
} from '../services/encryption-service'
import {
  FORMS_ENCRYPTION_MASTER_KEY_ENV,
  FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV,
  FormsRewrapUnreadableKeysError,
  rewrapFormsMasterKeys,
} from '../lib/rewrap-master-key'

const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

import formsCli from '../cli'

const PG_URL = process.env.OM_FORMS_PG_URL ?? ''
const describeWithPostgres =
  process.env.OM_PG_INTEGRATION === '1' || Boolean(PG_URL) ? describe : describe.skip

type DbKeySnapshot = {
  id: string
  organizationId: string
  keyVersion: number
  wrappedDek: Buffer
  createdAtMs: number
  retiredAtMs: number | null
}

describeWithPostgres('forms rewrap-master-key against disposable PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  const originalMasterKey = process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV]
  const originalOldMasterKey = process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]

  beforeAll(async () => {
    if (PG_URL) {
      orm = await MikroORM.init({
        clientUrl: PG_URL,
        entities: [FormsEncryptionKey],
        metadataProvider: ReflectMetadataProvider,
        allowGlobalContext: true,
        debug: false,
      })
      await orm.schema.refresh()
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'forms_rewrap_test',
          POSTGRES_USER: 'forms_rewrap_test',
          POSTGRES_PASSWORD: 'forms_rewrap_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      orm = await MikroORM.init({
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'forms_rewrap_test',
        user: 'forms_rewrap_test',
        password: 'forms_rewrap_test',
        entities: [FormsEncryptionKey],
        metadataProvider: ReflectMetadataProvider,
        allowGlobalContext: true,
        debug: false,
      })
      await orm.schema.create()
    }
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(async () => {
    await orm.em.fork().nativeDelete(FormsEncryptionKey, {})
    mockCreateRequestContainer.mockReset()
  })

  afterEach(() => {
    if (originalMasterKey === undefined) delete process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV]
    else process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV] = originalMasterKey
    if (originalOldMasterKey === undefined) delete process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV]
    else process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV] = originalOldMasterKey
  })

  async function readAllKeySnapshots(): Promise<DbKeySnapshot[]> {
    const rows = await orm.em.fork().find(
      FormsEncryptionKey,
      {},
      { orderBy: { organizationId: 'asc', keyVersion: 'asc', id: 'asc' } },
    )
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      keyVersion: row.keyVersion,
      wrappedDek: Buffer.from(row.wrappedDek),
      createdAtMs: row.createdAt.getTime(),
      retiredAtMs: row.retiredAt ? row.retiredAt.getTime() : null,
    }))
  }

  it('verifies dry-run, exact scope/version targeting, idempotent retry, and post-rewrap decryption for active and retired keys', async () => {
    const oldBytes = randomBytes(32)
    const newBytes = randomBytes(32)
    const oldKms = new EnvMasterKeyKmsAdapter(oldBytes)
    const currentKms = new EnvMasterKeyKmsAdapter(newBytes)

    const orgA = randomUUID()
    const orgB = randomUUID()

    const oldService = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: oldKms,
    })

    const payloadA1 = Buffer.from(JSON.stringify({ field: 'orgA-v1-retired' }), 'utf8')
    const payloadA2 = Buffer.from(JSON.stringify({ field: 'orgA-v2-active' }), 'utf8')
    const payloadB1 = Buffer.from(JSON.stringify({ field: 'orgB-v1-active' }), 'utf8')

    const ctA1 = await oldService.encrypt(orgA, payloadA1)
    await oldService.rotate(orgA)
    const ctA2 = await oldService.encrypt(orgA, payloadA2)
    const ctB1 = await oldService.encrypt(orgB, payloadB1)

    const initial = await readAllKeySnapshots()
    expect(initial).toHaveLength(3)
    expect(initial.find((r) => r.organizationId === orgA && r.keyVersion === 1)?.retiredAtMs).not.toBeNull()
    expect(initial.find((r) => r.organizationId === orgA && r.keyVersion === 2)?.retiredAtMs).toBeNull()

    // 1. Dry-run writes nothing to PostgreSQL.
    const dryRunResult = await rewrapFormsMasterKeys(
      orm.em.fork(),
      { currentKms, oldKms },
      { dryRun: true },
    )
    expect(dryRunResult).toEqual({
      dryRun: true,
      scanned: 3,
      rewrapped: 3,
      alreadyCurrent: 0,
      unreadable: [],
    })
    expect(await readAllKeySnapshots()).toEqual(initial)

    // 2. Scope targeting: rewrap ONLY orgA version 1 (retired key).
    const scopedResult = await rewrapFormsMasterKeys(
      orm.em.fork(),
      { currentKms, oldKms },
      { organizationId: orgA, keyVersion: 1 },
    )
    expect(scopedResult).toEqual({
      dryRun: false,
      scanned: 1,
      rewrapped: 1,
      alreadyCurrent: 0,
      unreadable: [],
    })
    const afterOrgAV1 = await readAllKeySnapshots()
    const findRow = (list: DbKeySnapshot[], org: string, ver: number) =>
      list.find((r) => r.organizationId === org && r.keyVersion === ver)!

    expect(findRow(afterOrgAV1, orgA, 1).wrappedDek.equals(findRow(initial, orgA, 1).wrappedDek)).toBe(false)
    expect(findRow(afterOrgAV1, orgA, 1).retiredAtMs).toBe(findRow(initial, orgA, 1).retiredAtMs)
    expect(findRow(afterOrgAV1, orgA, 1).createdAtMs).toBe(findRow(initial, orgA, 1).createdAtMs)
    expect(findRow(afterOrgAV1, orgA, 2)).toEqual(findRow(initial, orgA, 2))
    expect(findRow(afterOrgAV1, orgB, 1)).toEqual(findRow(initial, orgB, 1))

    // 3. Scope targeting: rewrap orgA (all versions) — v1 must be skipped byte-for-byte, v2 rewrapped, orgB untouched.
    const orgAResult = await rewrapFormsMasterKeys(
      orm.em.fork(),
      { currentKms, oldKms },
      { organizationId: orgA },
    )
    expect(orgAResult).toEqual({
      dryRun: false,
      scanned: 2,
      rewrapped: 1,
      alreadyCurrent: 1,
      unreadable: [],
    })
    const afterOrgA = await readAllKeySnapshots()
    expect(findRow(afterOrgA, orgA, 1)).toEqual(findRow(afterOrgAV1, orgA, 1))
    expect(findRow(afterOrgA, orgA, 2).wrappedDek.equals(findRow(initial, orgA, 2).wrappedDek)).toBe(false)
    expect(findRow(afterOrgA, orgB, 1)).toEqual(findRow(initial, orgB, 1))

    // 4. Full rewrap across all rows — orgA v1 & v2 untouched, orgB v1 rewrapped.
    const fullResult = await rewrapFormsMasterKeys(
      orm.em.fork(),
      { currentKms, oldKms },
    )
    expect(fullResult).toEqual({
      dryRun: false,
      scanned: 3,
      rewrapped: 1,
      alreadyCurrent: 2,
      unreadable: [],
    })
    const afterFull = await readAllKeySnapshots()
    expect(findRow(afterFull, orgA, 1)).toEqual(findRow(afterOrgA, orgA, 1))
    expect(findRow(afterFull, orgA, 2)).toEqual(findRow(afterOrgA, orgA, 2))
    expect(findRow(afterFull, orgB, 1).wrappedDek.equals(findRow(initial, orgB, 1).wrappedDek)).toBe(false)

    // 5. Idempotent retry leaves every already-current row byte-for-byte identical.
    const retryResult = await rewrapFormsMasterKeys(
      orm.em.fork(),
      { currentKms, oldKms },
    )
    expect(retryResult).toEqual({
      dryRun: false,
      scanned: 3,
      rewrapped: 0,
      alreadyCurrent: 3,
      unreadable: [],
    })
    expect(await readAllKeySnapshots()).toEqual(afterFull)

    // 6. Fresh FormsEncryptionService using ONLY the new master key decrypts all payloads (active + retired).
    const newService = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: currentKms,
    })
    expect((await newService.decrypt(orgA, ctA1)).toString('utf8')).toBe(payloadA1.toString('utf8'))
    expect((await newService.decrypt(orgA, ctA2)).toString('utf8')).toBe(payloadA2.toString('utf8'))
    expect((await newService.decrypt(orgB, ctB1)).toString('utf8')).toBe(payloadB1.toString('utf8'))

    // 7. Old master key can no longer decrypt any payload once DEK cache is cleared.
    oldService.resetCache()
    await expect(oldService.decrypt(orgA, ctA1)).rejects.toBeInstanceOf(FormsEncryptionError)
    await expect(oldService.decrypt(orgA, ctA2)).rejects.toBeInstanceOf(FormsEncryptionError)
    await expect(oldService.decrypt(orgB, ctB1)).rejects.toBeInstanceOf(FormsEncryptionError)
  })

  it('prevents partial writes on unreadable rows and rolls back PostgreSQL transactions on mid-batch DB errors', async () => {
    const oldKms = new EnvMasterKeyKmsAdapter(randomBytes(32))
    const currentKms = new EnvMasterKeyKmsAdapter(randomBytes(32))
    const unknownKms = new EnvMasterKeyKmsAdapter(randomBytes(32))

    const orgA = randomUUID()
    const orgB = randomUUID()
    const orgC = randomUUID()

    const seedEm = orm.em.fork()
    seedEm.persist(
      seedEm.create(FormsEncryptionKey, {
        organizationId: orgA,
        keyVersion: 1,
        wrappedDek: await oldKms.wrap(randomBytes(32)),
        createdAt: new Date(),
      }),
    )
    const unreadableRow = seedEm.create(FormsEncryptionKey, {
      organizationId: orgB,
      keyVersion: 1,
      wrappedDek: await unknownKms.wrap(randomBytes(32)),
      createdAt: new Date(),
    })
    seedEm.persist(unreadableRow)
    seedEm.persist(
      seedEm.create(FormsEncryptionKey, {
        organizationId: orgC,
        keyVersion: 1,
        wrappedDek: await oldKms.wrap(randomBytes(32)),
        createdAt: new Date(),
      }),
    )
    await seedEm.flush()

    const beforeUnreadable = await readAllKeySnapshots()

    // Unreadable row causes dry-run and live runs to abort with ZERO writes.
    await expect(
      rewrapFormsMasterKeys(orm.em.fork(), { currentKms, oldKms }, { dryRun: true }),
    ).rejects.toBeInstanceOf(FormsRewrapUnreadableKeysError)
    expect(await readAllKeySnapshots()).toEqual(beforeUnreadable)

    let caught: unknown
    try {
      await rewrapFormsMasterKeys(orm.em.fork(), { currentKms, oldKms })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(FormsRewrapUnreadableKeysError)
    expect((caught as FormsRewrapUnreadableKeysError).result.unreadable).toEqual([
      { id: unreadableRow.id, organizationId: orgB, keyVersion: 1 },
    ])
    expect(await readAllKeySnapshots()).toEqual(beforeUnreadable)

    // Remove the unreadable row, then simulate a PostgreSQL failure on the 2nd UPDATE in the transaction.
    await orm.em.fork().nativeDelete(FormsEncryptionKey, { id: unreadableRow.id })
    const beforeRollback = await readAllKeySnapshots()
    expect(beforeRollback).toHaveLength(2)

    const baseEm = orm.em.fork()
    let updateCount = 0
    const faultEm = new Proxy(baseEm, {
      get(target, prop, receiver) {
        if (prop === 'transactional') {
          return (cb: (tx: EntityManager) => Promise<unknown>, opts?: unknown) =>
            target.transactional((tx) => {
              const wrappedTx = new Proxy(tx as EntityManager, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === 'nativeUpdate') {
                    return async (...args: unknown[]) => {
                      updateCount += 1
                      if (updateCount === 2) {
                        throw new Error('injected failure on second PostgreSQL update')
                      }
                      return (txTarget.nativeUpdate as (...a: unknown[]) => Promise<number>)(...args)
                    }
                  }
                  const v = Reflect.get(txTarget, txProp, txReceiver)
                  return typeof v === 'function' ? v.bind(txTarget) : v
                },
              })
              return cb(wrappedTx)
            }, opts as never)
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(
      rewrapFormsMasterKeys(faultEm, { currentKms, oldKms }),
    ).rejects.toThrow('injected failure on second PostgreSQL update')
    expect(updateCount).toBe(2)
    // PostgreSQL rolled back the first UPDATE as well: both rows stay byte-for-byte identical.
    expect(await readAllKeySnapshots()).toEqual(beforeRollback)
  })

  it('executes the forms CLI rewrap-master-key end-to-end against PostgreSQL without printing key material', async () => {
    const oldBytes = randomBytes(32)
    const newBytes = randomBytes(32)
    const oldHex = oldBytes.toString('hex')
    const newBase64 = newBytes.toString('base64')
    const oldKms = new EnvMasterKeyKmsAdapter(oldBytes)
    const currentKms = new EnvMasterKeyKmsAdapter(newBytes)

    const orgId = randomUUID()
    const payload = Buffer.from(JSON.stringify({ note: 'cli-pg-roundtrip' }), 'utf8')
    const oldService = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: oldKms,
    })
    const ciphertext = await oldService.encrypt(orgId, payload)

    process.env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV] = oldHex
    process.env[FORMS_ENCRYPTION_MASTER_KEY_ENV] = newBase64

    mockCreateRequestContainer.mockImplementation(async () => ({
      resolve: (token: string) => {
        if (token === 'em') return orm.em.fork()
        return undefined
      },
    }))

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
      const before = await readAllKeySnapshots()

      await cmd.run(['--dry-run'])
      expect(await readAllKeySnapshots()).toEqual(before)

      await cmd.run([])
      const afterLive = await readAllKeySnapshots()
      expect(afterLive[0].wrappedDek.equals(before[0].wrappedDek)).toBe(false)

      await cmd.run([])
      expect(await readAllKeySnapshots()).toEqual(afterLive)

      const combined = [...logs, ...errors].join('\n')
      expect(combined).not.toContain(oldHex)
      expect(combined).not.toContain(oldBytes.toString('base64'))
      expect(combined).not.toContain(newBase64)
      expect(combined).not.toContain(newBytes.toString('hex'))
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }

    const newService = new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: currentKms,
    })
    expect((await newService.decrypt(orgId, ciphertext)).toString('utf8')).toBe(payload.toString('utf8'))
  })
})
