/** @jest-environment node */
import { QueryOrder } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AttachmentPartition } from '../../data/entities'

const mockFindOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import {
  attachmentPartitionManagementFilter,
  attachmentPartitionVisibility,
  canManageAttachmentPartition,
  canUseAttachmentPartition,
  indexAttachmentPartitions,
  resolveAttachmentPartition,
} from '../partitionScope'

describe('partitionScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('canUseAttachmentPartition()', () => {
    it('allows global partitions (both tenantId and organizationId null)', () => {
      expect(canUseAttachmentPartition({ tenantId: null, organizationId: null }, undefined)).toBe(true)
      expect(canUseAttachmentPartition({ tenantId: null, organizationId: null }, { tenantId: 't1', organizationId: 'o1' })).toBe(true)
    })

    it('denies malformed partial-null global partitions', () => {
      expect(canUseAttachmentPartition({ tenantId: null, organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
    })

    it('allows tenant-wide partitions for the same tenant', () => {
      expect(canUseAttachmentPartition({ tenantId: 't1', organizationId: null }, { tenantId: 't1', organizationId: 'o1' })).toBe(true)
      expect(canUseAttachmentPartition({ tenantId: 't1', organizationId: null }, { tenantId: 't1', organizationId: null })).toBe(true)
    })

    it('allows org-owned partitions only for the exact tenant and org', () => {
      expect(canUseAttachmentPartition({ tenantId: 't1', organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1' })).toBe(true)
      expect(canUseAttachmentPartition({ tenantId: 't1', organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o2' })).toBe(false)
      expect(canUseAttachmentPartition({ tenantId: 't1', organizationId: 'o1' }, { tenantId: 't1', organizationId: null })).toBe(false)
    })

    it('denies foreign-tenant partitions', () => {
      expect(canUseAttachmentPartition({ tenantId: 't2', organizationId: null }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canUseAttachmentPartition({ tenantId: 't2', organizationId: 'o2' }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canUseAttachmentPartition({ tenantId: 't2', organizationId: 'o2' }, undefined)).toBe(false)
    })
  })

  describe('canManageAttachmentPartition()', () => {
    it('allows org-scoped users to manage only matching tenant and organization rows', () => {
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1' })).toBe(true)
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: 'o2' }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: null }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: 't2', organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: null, organizationId: null }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: null, organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1' })).toBe(false)
    })

    it('never treats a missing organizationId as a wildcard for non-superadmins', () => {
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: 'o1' }, { tenantId: 't1', organizationId: null })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: null }, { tenantId: 't1', organizationId: null })).toBe(false)
    })

    it('allows superadmin to manage fully global and own-tenant rows, not foreign tenants or malformed partial-null rows', () => {
      expect(canManageAttachmentPartition({ tenantId: null, organizationId: null }, { tenantId: 't1', organizationId: 'o1', isSuperAdmin: true })).toBe(true)
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: 'o2' }, { tenantId: 't1', organizationId: 'o1', isSuperAdmin: true })).toBe(true)
      expect(canManageAttachmentPartition({ tenantId: 't1', organizationId: null }, { tenantId: 't1', organizationId: null, isSuperAdmin: true })).toBe(true)
      expect(canManageAttachmentPartition({ tenantId: 't2', organizationId: 'o2' }, { tenantId: 't1', organizationId: 'o1', isSuperAdmin: true })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: null, organizationId: 'o1' }, { tenantId: 't1', organizationId: 'o1', isSuperAdmin: true })).toBe(false)
      expect(canManageAttachmentPartition({ tenantId: null, organizationId: null }, { tenantId: null, organizationId: null, isSuperAdmin: true })).toBe(false)
    })
  })

  describe('attachmentPartitionManagementFilter()', () => {
    it('returns null when tenantId is missing or non-superadmin lacks organizationId', () => {
      expect(attachmentPartitionManagementFilter(undefined)).toBeNull()
      expect(attachmentPartitionManagementFilter({ tenantId: null, organizationId: 'o1' })).toBeNull()
      expect(attachmentPartitionManagementFilter({ tenantId: 't1', organizationId: null })).toBeNull()
    })

    it('returns exact tenant and organization predicate for ordinary callers', () => {
      expect(attachmentPartitionManagementFilter({ tenantId: 't1', organizationId: 'o1' })).toEqual({
        tenantId: 't1',
        organizationId: 'o1',
      })
    })

    it('returns fully global and own-tenant predicate for superadmins', () => {
      expect(attachmentPartitionManagementFilter({ tenantId: 't1', organizationId: 'o1', isSuperAdmin: true })).toEqual({
        $or: [
          { tenantId: null, organizationId: null },
          { tenantId: 't1' },
        ],
      })
    })
  })

  describe('attachmentPartitionVisibility()', () => {
    it('restricts unscoped callers to shared global rows', () => {
      expect(attachmentPartitionVisibility(undefined)).toEqual({ tenantId: null, organizationId: null })
      expect(attachmentPartitionVisibility({ tenantId: null, organizationId: 'o1' })).toEqual({ tenantId: null, organizationId: null })
    })

    it('includes shared, tenant-wide, and matching org rows for scoped callers', () => {
      expect(attachmentPartitionVisibility({ tenantId: 't1', organizationId: 'o1' })).toEqual({
        $or: [
          { tenantId: null, organizationId: null },
          { tenantId: 't1', organizationId: null },
          { tenantId: 't1', organizationId: 'o1' },
        ],
      })
    })

    it('omits org-scoped branch when organizationId is absent', () => {
      expect(attachmentPartitionVisibility({ tenantId: 't1', organizationId: null })).toEqual({
        $or: [
          { tenantId: null, organizationId: null },
          { tenantId: 't1', organizationId: null },
        ],
      })
    })

    it('includes all tenant organizations when requested', () => {
      expect(attachmentPartitionVisibility({ tenantId: 't1', organizationId: null }, true)).toEqual({
        $or: [
          { tenantId: null, organizationId: null },
          { tenantId: 't1' },
        ],
      })
    })
  })

  describe('resolveAttachmentPartition()', () => {
    it('queries with scoped visibility and deterministic nulls-last ordering', async () => {
      const expected = { id: 'p1', code: 'docs' }
      const findOne = jest.fn(async () => expected)
      const em = { findOne } as unknown as EntityManager

      const result = await resolveAttachmentPartition(em, 'docs', { tenantId: 't1', organizationId: 'o1' })

      expect(result).toBe(expected)
      expect(findOne).toHaveBeenCalledWith(
        AttachmentPartition,
        {
          code: 'docs',
          $or: [
            { tenantId: null, organizationId: null },
            { tenantId: 't1', organizationId: null },
            { tenantId: 't1', organizationId: 'o1' },
          ],
        },
        {
          orderBy: { tenantId: QueryOrder.ASC_NULLS_LAST, organizationId: QueryOrder.ASC_NULLS_LAST },
        },
      )
    })

    it('delegates to findOneWithDecryption when decrypt is enabled', async () => {
      const scope = { tenantId: 't1', organizationId: 'o1' }
      const em = { findOne: jest.fn() } as unknown as EntityManager
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      await resolveAttachmentPartition(em, 'docs', scope, { decrypt: true })

      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        em,
        AttachmentPartition,
        {
          code: 'docs',
          $or: [
            { tenantId: null, organizationId: null },
            { tenantId: 't1', organizationId: null },
            { tenantId: 't1', organizationId: 'o1' },
          ],
        },
        {
          orderBy: { tenantId: QueryOrder.ASC_NULLS_LAST, organizationId: QueryOrder.ASC_NULLS_LAST },
        },
        scope,
      )
      expect(em.findOne).not.toHaveBeenCalled()
    })
  })

  describe('indexAttachmentPartitions()', () => {
    it('prefers org, then tenant, then global and never returns foreign entries', () => {
      const globalRow = { code: 'docs', tenantId: null, organizationId: null, title: 'global' } as AttachmentPartition
      const tenantRow = { code: 'docs', tenantId: 't1', organizationId: null, title: 'tenant' } as AttachmentPartition
      const orgRow = { code: 'docs', tenantId: 't1', organizationId: 'o1', title: 'org' } as AttachmentPartition
      const foreignRow = { code: 'secret', tenantId: 't2', organizationId: 'o2', title: 'foreign' } as AttachmentPartition
      const lookup = indexAttachmentPartitions([globalRow, tenantRow, orgRow, foreignRow])

      expect(lookup('docs', { tenantId: 't1', organizationId: 'o1' })).toBe(orgRow)
      expect(lookup('docs', { tenantId: 't1', organizationId: 'o2' })).toBe(tenantRow)
      expect(lookup('docs', { tenantId: 't3', organizationId: 'o3' })).toBe(globalRow)
      expect(lookup('secret', { tenantId: 't1', organizationId: 'o1' })).toBeUndefined()
    })
  })
})
