import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { BackupRun } from '../data/entities'
import { executeBackupRetention } from '../lib/retentionService'
import type { BackupArtifactStorage } from '../lib/storage'

function createRetentionEm(rows: BackupRun[]) {
  const em = {
    fork: () => em,
    find: async (_entity: unknown, where: { status?: string }) =>
      rows
        .filter((r) => !where.status || r.status === where.status)
        .sort((a, b) => (b.finishedAt?.getTime() ?? b.createdAt.getTime()) - (a.finishedAt?.getTime() ?? a.createdAt.getTime())),
    flush: async () => undefined,
  }
  return em as unknown as EntityManager
}

describe('backups retention worker', () => {
  it('expires old completed backups past retentionExpiresAt while never deleting the newest completed backup', async () => {
    const now = new Date('2026-12-07T04:00:00.000Z')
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

    const em = createRetentionEm([newestExpired, olderExpired, olderNotExpired])
    const container = {
      resolve: (key: string) => (key === 'em' ? em : undefined),
    } as unknown as AppContainer

    const result = await executeBackupRetention(container, { storage: mockStorage, now })
    expect(result.inspected).toBe(3)
    expect(result.expired).toBe(1)
    expect(result.protectedRunId).toBe(newestExpired.id)
    expect(deletedPrefixes).toEqual(['backups/older-expired'])
    expect(newestExpired.status).toBe('completed')
    expect(olderExpired.status).toBe('expired')
    expect(olderNotExpired.status).toBe('completed')
  })
})
