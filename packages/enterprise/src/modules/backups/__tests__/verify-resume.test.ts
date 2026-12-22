import { createHash } from 'node:crypto'
import { backupTargetFingerprint } from '../lib/storageTarget'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BackupStorageDriverError, type BackupStorageDownloadOptions } from '@open-mercato/shared/lib/backups/storage-driver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { emitBackupEvent } from '../events'
import { computeDefaultMaxDownloadBytes } from '../lib/cliRemote'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { bytes } from '../lib/engine/streams'
import type { BackupSource, Snapshot } from '../lib/engine/types'
import { executeBackupRun } from '../lib/runService'
import { executeBackupVerify } from '../lib/verifyService'
import { reserveBackupVerification } from '../lib/verifyAttempt'
import { createBackupArtifactStorage, type BackupArtifactStorage } from '../lib/storage'

const mockAuth = {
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

import { GET as getRun } from '../api/runs/[id]/route'
import { POST as postResume } from '../api/runs/[id]/resume/route'
import { POST as postVerify } from '../api/runs/[id]/verify/route'
import { enqueueBackupRun, enqueueBackupVerify } from '../lib/runService'

function buildEm(initial: BackupRun[]) {
  const map = new Map<string, BackupRun>(initial.map((r) => [r.id, r]))
  const em = {
    fork: () => em,
    persist: (row: BackupRun) => map.set(row.id, row),
    flush: async () => undefined,
    nativeUpdate: async (_entity: unknown, where: Partial<BackupRun>, changes: Partial<BackupRun>) => {
      const row = where.id && map.get(where.id)
      if (!row || !Object.entries(where).every(([key, value]) => Object.is(row[key as keyof BackupRun] ?? null, value))) return 0
      Object.assign(row, changes)
      return 1
    },
    findOne: async (_entity: unknown, where: { id?: string }) => (where.id ? map.get(where.id) ?? null : null),
    findOneOrFail: async (_entity: unknown, where: { id: string }) => {
      const row = map.get(where.id)
      if (!row) throw new Error(`Missing ${where.id}`)
      return row
    },
    find: async (_entity: unknown, where: { status?: { $in?: string[] } } = {}) => {
      const all = Array.from(map.values())
      if (where.status?.$in) return all.filter((r) => where.status?.$in?.includes(r.status))
      return all
    },
    map,
  }
  return em as unknown as EntityManager & { map: Map<string, BackupRun> }
}

function createMinimalSource(): BackupSource {
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'cluster-verify-1',
          databaseOid: '16384',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '10', xipList: [] },
        catalogDigest: 'c'.repeat(64),
        migrationFingerprint: 'd'.repeat(64),
        entities: [
          {
            key: 'e0001',
            schema: 'public',
            table: 'settings',
            columns: ['id'],
            label: 'core · Setting (settings)',
            estimatedRows: '2',
            estimatedBytes: '256',
            primaryKeys: ['id'],
          },
        ],
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'cluster-verify-1',
              databaseOid: '16384',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '10', xipList: [] },
          }
        },
        schema(section) {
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

describe('backups verify worker and resume/verify endpoints', () => {
  const originalEnv = { ...process.env }
  let tempDir: string
  let recipientsFile: string
  let identityFile: string
  let outputDir: string
  let workspaceDir: string

  beforeEach(async () => {
    jest.clearAllMocks()
    tempDir = await mkdtemp(join(tmpdir(), 'om-backups-verify-'))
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
    process.env = { ...originalEnv }
    await rm(tempDir, { recursive: true, force: true })
  })

  it('verifies a real encrypted backup offline and detects tampering without changing completed status', async () => {
    const run = Object.assign(new BackupRun(), {
      id: '44444444-4444-4444-8444-444444444444',
      status: 'pending' as const,
      trigger: 'manual' as const,
      resumable: false,
      verifyStatus: 'none' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const em = buildEm([run])
    const container = {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (opts?.allowUnregistered) return undefined
        return undefined
      },
      hasRegistration: (key: string) => key === 'em',
    } as unknown as AppContainer

    const env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_IDENTITY_FILE: identityFile,
      OM_BACKUP_OUTPUT_DIR: outputDir,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '0',
    }

    const created = await executeBackupRun(
      container,
      { runId: run.id, trigger: 'manual' },
      { env, sourceFactory: () => createMinimalSource() },
    )
    expect(created.status).toBe('completed')

    const noopSchemaInspector = async (stream: AsyncIterable<Uint8Array>) => {
      for await (const chunk of stream) {
        void chunk
      }
    }

    const passed = await executeBackupVerify(
      container,
      { runId: run.id, tenantId: mockAuth.tenantId },
      { env, schemaInspector: noopSchemaInspector },
    )
    expect(emitBackupEvent).toHaveBeenCalledWith('backups.verify.completed', expect.not.objectContaining({
      tenantId: expect.anything(),
    }))
    expect(passed.status).toBe('passed')
    expect(run.verifyStatus).toBe('passed')
    expect(run.verifiedAt).toBeInstanceOf(Date)
    expect(run.status).toBe('completed')

    // Tamper with a data chunk and verify offline verification catches it
    const chunkPath = join(outputDir, run.engineBackupId!, 'data', 'e0001', '0.chunk')
    await writeFile(chunkPath, Buffer.from('corrupted-ciphertext'), { mode: 0o600 })

    const failed = await executeBackupVerify(
      container,
      { runId: run.id, attemptId: reserveBackupVerification(run, new Date()) },
      { env, schemaInspector: noopSchemaInspector },
    )
    expect(failed.status).toBe('failed')
    expect(run.status).toBe('completed')
    expect(run.verifyStatus).toBe('failed')
  })

  it('heartbeats live verification and fences duplicate and superseded attempts', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] })
    const run = Object.assign(new BackupRun(), {
      id: '55555555-5555-4555-8555-555555555555',
      status: 'completed' as const,
      trigger: 'manual' as const,
      manifestSha256: 'e'.repeat(64),
      storagePrefix: 'fixture',
    })
    const env = {
      ...process.env,
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_IDENTITY_FILE: identityFile,
      OM_BACKUP_OUTPUT_DIR: outputDir,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_HEARTBEAT_STALE_MS: '1000',
      OM_BACKUP_HEARTBEAT_INTERVAL_MS: '250',
    }
    process.env = env
    const em = buildEm([run])
    mockContainer = {
      resolve: (key: string) => key === 'em' ? em
        : key === 'rbacService' ? { userHasAllFeatures: async () => true }
        : undefined,
      hasRegistration: (key: string) => key === 'em' || key === 'rbacService',
    }
    const container = mockContainer as unknown as AppContainer
    const entered = Promise.withResolvers<void>()
    const lateDownload = Promise.withResolvers<string>()
    const storage = createBackupArtifactStorage({ kind: 'directory', outputDir, label: 'Directory' })
    const download = jest.spyOn(storage, 'downloadArtifact').mockImplementation(async () => {
      entered.resolve()
      return lateDownload.promise
    })
    const request = () => postVerify(
      new Request(`http://localhost/api/backups/runs/${run.id}/verify`, { method: 'POST' }),
      { params: Promise.resolve({ id: run.id }) },
    )
    const oldAttempt = reserveBackupVerification(run, new Date())
    const originalHeartbeat = run.verifyHeartbeatAt
    const execution = executeBackupVerify(container, { runId: run.id, attemptId: oldAttempt }, { env, storage })
    try {
      await entered.promise
      await jest.advanceTimersByTimeAsync(1500)
      expect(run.verifyHeartbeatAt!.getTime()).toBeGreaterThan(originalHeartbeat!.getTime() + 1000)
      const liveResponse = await request()
      expect(liveResponse.status).toBe(409)
      expect((await liveResponse.json()).code).toBe('verify_already_running')
      await expect(executeBackupVerify(container, { runId: run.id, attemptId: oldAttempt }, { env, storage }))
        .resolves.toEqual({ status: 'skipped', runId: run.id })
      expect(download).toHaveBeenCalledTimes(1)

      run.verifyHeartbeatAt = new Date(Date.now() - 1500)
      const replacement = await request()
      expect(replacement.status).toBe(202)
      expect(run.verifyAttemptId).not.toBe(oldAttempt)
      expect(enqueueBackupVerify).toHaveBeenCalledWith(expect.objectContaining({ attemptId: run.verifyAttemptId }))
      lateDownload.reject(new Error('previous download failed after takeover'))
      await expect(execution).resolves.toEqual({ status: 'skipped', runId: run.id })
      expect(run.verifyStatus).toBe('running')
      expect(run.verifiedAt).toBeUndefined()
    } finally {
      lateDownload.resolve(outputDir)
      await execution
      jest.useRealTimers()
    }
  })

  it('guards POST /resume by local workspace presence and queues POST /verify for completed runs', async () => {
    process.env.OM_BACKUP_RECIPIENTS_FILE = recipientsFile
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir
    process.env.OM_BACKUP_WORKSPACE = workspaceDir
    process.env.OM_BACKUP_SOURCE_SERVICE = 'mercato'
    await mkdir(outputDir, { recursive: true, mode: 0o700 })
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 })

    const engineBackupId = '55555555-5555-4555-8555-555555555555'
    const storageTargetFingerprint = backupTargetFingerprint({ kind: 'directory', outputDir, label: 'fixture' })
    const resumableRun = Object.assign(new BackupRun(), {
      id: '66666666-6666-4666-8666-666666666666',
      status: 'interrupted' as const,
      trigger: 'manual' as const,
      engineBackupId,
      storageTargetFingerprint,
      resumable: true,
      verifyStatus: 'none' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const completedRun = Object.assign(new BackupRun(), {
      id: '77777777-7777-4777-8777-777777777777',
      status: 'completed' as const,
      trigger: 'manual' as const,
      engineBackupId: '88888888-8888-4888-8888-888888888888',
      storagePrefix: '88888888-8888-4888-8888-888888888888',
      manifestSha256: 'e'.repeat(64),
      resumable: false,
      verifyStatus: 'none' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const em = buildEm([resumableRun, completedRun])
    mockContainer = {
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === 'em') return em
        if (key === 'rbacService') return { userHasAllFeatures: async () => true }
        if (opts?.allowUnregistered) return undefined
        return undefined
      },
    }

    // Without partial directory on host -> 409 workspace_unavailable
    const missingWs = await postResume(
      new Request(`http://localhost/api/backups/runs/${resumableRun.id}/resume`, { method: 'POST' }),
      { params: Promise.resolve({ id: resumableRun.id }) },
    )
    expect(missingWs.status).toBe(409)
    expect((await missingWs.json()).code).toBe('workspace_unavailable')

    // Partial directory alone without run-key .identity file -> still 409 workspace_unavailable
    await mkdir(join(outputDir, `.${engineBackupId}.partial`), { mode: 0o700 })
    const missingIdentity = await postResume(
      new Request(`http://localhost/api/backups/runs/${resumableRun.id}/resume`, { method: 'POST' }),
      { params: Promise.resolve({ id: resumableRun.id }) },
    )
    expect(missingIdentity.status).toBe(409)
    expect((await missingIdentity.json()).code).toBe('workspace_unavailable')

    // With both partial directory AND run-key .identity file present -> 202 queued
    await writeFile(join(workspaceDir, `${engineBackupId}.identity`), 'AGE-SECRET-KEY-TEST\n', { mode: 0o600 })
    const okResume = await postResume(
      new Request(`http://localhost/api/backups/runs/${resumableRun.id}/resume`, { method: 'POST' }),
      { params: Promise.resolve({ id: resumableRun.id }) },
    )
    expect(okResume.status).toBe(202)
    expect(enqueueBackupRun).toHaveBeenCalledWith(expect.objectContaining({ runId: resumableRun.id, resume: true }))

    resumableRun.status = 'interrupted'
    Object.assign(resumableRun, {
      recoveryWorkspace: { id: '12345678-4321-4123-8123-123456789abc', mode: 'partial' },
    })
    await rm(workspaceDir, { recursive: true, force: true })
    const details = await getRun(
      new Request(`http://localhost/api/backups/runs/${resumableRun.id}`),
      { params: Promise.resolve({ id: resumableRun.id }) },
    )
    expect((await details.json()).run).toMatchObject({ canResume: true, resumeUnavailableReason: null })
    const remoteResume = await postResume(
      new Request(`http://localhost/api/backups/runs/${resumableRun.id}/resume`, { method: 'POST' }),
      { params: Promise.resolve({ id: resumableRun.id }) },
    )
    expect(remoteResume.status).toBe(202)
    expect((await remoteResume.json()).mode).toBe('partial')

    // Verify completed run -> 202 queued
    const okVerify = await postVerify(
      new Request(`http://localhost/api/backups/runs/${completedRun.id}/verify`, { method: 'POST' }),
      { params: Promise.resolve({ id: completedRun.id }) },
    )
    expect(okVerify.status).toBe(202)
    expect(enqueueBackupVerify).toHaveBeenCalledWith(expect.objectContaining({ runId: completedRun.id }))
  })

  it('bounds remote verification downloads with maxDownloadBytes/reserveBytes and fails fast on untrusted manifest', async () => {
    const manifestBody = JSON.stringify({
      schemaVersion: 1,
      state: 'complete',
      backupId: '99999999-9999-4999-8999-999999999999',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      kind: 'postgresql-logical-chunked',
      scope: 'whole-database',
      encryption: { mode: 'age-v1', recipientSetFingerprint: 'f'.repeat(64) },
      compression: 'gzip',
      consistency: { mode: 'single-snapshot', epochs: 1 },
      sourceIdentityDigest: 'a'.repeat(64),
      serverMajor: 17,
      encoding: 'UTF8',
      collation: 'en_US.UTF-8',
      index: { path: 'index.age', sizeBytes: '128', sha256: 'b'.repeat(64) },
      chunkCount: 2,
      totalCipherBytes: '2048',
      exclusions: [],
    })
    const trustedSha = createHash('sha256').update(manifestBody, 'utf8').digest('hex')

    const makeContainer = (run: BackupRun) => {
      const em = buildEm([run])
      return {
        resolve: (key: string) => (key === 'em' ? em : undefined),
        hasRegistration: (key: string) => key === 'em',
      } as unknown as AppContainer
    }

    const env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_IDENTITY_FILE: identityFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_RESERVE_BYTES: '4096',
    }

    // 1. Tampered manifest fails fast BEFORE downloadArtifact is ever called
    const tamperedRun = Object.assign(new BackupRun(), {
      id: '91111111-1111-4111-8111-111111111111',
      status: 'completed' as const,
      trigger: 'manual' as const,
      manifestSha256: trustedSha,
      storagePrefix: 'backups/tampered',
      sizeBytes: '2048',
    })
    const downloadArtifactMock = jest.fn()
    const tamperedStorage: BackupArtifactStorage = {
      kind: 's3',
      mode: 'remote',
      storagePrefixForBackup: (id) => `backups/${id}`,
      uploadFile: jest.fn(),
      listUploadedPaths: jest.fn(async () => new Set<string>()),
      readManifest: jest.fn(async () => null),
      downloadFile: jest.fn(async (_prefix, _rel, destPath) => {
        await writeFile(destPath, '{"tampered":true}', { mode: 0o600 })
        return { bytes: 17n }
      }),
      downloadArtifact: downloadArtifactMock,
      deleteArtifact: jest.fn(),
    }

    const tamperedResult = await executeBackupVerify(
      makeContainer(tamperedRun),
      { runId: tamperedRun.id },
      { env, storage: tamperedStorage },
    )
    expect(tamperedResult).toEqual({
      status: 'failed',
      runId: tamperedRun.id,
      errorCode: 'backup_manifest_trust_failed',
    })
    expect(downloadArtifactMock).not.toHaveBeenCalled()

    // 2. Trusted manifest passes bounded maxDownloadBytes & reserveBytes and maps staging_limit_exceeded cleanly
    const boundedRun = Object.assign(new BackupRun(), {
      id: '92222222-2222-4222-8222-222222222222',
      status: 'completed' as const,
      trigger: 'manual' as const,
      manifestSha256: trustedSha,
      storagePrefix: 'backups/bounded',
      sizeBytes: null,
    })
    let seenDownloadOpts: BackupStorageDownloadOptions | undefined
    const boundedStorage: BackupArtifactStorage = {
      kind: 's3',
      mode: 'remote',
      storagePrefixForBackup: (id) => `backups/${id}`,
      uploadFile: jest.fn(),
      listUploadedPaths: jest.fn(async () => new Set<string>()),
      readManifest: jest.fn(async () => null),
      downloadFile: jest.fn(async (_prefix, _rel, destPath, opts) => {
        expect(opts?.maxDownloadBytes).toBe(1024n * 1024n)
        expect(opts?.reserveBytes).toBe(4096n)
        await writeFile(destPath, manifestBody, { mode: 0o600 })
        return { bytes: BigInt(Buffer.byteLength(manifestBody, 'utf8')) }
      }),
      downloadArtifact: jest.fn(async (_prefix, _stagingDir, opts) => {
        seenDownloadOpts = opts as BackupStorageDownloadOptions
        throw new BackupStorageDriverError('staging_limit_exceeded', 'Remote download exceeded maxDownloadBytes')
      }),
      deleteArtifact: jest.fn(),
    }

    const boundedResult = await executeBackupVerify(
      makeContainer(boundedRun),
      { runId: boundedRun.id },
      { env, storage: boundedStorage },
    )
    expect(seenDownloadOpts).toMatchObject({
      maxDownloadBytes: computeDefaultMaxDownloadBytes(2048n),
      reserveBytes: 4096n,
    })
    expect(boundedResult).toEqual({
      status: 'failed',
      runId: boundedRun.id,
      errorCode: 'backup_storage_download_limit',
    })
  })
})
