import {
  bindAttachmentAuthToAuthorizedOrganization,
  buildAttachmentReadOrganizationFilter,
  isValidAttachmentScopePair,
  resolveAttachmentReadOrganizationIds,
  resolveAttachmentScopePair,
} from '../scope'

describe('attachment scope invariant helpers', () => {
  describe('isValidAttachmentScopePair', () => {
    it('accepts a fully scoped pair', () => {
      expect(isValidAttachmentScopePair({ organizationId: 'org-1', tenantId: 'tenant-1' })).toBe(true)
    })

    it('accepts a fully global pair (both null/undefined)', () => {
      expect(isValidAttachmentScopePair({ organizationId: null, tenantId: null })).toBe(true)
      expect(isValidAttachmentScopePair({})).toBe(true)
    })

    it('rejects partial-null pairs in both directions', () => {
      expect(isValidAttachmentScopePair({ organizationId: 'org-1', tenantId: null })).toBe(false)
      expect(isValidAttachmentScopePair({ organizationId: null, tenantId: 'tenant-1' })).toBe(false)
    })

    it('treats blank/whitespace as null', () => {
      expect(isValidAttachmentScopePair({ organizationId: '   ', tenantId: 'tenant-1' })).toBe(false)
      expect(isValidAttachmentScopePair({ organizationId: '   ', tenantId: '' })).toBe(true)
    })
  })

  describe('resolveAttachmentScopePair', () => {
    it('returns the first valid candidate as a normalized pair', () => {
      expect(
        resolveAttachmentScopePair({ organizationId: ' org-1 ', tenantId: ' tenant-1 ' }),
      ).toEqual({ organizationId: 'org-1', tenantId: 'tenant-1' })
    })

    it('skips a partial-null candidate and falls back to the next valid one', () => {
      expect(
        resolveAttachmentScopePair(
          { organizationId: 'org-1', tenantId: null },
          { organizationId: 'org-2', tenantId: 'tenant-2' },
        ),
      ).toEqual({ organizationId: 'org-2', tenantId: 'tenant-2' })
    })

    it('returns a global pair when the first valid candidate is fully null', () => {
      expect(
        resolveAttachmentScopePair({ organizationId: null, tenantId: null }),
      ).toEqual({ organizationId: null, tenantId: null })
    })

    it('ignores nullish candidates', () => {
      expect(
        resolveAttachmentScopePair(null, undefined, { organizationId: 'org-1', tenantId: 'tenant-1' }),
      ).toEqual({ organizationId: 'org-1', tenantId: 'tenant-1' })
    })

    it('returns null when no candidate forms a valid pair', () => {
      expect(
        resolveAttachmentScopePair(
          { organizationId: 'org-1', tenantId: null },
          { organizationId: null, tenantId: 'tenant-2' },
        ),
      ).toBeNull()
    })
  })

  describe('attachment read-scope helpers (#14717)', () => {
    const adminAuth = { sub: 'u1', tenantId: 'tenant-1', orgId: 'org-home', roles: ['admin'], isSuperAdmin: false } as any
    const superAuth = { sub: 's1', tenantId: 'tenant-1', orgId: null, roles: ['superadmin'], isSuperAdmin: true } as any

    it('resolves explicit all-orgs, bounded-orgs, denied, and legacy single-org scopes', () => {
      expect(resolveAttachmentReadOrganizationIds({ denied: true, organizationId: null, organizationIds: [] }, adminAuth)).toEqual([])
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: 'org-home', organizationIds: null }, adminAuth)).toBeNull()
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: 'org-home', organizationIds: ['org-home', 'org-b'] }, adminAuth)).toEqual(['org-home', 'org-b'])
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: 'org-1' }, adminAuth)).toEqual(['org-1'])
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: null }, superAuth)).toBeNull()
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: null }, null)).toBeNull()
      expect(resolveAttachmentReadOrganizationIds({ denied: false, organizationId: null }, adminAuth)).toEqual([])
    })

    it('builds exact, multi-org, and fail-closed all-orgs query filters', () => {
      expect(buildAttachmentReadOrganizationFilter(null)).toEqual({ organizationId: { $ne: null } })
      expect(buildAttachmentReadOrganizationFilter(null, { isSuperAdmin: true })).toEqual({})
      expect(buildAttachmentReadOrganizationFilter(['org-1'])).toEqual({ organizationId: 'org-1' })
      expect(buildAttachmentReadOrganizationFilter(['org-1', 'org-2'])).toEqual({ organizationId: { $in: ['org-1', 'org-2'] } })
    })

    it('binds auth.orgId to the attachment org only when the org is authorized within the same tenant', () => {
      const allOrgsScope = { denied: false, organizationId: 'org-home', organizationIds: null }
      const boundedScope = { denied: false, organizationId: 'org-home', organizationIds: ['org-home', 'org-b'] }
      const singleScope = { denied: false, organizationId: 'org-home', organizationIds: ['org-home'] }

      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, allOrgsScope, { tenantId: 'tenant-1', organizationId: 'org-other' })).toEqual({
        ...adminAuth,
        orgId: 'org-other',
      })
      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, boundedScope, { tenantId: 'tenant-1', organizationId: 'org-b' })).toEqual({
        ...adminAuth,
        orgId: 'org-b',
      })
      // Foreign org outside bounded/single scope falls back to requestScope.organizationId
      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, boundedScope, { tenantId: 'tenant-1', organizationId: 'org-c' })).toEqual({
        ...adminAuth,
        orgId: 'org-home',
      })
      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, singleScope, { tenantId: 'tenant-1', organizationId: 'org-other' })).toEqual({
        ...adminAuth,
        orgId: 'org-home',
      })
      // Cross-tenant and partial-null rows never rebind auth.orgId
      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, allOrgsScope, { tenantId: 'tenant-2', organizationId: 'org-other' })).toEqual({
        ...adminAuth,
        orgId: 'org-home',
      })
      expect(bindAttachmentAuthToAuthorizedOrganization(adminAuth, allOrgsScope, { tenantId: 'tenant-1', organizationId: null })).toEqual({
        ...adminAuth,
        orgId: 'org-home',
      })
      expect(bindAttachmentAuthToAuthorizedOrganization(null, allOrgsScope, { tenantId: 'tenant-1', organizationId: 'org-other' })).toBeNull()
    })
  })
})
