/** @jest-environment node */
import {
  computeRoleAclSyncFingerprint,
  readStoredRoleAclSyncFingerprint,
  resolveRoleAclSyncStateStore,
  ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
  ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
  ROLE_ACL_SYNC_FINGERPRINT_VERSION,
  writeStoredRoleAclSyncFingerprint,
  type RoleAclSyncFingerprintModule,
  type RoleAclSyncStateStore,
} from '../roleAclSyncFingerprint'

describe('roleAclSyncFingerprint', () => {
  const baseModules: RoleAclSyncFingerprintModule[] = [
    {
      id: 'auth',
      setup: {
        defaultRoleFeatures: {
          admin: ['auth.*', 'users.list'],
          employee: ['auth.view'],
        },
      },
    },
    {
      id: 'staff',
      setup: {
        defaultCustomerRoleFeatures: {
          buyer: ['portal.time_reports.view', 'portal.orders.view'],
        },
      },
    },
    { id: 'customer_accounts' },
  ]

  it('produces an identical SHA-256 regardless of module, role, or feature ordering and duplicates', () => {
    const reordered: RoleAclSyncFingerprintModule[] = [
      { id: 'customer_accounts' },
      {
        id: 'staff',
        setup: {
          defaultCustomerRoleFeatures: {
            ' buyer ': ['portal.orders.view', 'portal.time_reports.view', 'portal.orders.view'],
          },
        },
      },
      {
        id: 'auth',
        setup: {
          defaultRoleFeatures: {
            employee: ['auth.view', 'auth.view'],
            admin: ['users.list', 'auth.*'],
          },
        },
      },
    ]

    const fp1 = computeRoleAclSyncFingerprint(baseModules)
    const fp2 = computeRoleAclSyncFingerprint(reordered)

    expect(fp1).toMatch(/^[a-f0-9]{64}$/)
    expect(fp2).toBe(fp1)
  })

  it('changes when defaultRoleFeatures changes', () => {
    const updated: RoleAclSyncFingerprintModule[] = [
      {
        id: 'auth',
        setup: {
          defaultRoleFeatures: {
            admin: ['auth.*', 'users.list', 'roles.manage'],
            employee: ['auth.view'],
          },
        },
      },
      baseModules[1],
      baseModules[2],
    ]

    expect(computeRoleAclSyncFingerprint(updated)).not.toBe(computeRoleAclSyncFingerprint(baseModules))
  })

  it('changes when defaultCustomerRoleFeatures changes', () => {
    const updated: RoleAclSyncFingerprintModule[] = [
      baseModules[0],
      {
        id: 'staff',
        setup: {
          defaultCustomerRoleFeatures: {
            buyer: ['portal.time_reports.view', 'portal.orders.view', 'portal.invoices.view'],
          },
        },
      },
      baseModules[2],
    ]

    expect(computeRoleAclSyncFingerprint(updated)).not.toBe(computeRoleAclSyncFingerprint(baseModules))
  })

  it('changes when enabled modules change or includeSuperadminRole toggles', () => {
    const withoutPortal = baseModules.filter((m) => m.id !== 'customer_accounts')
    expect(computeRoleAclSyncFingerprint(withoutPortal)).not.toBe(computeRoleAclSyncFingerprint(baseModules))
    expect(computeRoleAclSyncFingerprint(baseModules, { includeSuperadminRole: false })).not.toBe(
      computeRoleAclSyncFingerprint(baseModules, { includeSuperadminRole: true }),
    )
  })

  it('invalidates cache before reading stored instance-scoped fingerprint and ignores malformed/tenant records', async () => {
    const fp = computeRoleAclSyncFingerprint(baseModules)
    const validRecord = {
      version: ROLE_ACL_SYNC_FINGERPRINT_VERSION,
      fingerprint: fp,
      includeSuperadminRole: true,
      syncedAt: '2026-12-13T10:00:00.000Z',
      tenantCount: 403,
    }
    const invalidate = jest.fn(async () => {})
    const getRecord = jest.fn(async () => ({ value: validRecord, source: 'instance' }))
    const setValue = jest.fn(async () => {})
    const store: RoleAclSyncStateStore = { getRecord, setValue, invalidate }

    const loaded = await readStoredRoleAclSyncFingerprint(store)
    expect(loaded).toEqual(validRecord)
    expect(invalidate).toHaveBeenCalledWith(
      ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
      ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
      { tenantId: null, organizationId: null },
    )
    expect(getRecord).toHaveBeenCalledWith(
      ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
      ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
      { tenantId: null, organizationId: null },
    )

    getRecord.mockResolvedValueOnce({ value: validRecord, source: 'tenant' })
    expect(await readStoredRoleAclSyncFingerprint(store)).toBeNull()

    getRecord.mockResolvedValueOnce({ value: { fingerprint: 'not-a-sha' }, source: 'instance' })
    expect(await readStoredRoleAclSyncFingerprint(store)).toBeNull()

    await writeStoredRoleAclSyncFingerprint(store, validRecord)
    expect(setValue).toHaveBeenCalledWith(
      ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
      ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
      validRecord,
      { tenantId: null, organizationId: null },
    )
  })

  it('changes when a malformed portal declaration the sync skips is corrected', () => {
    const withPortal = (buyer: string[]): RoleAclSyncFingerprintModule[] => [
      baseModules[0],
      { id: 'sales', setup: { defaultCustomerRoleFeatures: { buyer } } },
      baseModules[2],
    ]
    const malformed = computeRoleAclSyncFingerprint(withPortal(['portal.orders.view', '']))
    const corrected = computeRoleAclSyncFingerprint(withPortal(['portal.orders.view']))
    expect(malformed).not.toBe(corrected)
    expect(computeRoleAclSyncFingerprint(withPortal(['portal.orders.view', '  ']))).not.toBe(malformed)
  })

  it('treats a blank staff feature as part of the declaration', () => {
    const withAdmin = (admin: string[]): RoleAclSyncFingerprintModule[] => [
      { id: 'auth', setup: { defaultRoleFeatures: { admin } } },
    ]
    expect(computeRoleAclSyncFingerprint(withAdmin(['auth.*', '']))).not.toBe(
      computeRoleAclSyncFingerprint(withAdmin(['auth.*'])),
    )
  })

  it('resolveRoleAclSyncStateStore returns null for an unregistered or non-store service', () => {
    const unregistered = Object.assign(new Error("Could not resolve 'moduleConfigService'."), {
      name: 'AwilixResolutionError',
    })
    expect(resolveRoleAclSyncStateStore({ resolve: () => { throw unregistered } })).toBeNull()
    expect(resolveRoleAclSyncStateStore({ resolve: () => undefined })).toBeNull()
    expect(resolveRoleAclSyncStateStore({ resolve: () => ({ findOne: jest.fn() }) })).toBeNull()
    const valid = { getRecord: jest.fn(), setValue: jest.fn() }
    expect(resolveRoleAclSyncStateStore({ resolve: () => valid })).toBe(valid)
  })

  it('resolveRoleAclSyncStateStore reports a registered service that fails to construct', () => {
    const reportError = jest.fn()
    const telemetry = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
    const spy = jest.spyOn(telemetry, 'getTelemetryRuntime').mockReturnValue({ reportError } as never)
    try {
      const broken = new Error('missing nested dependency')
      expect(resolveRoleAclSyncStateStore({ resolve: () => { throw broken } })).toBeNull()
      expect(reportError).toHaveBeenCalledWith(broken, {
        module: 'auth',
        code: 'auth.sync_role_acls_state_store_resolve_failed',
      })
    } finally {
      spy.mockRestore()
    }
  })
})
