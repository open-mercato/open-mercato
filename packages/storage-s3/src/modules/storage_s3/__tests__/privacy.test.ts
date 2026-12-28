/** @jest-environment node */

import path from 'node:path'
import { createContainer } from 'awilix'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { getModules, registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import {
  collectPrivacyDeclarations,
  getPrivacyDeclarations,
  validatePrivacyDeclaration,
} from '@open-mercato/shared/modules/privacy'
import { checkPrivacyCoverage } from '@open-mercato/shared/modules/privacy-coverage'
import type { Module } from '@open-mercato/shared/modules/registry'
import defaultPrivacy, { privacy } from '../privacy'
import { metadata } from '../index'
import { register as registerStorageS3Di } from '../di'
import {
  assertS3KeyAddressableByTenantScope,
  assertS3KeyScopedToTenant,
  assertS3ListPrefixScopedToTenant,
  filterS3ObjectsToTenant,
  isS3KeyAddressableByScope,
  isS3KeyAddressableByTenantScope,
  isS3KeyScopedToTenant,
} from '../lib/key-scope'

const STORAGE_S3_MODULES_ROOT = path.resolve(__dirname, '../..')

describe('storage_s3 privacy declaration and coverage', () => {
  const originalEnableFlag = process.env.OM_ENABLE_STORAGE_S3
  const previousModules = tryGetModules()

  afterEach(() => {
    if (originalEnableFlag === undefined) {
      delete process.env.OM_ENABLE_STORAGE_S3
    } else {
      process.env.OM_ENABLE_STORAGE_S3 = originalEnableFlag
    }
    if (previousModules) {
      registerModules(previousModules)
    }
  })

  it('exports a valid, provider-only PrivacyModuleDeclaration with no false table claims', () => {
    expect(defaultPrivacy).toBe(privacy)

    const validated = validatePrivacyDeclaration(metadata.id, privacy)
    expect(validated).toEqual({ dataClasses: [] })
    expect(validated.exemptTables).toBeUndefined()

    const collected = collectPrivacyDeclarations([{ moduleId: metadata.id, declaration: defaultPrivacy }])
    expect(collected).toEqual([{ moduleId: 'storage_s3', dataClasses: [] }])
  })

  it('passes checkPrivacyCoverage with zero table or declaration violations', async () => {
    const report = await checkPrivacyCoverage({
      moduleRoots: [STORAGE_S3_MODULES_ROOT],
    })

    expect(report.ok).toBe(true)
    expect(report.modulesChecked).toBe(1)
    expect(report.tablesChecked).toBe(0)
    expect(report.violations).toEqual([])
  })

  it('closes the notCovered gap when registered under OM_ENABLE_STORAGE_S3=true', () => {
    process.env.OM_ENABLE_STORAGE_S3 = 'true'
    const baseModules: Module[] = [
      { id: 'attachments', privacy: { dataClasses: [] } },
      { id: 'integrations', privacy: { dataClasses: [] } },
    ]
    const activeModules: Module[] = parseBooleanWithDefault(process.env.OM_ENABLE_STORAGE_S3, false)
      ? [...baseModules, { id: metadata.id, privacy: defaultPrivacy }]
      : baseModules

    registerModules(activeModules)

    const registered = getModules()
    const declarations = getPrivacyDeclarations(registered)
    const declaredIds = new Set(declarations.map((entry) => entry.moduleId))
    const notCovered = registered
      .filter((mod) => !declaredIds.has(mod.id))
      .map((mod) => ({ moduleId: mod.id, reason: 'no_privacy_declaration' }))

    expect(registered.some((mod) => mod.id === 'storage_s3')).toBe(true)
    expect(declaredIds.has('storage_s3')).toBe(true)
    expect(notCovered).toEqual([])
  })

  it('stays omitted from enabled privacy declarations when OM_ENABLE_STORAGE_S3 is disabled', () => {
    process.env.OM_ENABLE_STORAGE_S3 = 'false'
    const baseModules: Module[] = [
      { id: 'attachments', privacy: { dataClasses: [] } },
    ]
    const activeModules: Module[] = parseBooleanWithDefault(process.env.OM_ENABLE_STORAGE_S3, false)
      ? [...baseModules, { id: metadata.id, privacy: defaultPrivacy }]
      : baseModules

    registerModules(activeModules)

    const declarations = getPrivacyDeclarations(getModules())
    expect(declarations.some((entry) => entry.moduleId === 'storage_s3')).toBe(false)
  })

  it('does not register a raw-bucket privacy erasure handler in DI', () => {
    const container = createContainer()
    registerStorageS3Di(container as never)

    const registrationKeys = Object.keys(container.registrations)
    expect(registrationKeys).toEqual(
      expect.arrayContaining(['s3HealthCheck', 'storageS3QuotaRecoveryScheduler', 'storageService']),
    )
    expect(registrationKeys.filter((key) => key.toLowerCase().includes('privacy'))).toEqual([])
  })
})

describe('storage_s3 tenant and organization key-scope isolation', () => {
  const tenantAScope = { organizationId: 'org-a', tenantId: 'tenant-a' }

  it('accepts keys matching both active organization and tenant segments (with or without pathPrefix)', () => {
    expect(isS3KeyScopedToTenant('uploads/org_org-a/tenant_tenant-a/file.pdf', 'org-a', 'tenant-a')).toBe(true)
    expect(
      isS3KeyScopedToTenant('prefix/uploads/org_org-a/tenant_tenant-a/file.pdf', tenantAScope, 'prefix/'),
    ).toBe(true)
    expect(() =>
      assertS3KeyScopedToTenant('prefix/uploads/org_org-a/tenant_tenant-a/file.pdf', tenantAScope, 'prefix/'),
    ).not.toThrow()
  })

  it('rejects cross-tenant, cross-organization, and empty-scope keys', () => {
    expect(isS3KeyScopedToTenant('uploads/org_org-a/tenant_tenant-b/file.pdf', 'org-a', 'tenant-a')).toBe(false)
    expect(isS3KeyScopedToTenant('uploads/org_org-b/tenant_tenant-a/file.pdf', 'org-a', 'tenant-a')).toBe(false)
    expect(isS3KeyScopedToTenant('uploads/org_org-a/tenant_tenant-a/file.pdf', '', 'tenant-a')).toBe(false)
    expect(isS3KeyScopedToTenant('uploads/org_org-a/tenant_tenant-a/file.pdf', 'org-a', '')).toBe(false)

    expect(() =>
      assertS3KeyScopedToTenant('uploads/org_org-a/tenant_tenant-b/file.pdf', tenantAScope),
    ).toThrow('[internal] S3 key is not scoped to the active tenant')
    expect(() =>
      assertS3KeyScopedToTenant('uploads/org_org-b/tenant_tenant-a/file.pdf', tenantAScope),
    ).toThrow('[internal] S3 key is not scoped to the active tenant')
  })

  it('distinguishes shared keys as addressable for reads while refusing them as tenant-owned write targets', () => {
    const sharedKey = 'uploads/org_shared/tenant_shared/template.pdf'

    expect(isS3KeyScopedToTenant(sharedKey, tenantAScope)).toBe(false)
    expect(() => assertS3KeyScopedToTenant(sharedKey, tenantAScope)).toThrow(
      '[internal] S3 key is not scoped to the active tenant',
    )

    expect(isS3KeyAddressableByScope(sharedKey, 'org-a', 'tenant-a')).toBe(true)
    expect(isS3KeyAddressableByTenantScope(sharedKey, tenantAScope)).toBe(true)
    expect(() => assertS3KeyAddressableByTenantScope(sharedKey, tenantAScope)).not.toThrow()
    expect(() =>
      assertS3KeyAddressableByTenantScope('uploads/org_org-b/tenant_tenant-b/secret.pdf', tenantAScope),
    ).toThrow('[internal] S3 key is not scoped to the active tenant')
  })

  it('blocks cross-tenant or cross-org list prefixes and filters listed objects strictly to the active scope', () => {
    expect(() => assertS3ListPrefixScopedToTenant('', tenantAScope)).not.toThrow()
    expect(() =>
      assertS3ListPrefixScopedToTenant('uploads/org_org-a/tenant_tenant-a/', tenantAScope),
    ).not.toThrow()
    expect(() =>
      assertS3ListPrefixScopedToTenant('org_org-b/tenant_tenant-a/', tenantAScope),
    ).toThrow('[internal] S3 prefix is not scoped to the active tenant')
    expect(() =>
      assertS3ListPrefixScopedToTenant('uploads/org_org-a/tenant_tenant-b/', tenantAScope),
    ).toThrow('[internal] S3 prefix is not scoped to the active tenant')

    const objects = [
      { key: 'uploads/org_org-a/tenant_tenant-a/owned.pdf' },
      { key: 'uploads/org_org-a/tenant_tenant-b/other-tenant.pdf' },
      { key: 'uploads/org_org-b/tenant_tenant-a/other-org.pdf' },
      { key: 'uploads/org_shared/tenant_shared/shared.pdf' },
    ]
    expect(filterS3ObjectsToTenant(objects, tenantAScope)).toEqual([
      { key: 'uploads/org_org-a/tenant_tenant-a/owned.pdf' },
    ])
  })
})
