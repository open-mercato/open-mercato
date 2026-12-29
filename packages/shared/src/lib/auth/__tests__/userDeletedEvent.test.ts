import { readAuthUserDeletedPayload } from '../userDeletedEvent'

describe('readAuthUserDeletedPayload', () => {
  it('reads canonical id, tenantId, and organizationId', () => {
    expect(
      readAuthUserDeletedPayload({
        id: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    ).toEqual({
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('prefers id over legacy userId when both are provided', () => {
    expect(
      readAuthUserDeletedPayload({
        id: 'canonical-id',
        userId: 'legacy-id',
        tenantId: 'tenant-1',
      }),
    ).toEqual({
      id: 'canonical-id',
      tenantId: 'tenant-1',
      organizationId: null,
    })
  })

  it('falls back to legacy userId when id is absent', () => {
    expect(
      readAuthUserDeletedPayload({
        userId: 'legacy-id',
        tenantId: 'tenant-1',
        organizationId: null,
      }),
    ).toEqual({
      id: 'legacy-id',
      tenantId: 'tenant-1',
      organizationId: null,
    })
  })

  it('returns null when id/userId or tenantId is missing or invalid', () => {
    expect(readAuthUserDeletedPayload(null)).toBeNull()
    expect(readAuthUserDeletedPayload({})).toBeNull()
    expect(readAuthUserDeletedPayload({ id: 'user-1' })).toBeNull()
    expect(readAuthUserDeletedPayload({ tenantId: 'tenant-1' })).toBeNull()
    expect(readAuthUserDeletedPayload({ id: '  ', tenantId: 'tenant-1' })).toBeNull()
  })
})
