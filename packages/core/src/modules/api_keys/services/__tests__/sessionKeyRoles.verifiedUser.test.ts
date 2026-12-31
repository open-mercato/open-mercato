import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerSessionOwnerEligibilityChecker,
  resetSessionOwnerEligibilityCheckersForTests,
} from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { ApiKey } from '../../data/entities'
import { resolveVerifiedSessionKeyUserId } from '../sessionKeyRoles'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const em = { name: 'session-user-em' } as unknown as EntityManager

function makeKey(overrides: Partial<ApiKey>): ApiKey {
  return Object.assign(new ApiKey(), {
    id: 'key-1', tenantId: 'tenant-1', organizationId: 'org-1', createdBy: 'creator-1', deletedAt: null,
    ...overrides,
  })
}

describe('resolveVerifiedSessionKeyUserId', () => {
  beforeEach(() => {
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    resetSessionOwnerEligibilityCheckersForTests()
  })

  afterEach(() => {
    resetSessionOwnerEligibilityCheckersForTests()
  })

  it('returns null for a regular key without looking up its creator', async () => {
    await expect(resolveVerifiedSessionKeyUserId(em, makeKey({}))).resolves.toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns the session user after verifying it as API-key authentication does', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    const key = makeKey({ sessionUserId: 'user-1', sessionTokenHash: 'hash' })

    await expect(resolveVerifiedSessionKeyUserId(em, key)).resolves.toBe('user-1')
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: 'user-1', deletedAt: null, isConfirmed: true, tenantId: 'tenant-1', organizationId: 'org-1' },
      { refresh: true },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('returns null when the session user is deleted, unconfirmed or outside the key scope', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)
    const key = makeKey({ sessionUserId: 'user-1', sessionTokenHash: 'hash' })
    await expect(resolveVerifiedSessionKeyUserId(em, key)).resolves.toBeNull()

    mockFindOneWithDecryption.mockResolvedValue({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-2' })
    await expect(resolveVerifiedSessionKeyUserId(em, key)).resolves.toBeNull()
  })

  it('returns null for a session-bound key that names no user', async () => {
    await expect(resolveVerifiedSessionKeyUserId(em, makeKey({ sessionTokenHash: 'hash' }))).resolves.toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
<<<<<<< HEAD
=======

  it('returns null when a registered session-owner eligibility checker rejects (e.g. SSO deactivation)', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    const checker = jest.fn(async () => false)
    registerSessionOwnerEligibilityChecker('sso', checker)

    const key = makeKey({ sessionUserId: 'user-1' })
    await expect(resolveVerifiedSessionKeyUserId(em, key)).resolves.toBeNull()
    expect(checker).toHaveBeenCalledWith(em, {
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('returns no roles for a session-bound key when an eligibility checker rejects, while preserving regular keys', async () => {
    const checker = jest.fn(async () => false)
    registerSessionOwnerEligibilityChecker('sso', checker)
    mockFindWithDecryption.mockResolvedValue([{ role: { id: 'role-1' } }])

    const sessionKey = makeKey({ sessionUserId: 'user-1', rolesJson: ['role-1'] })
    await expect(resolveApiKeyRoleIds(em, sessionKey, 'tenant-1')).resolves.toEqual([])
    expect(checker).toHaveBeenCalledWith(em, {
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()

    const regularKey = makeKey({ rolesJson: ['role-1'] })
    await expect(resolveApiKeyRoleIds(em, regularKey, 'tenant-1')).resolves.toEqual(['role-1'])

    await expect(resolveApiKeyRoleIds(em, sessionKey, 'tenant-1', { skipOwnerEligibilityCheck: true })).resolves.toEqual(['role-1'])
  })

  it('treats legacy sessionToken rows as session-bound and fails closed without sessionUserId', async () => {
    const legacyKey = makeKey({ sessionToken: 'sess_legacy', sessionUserId: null, rolesJson: ['role-1'] })
    expect(isSessionBoundApiKey(legacyKey)).toBe(true)
    await expect(resolveVerifiedSessionKeyUserId(em, legacyKey)).resolves.toBeNull()
    await expect(resolveApiKeyRoleIds(em, legacyKey, 'tenant-1')).resolves.toEqual([])
  })

  it('does not classify an actingUserId-only key as session-bound', async () => {
    const key = makeKey({ actingUserId: 'user-1', rolesJson: ['role-1', 'role-2'] })

    expect(isSessionBoundApiKey(key)).toBe(false)
    await expect(resolveVerifiedSessionKeyUserId(em, key)).resolves.toBeNull()
    await expect(resolveApiKeyRoleIds(em, key, 'tenant-1')).resolves.toEqual(['role-1', 'role-2'])
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
})
