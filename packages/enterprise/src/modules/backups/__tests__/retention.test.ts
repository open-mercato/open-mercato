import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { executeBackupRetention } from '../lib/retentionService'
import { resolveBackupConfig } from '../lib/config'
import { backupTargetFingerprint } from '../lib/storageTarget'
import { createBackupArtifactStorage, type BackupArtifactStorage } from '../lib/storage'
import { resolveBackupWorkspaceId } from '../lib/workspace'

function createRetentionEm(rows: BackupRun[]) {
  const find = jest.fn(async (
    _entity: unknown,
    where: {
      status?: { $in: string[] }
      id?: { $ne?: string; $gt?: string }
      storageTargetFingerprint?: string
      $or?: [
        { retentionExpiresAt: { $lt: Date } },
        { $or: [unknown, { finishedAt: { $lt: Date } }] },
      ]
    },
    options: { limit?: number },
  ) => {
    if (where.status) {
      return rows.filter((row) => where.status?.$in.includes(row.status))
    }
    if (!where.$or) return []
    const now = where.$or[0].retentionExpiresAt.$lt
    const legacyCutoff = where.$or[1].$or[1].finishedAt.$lt
    return rows.filter((row) => {
      if (row.id === where.id?.$ne || (where.id?.$gt && row.id <= where.id.$gt) ||
        row.deletionClaim || row.storageTargetFingerprint !== where.storageTargetFingerprint) return false
      if (row.status === 'completed') return !!row.retentionExpiresAt && row.retentionExpiresAt < now
      if (row.status !== 'failed' && row.status !== 'interrupted') return false
      return row.retentionExpiresAt ? row.retentionExpiresAt < now : !!row.finishedAt && row.finishedAt < legacyCutoff
    }).sort((left, right) => left.id.localeCompare(right.id)).slice(0, options.limit)
  })
  const em = {
    fork: () => em,
    find,
    findOne: async (_entity: unknown, where: { id?: string }) => where.id
      ? rows.find((row) => row.id === where.id)
      : rows.filter((row) => row.status === 'completed')
        .sort((left, right) => (right.finishedAt ?? right.createdAt).getTime() - (left.finishedAt ?? left.createdAt).getTime())[0],
    flush: async () => undefined,

  }
  return { em: em as unknown as EntityManager, find }
}

describe('backups retention worker', () => {
  it('expires old completed backups past retentionExpiresAt while never deleting the newest completed backup', async () => {
    const now = new Date('2026-12-07T04:00:00.000Z')
    const env = { OM_BACKUP_OUTPUT_DIR: '/tmp/om-backup-retention-fixture' }
    const storageTargetFingerprint = backupTargetFingerprint({
      kind: 'directory', outputDir: env.OM_BACKUP_OUTPUT_DIR, label: 'fixture',
    })
    const newestExpired = Object.assign(new BackupRun(), {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'completed',
      trigger: 'schedule',
      storagePrefix: 'backups/newest',
      finishedAt: new Date('2026-10-20T02:00:00.000Z'),
      retentionExpiresAt: new Date('2026-11-24T02:00:00.000Z'),
      createdAt: new Date('2026-10-20T02:00:00.000Z'),
      updatedAt: new Date('2026-10-20T02:00:00.000Z'),
    })
    const olderExpired = Object.assign(new BackupRun(), {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'completed',
      trigger: 'schedule',
      storagePrefix: 'backups/older-expired',
      storageTargetFingerprint,
      finishedAt: new Date('2026-10-01T02:00:00.000Z'),
      retentionExpiresAt: new Date('2026-11-05T02:00:00.000Z'),
      createdAt: new Date('2026-10-01T02:00:00.000Z'),
      updatedAt: new Date('2026-10-01T02:00:00.000Z'),
    })
    const olderNotExpired = Object.assign(new BackupRun(), {
      id: '33333333-3333-4333-8333-333333333333',
      status: 'completed',
      trigger: 'manual',
      storagePrefix: 'backups/not-expired',
      finishedAt: new Date('2026-10-10T02:00:00.000Z'),
      retentionExpiresAt: new Date('2026-12-20T02:00:00.000Z'),
      createdAt: new Date('2026-10-10T02:00:00.000Z'),
      updatedAt: new Date('2026-10-10T02:00:00.000Z'),
    })

    const deletedPrefixes: string[] = []
    const mockStorage: BackupArtifactStorage = {
      kind: 'directory',
      storagePrefixForBackup: (id) => id,
      uploadFile: async () => undefined,
      listUploadedPaths: async () => new Set(),
      readManifest: async () => null,
      downloadArtifact: async () => '/tmp',
      deleteArtifact: async (prefix) => {
        deletedPrefixes.push(prefix)
      },
    }

    const additionalExpired = Array.from({ length: 205 }, (_, index) => Object.assign(new BackupRun(), {
      id: `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      status: 'completed',
      trigger: 'schedule',
      storagePrefix: `backups/expired-${index}`,
      storageTargetFingerprint,
      createdAt: new Date('2026-09-10T02:00:00.000Z'),
      retentionExpiresAt: new Date('2026-11-05T02:00:00.000Z'),
    }))
    const verifying = Object.assign(new BackupRun(), {
      ...olderExpired,
      id: '55555555-5555-4555-8555-555555555555',
      storagePrefix: 'backups/verifying',
      verifyStatus: 'running',
      verifyHeartbeatAt: now,
    })
    const { em, find } = createRetentionEm([newestExpired, olderExpired, olderNotExpired, verifying, ...additionalExpired])
    const container = {
      resolve: (key: string) => (key === 'em' ? em : undefined),
    } as unknown as AppContainer

    const result = await executeBackupRetention(container, { env, storage: mockStorage, now })
    expect(result.inspected).toBe(207)
    expect(result.expired).toBe(206)
    const batches = find.mock.calls.filter(([, where]) => where.$or)
    expect(batches).toHaveLength(3)
    expect(batches.every(([, where, options]) =>
      where.id?.$ne === newestExpired.id && options.limit === 100,
    )).toBe(true)
    expect(result.protectedRunId).toBe(newestExpired.id)
    expect(deletedPrefixes).toHaveLength(206)
    expect(deletedPrefixes).toContain('backups/older-expired')
    expect(deletedPrefixes).not.toContain('backups/not-expired')
    expect(deletedPrefixes).not.toContain('backups/newest')
    expect(newestExpired.status).toBe('completed')
    expect(olderExpired.status).toBe('expired')
    expect(olderNotExpired.status).toBe('completed')
    expect(verifying.status).toBe('completed')
    expect(deletedPrefixes).not.toContain('backups/verifying')
  })

  it.each(['directory', 's3'] as const)('expires abandoned %s recovery with no completed backup', async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'backup-retention-'))
    try {
      const now = new Date('2026-12-07T04:00:00.000Z')
      const workspace = join(root, 'workspace')
      const output = kind === 's3' ? join(workspace, 'staging') : join(root, 'archives')
      const env: NodeJS.ProcessEnv = {
        OM_BACKUP_WORKSPACE: workspace,
        ...(kind === 's3' ? {
          OM_BACKUP_S3_BUCKET: 'retention-fixture',
          OM_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:9000',
          OM_BACKUP_S3_ACCESS_KEY_ID: 'fixture',
          OM_BACKUP_S3_SECRET_ACCESS_KEY: 'fixture',
        } : { OM_BACKUP_OUTPUT_DIR: output }),
      }
      const { target } = await resolveBackupConfig(env)
      if (!target) throw new Error('[internal] Missing test backup target')
      const workspaceId = await resolveBackupWorkspaceId(workspace, true)
      const remoteChunks = new Set<string>()
      const remoteUploads = new Set<string>()
      const storage = createBackupArtifactStorage(target, async (input, init) => {
        const url = new URL(String(input))
        if (init?.method === 'DELETE') {
          const key = decodeURIComponent(url.pathname).replace('/retention-fixture/', '')
          if (url.searchParams.has('uploadId')) remoteUploads.delete(key)
          else remoteChunks.delete(key)
          return new Response(null, { status: 204 })
        }
        const prefix = url.searchParams.get('prefix') ?? ''
        if (url.searchParams.has('uploads')) {
          const uploads = [...remoteUploads].filter((key) => key.startsWith(prefix))
          const entries = uploads.map((key) => `<Upload><Key>${key}</Key><UploadId>fixture</UploadId></Upload>`).join('')
          return new Response(`<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${entries}</ListMultipartUploadsResult>`)
        }
        const chunks = [...remoteChunks].filter((key) => key.startsWith(prefix))
        const entries = chunks.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${entries}</ListBucketResult>`)
      })
      const deleteArtifact = jest.spyOn(storage, 'deleteArtifact')
      const fixtures = await Promise.all(['failed', 'interrupted', 'running', 'wrong-volume', 'wrong-target'].map(async (scenario, index) => {
        const id = `11111111-1111-4111-8111-00000000000${index}`
        const partial = join(output, `.${id}.partial`)
        const identity = join(workspace, `${id}.identity`)
        await mkdir(partial, { recursive: true, mode: 0o700 })
        await writeFile(identity, 'fixture', { mode: 0o600 })
        const prefix = storage.storagePrefixForBackup(id)
        remoteChunks.add(`${prefix}/data.chunk`)
        remoteUploads.add(`${prefix}/pending.chunk`)
        return {
          paths: [partial, identity],
          row: Object.assign(new BackupRun(), {
            id,
            engineBackupId: id,
            storagePrefix: prefix,
            storageTargetFingerprint: scenario === 'wrong-target' ? 'old-target' : backupTargetFingerprint(target),
            status: scenario === 'wrong-volume' || scenario === 'wrong-target' ? 'interrupted' : scenario,
            recoveryWorkspace: { id: scenario === 'wrong-volume' ? 'another-volume' : workspaceId, mode: 'partial' },
            retentionExpiresAt: scenario === 'interrupted' ? null : new Date('2026-11-05T04:00:00.000Z'),
            finishedAt: new Date('2026-10-01T04:00:00.000Z'),
            lastHeartbeatAt: now,
            createdAt: now,
            resumable: true,
          }),
        }
      }))
      const { em } = createRetentionEm(fixtures.map(({ row }) => row))
      const container = { resolve: () => em } as unknown as AppContainer
      const result = await executeBackupRetention(container, { env, now, storage })
      expect(result).toMatchObject({ expired: 2, protectedRunId: null })
      expect(deleteArtifact).toHaveBeenCalledTimes(2)
      for (const [index, { row, paths }] of fixtures.entries()) {
        if (index < 2) {
          expect(row).toMatchObject({ status: 'expired', resumable: false, recoveryWorkspace: null })
          if (kind === 's3') {
            expect(remoteChunks.has(`${row.storagePrefix}/data.chunk`)).toBe(false)
            expect(remoteUploads.has(`${row.storagePrefix}/pending.chunk`)).toBe(false)
          }
          for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
        } else {
          expect(row.resumable).toBe(true)
          for (const path of paths) await expect(stat(path)).resolves.toBeDefined()
        }
      }
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

})
