import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  registerBackupStorageProviderManifest,
  resetBackupStorageProviderManifestForTests,
  type BackupStorageDriverDefinition,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { bytes } from '../lib/engine/streams'
import type { BackupSource, Snapshot } from '../lib/engine/types'

const mockAuth: Record<string, unknown> = {
  sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  orgId: null as string | null,
  isApiKey: false,
}

let mockContainer: Record<string, unknown> = {}

jest.mock('@open-mercato/core/modules/auth/lib/installationSuperAdmin', () => ({
  isLiveInstallationSuperAdmin: jest.fn(async () => true),
  isNonInteractiveOrDelegatedPrincipal: jest.fn(() => false),
  resolveActorTenantId: jest.fn((auth: Record<string, unknown>) =>
    typeof auth.tenantId === 'string' ? auth.tenantId : null,
  ),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => mockAuth),
  getAuthFromCookies: jest.fn(async () => mockAuth),
}))
jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  getRequestScopeContainer: jest.fn(() => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    modifiedPayload: {},
    runAfterSuccess: async () => undefined,
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (where: unknown) => unknown }, _entity: unknown, where: unknown) => em.find(where),
}))
jest.mock('../events', () => ({
  emitBackupEvent: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../lib/runService', () => {
  const actual = jest.requireActual('../lib/runService')
  return {
    ...actual,
    enqueueBackupRun: jest.fn().mockResolvedValue(undefined),
    enqueueBackupVerify: jest.fn().mockResolvedValue(undefined),
  }
})

import { emitBackupEvent } from '../events'
import { GET as getRuns, POST as postRuns } from '../api/runs/route'
import { DELETE as deleteRun } from '../api/runs/[id]/route'
import { GET as getManifest } from '../api/runs/[id]/manifest/route'
import { GET as getSchedules } from '../api/schedules/route'
import { GET as getStatus } from '../api/status/route'
import { resolveBackupConfig } from '../lib/config'
import { executeBackupRetention } from '../lib/retentionService'
import {
  BackupQueueDeferredError,
  type BackupRunJobPayload,
  BACKUPS_RUN_QUEUE,
  claimBackupResume,
  enqueueBackupRun,
  executeBackupRun,
  reconcileAndInspectQueueState,
} from '../lib/runService'
import {
  BACKUPS_DEFAULT_SCHEDULE_ID,
  listBackupSchedules,
  saveBackupSchedules,
  seedDefaultBackupSchedules,
  type ScheduledJobLike,
  type SchedulerServiceLike,
} from '../lib/scheduleService'
import { executeBackupVerify } from '../lib/verifyService'
import handleBackupRun from '../workers/run.worker'
import {
  backupTargetFingerprint,
  findDestinationById,
  getEffectiveDestinations,
  resolveRunDestination,
} from '../lib/storageTarget'
import type { BackupArtifactStorage } from '../lib/storage'

function createRichInMemoryEm(initialRows: BackupRun[] = []) {
  const rows = new Map<string, BackupRun>()
  for (const row of initialRows) rows.set(row.id, row)
  let seq = 1
  let enqueueSeq = 0

  function matchesWhere(row: BackupRun, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (key === '$and' && Array.isArray(cond)) {
        if (!cond.every((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false
        continue
      }
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false
        continue
      }
      if (key === '$not' && cond && typeof cond === 'object') {
        if (matchesWhere(row, cond as Record<string, unknown>)) return false
        continue
      }
      const val = row[key as keyof BackupRun]
      if (cond === null) {
        if (val !== null && val !== undefined) return false
      } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        const ops = cond as Record<string, unknown>
        if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(val)) return false
        if ('$nin' in ops && Array.isArray(ops.$nin) && ops.$nin.includes(val)) return false
        if ('$ne' in ops && val === ops.$ne) return false
        if ('$gt' in ops && (val === null || val === undefined || String(val) <= String(ops.$gt))) return false
        if ('$lt' in ops) {
          if (ops.$lt instanceof Date) {
            if (!(val instanceof Date) || val.getTime() >= ops.$lt.getTime()) return false
          } else if (val === null || val === undefined || String(val) >= String(ops.$lt)) {
            return false
          }
        }
      } else if (val !== cond) {
        return false
      }
    }
    return true
  }

  const em = {
    fork: () => em,
    transactional: async <T>(work: (tx: typeof em) => Promise<T>) => work(em),
    execute: async (sql: string, params?: unknown[]) => {
      if (sql.includes('nextval')) {
        if (sql.includes('generate_series')) {
          const count = Number(params?.[0] ?? 1)
          const results: Array<{ seq: string }> = []
          for (let i = 0; i < count; i += 1) {
            enqueueSeq += 1
            results.push({ seq: String(enqueueSeq) })
          }
          return results
        }
        enqueueSeq += 1
        return [{ seq: String(enqueueSeq) }]
      }
      if (sql.includes('group by storage_target_fingerprint')) {
        const grouped = new Map<string | null, { count: number; total: bigint }>()
        for (const r of rows.values()) {
          if (r.status !== 'completed') continue
          const fp = r.storageTargetFingerprint ?? null
          const cur = grouped.get(fp) ?? { count: 0, total: 0n }
          cur.count += 1
          if (r.sizeBytes && /^\d+$/.test(String(r.sizeBytes))) cur.total += BigInt(String(r.sizeBytes))
          grouped.set(fp, cur)
        }
        return Array.from(grouped.entries()).map(([fp, stats]) => ({
          fp,
          count: stats.count,
          total: stats.total.toString(),
        }))
      }
      if (sql.includes('distinct on (storage_destination_id)')) {
        const grouped = new Map<string, BackupRun>()
        for (const r of rows.values()) {
          if (!r.storageDestinationId) continue
          const cur = grouped.get(r.storageDestinationId)
          if (!cur || r.createdAt.getTime() > cur.createdAt.getTime()) {
            grouped.set(r.storageDestinationId, r)
          }
        }
        return Array.from(grouped.entries()).map(([destId, r]) => ({
          id: r.id,
          status: r.status,
          verify_status: r.verifyStatus,
          started_at: r.startedAt ?? null,
          finished_at: r.finishedAt ?? null,
          verified_at: r.verifiedAt ?? null,
          created_at: r.createdAt,
          dest_id: destId,
        }))
      }
      if (sql.includes('distinct on (storage_target_fingerprint)')) {
        const onlyCompleted = sql.includes("status = 'completed'")
        const onlyVerified = sql.includes("verify_status = 'passed'")
        const grouped = new Map<string, BackupRun>()
        for (const r of rows.values()) {
          if (!r.storageTargetFingerprint) continue
          if (onlyCompleted && r.status !== 'completed') continue
          if (onlyVerified && r.verifyStatus !== 'passed') continue
          const cur = grouped.get(r.storageTargetFingerprint)
          const rTs = onlyCompleted ? (r.finishedAt ?? r.createdAt).getTime() : r.createdAt.getTime()
          const cTs = cur ? (onlyCompleted ? (cur.finishedAt ?? cur.createdAt).getTime() : cur.createdAt.getTime()) : -1
          if (!cur || rTs > cTs) grouped.set(r.storageTargetFingerprint, r)
        }
        return Array.from(grouped.entries()).map(([fp, r]) => ({
          id: r.id,
          status: r.status,
          verify_status: r.verifyStatus,
          started_at: r.startedAt ?? null,
          finished_at: r.finishedAt ?? null,
          verified_at: r.verifiedAt ?? null,
          created_at: r.createdAt,
          fp,
        }))
      }
      if (sql.includes('distinct on')) {
        const grouped = new Map<string, BackupRun>()
        for (const r of rows.values()) {
          if (r.status !== 'completed') continue
          const k = r.storageTargetFingerprint ?? '__null__'
          const cur = grouped.get(k)
          const rTs = (r.finishedAt ?? r.createdAt).getTime()
          const cTs = cur ? (cur.finishedAt ?? cur.createdAt).getTime() : -1
          if (!cur || rTs > cTs) grouped.set(k, r)
        }
        return Array.from(grouped.values()).map((r) => ({ id: r.id }))
      }
      return []
    },
    create: (_entity: unknown, data: Partial<BackupRun>) =>
      Object.assign(new BackupRun(), {
        id: data.id ?? `77777777-7777-4777-8777-${String(seq++).padStart(12, '0')}`,
        resumable: false,
        verifyStatus: 'none',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      }),
    persist: (row: BackupRun) => {
      rows.set(row.id, row)
    },
    flush: async () => undefined,
    nativeUpdate: async (_entity: unknown, where: Partial<BackupRun>, changes: Partial<BackupRun>) => {
      const row = where.id ? rows.get(where.id) : undefined
      if (!row || !Object.entries(where).every(([k, v]) => Object.is(row[k as keyof BackupRun] ?? null, v))) return 0
      Object.assign(row, changes)
      return 1
    },
    findOne: async (_entity: unknown, where: Record<string, unknown> = {}) => {
      const list = Array.from(rows.values()).filter((r) => matchesWhere(r, where))
      list.sort((a, b) => (b.finishedAt ?? b.createdAt).getTime() - (a.finishedAt ?? a.createdAt).getTime())
      return list[0] ?? null
    },
    find: async (_entity: unknown, where: Record<string, unknown> = {}, opts?: { limit?: number }) => {
      const list = Array.from(rows.values()).filter((r) => matchesWhere(r, where))
      list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      return opts?.limit ? list.slice(0, opts.limit) : list
    },
    rows,
  }
  return em as unknown as EntityManager & { rows: Map<string, BackupRun> }
}

function createMinimalSource(): BackupSource {
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'cluster-md-1',
          databaseOid: '16384',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '10', xipList: [] },
        catalogDigest: 'a'.repeat(64),
        migrationFingerprint: 'b'.repeat(64),
        entities: [
          {
            key: 'e0001',
            schema: 'public',
            table: 'settings',
            columns: ['id'],
            label: 'core · Setting (settings)',
            estimatedRows: '1',
            estimatedBytes: '64',
            primaryKeys: ['id'],
          },
        ],
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'cluster-md-1',
              databaseOid: '16384',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '10', xipList: [] },
          }
        },
        schema(section: string) {
          return bytes(Buffer.from(`-- ${section}\n`))
        },
        async *chunks() {
          yield {
            sequence: 0,
            rows: '2',
            keyFrom: ['1'],
            keyTo: ['2'],
            stream: bytes(Buffer.from('1\n2\n')),
          }
        },
        async sequences() {
          return []
        },
        async close() {},
      }
    },
    async close() {},
  }
}

function createMockScheduler(initialJobs: ScheduledJobLike[] = []) {
  const jobs = new Map<string, ScheduledJobLike>(initialJobs.map((j) => [j.id, j]))
  let txJobs: Map<string, ScheduledJobLike> | null = null
  let ts = Date.parse('2026-12-08T10:00:00.000Z')
  const tx = {
    execute: jest.fn(async () => undefined),
    find: (where: { id?: { $in?: string[]; $ne?: string }; targetQueue?: string; deletedAt?: null }) => {
      const includedIds = where.id?.$in
      return [...(txJobs?.values() ?? [])].filter((job) => {
        const jobDeletedAt = (job as ScheduledJobLike & { deletedAt?: Date | null }).deletedAt ?? null
        if (where.deletedAt === null && jobDeletedAt !== null) return false
        return includedIds
          ? includedIds.includes(job.id)
          : job.sourceModule === 'backups' &&
            job.scopeType === 'system' &&
            job.targetQueue === where.targetQueue &&
            job.id !== where.id?.$ne
      })
    },
    count: async (_entity: unknown, where: { id: string }) => Number(txJobs?.has(where.id)),
    remove: (job: ScheduledJobLike) => txJobs?.delete(job.id),
    flush: async () => undefined,
  }
  const em = {
    fork: () => em,
    transactional: async <T>(work: (m: typeof tx) => Promise<T>) => {
      txJobs = new Map(jobs)
      try {
        const res = await work(tx)
        jobs.clear()
        for (const [id, job] of txJobs) jobs.set(id, job)
        return res
      } finally {
        txJobs = null
      }
    },
  }
  const register: SchedulerServiceLike['register'] = async (registration, options) => {
    const dest = options?.em ? txJobs : jobs
    if (!dest) throw new Error('missing tx')
    dest.set(registration.id, {
      id: registration.id,
      name: registration.name,
      scopeType: registration.scopeType,
      scheduleType: registration.scheduleType,
      scheduleValue: registration.scheduleValue,
      timezone: registration.timezone ?? 'UTC',
      targetType: registration.targetType,
      targetQueue: registration.targetQueue ?? null,
      targetPayload: (registration.targetPayload as Record<string, unknown>) ?? null,
      isEnabled: registration.isEnabled ?? true,
      sourceType: registration.sourceType ?? 'module',
      sourceModule: registration.sourceModule ?? 'backups',
      nextRunAt: new Date('2026-12-09T02:00:00.000Z'),
      updatedAt: new Date(++ts),
    })
  }
  const scheduler: SchedulerServiceLike = {
    register: jest.fn(register),
    async findByModule(moduleId: string) {
      return Array.from(jobs.values()).filter((j) => j.sourceModule === moduleId)
    },
    async exists(id: string) {
      return jobs.has(id)
    },
  }
  return { scheduler, em, jobs }
}

describe('multi-destination backups Phase 2 & 3 backend', () => {
  const originalEnv = { ...process.env }
  let tempDir: string
  let recipientsFile: string
  let identityFile: string
  let workspaceDir: string
  let localDirA: string
  let localDirB: string
  let multiEnv: NodeJS.ProcessEnv

  beforeEach(async () => {
    jest.clearAllMocks()
    tempDir = await mkdtemp(join(tmpdir(), 'om-md-backend-'))
    await chmod(tempDir, 0o700)
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    recipientsFile = join(tempDir, 'recipients.txt')
    identityFile = join(tempDir, 'identity.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
    await writeFile(identityFile, `${identity}\n`, { mode: 0o600 })
    workspaceDir = join(tempDir, 'workspace')
    localDirA = join(tempDir, 'dest-local')
    localDirB = join(tempDir, 'dest-archive')
    await mkdir(workspaceDir, { mode: 0o700 })
    await mkdir(localDirA, { mode: 0o700 })
    await mkdir(localDirB, { mode: 0o700 })

    multiEnv = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_IDENTITY_FILE: identityFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '0',
      OM_BACKUP_DESTINATIONS: 'local-nvme,archive-disk',
      OM_BACKUP_DEFAULT_DESTINATION: 'local-nvme',
      OM_BACKUP_DEST_LOCAL_NVME_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_LOCAL_NVME_LABEL: 'Local NVMe',
      OM_BACKUP_DEST_LOCAL_NVME_RETENTION_DAYS: '7',
      OM_BACKUP_DEST_LOCAL_NVME_FRESHNESS_HOURS: '14',
      OM_BACKUP_DEST_LOCAL_NVME_OUTPUT_DIR: localDirA,
      OM_BACKUP_DEST_ARCHIVE_DISK_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_ARCHIVE_DISK_LABEL: 'Archive Disk',
      OM_BACKUP_DEST_ARCHIVE_DISK_RETENTION_DAYS: '35',
      OM_BACKUP_DEST_ARCHIVE_DISK_FRESHNESS_HOURS: '26',
      OM_BACKUP_DEST_ARCHIVE_DISK_OUTPUT_DIR: localDirB,
    }
    Object.assign(process.env, multiEnv)
  })

  afterEach(async () => {
    resetBackupStorageProviderManifestForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
    await rm(tempDir, { recursive: true, force: true })
  })

  it.each(['static', 'legacy', 'invalid settings', 'invalid descriptor'] as const)(
    'resolves backup GET routes with a %s driver configuration',
    async (mode) => {
      const providerId = 'example/archive'
      const fingerprint = 'a'.repeat(64)
      const descriptor: BackupStorageTargetDescriptor = {
        providerId,
        fingerprint,
        kind: 'custom',
        mode: 'remote',
        label: 'Offsite',
        timeoutMs: 1000,
        capabilities: {
          multipartUpload: false,
          chunkVerification: false,
          orphanedUploadCleanup: false,
          atomicManifestPublish: true,
        },
        destination: { bucket: 'archive', prefix: 'backups' },
      }
      const close = jest.fn(async () => {})
      const create = jest.fn(() => ({
        descriptor,
        close,
        storagePrefixForBackup: jest.fn(),
        probe: jest.fn(),
        uploadFile: jest.fn(),
        listUploadedPaths: jest.fn(),
        downloadFile: jest.fn(),
        downloadArtifact: jest.fn(),
        deleteArtifact: jest.fn(),
      }))
      const resolveStaticDescriptor = jest.fn(() => {
        if (mode === 'invalid descriptor') throw new Error('test-secret-value')
        return descriptor
      })
      const definition: BackupStorageDriverDefinition = {
        contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
        id: providerId,
        kind: 'custom',
        mode: 'remote',
        edition: 'oss',
        settingsSchema: z.object({ bucket: z.string().min(1) }),
        create,
        ...(mode === 'legacy' ? {} : { resolveStaticDescriptor }),
      }
      registerBackupStorageProviderManifest([{
        contractVersion: definition.contractVersion,
        id: definition.id,
        kind: definition.kind,
        mode: definition.mode,
        edition: definition.edition,
        packageName: 'example-backup-driver',
        requiredEnv: [],
        load: async () => definition,
        settings: (env) => ({ bucket: env?.OM_BACKUP_EXAMPLE_BUCKET }),
      }])
      process.env.OM_BACKUP_DEST_ARCHIVE_DISK_PROVIDER = providerId
      process.env.OM_BACKUP_DEST_ARCHIVE_DISK_EXAMPLE_BUCKET = mode === 'invalid settings' ? '' : 'archive'
      const { scheduler } = createMockScheduler()
      const archivedRun = Object.assign(new BackupRun(), {
        id: '30000000-0000-4000-8000-000000000001',
        status: 'completed' as const,
        trigger: 'manual' as const,
        storageDestinationId: 'old-archive-id',
        storageTargetFingerprint: fingerprint,
        createdAt: new Date(),
      })
      const em = createRichInMemoryEm([archivedRun])
      mockContainer = {
        resolve: (key: string) => {
          if (key === 'em') return em
          if (key === 'schedulerService') return scheduler
          if (key === 'rbacService') return { userHasAllFeatures: async () => true }
          return undefined
        },
        hasRegistration: (key: string) => key === 'em' || key === 'schedulerService' || key === 'rbacService',
      }
      const status = await getStatus(new Request('http://localhost/api/backups/status'))
      expect(status.status).toBe(200)
      const body = await status.json()
      const configured = mode === 'static' || mode === 'legacy'
      expect(body.destinations).toEqual(expect.arrayContaining([expect.objectContaining({
        id: 'archive-disk',
        configured,
        bucket: configured ? 'archive' : null,
        errorCode: configured ? null : 'invalid_settings',
      })]))
      expect(JSON.stringify(body)).not.toContain('test-secret-value')
      const runs = await getRuns(new Request('http://localhost/api/backups/runs?destinationId=archive-disk'))
      expect(runs.status).toBe(200)
      expect((await runs.json()).items.map((item: { id: string }) => item.id)).toEqual(configured ? [archivedRun.id] : [])
      expect((await getSchedules(new Request('http://localhost/api/backups/schedules'))).status).toBe(200)
      expect(create).toHaveBeenCalledTimes(mode === 'legacy' ? 3 : 0)
      expect(close).toHaveBeenCalledTimes(mode === 'legacy' ? 3 : 0)
      expect(resolveStaticDescriptor).toHaveBeenCalledTimes(mode === 'static' || mode === 'invalid descriptor' ? 3 : 0)
    },
  )

  it('enforces persisted FIFO order across busy retries, out-of-order deliveries, and preserves pending runs behind long-running backups', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const destA = findDestinationById(config, 'local-nvme')!
    const destB = findDestinationById(config, 'archive-disk')!
    const tLater = new Date()
    const t0 = new Date(tLater.getTime() - 25 * 60 * 1000)

    const runA = Object.assign(new BackupRun(), {
      id: '10000000-0000-4000-8000-000000000001',
      status: 'running' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: destA.fingerprint,
      enqueueSequence: '1',
      startedAt: t0,
      lastHeartbeatAt: tLater, // live heartbeat!
      createdAt: t0,
      updatedAt: tLater,
    })
    const runB = Object.assign(new BackupRun(), {
      id: '10000000-0000-4000-8000-000000000002',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'archive-disk',
      storageTargetFingerprint: destB.fingerprint,
      enqueueSequence: '2',
      createdAt: new Date(t0.getTime() + 1000),
      updatedAt: new Date(t0.getTime() + 1000),
    })
    const runC = Object.assign(new BackupRun(), {
      id: '10000000-0000-4000-8000-000000000003',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: destA.fingerprint,
      enqueueSequence: '3',
      createdAt: new Date(t0.getTime() + 2000),
      updatedAt: new Date(t0.getTime() + 2000),
    })

    const em = createRichInMemoryEm([runA, runB, runC])
    const container = {
      resolve: (key: string) => (key === 'em' ? em : undefined),
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    // While runA has a live heartbeat (even after 25 min > heartbeatStaleMs), runB and runC must NOT expire
    const stateWhileRunning = await reconcileAndInspectQueueState(em, 10 * 60 * 1000, tLater)
    expect(stateWhileRunning.liveRunning?.id).toBe(runA.id)
    expect(stateWhileRunning.pendingQueue.map((r) => r.id)).toEqual([runB.id, runC.id])
    expect(runB.status).toBe('pending')
    expect(runC.status).toBe('pending')

    mockContainer = container as unknown as Record<string, unknown>
    await expect(
      handleBackupRun(
        { id: 'delivery-b', payload: { runId: runB.id }, createdAt: tLater.toISOString() },
        { jobId: 'delivery-b', attemptNumber: 1, queueName: BACKUPS_RUN_QUEUE },
      ),
    ).rejects.toBeInstanceOf(BackupQueueDeferredError)
    expect(runB.status).toBe('pending')
    expect(runB.enqueueSequence).toBe('2')

    // runA completes at tLater
    runA.status = 'completed'
    runA.finishedAt = tLater

    // Out-of-order delivery for runC arrives BEFORE runB redelivery -> MUST defer behind runB (FIFO!)
    const deferredC = await executeBackupRun(
      container,
      { runId: runC.id },
      { env: multiEnv, now: new Date(tLater.getTime() + 5000), sourceFactory: () => createMinimalSource() },
    )
    expect(deferredC).toMatchObject({ status: 'deferred', reason: 'fifo', runId: runC.id, activeRunId: runB.id })
    expect(runC.status).toBe('pending')
    expect(runC.enqueueSequence).toBe('3')

    // Now runB redelivers and executes cleanly to destB (archive-disk)
    const completedB = await executeBackupRun(
      container,
      { runId: runB.id },
      { env: multiEnv, now: new Date(tLater.getTime() + 6000), sourceFactory: () => createMinimalSource() },
    )
    expect(completedB.status).toBe('completed')
    expect(runB.storageDestinationId).toBe('archive-disk')
    expect(runB.storageTargetFingerprint).toBe(destB.fingerprint)

    // Now runC claims and executes cleanly to destA (local-nvme)
    const completedC = await executeBackupRun(
      container,
      { runId: runC.id },
      { env: multiEnv, now: new Date(tLater.getTime() + 12000), sourceFactory: () => createMinimalSource() },
    )
    expect(completedC.status).toBe('completed')
    expect(runC.storageDestinationId).toBe('local-nvme')
    expect(runC.storageTargetFingerprint).toBe(destA.fingerprint)

    // Verify both runs across their distinct destinations without changing config!
    const verifyB = await executeBackupVerify(
      container,
      { runId: runB.id },
      { env: multiEnv, schemaInspector: async () => undefined },
    )
    const verifyC = await executeBackupVerify(
      container,
      { runId: runC.id },
      { env: multiEnv, schemaInspector: async () => undefined },
    )
    expect(verifyB.status).toBe('passed')
    expect(verifyC.status).toBe('passed')
  })

  it('preserves an aged FIFO head through status reconciliation and wakes it before a newer delivery', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const destination = findDestinationById(config, 'archive-disk')!
    const run = Object.assign(new BackupRun(), {
      id: '10000000-0000-4000-8000-000000000004',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: destination.id,
      storageTargetFingerprint: destination.fingerprint,
      enqueueSequence: '4',
      createdAt: new Date(Date.now() - 2 * config.heartbeatStaleMs),
    })
    const laterDestination = findDestinationById(config, 'local-nvme')!
    const laterRun = Object.assign(new BackupRun(), {
      id: '10000000-0000-4000-8000-000000000005',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: laterDestination.id,
      storageTargetFingerprint: laterDestination.fingerprint,
      enqueueSequence: '5',
      createdAt: new Date(),
    })
    const em = createRichInMemoryEm([run, laterRun])
    const container = {
      resolve: (key: string) => (key === 'em' ? em : undefined),
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const queueState = await reconcileAndInspectQueueState(em, config.heartbeatStaleMs)
    expect(queueState.pendingQueue.map((candidate) => candidate.id)).toEqual([run.id, laterRun.id])
    const enqueueRun = jest.fn(async () => undefined)
    await expect(executeBackupRun(container, { runId: laterRun.id }, {
      env: multiEnv,
      deliveryJobId: 'newer-delivery',
      throwOnDeferred: true,
      enqueueRun,
    })).rejects.toMatchObject({ reason: 'fifo', activeRunId: run.id })
    expect(enqueueRun).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id }))
    await expect(executeBackupRun(container, { runId: run.id }, {
      env: multiEnv,
      deliveryJobId: 'redelivered-backup',
      sourceFactory: () => createMinimalSource(),
      enqueueRun,
    })).resolves.toMatchObject({ status: 'completed', runId: run.id })
    expect(run.enqueueSequence).toBe('4')
  })

  it('supports POST /api/backups/runs fan-out, per-destination 409 conflict, partial-enqueue 503, and ?destinationId filtering', async () => {
    const em = createRichInMemoryEm()
    mockContainer = {
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return { userHasAllFeatures: async () => true }
        return undefined
      },
      hasRegistration: (key: string) => key === 'em' || key === 'rbacService',
    }

    // Fan-out manual trigger for both destinations
    const res = await postRuns(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationIds: ['local-nvme', 'archive-disk'],
          label: 'Pre-upgrade',
        }),
      }),
    )
    expect(res.status).toBe(202)
    const body = (await res.json()) as {
      runId: string
      progressJobId: null
      runIds: string[]
      runs: Array<{ runId: string; destinationId: string }>
    }
    expect(body.runIds).toHaveLength(2)
    expect(body.runId).toBe(body.runIds[0])
    expect(body.progressJobId).toBeNull()
    expect(body.runs.map((r) => r.destinationId)).toEqual(['local-nvme', 'archive-disk'])
    expect(enqueueBackupRun).toHaveBeenCalledTimes(2)
    for (const runId of body.runIds) {
      expect(em.rows.get(runId)?.executionContext).toEqual({ tenantId: mockAuth.tenantId, verifyAfter: false })
    }

    // Duplicate trigger for same destination -> 409 backup_running
    const conflict = await postRuns(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destinationId: 'archive-disk' }),
      }),
    )
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: 'backup_running', destinationId: 'archive-disk' })

    // Unknown destination -> 400 unknown_destination
    const unknown = await postRuns(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destinationId: 'does-not-exist' }),
      }),
    )
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toMatchObject({ code: 'unknown_destination' })

    // Filter GET /api/backups/runs?destinationId=archive-disk
    const filteredRes = await getRuns(new Request('http://localhost/api/backups/runs?destinationId=archive-disk'))
    expect(filteredRes.status).toBe(200)
    const filteredBody = (await filteredRes.json()) as { items: Array<{ storageDestinationId: string }> }
    expect(filteredBody.items).toHaveLength(1)
    expect(filteredBody.items[0].storageDestinationId).toBe('archive-disk')

    // Mid-batch partial enqueue failure -> 503 with queuedRunIds and failedDestinationIds, marking un-enqueued failed
    em.rows.clear()
    jest.mocked(enqueueBackupRun)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('queue down'))

    const partialRes = await postRuns(
      new Request('http://localhost/api/backups/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destinationIds: ['local-nvme', 'archive-disk'] }),
      }),
    )
    expect(partialRes.status).toBe(503)
    const partialBody = (await partialRes.json()) as {
      code: string
      queuedRunIds: string[]
      failedDestinationIds: string[]
    }
    expect(partialBody.code).toBe('enqueue_failed')
    expect(partialBody.queuedRunIds).toHaveLength(1)
    expect(partialBody.failedDestinationIds).toEqual(['archive-disk'])
    const rowsAfter = Array.from(em.rows.values())
    expect(rowsAfter.find((r) => r.storageDestinationId === 'local-nvme')?.status).toBe('pending')
    expect(rowsAfter.find((r) => r.storageDestinationId === 'archive-disk')?.status).toBe('failed')
    expect(rowsAfter.find((r) => r.storageDestinationId === 'archive-disk')?.errorCode).toBe('enqueue_failed')
  })

  it('protects newest completed archive independently per destination in retention and deletion', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const localFp = findDestinationById(config, 'local-nvme')!.fingerprint!
    const archiveFp = findDestinationById(config, 'archive-disk')!.fingerprint!
    const now = new Date('2026-12-10T04:00:00.000Z')

    const localRecent = Object.assign(new BackupRun(), {
      id: '20000000-0000-4000-8000-000000000001',
      status: 'completed' as const,
      trigger: 'schedule' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      storagePrefix: 'local-recent',
      finishedAt: new Date('2026-12-08T04:00:00.000Z'),
      retentionExpiresAt: new Date('2026-12-15T04:00:00.000Z'),
      createdAt: new Date('2026-12-08T04:00:00.000Z'),
      updatedAt: new Date('2026-12-08T04:00:00.000Z'),
    })
    const localExpired = Object.assign(new BackupRun(), {
      id: '20000000-0000-4000-8000-000000000002',
      status: 'completed' as const,
      trigger: 'schedule' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      storagePrefix: 'local-expired',
      finishedAt: new Date('2026-11-30T04:00:00.000Z'),
      retentionExpiresAt: new Date('2026-12-07T04:00:00.000Z'),
      createdAt: new Date('2026-11-30T04:00:00.000Z'),
      updatedAt: new Date('2026-11-30T04:00:00.000Z'),
    })
    // Archive disk has ONLY ONE completed run from 40 days ago (past 35d retention) -> MUST BE PROTECTED!
    const archiveSoleOld = Object.assign(new BackupRun(), {
      id: '20000000-0000-4000-8000-000000000003',
      status: 'completed' as const,
      trigger: 'schedule' as const,
      storageDestinationId: 'archive-disk',
      storageTargetFingerprint: archiveFp,
      storagePrefix: 'archive-sole-old',
      finishedAt: new Date('2026-10-31T04:00:00.000Z'),
      retentionExpiresAt: new Date('2026-12-05T04:00:00.000Z'),
      createdAt: new Date('2026-10-31T04:00:00.000Z'),
      updatedAt: new Date('2026-10-31T04:00:00.000Z'),
    })

    const deletedPrefixes: string[] = []
    const makeStubStorage = (): BackupArtifactStorage => ({
      kind: 'directory',
      storagePrefixForBackup: (id) => id,
      uploadFile: async () => undefined,
      listUploadedPaths: async () => new Set(),
      readManifest: async () => null,
      downloadArtifact: async () => '/tmp',
      deleteArtifact: async (prefix) => {
        deletedPrefixes.push(prefix)
      },
    })

    const em = createRichInMemoryEm([localRecent, localExpired, archiveSoleOld])
    const container = { resolve: () => em } as unknown as AppContainer

    const ret = await executeBackupRetention(container, {
      env: multiEnv,
      now,
      storageByDestinationId: {
        'local-nvme': makeStubStorage(),
        'archive-disk': makeStubStorage(),
      },
    })

    expect(ret.expired).toBe(1)
    expect(ret.protectedRunIds).toEqual({
      'local-nvme': localRecent.id,
      'archive-disk': archiveSoleOld.id,
    })
    expect(deletedPrefixes).toEqual(['local-expired'])
    expect(localExpired.status).toBe('expired')
    expect(localRecent.status).toBe('completed')
    expect(archiveSoleOld.status).toBe('completed')

    // DELETE API also protects archiveSoleOld because it is newest for archive-disk
    mockContainer = {
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return { userHasAllFeatures: async () => true }
        return undefined
      },
      hasRegistration: (key: string) => key === 'em' || key === 'rbacService',
    }
    const delProtected = await deleteRun(new Request(`http://localhost/api/backups/runs/${archiveSoleOld.id}`, { method: 'DELETE' }), {
      params: { id: archiveSoleOld.id },
    })
    expect(delProtected.status).toBe(409)
    expect(await delProtected.json()).toMatchObject({ code: 'cannot_delete_newest_completed' })
  })

  it('binds independent per-destination schedules, flags orphaned schedules, and reports aggregate stale freshness when a scheduled offsite target is unavailable or removed', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const { scheduler, em: schedEm } = createMockScheduler()
    const schedContainer = {
      hasRegistration: (key: string) => key === 'schedulerService' || key === 'em',
      resolve: (key: string) => (key === 'schedulerService' ? scheduler : schedEm),
    } as unknown as AppContainer

    // Empty list in multi-destination mode returns [] (no phantom default schedule)
    expect((await listBackupSchedules(schedContainer, config)).schedules).toEqual([])

    // Save two destination-bound schedules
    const saved = await saveBackupSchedules(
      schedContainer,
      [
        {
          destinationId: 'local-nvme',
          label: 'Twice-daily local NVMe',
          enabled: true,
          preset: 'twice_daily',
          cron: '0 0,12 * * *',
          timezone: 'UTC',
          verifyAfter: false,
        },
        {
          destinationId: 'archive-disk',
          label: 'Daily archive disk',
          enabled: true,
          preset: 'daily',
          cron: '0 2 * * *',
          timezone: 'UTC',
          verifyAfter: true,
        },
      ],
      config,
    )
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error('expected saved schedules')
    expect(saved.schedules).toHaveLength(2)
    expect(saved.schedules[0]).toMatchObject({
      destinationId: 'local-nvme',
      destinationLabel: 'Local NVMe',
      label: 'Twice-daily local NVMe',
      destinationConfigured: true,
      destinationMissing: false,
      verifyAfter: false,
    })
    expect(saved.schedules[1]).toMatchObject({
      destinationId: 'archive-disk',
      destinationLabel: 'Archive Disk',
      label: 'Daily archive disk',
      destinationConfigured: true,
      destinationMissing: false,
      verifyAfter: true,
    })

    // Seed a fresh completed run ONLY on local-nvme
    const localFp = findDestinationById(config, 'local-nvme')!.fingerprint!
    const freshLocalRun = Object.assign(new BackupRun(), {
      id: '30000000-0000-4000-8000-000000000001',
      status: 'completed' as const,
      trigger: 'schedule' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      sizeBytes: '2048',
      finishedAt: new Date(Date.now() - 30 * 60 * 1000),
      createdAt: new Date(Date.now() - 31 * 60 * 1000),
      updatedAt: new Date(Date.now() - 30 * 60 * 1000),
    })
    const statusEm = createRichInMemoryEm([freshLocalRun])
    mockContainer = {
      resolve: (key: string) => {
        if (key === 'em') return statusEm
        if (key === 'schedulerService') return scheduler
        if (key === 'rbacService') return { userHasAllFeatures: async () => true }
        return undefined
      },
      hasRegistration: (key: string) => key === 'em' || key === 'schedulerService' || key === 'rbacService',
    }

    // Case 1: archive-disk is declared but broken (missing output dir) while enabled schedule references it
    delete process.env.OM_BACKUP_DEST_ARCHIVE_DISK_OUTPUT_DIR
    const brokenStatusRes = await getStatus(new Request('http://localhost/api/backups/status'))
    expect(brokenStatusRes.status).toBe(200)
    const brokenStatus = (await brokenStatusRes.json()) as {
      configured: boolean
      freshnessState: string
      destinations: Array<{ id: string; configured: boolean; missing: string[] }>
    }
    expect(brokenStatus.configured).toBe(true) // local-nvme is still healthy
    expect(brokenStatus.freshnessState).toBe('stale') // broken monitored scheduled destination cannot be masked!
    expect(brokenStatus.destinations.find((d) => d.id === 'archive-disk')?.configured).toBe(false)
    expect(brokenStatus.destinations.find((d) => d.id === 'archive-disk')?.missing).toContain(
      'OM_BACKUP_DEST_ARCHIVE_DISK_OUTPUT_DIR',
    )

    // Case 2: archive-disk is removed from OM_BACKUP_DESTINATIONS completely while schedule still references it
    process.env.OM_BACKUP_DESTINATIONS = 'local-nvme'
    const removedStatusRes = await getStatus(new Request('http://localhost/api/backups/status'))
    expect(removedStatusRes.status).toBe(200)
    const removedStatus = (await removedStatusRes.json()) as {
      configured: boolean
      freshnessState: string
    }
    expect(removedStatus.configured).toBe(true)
    expect(removedStatus.freshnessState).toBe('stale') // orphaned enabled schedule keeps aggregate freshness stale!

    // Schedules API annotates the removed destination as orphaned (destinationMissing: true)
    const reducedConfig = await resolveBackupConfig(process.env)
    const listedAfterRemove = await listBackupSchedules(schedContainer, reducedConfig)
    const orphaned = listedAfterRemove.schedules.find((s) => s.destinationId === 'archive-disk')!
    expect(orphaned.destinationMissing).toBe(true)
    expect(orphaned.destinationConfigured).toBe(false)

    // Re-enabling orphaned schedule is refused (400 unknown_destination), but disabling it is allowed
    const enableOrphan = await saveBackupSchedules(
      schedContainer,
      [
        {
          id: orphaned.id,
          destinationId: 'archive-disk',
          enabled: true,
          preset: 'daily',
          cron: '0 2 * * *',
          timezone: 'UTC',
          verifyAfter: false,
        },
      ],
      reducedConfig,
    )
    expect(enableOrphan.ok).toBe(false)
    if (!enableOrphan.ok) expect(enableOrphan.status).toBe(400)

    const disableOrphan = await saveBackupSchedules(
      schedContainer,
      [
        {
          id: orphaned.id,
          destinationId: 'archive-disk',
          enabled: false,
          preset: 'daily',
          cron: '0 2 * * *',
          timezone: 'UTC',
          verifyAfter: false,
        },
      ],
      reducedConfig,
    )
    expect(disableOrphan.ok).toBe(true)
  })

  it('allows resuming a destination run while a different destination is currently running', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const localFp = findDestinationById(config, 'local-nvme')!.fingerprint!
    const archiveFp = findDestinationById(config, 'archive-disk')!.fingerprint!

    const runningLocal = Object.assign(new BackupRun(), {
      id: '40000000-0000-4000-8000-000000000001',
      status: 'running' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      lastHeartbeatAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const interruptedArchive = Object.assign(new BackupRun(), {
      id: '40000000-0000-4000-8000-000000000002',
      status: 'interrupted' as const,
      trigger: 'manual' as const,
      engineBackupId: '40000000-0000-4000-8000-000000000099',
      storageDestinationId: 'archive-disk',
      storageTargetFingerprint: archiveFp,
      resumable: true,
      recoveryWorkspace: { id: 'ws-1', mode: 'partial' as const },
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const em = createRichInMemoryEm([runningLocal, interruptedArchive])
    const claimed = await claimBackupResume(em, interruptedArchive.id, config)
    expect(claimed.kind).toBe('claimed')
    expect(interruptedArchive.status).toBe('pending')
    expect(interruptedArchive.enqueueSequence).toBeTruthy()
  })

  it('serves manifest from a non-default configured destination', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const archiveFp = findDestinationById(config, 'archive-disk')!.fingerprint!
    const backupId = '50000000-0000-4000-8000-000000000001'
    const artifactDir = join(localDirB, backupId)
    await mkdir(artifactDir, { recursive: true, mode: 0o700 })
    await writeFile(
      join(artifactDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        state: 'complete',
        backupId,
        kind: 'postgresql-logical-chunked',
        scope: 'whole-database',
        startedAt: '2026-12-08T10:00:00.000Z',
        completedAt: '2026-12-08T10:01:00.000Z',
        encryption: { mode: 'age-v1', recipientSetFingerprint: 'f'.repeat(64) },
        compression: 'gzip',
        consistency: { mode: 'single-snapshot', epochs: 1 },
        sourceIdentityDigest: 'e'.repeat(64),
        serverMajor: 17,
        encoding: 'UTF8',
        collation: 'en_US.utf8',
        index: { path: 'index.age', sha256: '0'.repeat(64), sizeBytes: '128' },
        chunkCount: 0,
        totalCipherBytes: '0',
        exclusions: [],
      }),
      { mode: 0o600 },
    )

    const archiveRun = Object.assign(new BackupRun(), {
      id: backupId,
      status: 'completed' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'archive-disk',
      storageTargetFingerprint: archiveFp,
      storagePrefix: backupId,
      manifestSha256: 'a'.repeat(64),
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const em = createRichInMemoryEm([archiveRun])
    mockContainer = {
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rbacService') return { userHasAllFeatures: async () => true }
        return undefined
      },
      hasRegistration: (key: string) => key === 'em' || key === 'rbacService',
    }

    const res = await getManifest(new Request(`http://localhost/api/backups/runs/${backupId}/manifest`), {
      params: { id: backupId },
    })
    expect(res.status).toBe(200)
    const manifest = (await res.json()) as { backupId: string }
    expect(manifest.backupId).toBe(backupId)
  })

  it('7. FIFO completion-kick wakes deferred runs cleanly without burning queue retries and wakes FIFO head on out-of-order delivery', async () => {
    const config = await resolveBackupConfig(multiEnv)
    const localFp = findDestinationById(config, 'local-nvme')!.fingerprint!
    const archiveFp = findDestinationById(config, 'archive-disk')!.fingerprint!

    const baseTs = Date.now()
    const runA = Object.assign(new BackupRun(), {
      id: '30000000-0000-4000-8000-000000000001',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      storageProviderId: 'open-mercato/directory',
      enqueueSequence: '10',
      createdAt: new Date(baseTs),
      updatedAt: new Date(baseTs),
    })
    const runB = Object.assign(new BackupRun(), {
      id: '30000000-0000-4000-8000-000000000002',
      status: 'pending' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'archive-disk',
      storageTargetFingerprint: archiveFp,
      storageProviderId: 'open-mercato/directory',
      enqueueSequence: '11',
      triggeredByUserId: mockAuth.sub,
      executionContext: { tenantId: mockAuth.tenantId, verifyAfter: false },
      createdAt: new Date(baseTs + 1000),
      updatedAt: new Date(baseTs + 1000),
    })
    const runC = Object.assign(new BackupRun(), {
      id: '30000000-0000-4000-8000-000000000003',
      status: 'pending' as const,
      trigger: 'schedule' as const,
      storageDestinationId: 'local-nvme',
      storageTargetFingerprint: localFp,
      storageProviderId: 'open-mercato/directory',
      enqueueSequence: '12',
      scheduleId: BACKUPS_DEFAULT_SCHEDULE_ID,
      executionContext: { tenantId: null, verifyAfter: true },
      createdAt: new Date(baseTs + 2000),
      updatedAt: new Date(baseTs + 2000),
    })

    const em = createRichInMemoryEm([runA, runB, runC])
    const notify = jest.fn()
    const enqueueVerify = jest.fn()
    const services = { em, notificationService: { create: notify } }
    const container = {
      resolve: (key: keyof typeof services) => services[key],
      hasRegistration: (key: string) => key in services,
    } as unknown as AppContainer

    const kickedQueue: BackupRunJobPayload[] = []
    const executionOrder: string[] = []
    let releaseRunA!: () => void
    const runAStarted = new Promise<void>((resolve) => {
      releaseRunA = resolve
    })
    let finishRunA!: () => void
    const runAGate = new Promise<void>((resolve) => {
      finishRunA = resolve
    })

    const makeSourceFactory = (id: string, gate?: Promise<void>) => (): BackupSource => {
      const inner = createMinimalSource()
      return {
        async open(): Promise<Snapshot> {
          executionOrder.push(id)
          if (gate) {
            releaseRunA()
            await gate
          }
          return inner.open()
        },
        async close() {
          await inner.close()
        },
      }
    }

    // Out-of-order delivery of Run C while idle returns 'deferred' (does NOT throw!) and kicks Run A (FIFO head)
    const oooResult = await executeBackupRun(
      container,
      { runId: runC.id, trigger: 'manual', destinationId: 'local-nvme' },
      {
        env: multiEnv,
        sourceFactory: makeSourceFactory('runC'),
        enqueueRun: async (p) => { kickedQueue.push(p) },
      },
    )
    expect(oooResult).toMatchObject({ status: 'deferred', reason: 'fifo', activeRunId: runA.id })
    expect(kickedQueue.map((p) => p.runId)).toEqual([runA.id])
    kickedQueue.length = 0

    // Start Run A (holds single-flight lock until released)
    const runAPromise = executeBackupRun(
      container,
      { runId: runA.id, trigger: 'manual', destinationId: 'local-nvme' },
      {
        env: multiEnv,
        sourceFactory: makeSourceFactory('runA', runAGate),
        enqueueRun: async (p) => { kickedQueue.push(p) },
      },
    )
    await runAStarted

    // While Run A is executing, Run B arrives on another worker: defers cleanly (no throw/retry burn)
    const deferredB = await executeBackupRun(
      container,
      { runId: runB.id, trigger: 'manual', destinationId: 'archive-disk' },
      {
        env: multiEnv,
        sourceFactory: makeSourceFactory('runB'),
        enqueueRun: async (p) => { kickedQueue.push(p) },
      },
    )
    expect(deferredB).toMatchObject({ status: 'deferred', reason: 'busy', activeRunId: runA.id })
    expect(kickedQueue).toEqual([])

    // Release Run A -> completion hook kicks Run B (exact FIFO head)
    finishRunA()
    const resA = await runAPromise
    expect(resA.status).toBe('completed')
    expect(kickedQueue.map((p) => p.runId)).toEqual([runB.id])
    const kickedB = kickedQueue.shift()!
    expect(kickedB).toMatchObject({ tenantId: mockAuth.tenantId, userId: mockAuth.sub })

    // Execute kicked Run B -> completion hook kicks Run C
    const resB = await executeBackupRun(
      container,
      kickedB,
      {
        env: multiEnv,
        sourceFactory: makeSourceFactory('runB'),
        enqueueRun: async (p) => { kickedQueue.push(p) },
      },
    )
    expect(resB.status).toBe('completed')
    expect(kickedQueue.map((p) => p.runId)).toEqual([runC.id])
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: mockAuth.sub, sourceEntityId: runB.id }),
      { tenantId: mockAuth.tenantId, organizationId: null },
    )
    expect(emitBackupEvent).toHaveBeenCalledWith('backups.run.completed', expect.objectContaining({
      tenantId: mockAuth.tenantId, recipientUserId: mockAuth.sub, runId: runB.id,
    }))
    const kickedC = kickedQueue.shift()!
    expect(kickedC).toMatchObject({ trigger: 'schedule', verifyAfter: true })

    // Execute kicked Run C -> queue drains completely
    const resC = await executeBackupRun(
      container,
      kickedC,
      {
        env: multiEnv,
        enqueueVerify,
        sourceFactory: makeSourceFactory('runC'),
        enqueueRun: async (p) => { kickedQueue.push(p) },
      },
    )
    expect(resC.status).toBe('completed')
    expect(enqueueVerify).toHaveBeenCalledWith(expect.objectContaining({ runId: runC.id }))
    expect(kickedQueue).toEqual([])
    expect(executionOrder).toEqual(['runA', 'runB', 'runC'])
  })

  it('8. never leaks absolute host directory paths in status locationSummary and enforces duplicate_target_fingerprint under options.destinationId', async () => {
    const dupEnv: NodeJS.ProcessEnv = {
      ...multiEnv,
      OM_BACKUP_DESTINATIONS: 'local-nvme,dup-local',
      OM_BACKUP_DEST_DUP_LOCAL_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_DUP_LOCAL_OUTPUT_DIR: localDirA,
    }
    const configWithDestFilter = await resolveBackupConfig(dupEnv, { destinationId: 'dup-local' })
    const dupDest = configWithDestFilter.destinations.find((d) => d.id === 'dup-local')
    expect(dupDest?.configured).toBe(false)
    expect(dupDest?.errorCode).toBe('duplicate_target_fingerprint')

    const localDest = configWithDestFilter.destinations.find((d) => d.id === 'local-nvme')
    expect(localDest?.locationSummary).toBe('dest-local')
    expect(localDest?.locationSummary).not.toContain(tempDir)
  })

  it('9. honors single-destination target overrides on cloned ResolvedBackupConfig', async () => {
    const baseConfig = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_S3_BUCKET: 'legacy-bucket',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'key-id',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'secret-key',
      OM_BACKUP_SOURCE_SERVICE: 'test',
    })
    expect(baseConfig.multiDestination).toBe(false)
    const dirTarget = { kind: 'directory' as const, outputDir: localDirA, label: 'override-dir' }
    const cloned = { ...baseConfig, target: dirTarget }
    const expectedFp = backupTargetFingerprint(dirTarget)

    const effective = getEffectiveDestinations(cloned)
    expect(effective).toHaveLength(1)
    expect(effective[0]).toMatchObject({
      kind: 'directory',
      mode: 'local',
      configured: true,
      fingerprint: expectedFp,
      label: 'override-dir',
      target: dirTarget,
    })

    const matched = resolveRunDestination(cloned, { storageTargetFingerprint: expectedFp })
    expect(matched?.target).toBe(dirTarget)
  })

  it('10. fails reserved verification cleanly when destination is removed and does not resurrect deleted default schedule', async () => {
    const attemptId = '88888888-8888-4888-8888-888888888881'
    const orphanVerifyRun = Object.assign(new BackupRun(), {
      id: '88888888-8888-4888-8888-888888888882',
      status: 'completed' as const,
      trigger: 'manual' as const,
      storageDestinationId: 'removed-dest',
      storageTargetFingerprint: null,
      storagePrefix: 'orphan-prefix',
      manifestSha256: 'c'.repeat(64),
      verifyStatus: 'running' as const,
      verifyAttemptId: attemptId,
      verifyStartedAt: null,
      verifyHeartbeatAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const em = createRichInMemoryEm([orphanVerifyRun])
    const container = {
      resolve: (key: string) => (key === 'em' ? em : undefined),
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const verifyResult = await executeBackupVerify(
      container,
      { runId: orphanVerifyRun.id, attemptId },
      { env: multiEnv },
    )
    expect(verifyResult.status).toBe('failed')
    expect(verifyResult.errorCode).toBe('backup_target_unconfigured')
    expect(orphanVerifyRun.verifyStatus).toBe('failed')
    expect(orphanVerifyRun.verifyHeartbeatAt).toBeNull()

    // Deleting BACKUPS_DEFAULT_SCHEDULE_ID soft-deletes it so seedDefaultBackupSchedules never resurrects it
    const config = await resolveBackupConfig(multiEnv)
    const { scheduler, em: schedEm, jobs } = createMockScheduler([
      {
        id: BACKUPS_DEFAULT_SCHEDULE_ID,
        name: 'Default backup',
        sourceModule: 'backups',
        sourceType: 'module',
        scopeType: 'system',
        targetType: 'queue',
        targetQueue: BACKUPS_RUN_QUEUE,
        scheduleValue: '0 2 * * *',
        timezone: 'UTC',
        isEnabled: true,
        targetPayload: { trigger: 'schedule', scheduleId: BACKUPS_DEFAULT_SCHEDULE_ID, destinationId: 'local-nvme', preset: 'daily', verifyAfter: false },
        updatedAt: new Date('2026-12-08T10:00:00.000Z'),
      },
    ])
    const schedContainer = {
      resolve: (key: string) => (key === 'em' ? schedEm : key === 'schedulerService' ? scheduler : undefined),
      hasRegistration: (key: string) => key === 'em' || key === 'schedulerService',
    } as unknown as AppContainer
    const saveRes = await saveBackupSchedules(
      schedContainer,
      [],
      config,
      [{ id: BACKUPS_DEFAULT_SCHEDULE_ID, updatedAt: '2026-12-08T10:00:00.000Z' }],
    )
    expect(saveRes.ok).toBe(true)
    const softDeleted = jobs.get(BACKUPS_DEFAULT_SCHEDULE_ID) as (typeof jobs extends Map<string, infer V> ? V : never) & { deletedAt?: Date | null }
    expect(softDeleted?.deletedAt).toBeInstanceOf(Date)
    expect(softDeleted?.isEnabled).toBe(false)

    const seeded = await seedDefaultBackupSchedules(schedContainer, config)
    expect(seeded.seededDefault).toBe(false)

    // Saving BACKUPS_DEFAULT_SCHEDULE_ID again after soft-delete revives it cleanly (clears deletedAt)
    const reviveRes = await saveBackupSchedules(
      schedContainer,
      [
        {
          id: BACKUPS_DEFAULT_SCHEDULE_ID,
          destinationId: 'local-nvme',
          enabled: true,
          preset: 'daily',
          cron: '0 3 * * *',
          timezone: 'UTC',
          verifyAfter: false,
        },
      ],
      config,
      [],
    )
    expect(reviveRes.ok).toBe(true)
    const revived = jobs.get(BACKUPS_DEFAULT_SCHEDULE_ID) as (typeof jobs extends Map<string, infer V> ? V : never) & { deletedAt?: Date | null }
    expect(revived?.deletedAt ?? null).toBeNull()
    expect(revived?.isEnabled).toBe(true)
  })
})
