/** @jest-environment node */

import {
  buildTenantS3QuotaPrefixes,
  buildTenantS3UploadPrefix,
  isS3KeyScopedToTenant,
  isS3KeyWithinUploadPrefix,
  normalizeS3PathPrefix,
} from '../lib/key-scope'

describe('storage_s3 tenant quota prefix helpers (#2387)', () => {
  it('normalizes configured path prefixes and rejects traversal or invalid segments', () => {
    expect(normalizeS3PathPrefix(undefined)).toBe('')
    expect(normalizeS3PathPrefix('')).toBe('')
    expect(normalizeS3PathPrefix('backups')).toBe('backups/')
    expect(normalizeS3PathPrefix('/backups/v1/')).toBe('backups/v1/')
    expect(normalizeS3PathPrefix(' backups ')).toBe('backups/')
    expect(() => normalizeS3PathPrefix('../escape')).toThrow('[internal] Invalid S3 pathPrefix')
    expect(() => normalizeS3PathPrefix('bad\\prefix')).toThrow('[internal] Invalid S3 pathPrefix')
    expect(() => normalizeS3PathPrefix('a//b')).toThrow('[internal] Invalid S3 pathPrefix')
    expect(() => normalizeS3PathPrefix('  \n  ')).toThrow('[internal] Invalid S3 pathPrefix')
    expect(() => normalizeS3PathPrefix('pfx\x7f')).toThrow('[internal] Invalid S3 pathPrefix')
  })

  it('builds trailing-slash-bounded uploads and legacy quota prefixes', () => {
    expect(buildTenantS3UploadPrefix('org-1', 'tenant-1')).toBe('uploads/org_org-1/tenant_tenant-1/')
    expect(buildTenantS3UploadPrefix(' org-1 ', ' tenant-1 ', '/backups')).toBe('backups/uploads/org_org-1/tenant_tenant-1/')
    expect(buildTenantS3QuotaPrefixes('org-1', 'tenant-1')).toEqual([
      'uploads/org_org-1/tenant_tenant-1/',
      'org_org-1/tenant_tenant-1/',
    ])
    expect(buildTenantS3QuotaPrefixes('org-1', 'tenant-1', 'backups/')).toEqual([
      'backups/uploads/org_org-1/tenant_tenant-1/',
      'backups/org_org-1/tenant_tenant-1/',
    ])

    expect(() => buildTenantS3UploadPrefix('', 'tenant-1')).toThrow('[internal] Invalid organization identifier')
    expect(() => buildTenantS3UploadPrefix('org-1', '   ')).toThrow('[internal] Invalid tenant identifier')
    expect(() => buildTenantS3UploadPrefix('org-1/evil', 'tenant-1')).toThrow('[internal] Invalid organization identifier')
    expect(() => buildTenantS3UploadPrefix('org-1', '..')).toThrow('[internal] Invalid tenant identifier')
    expect(() => buildTenantS3UploadPrefix('org\x001', 'tenant-1')).toThrow('[internal] Invalid organization identifier')
    expect(() => buildTenantS3UploadPrefix('org-1', 'tenant\u00851')).toThrow('[internal] Invalid tenant identifier')
  })

  it('constrains upload key overrides to the tenant uploads prefix and blocks bypasses', () => {
    const uploadPrefix = 'uploads/org_org-1/tenant_tenant-1/'
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file.txt`, uploadPrefix)).toBe(true)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}nested/file.txt`, uploadPrefix)).toBe(true)
    expect(isS3KeyWithinUploadPrefix('uploads/org_org-1/tenant_tenant-10/file.txt', uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix('docs/org_org-1/tenant_tenant-1/file.txt', uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`/${uploadPrefix}file.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}../tenant_tenant-2/file.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}./file.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}sub//file.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}dir/`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}a\\b.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file\n.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file\r.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file\x00.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file\x7f.txt`, uploadPrefix)).toBe(false)
    expect(isS3KeyWithinUploadPrefix(`${uploadPrefix}file.txt`, 'uploads/org_org-1/tenant_tenant-1')).toBe(false)

    // Defense in depth: sibling tenant/org and shared prefixes never match isS3KeyScopedToTenant.
    expect(isS3KeyScopedToTenant('uploads/org_org-1/tenant_tenant-10/file.txt', { organizationId: 'org-1', tenantId: 'tenant-1' })).toBe(false)
    expect(isS3KeyScopedToTenant('uploads/org_org-10/tenant_tenant-1/file.txt', { organizationId: 'org-1', tenantId: 'tenant-1' })).toBe(false)
    expect(isS3KeyScopedToTenant('uploads/org_shared/tenant_shared/file.txt', { organizationId: 'org-1', tenantId: 'tenant-1' })).toBe(false)

    // Prefix stripping enforces a slash boundary and supports prefixes containing org_*/tenant_*/ segments.
    expect(
      isS3KeyScopedToTenant(
        'org_ops/tenant_platform/uploads/org_org-1/tenant_tenant-1/file.txt',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
        'org_ops/tenant_platform',
      ),
    ).toBe(true)
    expect(
      isS3KeyScopedToTenant(
        'org_other/tenant_other_x/org_org-1/tenant_tenant-1/file.txt',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
        'org_other/tenant_other',
      ),
    ).toBe(false)
  })
})
