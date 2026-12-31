import { resolveDetailTenantScope } from '../detailTenantScope'

const RECORD_ID = '123e4567-e89b-41d3-a456-426614174000'
const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'

describe('resolveDetailTenantScope', () => {
  it('injects the caller tenantId into the WHERE clause for a tenant-bound principal', () => {
    const baseWhere = { id: RECORD_ID, deletedAt: null }
    const result = resolveDetailTenantScope(baseWhere, {
      tenantId: TENANT_ID,
      isSuperAdmin: false,
    })

    expect(result).toEqual({
      allowed: true,
      tenantId: TENANT_ID,
      where: {
        id: RECORD_ID,
        deletedAt: null,
        tenantId: TENANT_ID,
      },
    })
    expect(baseWhere).not.toHaveProperty('tenantId')
  })

  it('trims surrounding whitespace from a valid tenantId', () => {
    const result = resolveDetailTenantScope(
      { id: RECORD_ID },
      { tenantId: `  ${TENANT_ID}  `, isSuperAdmin: false },
    )

    expect(result.allowed).toBe(true)
    expect(result.tenantId).toBe(TENANT_ID)
    expect(result.where).toEqual({ id: RECORD_ID, tenantId: TENANT_ID })
  })

  it('overrides any pre-existing tenantId in baseWhere with the caller tenantId', () => {
    const result = resolveDetailTenantScope(
      { id: RECORD_ID, tenantId: 'other-tenant' },
      { tenantId: TENANT_ID, isSuperAdmin: false },
    )

    expect(result.allowed).toBe(true)
    expect(result.where).toEqual({ id: RECORD_ID, tenantId: TENANT_ID })
  })

  it('denies non-super-admin principals with null, undefined, empty, or whitespace tenantId', () => {
    for (const auth of [
      null,
      undefined,
      { tenantId: null, isSuperAdmin: false },
      { tenantId: undefined, isSuperAdmin: false },
      { tenantId: '', isSuperAdmin: false },
      { tenantId: '   ', isSuperAdmin: false },
      { tenantId: null },
    ]) {
      const result = resolveDetailTenantScope({ id: RECORD_ID, deletedAt: null }, auth)
      expect(result).toEqual({
        allowed: false,
        tenantId: null,
        where: null,
      })
    }
  })

  it('allows an explicit super-admin with no tenant scope to read without a tenant filter', () => {
    const result = resolveDetailTenantScope(
      { id: RECORD_ID, deletedAt: null },
      { tenantId: null, isSuperAdmin: true },
    )

    expect(result).toEqual({
      allowed: true,
      tenantId: null,
      where: {
        id: RECORD_ID,
        deletedAt: null,
      },
    })
    expect(result.where).not.toHaveProperty('tenantId')
  })

  it('keeps tenant scoping for a super-admin bound to a tenant', () => {
    const result = resolveDetailTenantScope(
      { id: RECORD_ID, deletedAt: null },
      { tenantId: TENANT_ID, isSuperAdmin: true },
    )

    expect(result).toEqual({
      allowed: true,
      tenantId: TENANT_ID,
      where: {
        id: RECORD_ID,
        deletedAt: null,
        tenantId: TENANT_ID,
      },
    })
  })
})
