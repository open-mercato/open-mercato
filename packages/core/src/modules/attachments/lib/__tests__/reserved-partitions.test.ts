/** @jest-environment node */

import {
  DATA_EXIT_PARTITION_CODE,
  FORM_LOGO_PARTITION_CODE,
  RESERVED_SYSTEM_PARTITION_CODES,
  extractPartitionCandidatesFromStoragePath,
  hasReservedStoragePartitionTarget,
  isReservedStoragePath,
  isReservedSystemPartitionCode,
} from '../reserved-partitions'

describe('reserved storage partition helpers (#13882)', () => {
  it('includes data_exit and formLogos in RESERVED_SYSTEM_PARTITION_CODES', () => {
    expect(RESERVED_SYSTEM_PARTITION_CODES.has(DATA_EXIT_PARTITION_CODE)).toBe(true)
    expect(RESERVED_SYSTEM_PARTITION_CODES.has(FORM_LOGO_PARTITION_CODE)).toBe(true)
  })

  it('matches reserved partition codes case-insensitively and ignores non-reserved codes', () => {
    for (const code of ['data_exit', 'DATA_EXIT', ' data_exit ', 'formLogos', 'formlogos', 'FORMLOGOS']) {
      expect(isReservedSystemPartitionCode(code)).toBe(true)
    }

    for (const code of ['', '   ', null, undefined, 'exports', 'uploads', 'privateAttachments', 'productsMedia', 'data_exit_custom']) {
      expect(isReservedSystemPartitionCode(code)).toBe(false)
    }
  })

  it('detects reserved partitions in object keys and prefixes regardless of pathPrefix, public prefix, slashes, or stray org_ segments', () => {
    const reservedPaths = [
      'data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      '/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'data_exit\\org_org-1\\tenant_tenant-1\\data-exit-run-1.zip',
      'DATA_EXIT/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'public/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'prod/eu/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'prod/eu/public/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'org_fake/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'org_org-1/tenant_tenant-1/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'env/org_org-1/tenant_tenant-1/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'prod/data_exit/ org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'public /data_exit',
      'formLogos/org_shared/tenant_shared/logo.png',
      'formlogos/org_org-1/tenant_tenant-1/logo.png',
      'public/formLogos/org_org-1/tenant_tenant-1/logo.png',
      'data_exit',
      'data_exit/',
      'data_exit/nested',
      'public/data_exit',
      'public/data_exit/',
      'formLogos',
    ]

    for (const candidate of reservedPaths) {
      expect(isReservedStoragePath(candidate)).toBe(true)
    }
  })

  it('allows non-reserved namespaces even when filenames or subfolders contain reserved names', () => {
    const allowedPaths = [
      '',
      '   ',
      'exports/org_org-1/tenant_tenant-1/report.txt',
      'exports/org_org-1/tenant_tenant-1/data_exit/report.txt',
      'exports/org_org-1/tenant_tenant-1/1234_data_exit.zip',
      'exports/org_org-1/tenant_tenant-1/formLogos/logo.png',
      'exports/data_exit',
      'public/avatars/org_org-1/tenant_tenant-1/avatar.png',
      'docs/org_shared/tenant_shared/shared.txt',
      'org_org-1/tenant_tenant-1/file.txt',
    ]

    for (const candidate of allowedPaths) {
      expect(isReservedStoragePath(candidate)).toBe(false)
    }
  })

  it('extracts partition candidates before the org_/tenant_ scope boundary', () => {
    expect(extractPartitionCandidatesFromStoragePath('prod/data_exit/org_1/tenant_1/file.zip')).toEqual([
      'prod',
      'data_exit',
    ])
    expect(extractPartitionCandidatesFromStoragePath('exports/org_1/tenant_1/data_exit/file.txt')).toEqual([
      'exports',
    ])
    expect(extractPartitionCandidatesFromStoragePath('public/data_exit')).toEqual(['public', 'data_exit'])
  })

  it('checks namespace, key, and prefix together in hasReservedStoragePartitionTarget', () => {
    expect(hasReservedStoragePartitionTarget({ namespace: 'data_exit', key: 'exports/org_1/tenant_1/a.txt' })).toBe(true)
    expect(hasReservedStoragePartitionTarget({ namespace: 'exports', key: 'data_exit/org_1/tenant_1/a.zip' })).toBe(true)
    expect(hasReservedStoragePartitionTarget({ prefix: 'formLogos/' })).toBe(true)
    expect(hasReservedStoragePartitionTarget({ namespace: 'exports', key: 'exports/org_1/tenant_1/a.txt', prefix: 'exports/' })).toBe(false)
  })
})
