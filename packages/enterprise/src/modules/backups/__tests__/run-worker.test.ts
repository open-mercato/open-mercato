import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { resolveBackupConfig } from '../lib/config'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { bytes } from '../lib/engine/streams'
import type { BackupSource, Entity, Snapshot } from '../lib/engine/types'
import {
  BackupProgressTracker,
  executeBackupRun,
  getResumeWorkspaceHint,
  reconcileStaleAndFindActiveRun,
  serializeBackupRun,
} from '../lib/runService'
import { BackupStorageError, S3BackupArtifactStorage, type BackupArtifactStorage } from '../lib/storage'

jest.mock('../events', () => ({
  emitBackupEvent: jest.fn().mockResolvedValue(undefined),
}))

function createInMemoryEm(initialRows: BackupRun[] = []) {
  const rows = new Map<string, BackupRun>()
  for (const row of initialRows) {
    rows.set(row.id, row)
  }
  let counter = 1
  const api = {
    fork: () => api,
    create: (_entity: unknown, data: Partial<BackupRun>) => {
      const run = Object.assign(new BackupRun(), {
        id: data.id ?? `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`,
        resumable: false,
        verifyStatus: 'none',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      })
      return run
    },
    persist: (run: BackupRun) => {
      rows.set(run.id, run)
    },
    flush: async () => undefined,
    nativeUpdate: async (_entity: unknown, where: Partial<BackupRun>, changes: Partial<BackupRun>) => {
      const row = where.id && rows.get(where.id)
      if (!row || !Object.entries(where).every(([key, value]) => Object.is(row[key as keyof BackupRun] ?? null, value))) return 0
      Object.assign(row, changes)
      return 1
    },
    findOne: async (_entity: unknown, where: { id?: string; scheduleDeliveryKey?: string }) => {
      if (where.id) return rows.get(where.id) ?? null
      return [...rows.values()].find((row) => row.scheduleDeliveryKey === where.scheduleDeliveryKey) ?? null
    },
    findOneOrFail: async (_entity: unknown, where: { id: string }) => {
      const found = rows.get(where.id)
      if (!found) throw new Error(`Missing BackupRun ${where.id}`)
      return found
    },
    find: async (_entity: unknown, where: { status?: { $in?: string[] } | string }) => {
      const list = Array.from(rows.values())
      if (where?.status && typeof where.status === 'object' && Array.isArray(where.status.$in)) {
        return list.filter((r) => where.status && typeof where.status === 'object' && where.status.$in?.includes(r.status))
      }
      if (typeof where?.status === 'string') {
        return list.filter((r) => r.status === where.status)
      }
      return list
    },
    rows,
  }
  return api as unknown as EntityManager & { rows: Map<string, BackupRun> }
}

function createFakeBackupSource(options: { abortAtEntityIndex?: number; abortController?: AbortController } = {}): BackupSource {
  const entities: Entity[] = [
    {
      key: 'e0001',
      schema: 'public',
      table: 'users',
      columns: ['id', 'email'],
      label: 'auth · User (users)',
      estimatedRows: '10',
      estimatedBytes: '1024',
      primaryKeys: ['id'],
    },
    {
      key: 'e0002',
      schema: 'public',
      table: 'orders',
      columns: ['id', 'total'],
      label: 'sales · Order (orders)',
      estimatedRows: '20',
      estimatedBytes: '2048',
      primaryKeys: ['id'],
    },
  ]

  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'cluster-test-1',
          databaseOid: '16384',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '100', xipList: [] },
        catalogDigest: 'a'.repeat(64),
        migrationFingerprint: 'b'.repeat(64),
        entities,
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'cluster-test-1',
              databaseOid: '16384',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '100', xipList: [] },
          }
        },
        schema(section) {
          return bytes(Buffer.from(`-- schema ${section}\n`))
        },
        async *chunks(entity) {
          const idx = entities.findIndex((e) => e.key === entity.key)
          if (options.abortAtEntityIndex === idx && options.abortController) {
            options.abortController.abort('simulated-crash')
          }
          yield {
            sequence: 0,
            rows: entity.estimatedRows,
            keyFrom: ['1'],
            keyTo: [entity.estimatedRows],
            stream: bytes(Buffer.from(`COPY ${entity.key} rows\n`)),
          }
        },
        async sequences() {
          return []
        },
        async close() {
          return
        },
      }
    },
    async close() {
      return
    },
  }
}

describe('backups run worker', () => {
  let tempDir: string
  let recipientsFile: string
  let identityFile: string
  let outputDir: string
  let workspaceDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'om-backups-worker-'))
    await chmod(tempDir, 0o700)
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    recipientsFile = join(tempDir, 'recipients.txt')
    identityFile = join(tempDir, 'identity.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
    await writeFile(identityFile, `${identity}\n`, { mode: 0o600 })
    outputDir = join(tempDir, 'output')
    workspaceDir = join(tempDir, 'workspace')
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('completes an encrypted backup end-to-end and records progress, manifestSha256, and retention', async () => {
    const em = createInMemoryEm()
    const run = em.create(BackupRun, {
      status: 'pending',
      trigger: 'manual',
      label: 'Manual test backup',
      resumable: false,
      verifyStatus: 'none',
    })
    em.persist(run)

    const container = {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unexpected resolve ${key}`)
      },
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const enqueueVerify = jest.fn().mockRejectedValue(new Error('queue unavailable'))
    const sourceFactory = jest.fn(() => createFakeBackupSource())
    const result = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual', verifyAfter: true },
      {
        env: {
          OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
          OM_BACKUP_OUTPUT_DIR: outputDir,
          OM_BACKUP_WORKSPACE: workspaceDir,
          OM_BACKUP_SOURCE_SERVICE: 'mercato',
          OM_BACKUP_RESERVE_BYTES: '0',
          OM_BACKUP_PROGRESS_THROTTLE_MS: '50',
        },
        sourceFactory,
        enqueueVerify,
      },
    )

    expect(result.status).toBe('completed')
    const saved = em.rows.get(run.id)!
    expect(saved.status).toBe('completed')
    expect(saved.engineBackupId).toMatch(/^[a-f0-9-]{36}$/)
    expect(saved.manifestSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(saved.consistency).toBe('single-snapshot')
    expect(saved.chunkCount).toBeGreaterThanOrEqual(4)
    expect(Number(saved.sizeBytes)).toBeGreaterThan(0)
    expect(saved.retentionExpiresAt).toBeInstanceOf(Date)
    expect(saved.progress?.percent).toBe(100)
    expect(saved.resumable).toBe(false)
    expect(enqueueVerify).toHaveBeenCalledTimes(1)
    expect(saved.verifyStatus).toBe('failed')

    await expect(executeBackupRun(container, { runId: run.id }, { sourceFactory })).resolves.toEqual({
      status: 'skipped', runId: run.id,
    })
    saved.status = 'deleted'
    await expect(executeBackupRun(container, { runId: run.id }, { sourceFactory })).resolves.toEqual({
      status: 'skipped', runId: run.id,
    })
    expect(sourceFactory).toHaveBeenCalledTimes(1)
  })

  it('deduplicates a scheduled delivery after completion even if the queue job ID changes', async () => {
    const em = createInMemoryEm()
    const container = {
      resolve: (name: string) => name === 'em' ? em : undefined,
      hasRegistration: (name: string) => name === 'em',
    } as unknown as AppContainer
    const sourceFactory = jest.fn(() => createFakeBackupSource())
    const overrides = {
      env: {
        OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
        OM_BACKUP_OUTPUT_DIR: outputDir,
        OM_BACKUP_WORKSPACE: workspaceDir,
        OM_BACKUP_SOURCE_SERVICE: 'mercato',
        OM_BACKUP_RESERVE_BYTES: '0',
      },
      sourceFactory,
    }
    const payload = { trigger: 'schedule' as const, _idempotencyKey: 'scheduler-default-delivery' }
    const initial = await executeBackupRun(container, payload, { ...overrides, deliveryJobId: 'original-queue-job' })
    expect(initial.status).toBe('completed')
    await expect(executeBackupRun(container, payload, { ...overrides, deliveryJobId: 'new-queue-job' })).resolves.toEqual(initial)
    expect(sourceFactory).toHaveBeenCalledTimes(1)
    expect(em.rows.size).toBe(1)
  })

  it('resumes an interrupted run only on a worker with its original recovery volume', async () => {
    const em = createInMemoryEm()
    const run = em.create(BackupRun, {
      status: 'pending',
      trigger: 'manual',
      resumable: false,
      verifyStatus: 'none',
    })
    em.persist(run)

    const container = {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unexpected resolve ${key}`)
      },
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const abortController = new AbortController()
    const env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_IDENTITY_FILE: identityFile,
      OM_BACKUP_OUTPUT_DIR: outputDir,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '0',
      OM_BACKUP_JOBS: '1',
    }

    const aborted = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual' },
      {
        env,
        signal: abortController.signal,
        sourceFactory: () => createFakeBackupSource({ abortAtEntityIndex: 1, abortController }),
      },
    )

    expect(aborted.status).toBe('interrupted')
    const interruptedRow = em.rows.get(run.id)!
    expect(interruptedRow.status).toBe('interrupted')
    expect(interruptedRow.resumable).toBe(true)
    expect(interruptedRow.engineBackupId).toMatch(/^[a-f0-9-]{36}$/)

    const originalWorkspace = interruptedRow.recoveryWorkspace
    expect(originalWorkspace).toEqual({ id: expect.any(String), mode: 'partial' })
    const otherWorkspace = join(tempDir, 'different-worker-volume')
    const webConfig = await resolveBackupConfig({
      ...env,
      OM_BACKUP_WORKSPACE: otherWorkspace,
    })
    await expect(getResumeWorkspaceHint(webConfig, interruptedRow)).resolves.toEqual({
      available: true,
      mode: 'partial',
    })
    const changedTargetEnv = { ...env, OM_BACKUP_OUTPUT_DIR: join(tempDir, 'other-output') }
    const changedTargetConfig = await resolveBackupConfig(changedTargetEnv)
    await expect(getResumeWorkspaceHint(changedTargetConfig, interruptedRow)).resolves.toEqual({
      available: false,
      mode: 'none',
    })

    interruptedRow.status = 'pending'
    const wrongWorker = jest.fn(() => createFakeBackupSource())
    await expect(executeBackupRun(container, { runId: run.id }, {
      env,
      sourceFactory: wrongWorker,
    })).resolves.toEqual({ status: 'skipped', runId: run.id })
    await expect(executeBackupRun(container, {
      runId: run.id,
      resume: true,
      resumeRequestedAt: '2026-01-01T00:00:00.000Z',
    }, { env, sourceFactory: wrongWorker })).resolves.toEqual({ status: 'skipped', runId: run.id })
    expect(interruptedRow.status).toBe('pending')

    await expect(executeBackupRun(container, { runId: run.id, resume: true }, {
      env: changedTargetEnv,
      sourceFactory: wrongWorker,
    })).resolves.toEqual({ status: 'interrupted', runId: run.id })
    expect(wrongWorker).not.toHaveBeenCalled()
    expect(interruptedRow.resumable).toBe(true)
    interruptedRow.status = 'pending'

    await expect(executeBackupRun(container, { runId: run.id, resume: true }, {
      env: { ...env, OM_BACKUP_WORKSPACE: otherWorkspace },
      sourceFactory: wrongWorker,
    })).resolves.toEqual({ status: 'interrupted', runId: run.id })
    expect(wrongWorker).not.toHaveBeenCalled()
    expect(interruptedRow.errorCode).toBe('workspace_unavailable')
    expect(interruptedRow.recoveryWorkspace).toEqual(originalWorkspace)
    expect(interruptedRow.resumable).toBe(true)

    interruptedRow.status = 'pending'
    const resumed = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual', resume: true },
      {
        env,
        sourceFactory: () => createFakeBackupSource(),
      },
    )
    expect(resumed.status).toBe('completed')
    expect(em.rows.get(run.id)!.status).toBe('completed')
    expect(em.rows.get(run.id)!.resumable).toBe(false)

    const missingFiles = em.create(BackupRun, {
      status: 'pending',
      trigger: 'manual',
      engineBackupId: '01234567-4321-4123-8123-123456789abc',
      resumable: true,
      recoveryWorkspace: originalWorkspace,
      storageTargetFingerprint: interruptedRow.storageTargetFingerprint,
    })
    em.persist(missingFiles)
    await expect(executeBackupRun(container, { runId: missingFiles.id, resume: true }, {
      env,
      sourceFactory: wrongWorker,
    })).resolves.toEqual({ status: 'interrupted', runId: missingFiles.id })
    expect(wrongWorker).not.toHaveBeenCalled()
    expect(missingFiles.errorCode).toBe('workspace_unavailable')
    expect(missingFiles.resumable).toBe(false)
  })

  it('marks a stalled S3 upload resumable and clears the worker heartbeat', async () => {
    const em = createInMemoryEm()
    const run = em.create(BackupRun, { status: 'pending', trigger: 'manual' })
    em.persist(run)
    const container = {
      resolve: (key: string) => key === 'em' ? em : undefined,
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer
    const heartbeatIntervalMs = 271
    const env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'test-bucket',
      OM_BACKUP_S3_REGION: 'eu-central-1',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'key',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
      OM_BACKUP_S3_TIMEOUT_MS: '80',
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '0',
      OM_BACKUP_HEARTBEAT_INTERVAL_MS: String(heartbeatIntervalMs),
    }
    const { target } = await resolveBackupConfig(env)
    if (target?.kind !== 's3') throw new Error('Expected S3 fixture configuration')
    const neverRespond = jest.fn(() => new Promise<Response>(() => undefined))
    const storage = new S3BackupArtifactStorage(target, neverRespond)
    const scheduleTimer = jest.spyOn(global, 'setInterval')
    const clearTimer = jest.spyOn(global, 'clearInterval')
    try {
      const result = await executeBackupRun(
        container,
        { runId: run.id, trigger: 'manual' },
        { env, storage, sourceFactory: () => createFakeBackupSource() },
      )
      expect(neverRespond).toHaveBeenCalledTimes(1)
      expect(result.status).toBe('failed')
      expect(run).toMatchObject({ errorCode: 'upload_failed', resumable: true })
      const heartbeatIndex = scheduleTimer.mock.calls.findIndex(([, delay]) => delay === heartbeatIntervalMs)
      expect(heartbeatIndex).toBeGreaterThanOrEqual(0)
      expect(clearTimer).toHaveBeenCalledWith(scheduleTimer.mock.results[heartbeatIndex].value)
    } finally {
      scheduleTimer.mockRestore()
      clearTimer.mockRestore()
    }
  })

  it('keeps local sealed artifact when S3 upload fails after engine success, and retries upload only on resume', async () => {
    const em = createInMemoryEm()
    const run = em.create(BackupRun, {
      status: 'pending',
      trigger: 'manual',
      resumable: false,
      verifyStatus: 'none',
    })
    em.persist(run)

    const container = {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unexpected resolve ${key}`)
      },
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const uploaded = new Map<string, Buffer>()
    let failOnManifest = true
    const mockStorage: BackupArtifactStorage = {
      kind: 's3',
      storagePrefixForBackup: (id) => `backups/${id}`,
      async uploadFile(prefix, relPath, localPath) {
        if (failOnManifest && relPath === 'manifest.json') {
          throw new BackupStorageError('upload_failed', 'simulated S3 outage')
        }
        uploaded.set(`${prefix}/${relPath}`, await readFile(localPath))
      },
      async verifyUploadedChunk(prefix, relPath, expected) {
        const actual = uploaded.get(`${prefix}/${relPath}`)
        return actual !== undefined && String(actual.byteLength) === expected.cipherBytes &&
          createHash('sha256').update(actual).digest('hex') === expected.sha256
      },
      async listUploadedPaths(prefix) {
        const set = new Set<string>()
        for (const key of uploaded.keys()) {
          if (key.startsWith(`${prefix}/`)) set.add(key.slice(prefix.length + 1))
        }
        return set
      },
      async readManifest() {
        return null
      },
      async downloadArtifact() {
        throw new Error('not used')
      },
      async deleteArtifact() {
        return
      },
    }

    const env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'test-bucket',
      OM_BACKUP_S3_REGION: 'eu-central-1',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'key',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '0',
    }

    const first = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual' },
      { env, storage: mockStorage, sourceFactory: () => createFakeBackupSource() },
    )
    expect(first.status).toBe('failed')
    expect(em.rows.get(run.id)!.errorCode).toBe('upload_failed')
    expect(em.rows.get(run.id)!.resumable).toBe(true)

    const evictedKey = [...uploaded.keys()].find((key) => key.endsWith('.chunk'))!
    const evictedChunk = uploaded.get(evictedKey)!
    uploaded.delete(evictedKey)
    failOnManifest = false
    const source = createFakeBackupSource()
    const openSource = jest.spyOn(source, 'open')

    run.status = 'pending'
    const missing = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual', resume: true },
      { env, storage: mockStorage, sourceFactory: () => source },
    )
    expect(missing.status).toBe('failed')
    expect(run.errorCode).toBe('backup_seal_integrity_failed')
    expect([...uploaded.keys()].some((key) => key.endsWith('/manifest.json'))).toBe(false)

    uploaded.set(evictedKey, evictedChunk)
    run.status = 'pending'
    const resumed = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual', resume: true },
      { env, storage: mockStorage, sourceFactory: () => source },
    )
    expect(resumed.status).toBe('completed')
    expect(openSource).not.toHaveBeenCalled()
    expect([...uploaded.keys()].some((key) => key.endsWith('/manifest.json'))).toBe(true)
    expect([...uploaded.keys()].some((key) => /seal\.age|journal\.jsonl|run-key\.age/.test(key))).toBe(false)
    expect(em.rows.get(run.id)!.status).toBe('completed')
  })

  it('reconciles stale running heartbeats older than 10 minutes as interrupted and resumable', async () => {
    const staleRun = Object.assign(new BackupRun(), {
      id: '33333333-3333-4333-8333-333333333333',
      status: 'running',
      trigger: 'schedule',
      startedAt: new Date('2026-12-07T10:00:00.000Z'),
      lastHeartbeatAt: new Date('2026-12-07T10:01:00.000Z'),
      createdAt: new Date('2026-12-07T10:00:00.000Z'),
      updatedAt: new Date('2026-12-07T10:01:00.000Z'),
      resumable: false,
      verifyStatus: 'none',
    })
    const em = createInMemoryEm([staleRun])
    const now = new Date('2026-12-07T10:15:00.000Z')

    const active = await reconcileStaleAndFindActiveRun(em, 10 * 60 * 1000, now)
    expect(active).toBeNull()
    expect(staleRun.status).toBe('interrupted')
    expect(staleRun.resumable).toBe(true)
    expect(staleRun.errorCode).toBe('heartbeat_timeout')
  })

  it('throttles progress snapshots and tracks running + last 3 completed + queued entities', () => {
    const tracker = new BackupProgressTracker(2000)
    const first = tracker.apply({
      schemaVersion: 1,
      type: 'run.started',
      runId: 'run-1',
      entitiesTotal: 5,
      entitiesDone: 0,
      overallRowsDone: '0',
      overallRowsTotal: '100',
      overallRowsTotalExact: false,
      rowsDone: '0',
      rowsTotal: '0',
      rowsTotalExact: false,
      bytesDone: '0',
      chunksDone: 0,
      at: new Date().toISOString(),
    })
    expect(first.shouldFlush).toBe(true)
    expect(first.snapshot.entitiesQueued).toBe(5)

    for (let i = 1; i <= 4; i++) {
      tracker.apply({
        schemaVersion: 1,
        type: 'entity.done',
        runId: 'run-1',
        entityKey: `public.t${i}`,
        entity: `Table ${i}`,
        entitiesTotal: 5,
        entitiesDone: i,
        overallRowsDone: String(i * 20),
        overallRowsTotal: '100',
        overallRowsTotalExact: false,
        rowsDone: '20',
        rowsTotal: '20',
        rowsTotalExact: true,
        bytesDone: '100',
        chunksDone: i,
        at: new Date().toISOString(),
      })
    }
    const snap = tracker.snapshot(false)
    expect(snap.recentCompleted).toHaveLength(3)
    expect(snap.recentCompleted[0].entityKey).toBe('public.t4')
    expect(snap.entitiesQueued).toBe(1)
  })

  it('exposes an interrupted verification only when the server lease has expired', async () => {
    const config = await resolveBackupConfig({}, { describeOnly: true })
    const run = createInMemoryEm().create(BackupRun, {
      status: 'completed',
      verifyStatus: 'running',
      verifyHeartbeatAt: new Date(),
    })
    expect(serializeBackupRun(run, { config }).verificationStale).toBe(false)
    run.verifyHeartbeatAt = new Date(Date.now() - config.heartbeatStaleMs - 1)
    expect(serializeBackupRun(run, { config }).verificationStale).toBe(true)
    expect(serializeBackupRun(run).verificationStale).toBeUndefined()
    run.verifyStatus = 'passed'
    expect(serializeBackupRun(run, { config }).verificationStale).toBeUndefined()
  })

  it('serializes MikroORM v7 native bigint sizeBytes safely to JSON string', () => {
    const row = Object.assign(new BackupRun(), {
      id: '99999999-9999-4999-8999-999999999999',
      status: 'completed' as const,
      trigger: 'manual' as const,
      sizeBytes: 724n as unknown as string,
      resumable: false,
      verifyStatus: 'passed' as const,
      createdAt: new Date('2026-12-07T12:00:00.000Z'),
      updatedAt: new Date('2026-12-07T12:00:00.000Z'),
    })
    const serialized = serializeBackupRun(row, { isNewestCompleted: true })
    expect(serialized.sizeBytes).toBe('724')
    expect(() => JSON.stringify(serialized)).not.toThrow()
  })
})
