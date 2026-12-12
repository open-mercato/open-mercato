import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { DataExitRun, type DataExitErasureCheckpoint } from '../data/entities'
import { beginErasureEffects, erasureOwnerReceiptTransaction, isLeaseLost } from '../lib/runStore'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('transactional subject erasure receipts', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'data_exit_receipt_test',
        POSTGRES_USER: 'data_exit_receipt_test',
        POSTGRES_PASSWORD: 'data_exit_receipt_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'data_exit_receipt_test',
      user: 'data_exit_receipt_test',
      password: 'data_exit_receipt_test',
      entities: [DataExitRun],
    })
    await orm.schema.create()
    await orm.em.execute('create table erasure_owner_fixture (id uuid primary key, tenant_id uuid not null)')
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('rolls back a failed owner mutation and replays its committed refs across leases', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const leaseId = randomUUID()
    const subjectId = randomUUID()
    const attachmentId = randomUUID()
    const em = orm.em.fork()
    const run = em.create(DataExitRun, {
      tenantId,
      organizationId,
      leaseId,
      kind: 'subject_delete',
      status: 'running',
      mode: 'plain',
      partSizeBytes: '1024',
    })
    await em.flush()
    await em.execute('insert into erasure_owner_fixture (id, tenant_id) values (?, ?)', [subjectId, tenantId])
    const checkpoint: DataExitErasureCheckpoint = {
      version: 1,
      via: 'api',
      lockedSubjects: [],
      escalatedSubjects: [],
      touchedRefs: [],
      deletedRefs: [],
      anonymizedRefs: [],
      filesToDelete: [],
      receiptWatermark: 0,
      cleanupWatermark: 0,
      domainEffectsCommitted: false,
    }
    await beginErasureEffects(em, run.id, checkpoint, leaseId)
    const receiptId = `${run.id}:fixture.owner:fixture:subject:${subjectId}`
    const original = erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId)
    const ref = { entityType: 'fixture:subject', recordId: subjectId, organizationId }
    const receipt = {
      deleted: 1,
      anonymized: 0,
      retained: [],
      touched: [ref],
      deletedRefs: [ref],
      filesToDelete: [attachmentId],
    }

    await expect(original('erase', async (tx) => {
      await tx.execute('delete from erasure_owner_fixture where id = ? and tenant_id = ?', [subjectId, tenantId])
      throw new Error('test: interrupt before owner commit')
    })).rejects.toThrow('interrupt before owner commit')
    const loadRun = () => em.fork().findOneOrFail(DataExitRun, { id: run.id })
    const getSubject = () => em.execute('select id from erasure_owner_fixture where id = ?', [subjectId])
    expect(await getSubject()).toEqual([{ id: subjectId }])
    expect((await loadRun()).erasureCheckpoint?.ownerReceipts).toBeUndefined()

    await expect(original('erase', async (tx) => {
      await tx.execute('delete from erasure_owner_fixture where id = ? and tenant_id = ?', [subjectId, tenantId])
      return receipt
    })).resolves.toEqual(receipt)
    expect(await getSubject()).toEqual([])
    const afterCommit = await loadRun()
    expect(afterCommit.erasureCheckpoint?.receiptWatermark).toBe(0)
    expect(afterCommit.erasureCheckpoint?.ownerReceipts?.erase?.[receiptId]).toEqual(receipt)

    const newLease = randomUUID()
    await em.nativeUpdate(DataExitRun, { id: run.id, leaseId }, { leaseId: newLease })
    const repeatMutation = jest.fn(async () => receipt)
    const originalRejection = await original('erase', repeatMutation).catch((error: unknown) => error)
    expect(isLeaseLost(originalRejection)).toBe(true)
    const retry = erasureOwnerReceiptTransaction(em, run.id, newLease, receiptId)
    await expect(retry('erase', repeatMutation)).resolves.toEqual(receipt)
    expect(repeatMutation).not.toHaveBeenCalled()
  })
})
