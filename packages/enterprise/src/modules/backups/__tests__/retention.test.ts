import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { executeBackupRetention } from '../lib/retentionService'
import { backupTargetFingerprint } from '../lib/storageTarget'
import type { BackupArtifactStorage } from '../lib/storage'

function createRetentionEm(rows: BackupRun[]) {
  const find = jest.fn(async (
    _entity: unknown,
    where: { status: string; retentionExpiresAt: { $lt: Date }; id: { $ne: string; $gt?: string } },
    options: { limit: number },
  ) => rows.filter((row) =>
    row.status === where.status &&
    !!row.retentionExpiresAt && row.retentionExpiresAt < where.retentionExpiresAt.$lt &&
    row.id !== where.id.$ne && (!where.id.$gt || row.id > where.id.$gt),
  ).sort((left, right) => left.id.localeCompare(right.id)).slice(0, options.limit))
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
    expect(find).toHaveBeenCalledTimes(3)
    expect(find.mock.calls.every(([, where, options]) =>
      where.id.$ne === newestExpired.id && options.limit === 100,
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
})
