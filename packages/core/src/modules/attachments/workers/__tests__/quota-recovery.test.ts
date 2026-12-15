/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { StorageDriverFactory } from '../../lib/drivers/driverFactory'
import type { StorageDriver } from '../../lib/drivers/types'
import { LocalStorageDriver } from '../../lib/drivers/localDriver'
import recoverQuota from '../quota-recovery'

jest.mock('../../lib/quota-recovery-queue', () => ({
  scheduleAttachmentQuotaRecovery: jest.fn(async () => undefined),
}))

describe('attachments quota-recovery worker', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const job = {
    payload: { reservationId: 'res-1', tenantId: scope.tenantId, organizationId: scope.organizationId },
  } as Parameters<typeof recoverQuota>[0]

  function makeEm(existingAttachment: { id: string } | undefined = undefined) {
    const chain = {
      select: jest.fn(() => chain),
      where: jest.fn(() => chain),
      executeTakeFirst: jest.fn(async () => existingAttachment),
    }
    return {
      getKysely: () => ({ selectFrom: () => chain }),
      findOne: jest.fn(async () => null),
    } as unknown as EntityManager
  }

  function makeQuota(overrides: Record<string, unknown> = {}) {
    const reservation = {
      id: 'res-1',
      status: 'storing',
      expiresAt: new Date(0),
      leaseToken: 'lease-1',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      source: 'attachment',
      partitionCode: 'privateAttachments',
      storageDriver: 'cloudflare-r2',
      storagePath: 'privateAttachments/org_org-1/tenant_tenant-1/file.pdf',
      ...overrides,
    }
    return {
      reservation,
      quota: {
        getReservation: jest.fn(async () => reservation),
        claimExpired: jest.fn(async () => reservation),
        release: jest.fn(async () => undefined),
      },
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('uses resolveForAttachmentRecord and prefers deletePendingUpload over deleteStrict and delete', async () => {
    const { reservation, quota } = makeQuota()
    const deletePendingUpload = jest.fn(async () => undefined)
    const deleteStrict = jest.fn(async () => undefined)
    const del = jest.fn(async () => undefined)
    const resolveForAttachmentRecord = jest.fn(async () => ({
      key: 'cloudflare-r2',
      deletePendingUpload,
      deleteStrict,
      delete: del,
    }))
    const resolveForPartition = jest.fn()
    const em = makeEm()

    const ctx = {
      resolve: (name: string) => {
        if (name === 'attachmentQuotaService') return quota
        if (name === 'em') return em
        if (name === 'storageDriverFactory') {
          return { resolveForAttachmentRecord, resolveForPartition }
        }
        return null
      },
    } as Parameters<typeof recoverQuota>[1]

    await recoverQuota(job, ctx)

    expect(resolveForAttachmentRecord).toHaveBeenCalledWith(
      { partitionCode: 'privateAttachments', storageDriver: 'cloudflare-r2' },
      scope,
    )
    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(deletePendingUpload).toHaveBeenCalledWith('privateAttachments', reservation.storagePath)
    expect(deleteStrict).not.toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
    expect(quota.release).toHaveBeenCalledWith('res-1', 'lease-1')
  })

  it('falls back to deleteStrict when deletePendingUpload is absent, and to resolveForPartition on minimal mocks', async () => {
    const { reservation, quota } = makeQuota({ storageDriver: 's3' })
    const deleteStrict = jest.fn(async () => undefined)
    const del = jest.fn(async () => undefined)
    const resolveForPartition = jest.fn(async () => ({
      key: 's3',
      deleteStrict,
      delete: del,
    }))
    const em = makeEm()

    const ctx = {
      resolve: (name: string) => {
        if (name === 'attachmentQuotaService') return quota
        if (name === 'em') return em
        if (name === 'storageDriverFactory') return { resolveForPartition }
        return null
      },
    } as Parameters<typeof recoverQuota>[1]

    await recoverQuota(job, ctx)

    expect(resolveForPartition).toHaveBeenCalledWith('privateAttachments', scope)
    expect(deleteStrict).toHaveBeenCalledWith('privateAttachments', reservation.storagePath)
    expect(del).not.toHaveBeenCalled()
    expect(quota.release).toHaveBeenCalledWith('res-1', 'lease-1')
  })

  it('routes historical local reservation through local driver even after partition switched to remote', async () => {
    const { reservation, quota } = makeQuota({ storageDriver: 'local' })
    const remoteDelete = jest.fn(async () => undefined)
    const em = makeEm()
    ;(em.findOne as jest.Mock).mockResolvedValue({
      code: 'privateAttachments',
      storageDriver: 'remote-cloud',
      configJson: { bucket: 'b' },
    })
    const factory = new StorageDriverFactory(em)
    factory.registerDriver('remote-cloud', () => ({
      key: 'remote-cloud',
      store: jest.fn(),
      read: jest.fn(),
      delete: remoteDelete,
      toLocalPath: jest.fn(),
    } as unknown as StorageDriver))
    const localDeleteSpy = jest.spyOn(LocalStorageDriver.prototype, 'deleteStrict').mockResolvedValueOnce(undefined)
    try {
      const ctx = {
        resolve: (name: string) => {
          if (name === 'attachmentQuotaService') return quota
          if (name === 'em') return em
          if (name === 'storageDriverFactory') return factory
          return null
        },
      } as Parameters<typeof recoverQuota>[1]

      await recoverQuota(job, ctx)

      expect(localDeleteSpy).toHaveBeenCalledWith('privateAttachments', reservation.storagePath)
      expect(remoteDelete).not.toHaveBeenCalled()
      expect(quota.release).toHaveBeenCalledWith('res-1', 'lease-1')
    } finally {
      localDeleteSpy.mockRestore()
    }
  })
})
