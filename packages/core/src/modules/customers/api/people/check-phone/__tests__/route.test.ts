/** @jest-environment node */

import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { hashPersonPhoneDigits } from '../../../../lib/personPhoneLookup'

const mockFindWithDecryption = jest.fn()
const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockIsTenantDataEncryptionEnabled = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/toggles'),
  isTenantDataEncryptionEnabled: (...args: unknown[]) =>
    mockIsTenantDataEncryptionEnabled(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) =>
    mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

function createEntityManagerStub(fastMatch: Record<string, unknown> | null) {
  const queryBuilder: Record<string, unknown> = {}
  queryBuilder.select = jest.fn().mockReturnValue(queryBuilder)
  queryBuilder.where = jest.fn().mockReturnValue(queryBuilder)
  queryBuilder.andWhere = jest.fn().mockReturnValue(queryBuilder)
  queryBuilder.limit = jest.fn().mockReturnValue(queryBuilder)
  queryBuilder.getSingleResult = jest.fn(async () => fastMatch)
  return {
    createQueryBuilder: jest.fn(() => queryBuilder),
    queryBuilder,
  }
}

describe('customers people check-phone route', () => {
  let GET: (req: Request) => Promise<Response>

  beforeAll(async () => {
    ;({ GET } = await import('../route'))
  })

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      LOOKUP_HASH_PEPPER: undefined,
      LOOKUP_HASH_OLD_PEPPER: undefined,
      TENANT_DATA_ENCRYPTION_KEY: undefined,
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: undefined,
    })
    mockFindWithDecryption.mockReset()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockIsSelectionRejectedByFeatureScope.mockReset()
    mockCreateRequestContainer.mockReset()
    mockIsTenantDataEncryptionEnabled.mockReset()

    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)

    // Encryption enabled is the effective default (unset TENANT_DATA_ENCRYPTION
    // resolves to true), so the decrypted fallback path is the baseline.
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)

    const em = createEntityManagerStub(null)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn(() => em),
    })
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      orgId: 'org-1',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
    })
  })

  afterEach(() => jest.restoreAllMocks())

  function useFastPathMatch(fastMatch: Record<string, unknown>) {
    mockIsTenantDataEncryptionEnabled.mockReturnValue(false)
    const em = createEntityManagerStub(fastMatch)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn(() => em),
    })
    return em
  }

  const requestFor = (digits: string | null) =>
    new Request(
      `http://localhost/api/customers/people/check-phone${
        digits === null ? '' : `?digits=${encodeURIComponent(digits)}`
      }`,
    )

  it('matches a contact whose decrypted phone normalizes to the requested digits', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-1',
        displayName: 'Ada Lovelace',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-1', displayName: 'Ada Lovelace' },
    })
    expect(mockCreateRequestContainer).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        kind: 'person',
        deletedAt: null,
        primaryPhone: { $ne: null },
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-1'] },
      }),
      {
        limit: 500,
        orderBy: { createdAt: 'DESC' },
        fields: ['id', 'displayName', 'primaryPhone', 'tenantId', 'organizationId'],
      },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('rejects a selected organization outside the effective filter before a lookup', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: 'org-1', filterIds: ['org-2'],
    })
    const response = await GET(requestFor('9999'))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('narrows the candidate scan to every allowed organization', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: 'org-1',
      filterIds: ['org-1', 'org-2', 'org-3'],
    })
    mockFindWithDecryption.mockResolvedValueOnce([])

    const response = await GET(requestFor('9999'))

    expect(response.status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        organizationId: { $in: ['org-1', 'org-2', 'org-3'] },
      }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('matches an indexed encrypted contact beyond the newest 500 candidates', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const hash = hashPersonPhoneDigits('14155550148', 'org-1')
    const newer = Array.from({ length: 500 }, () => ({ primaryPhone: '+1 212 555 0100' }))
    const older = { id: 'older-person', displayName: 'Older Person', primaryPhone: '+1 415 555 0148' }
    mockFindWithDecryption.mockImplementation(
      async (_em, _entity, where, options) => where.primaryPhoneDigitsHash?.$in?.includes(hash)
        ? [older]
        : [...newer, older].slice(0, options.limit),
    )

    const response = await GET(requestFor('14155550148'))

    expect(await response.json()).toEqual({ match: { id: 'older-person', displayName: 'Older Person' } })
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        kind: 'person',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-1'] },
        primaryPhoneDigitsHash: { $in: [hash] },
      }),
      expect.objectContaining({ limit: 50, orderBy: { id: 'ASC' } }),
      expect.anything(),
    )
  })

  it('rejects a stale hit and checks the legacy window with an active lookup secret', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    mockFindWithDecryption
      .mockResolvedValueOnce([{ id: 'stale', primaryPhone: '5555' }])
      .mockResolvedValueOnce([{ id: 'legacy', primaryPhone: '14155550148', displayName: 'Legacy Person' }])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: 'legacy', displayName: 'Legacy Person' },
    })
    expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
      2, expect.anything(), expect.anything(), expect.not.objectContaining({ primaryPhoneDigitsHash: expect.anything() }),
      expect.objectContaining({ limit: 500, orderBy: { createdAt: 'DESC' } }), expect.anything(),
    )
  })

  it('finds an encrypted phone changed by an older writer that left a non-null stale digest', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const stalePerson = {
      id: 'mixed-version-person',
      primaryPhone: '+1 415 555 0148',
      primaryPhoneDigitsHash: hashPersonPhoneDigits('12125550100', 'org-1'),
      displayName: 'Mixed Version',
    }
    mockFindWithDecryption.mockImplementation(async (_em, _entity, where, options) => {
      const digest = where.primaryPhoneDigitsHash
      if (options.orderBy.createdAt || (digest?.$in && !digest.$in.includes(stalePerson.primaryPhoneDigitsHash))) return []
      return [stalePerson]
    })

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: stalePerson.id, displayName: stalePerson.displayName },
    })
    expect(mockFindWithDecryption).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({
        kind: 'person', deletedAt: null, tenantId: 'tenant-1', organizationId: { $in: ['org-1'] },
        primaryPhoneDigitsHash: { $ne: null },
      }),
      expect.objectContaining({ limit: 500, orderBy: { updatedAt: 'DESC', id: 'ASC' } }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(await (await GET(requestFor('12125550100'))).json()).toEqual({ match: null })
  })

  it('recovers a stale digest in the original creation-ordered window', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const person = { id: 'legacy-window', primaryPhone: '+1 415 555 0148', displayName: 'Legacy Window' }
    mockFindWithDecryption
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async (_em, _entity, where, options) =>
        !Object.hasOwn(where, 'primaryPhoneDigitsHash') && options.orderBy.createdAt === 'DESC' ? [person] : [],
      )

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: person.id, displayName: person.displayName },
    })
  })

  it('looks up current plaintext digits independently of the digest left by an older writer', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const person = { id: 'mixed-version-person', displayName: 'Mixed Version', primaryPhone: '+1 415 555 0148' }
    const em = useFastPathMatch(person)
    mockFindWithDecryption.mockResolvedValue([])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: person.id, displayName: person.displayName },
    })
    expect(em.queryBuilder.where).toHaveBeenCalledWith({
      kind: 'person', deletedAt: null, primaryPhone: { $ne: null },
      tenantId: 'tenant-1', organizationId: { $in: ['org-1'] },
    })
  })

  it('rechecks the index when a backfill indexes a contact between the initial lookup and legacy scan', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    mockFindWithDecryption
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'backfilled', primaryPhone: '14155550148', displayName: 'Backfilled Person' }])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: 'backfilled', displayName: 'Backfilled Person' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(3)
    expect(mockFindWithDecryption.mock.calls[2][2]).toEqual(mockFindWithDecryption.mock.calls[0][2])
  })

  it('pages indexed candidates until a verified phone is found', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const stale = Array.from({ length: 50 }, (_, index) => ({ id: `stale-${index}`, primaryPhone: '5555' }))
    mockFindWithDecryption
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce([{ id: 'current', primaryPhone: '14155550148', displayName: 'Current Person' }])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: 'current', displayName: 'Current Person' },
    })
    expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
      2, expect.anything(), expect.anything(), expect.objectContaining({ id: { $gt: 'stale-49' } }),
      expect.objectContaining({ limit: 50, orderBy: { id: 'ASC' } }), expect.anything(),
    )
  })

  it('includes the previous pepper for each permitted organization', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'previous-test-secret'
    const oldOrgOne = hashPersonPhoneDigits('14155550148', 'org-1')
    const oldOrgTwo = hashPersonPhoneDigits('14155550148', 'org-2')
    process.env.LOOKUP_HASH_OLD_PEPPER = process.env.LOOKUP_HASH_PEPPER
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({ selectedId: 'org-1', filterIds: ['org-1', 'org-2'] })
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'person', primaryPhone: '14155550148', displayName: 'Person' }])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: 'person', displayName: 'Person' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        organizationId: { $in: ['org-1', 'org-2'] },
        primaryPhoneDigitsHash: { $in: expect.arrayContaining([oldOrgOne, oldOrgTwo]) },
      }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('does not return an unreadable display name for a verified phone', async () => {
    const displayName = encryptWithAesGcm('Private Name', generateDek()).raw
    const primaryPhone = encryptWithAesGcm('14155550148', generateDek()).raw
    mockFindWithDecryption.mockResolvedValueOnce([
      { id: 'unreadable', primaryPhone, displayName },
      { id: 'person', primaryPhone: '14155550148', displayName },
    ])

    expect(await (await GET(requestFor('14155550148'))).json()).toEqual({
      match: { id: 'person', displayName: null },
    })
    expect(mockFindWithDecryption.mock.calls[0][2]).not.toHaveProperty('primaryPhoneDigitsHash')
  })

  it('runs the SQL fast path only when tenant data encryption is disabled', async () => {
    const em = useFastPathMatch({ id: 'person-9', displayName: 'Grace Hopper', primaryPhone: '14155550148' })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-9', displayName: 'Grace Hopper' },
    })
    expect(em.createQueryBuilder).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('skips the SQL probe and resolves through the decrypted scan while tenant data encryption is enabled', async () => {
    const em = createEntityManagerStub({ id: 'person-cipher', displayName: 'Ciphertext Row' })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn(() => em),
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-1',
        displayName: 'Ada Lovelace',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-1', displayName: 'Ada Lovelace' },
    })
    expect(em.createQueryBuilder).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('returns no match when neither the SQL path nor the decrypted scan matches', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-2',
        displayName: 'Grace Hopper',
        primaryPhone: '+1 212 555 0100',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('short-circuits malformed digit queries without querying or authenticating', async () => {
    const em = createEntityManagerStub(null)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: jest.fn(() => em),
    })

    const response = await GET(requestFor('123'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(em.createQueryBuilder).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated requests', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('returns no match when neither the resolved scope nor the actor org is usable', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: null,
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({})

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('denies non-super-admin principals with null tenantId before querying or decrypting (#2825)', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: null,
      orgId: 'org-1',
      userId: 'user-1',
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: 'org-1',
      filterIds: ['org-1'],
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('scopes cross-org callers strictly to their authorized organization without falling back to home auth.orgId', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'active-test-secret'
    const orgBHash = hashPersonPhoneDigits('14155550148', 'org-b')
    const orgAHash = hashPersonPhoneDigits('14155550148', 'org-a')
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-org-b',
        displayName: 'Org B Contact',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-org-b', displayName: 'Org B Contact' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-b'] },
        primaryPhoneDigitsHash: { $in: [orgBHash] },
      }),
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
    expect(mockFindWithDecryption.mock.calls[0][2].primaryPhoneDigitsHash.$in).not.toContain(orgAHash)
  })

  it('uses null decryptScope organizationId for multi-org restricted callers without falling back to home auth.orgId', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['org-b', 'org-c'],
      allowedIds: ['org-b', 'org-c'],
      tenantId: 'tenant-1',
    })
    mockFindWithDecryption.mockResolvedValueOnce([])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-b', 'org-c'] },
      }),
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  it.each([
    ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: ['org-b'], tenantId: 'tenant-1' }],
    ['empty allowedIds', { selectedId: null, filterIds: null, allowedIds: [], tenantId: 'tenant-1' }],
    ['empty filterIds and allowedIds', { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' }],
  ])('fails closed with null match on explicitly empty organization scope (%s) even when home auth.orgId is set', async (_label, scope) => {
    const em = useFastPathMatch({ id: 'person-home', displayName: 'Home Org Leak', primaryPhone: '14155550148' })
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope)

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(em.createQueryBuilder).not.toHaveBeenCalled()
  })

  it('fails closed with 422 and clears om_selected_org cookie when selectionRejected is true', async () => {
    const em = useFastPathMatch({ id: 'person-home', displayName: 'Home Org Leak', primaryPhone: '14155550148' })
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: 'Your selected organization is no longer available. Please re-select an organization and try again.',
      code: 'organization_selection_invalid',
    })
    expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(em.createQueryBuilder).not.toHaveBeenCalled()
  })

  it('fails closed with 403 without clearing om_selected_org when selectionRejected is caused by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('supports superadmin and tenant-wide all-organizations scope without organizationId restriction or home auth.orgId fallback', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'super-1',
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-org-z',
        displayName: 'Org Z Contact',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-org-z', displayName: 'Org Z Contact' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        kind: 'person',
        deletedAt: null,
        primaryPhone: { $ne: null },
        tenantId: 'tenant-1',
      },
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  it('fails closed when a non-superadmin receives an unresolved null-tenant all-null scope', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ match: null })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects a selected organization outside allowedIds before a lookup', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: 'org-1',
      filterIds: ['org-1', 'org-2'],
      allowedIds: ['org-2'],
      tenantId: 'tenant-1',
    })

    const response = await GET(requestFor('9999'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('intersects filterIds with allowedIds so unauthorized orgs are never queried', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['org-a', 'org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
    })
    mockFindWithDecryption.mockResolvedValueOnce([])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        organizationId: { $in: ['org-b'] },
      }),
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
  })

  it('rejects mismatched scope.tenantId for non-superadmin callers before querying', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-1',
      userId: 'user-1',
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: 'org-2',
      filterIds: ['org-2'],
      allowedIds: ['org-2'],
      tenantId: 'tenant-2',
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('fails closed with 403 without clearing om_selected_org when selectionRejected is combined with empty allowedIds', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'user-1',
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('scopes superadmin tenant override to scope.tenantId rather than home auth.tenantId', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'super-1',
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-2',
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-t2',
        displayName: 'Tenant 2 Contact',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-t2', displayName: 'Tenant 2 Contact' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        kind: 'person',
        deletedAt: null,
        primaryPhone: { $ne: null },
        tenantId: 'tenant-2',
      },
      expect.anything(),
      { tenantId: 'tenant-2', organizationId: null },
    )
  })

  it('supports non-superadmin tenant-wide all-organizations scope without home auth.orgId fallback', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-a',
      userId: 'admin-1',
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      {
        id: 'person-org-b',
        displayName: 'Org B Contact',
        primaryPhone: '+1 (415) 555-0148',
      },
    ])

    const response = await GET(requestFor('14155550148'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      match: { id: 'person-org-b', displayName: 'Org B Contact' },
    })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        kind: 'person',
        deletedAt: null,
        primaryPhone: { $ne: null },
        tenantId: 'tenant-1',
      },
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: null },
    )
  })
})
