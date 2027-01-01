import { invalidateStaffAuth } from '../staffAuthCache'
import { AuthService } from '../../services/authService'
import { RbacService } from '../../services/rbacService'
import { RoleAcl, Session, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { isAuthContextValid, resolveCanonicalStaffAuthContext } from '@open-mercato/core/modules/auth/lib/sessionIntegrity'
import { signJwt, verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const userId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const scopedTenantId = '44444444-4444-4444-8444-444444444444'
const scopedOrganizationId = '55555555-5555-4555-8555-555555555555'
const adminRoleId = '66666666-6666-4666-8666-666666666666'
const impostorRoleId = '77777777-7777-4777-8777-777777777777'
const sessionId = '88888888-8888-4888-8888-888888888888'

type MockStore = {
  tenant?: unknown
  user?: unknown
  userAcl?: unknown
  roleAcl?: unknown
  links?: unknown[]
}

function mockFindOneByEntity(store: MockStore & { session?: SessionLookupResult }) {
  findOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
    const entity = args[1]
    if (entity === Tenant) return 'tenant' in store ? store.tenant : { id: tenantId }
    if (entity === Session) return store.session ?? null
    if (entity === User) return store.user ?? null
    if (entity === UserAcl) return store.userAcl ?? null
    return null
  })
  findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => (
    entity === RoleAcl && store.roleAcl ? [store.roleAcl] : entity === UserRole ? store.links ?? [] : []
  ))
}

type SessionLookupResult =
  | { id: string; deletedAt: Date | null; expiresAt: Date; user?: { id: string } | string }
  | null

const validSession: SessionLookupResult = {
  id: sessionId,
  deletedAt: null,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  user: { id: userId },
}

describe('isAuthContextValid', () => {
  const em = {} as import('@mikro-orm/postgresql').EntityManager

  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryption.mockResolvedValue([])
    findOneWithDecryption.mockResolvedValue(null)
  })

  it('accepts a user that still exists in the same tenant and organization', async () => {
    mockFindOneByEntity({ session: validSession, user: { id: userId, tenantId, organizationId } })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(true)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      User,
      { id: userId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
  })

  it.each(['inactive', 'soft-deleted', 'missing'])('rejects an otherwise valid session for an %s tenant', async () => {
    mockFindOneByEntity({ session: validSession, user: { id: userId, tenantId, organizationId }, tenant: null })
    await expect(isAuthContextValid(em, {
      sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [],
    })).resolves.toBe(false)
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('returns canonical auth with roles refreshed from the database', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
      roleAcl: { isSuperAdmin: true },
      links: [
        { role: { id: adminRoleId, name: 'admin' } },
        { role: { id: impostorRoleId, name: 'superadmin' } },
      ],
    })

    await expect(
      resolveCanonicalStaffAuthContext(em, {
        sub: userId,
        sid: sessionId,
        tenantId,
        orgId: organizationId,
        roles: ['employee'],
      }),
    ).resolves.toEqual({
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId: organizationId,
      roles: ['admin', 'superadmin'],
      isSuperAdmin: true,
    })
  })

  it('does not elevate a user whose role is merely named "superadmin" without a RoleAcl flag', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
    })
    findWithDecryption.mockResolvedValue([
      { role: { id: impostorRoleId, name: 'Superadmin' } },
    ])

    await expect(
      resolveCanonicalStaffAuthContext(em, {
        sub: userId,
        sid: sessionId,
        tenantId,
        orgId: organizationId,
        roles: ['Superadmin'],
      }),
    ).resolves.toEqual({
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId: organizationId,
      roles: ['Superadmin'],
      isSuperAdmin: false,
    })
  })

  it('elevates a user whose role has UserAcl.isSuperAdmin flag set', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
      userAcl: { isSuperAdmin: true },
    })
    findWithDecryption.mockResolvedValue([
      { role: { id: adminRoleId, name: 'admin' } },
    ])

    await expect(
      resolveCanonicalStaffAuthContext(em, {
        sub: userId,
        sid: sessionId,
        tenantId,
        orgId: organizationId,
        roles: ['admin'],
      }),
    ).resolves.toEqual({
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId: organizationId,
      roles: ['admin'],
      isSuperAdmin: true,
    })
  })

  it.each(['userAcl', 'roleAcl'] as const)('keeps a finite %s out of the global staff auth context', async (grant) => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
      [grant]: { isSuperAdmin: true, organizationsJson: [organizationId] },
      links: [{ role: { id: adminRoleId, name: 'admin' } }],
    })

    await expect(resolveCanonicalStaffAuthContext(em, {
      sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [], isSuperAdmin: true,
    })).resolves.toMatchObject({ isSuperAdmin: false })
  })

  it.each(['userAcl', 'roleAcl'] as const)('keeps an empty-organization deny-all %s out of the global staff auth context', async (grant) => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
      [grant]: { isSuperAdmin: true, organizationsJson: [] },
      links: [{ role: { id: adminRoleId, name: 'admin' } }],
    })

    await expect(resolveCanonicalStaffAuthContext(em, {
      sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [], isSuperAdmin: true,
    })).resolves.toMatchObject({ isSuperAdmin: false })
  })

  it('rejects an auth context when the user no longer exists', async () => {
    mockFindOneByEntity({ session: validSession, user: null })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('rejects an auth context when the persisted tenant or organization changed', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId: scopedOrganizationId },
    })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('validates superadmin scoped sessions against actor scope, not selected scope', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId },
      roleAcl: { isSuperAdmin: true },
      links: [{ role: { id: adminRoleId, name: 'admin' } }],
    })

    await expect(
      isAuthContextValid(em, {
        sub: userId,
        sid: sessionId,
        tenantId: scopedTenantId,
        orgId: scopedOrganizationId,
        actorTenantId: tenantId,
        actorOrgId: organizationId,
        roles: ['admin'],
        isSuperAdmin: true,
      }),
    ).resolves.toBe(true)
  })

  it('rejects tokens without sid that are not flagged as legacy', async () => {
    await expect(
      isAuthContextValid(em, { sub: userId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)

    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects an unavailable actor tenant even when a superadmin selected an active tenant', async () => {
    mockFindOneByEntity({ session: validSession, user: { id: userId, tenantId, organizationId }, tenant: null })
    await expect(isAuthContextValid(em, {
      sub: userId,
      sid: sessionId,
      tenantId: scopedTenantId,
      orgId: scopedOrganizationId,
      actorTenantId: tenantId,
      actorOrgId: organizationId,
      roles: [],
      isSuperAdmin: true,
    })).resolves.toBe(false)
    expect(findOneWithDecryption).toHaveBeenCalledWith(em, Tenant,
      { id: tenantId, isActive: true, deletedAt: null }, { fields: ['id'], refresh: true })
  })

  it('accepts legacy tokens without sid when _legacyToken flag is set (grace period)', async () => {
    mockFindOneByEntity({ user: { id: userId, tenantId, organizationId } })

    await expect(
      isAuthContextValid(em, { sub: userId, tenantId, orgId: organizationId, roles: [], _legacyToken: true }),
    ).resolves.toBe(true)
  })

  it('rejects tokens whose referenced session has been deleted (logout/password reset)', async () => {
    findOneWithDecryption.mockResolvedValue(null)

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('rejects tokens whose session row exists but has already expired', async () => {
    const expiredSession: SessionLookupResult = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() - 1000),
      user: { id: userId },
    }
    findOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const entity = args[1]
      if (entity === Session) return expiredSession
      return null
    })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('binds the session lookup to the token subject', async () => {
    mockFindOneByEntity({ session: validSession, user: { id: userId, tenantId, organizationId } })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(true)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      Session,
      { id: sessionId, user: userId, deletedAt: null },
    )
  })

  it('rejects a live session that belongs to a different subject', async () => {
    const otherUserId = '99999999-9999-4999-8999-999999999999'
    const foreignSession: SessionLookupResult = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      user: { id: otherUserId },
    }
    mockFindOneByEntity({ session: foreignSession, user: { id: userId, tenantId, organizationId } })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('rejects a session whose user relation carries no resolvable id', async () => {
    const unboundSession = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    } as unknown as SessionLookupResult
    mockFindOneByEntity({ session: unboundSession, user: { id: userId, tenantId, organizationId } })

    await expect(
      isAuthContextValid(em, { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)
  })

  it('rejects tokens whose sid is not a valid uuid', async () => {
    await expect(
      isAuthContextValid(em, { sub: userId, sid: 'not-a-uuid', tenantId, orgId: organizationId, roles: [] }),
    ).resolves.toBe(false)

    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('issues the session and user lookups concurrently', async () => {
    const callOrder: string[] = []
    let releaseSession: (() => void) | undefined
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    findOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const entity = args[1]
      if (entity === Tenant) return { id: tenantId }
      if (entity === Session) {
        callOrder.push('session')
        await sessionGate
        return validSession
      }
      if (entity === User) {
        callOrder.push('user')
        return { id: userId, tenantId, organizationId }
      }
      return null
    })

    const pending = resolveCanonicalStaffAuthContext(em, {
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId: organizationId,
      roles: [],
    })

    // Both lookups are issued before the (still pending) session lookup resolves.
    expect(callOrder).toEqual(['session', 'user'])

    releaseSession?.()
    await expect(pending).resolves.toMatchObject({ sub: userId })
  })

  it('issues the role-link and user-acl lookups concurrently', async () => {
    const callOrder: string[] = []
    let releaseLinks: ((value: unknown[]) => void) | undefined
    const linksGate = new Promise<unknown[]>((resolve) => {
      releaseLinks = resolve
    })
    findOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const entity = args[1]
      if (entity === Tenant) return { id: tenantId }
      if (entity === Session) return validSession
      if (entity === User) return { id: userId, tenantId, organizationId }
      if (entity === UserAcl) {
        callOrder.push('userAcl')
        return null
      }
      return null
    })
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === RoleAcl) {
        callOrder.push('roleAcl')
        return []
      }
      callOrder.push('links')
      return linksGate
    })

    const pending = resolveCanonicalStaffAuthContext(em, {
      sub: userId,
      sid: sessionId,
      tenantId,
      orgId: organizationId,
      roles: [],
    })

    await new Promise((resolve) => setImmediate(resolve))

    // The user-acl lookup runs alongside the (still pending) role-link lookup, and
    // the role-acl lookup is deferred until the role links resolve.
    expect(callOrder).toContain('userAcl')
    expect(callOrder).not.toContain('roleAcl')

    releaseLinks?.([{ role: { id: adminRoleId, name: 'admin' } }])
    await pending

    expect(callOrder).toContain('roleAcl')
  })

  it('rejects a session credential bearing an obsolete login email', async () => {
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId, email: 'current@example.test' },
    })

    await expect(resolveCanonicalStaffAuthContext(em, {
      sub: userId, sid: sessionId, tenantId, orgId: organizationId, email: 'previous@example.test', roles: [],
    })).resolves.toBeNull()
  })

  it('checks the login email lookup hash when the persisted email is still encrypted', async () => {
    const email = 'current@example.test'
    const storedEmail = encryptWithAesGcm(email, generateDek()).value
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId, email: storedEmail, emailHash: computeEmailHash(email) },
    })
    const auth = { sub: userId, sid: sessionId, tenantId, orgId: organizationId, email, roles: [] }

    await expect(resolveCanonicalStaffAuthContext(em, auth)).resolves.toMatchObject({ sub: userId, email })
    await expect(resolveCanonicalStaffAuthContext(em, {
      ...auth, email: 'previous@example.test',
    })).resolves.toBeNull()
  })

  it('uses the canonical email once a normalized sign-in address is readable again', async () => {
    const email = 'Current@example.test'
    mockFindOneByEntity({
      session: validSession,
      user: { id: userId, tenantId, organizationId, email },
    })

    await expect(resolveCanonicalStaffAuthContext(em, {
      sub: userId, sid: sessionId, tenantId, orgId: organizationId, email: email.toLowerCase(), roles: [],
    })).resolves.toMatchObject({ sub: userId, email })
  })

  describe('a credential minted while the tenant key was unavailable', () => {
    const email = 'current@example.test'
    const storedEmail = encryptWithAesGcm(email, generateDek()).value
    const auth = { sub: userId, sid: sessionId, tenantId, orgId: organizationId, email: storedEmail, roles: [] }

    function emWithStoredEmail(stored: string | null) {
      const executeTakeFirst = jest.fn().mockResolvedValue(stored === null ? undefined : { email: stored })
      const query = { select: () => query, where: () => query, executeTakeFirst }
      const selectFrom = jest.fn(() => query)
      return {
        em: { getKysely: () => ({ selectFrom }) } as unknown as import('@mikro-orm/postgresql').EntityManager,
        selectFrom,
      }
    }

    it('stays valid while withholding the unreadable email', async () => {
      mockFindOneByEntity({
        session: validSession,
        user: { id: userId, tenantId, organizationId, email: storedEmail, emailHash: computeEmailHash(email) },
      })
      const { em: probeEm, selectFrom } = emWithStoredEmail(storedEmail)

      await expect(resolveCanonicalStaffAuthContext(probeEm, auth)).resolves.toMatchObject({ sub: userId, email: undefined })
      expect(selectFrom).not.toHaveBeenCalled()
    })

    it('stays valid once the key is back and carries the decrypted e-mail', async () => {
      mockFindOneByEntity({
        session: validSession,
        user: { id: userId, tenantId, organizationId, email, emailHash: computeEmailHash(email) },
      })
      const { em: probeEm, selectFrom } = emWithStoredEmail(storedEmail)

      await expect(resolveCanonicalStaffAuthContext(probeEm, auth)).resolves.toMatchObject({ sub: userId, email })
      expect(selectFrom).toHaveBeenCalledWith('users')
    })

    it('is rejected when the stored e-mail changed since it was minted', async () => {
      mockFindOneByEntity({
        session: validSession,
        user: { id: userId, tenantId, organizationId, email: 'renamed@example.test' },
      })
      const { em: probeEm } = emWithStoredEmail(encryptWithAesGcm('renamed@example.test', generateDek()).value)

      await expect(resolveCanonicalStaffAuthContext(probeEm, auth)).resolves.toBeNull()
    })

    it('is rejected when the user row cannot be read back', async () => {
      mockFindOneByEntity({
        session: validSession,
        user: { id: userId, tenantId, organizationId, email },
      })
      const { em: probeEm } = emWithStoredEmail(null)

      await expect(resolveCanonicalStaffAuthContext(probeEm, auth)).resolves.toBeNull()
    })
  })

  it.each([true, false])('honors the injected SSO session eligibility result (%s)', async (eligible) => {
    const user = { id: userId, tenantId, organizationId }
    const session = {
      ...validSession,
      ssoProvenance: { configId: organizationId, configUpdatedAt: 1 },
    }
    mockFindOneByEntity({ session, user })
    const isSessionEligible = jest.fn().mockResolvedValue(eligible)
    const auth = { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }

    const result = await resolveCanonicalStaffAuthContext(em, auth, () => ({ isSessionEligible }))

    expect(result).toEqual(eligible ? { ...auth, isSuperAdmin: false } : null)
    expect(isSessionEligible).toHaveBeenCalledWith(session, user)
    await expect(resolveCanonicalStaffAuthContext(em, auth)).resolves.toBeNull()
  })

  it('skips user integrity lookup for api key auth', async () => {
    await expect(
      isAuthContextValid(em, {
        sub: 'api_key:abc',
        tenantId,
        orgId: organizationId,
        isApiKey: true,
      }),
    ).resolves.toBe(true)

    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })
})

describe('staff legacy tokens across the migration window', () => {
  const em = {} as import('@mikro-orm/postgresql').EntityManager
  const originalJwtSecret = process.env.JWT_SECRET
  const originalGrace = process.env.JWT_LEGACY_GRACE_MINUTES
  const originalCutover = process.env.JWT_LEGACY_CUTOVER_AT
  const rawSecret = 'staff-legacy-window-test-secret'

  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryption.mockResolvedValue([])
    findOneWithDecryption.mockResolvedValue(null)
    process.env.JWT_SECRET = rawSecret
    process.env.JWT_LEGACY_GRACE_MINUTES = '60'
    process.env.JWT_LEGACY_CUTOVER_AT = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env.JWT_SECRET = originalJwtSecret
    if (originalGrace === undefined) delete process.env.JWT_LEGACY_GRACE_MINUTES
    else process.env.JWT_LEGACY_GRACE_MINUTES = originalGrace
    if (originalCutover === undefined) delete process.env.JWT_LEGACY_CUTOVER_AT
    else process.env.JWT_LEGACY_CUTOVER_AT = originalCutover
  })

  function signSessionlessLegacyToken(): string {
    // Pre-migration staff token: raw secret, no aud/iss, no sid. The long TTL keeps `exp` valid so
    // these assertions turn on the grace window rather than ordinary expiry.
    return signJwt({ sub: userId, tenantId, orgId: organizationId, roles: ['admin'] }, rawSecret, 30 * 24 * 3600)
  }

  it('accepts a sessionless legacy staff token inside the grace window', async () => {
    mockFindOneByEntity({ user: { id: userId, tenantId, organizationId } })
    const payload = verifyJwt(signSessionlessLegacyToken()) as Record<string, unknown> | null

    expect(payload).not.toBeNull()
    await expect(isAuthContextValid(em, payload as never)).resolves.toBe(true)
  })

  it('stops accepting the same token once its grace window has lapsed', async () => {
    mockFindOneByEntity({ user: { id: userId, tenantId, organizationId } })
    const token = signSessionlessLegacyToken()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000)

    // Verification now fails outright, so no auth context ever reaches the session-integrity
    // check — which is what makes a sessionless token unusable after the window.
    expect(verifyJwt(token)).toBeNull()
  })

  it('never lets a sessionless token in on a _legacyToken claim baked into the payload', async () => {
    mockFindOneByEntity({ user: { id: userId, tenantId, organizationId } })
    // Signed on the modern audience-derived path, so it is not a legacy token — the smuggled
    // claim must not survive verification and must not buy an exemption from the sid requirement.
    const token = signJwt({ sub: userId, tenantId, orgId: organizationId, roles: [], _legacyToken: true })
    const payload = verifyJwt(token) as Record<string, unknown> | null

    expect(payload).not.toBeNull()
    expect(payload?._legacyToken).toBeUndefined()
    await expect(isAuthContextValid(em, payload as never)).resolves.toBe(false)
  })
})

describe('canonical staff grants across requests (#2978)', () => {
  const previous = process.env.OM_STAFF_AUTH_TTL_MS
  const em = { nativeDelete: jest.fn() } as unknown as import('@mikro-orm/postgresql').EntityManager
  const claims = { sub: userId, sid: sessionId, tenantId, orgId: organizationId, roles: [] }
  const resolve = (token = 'first') => resolveCanonicalStaffAuthContext(em, claims, undefined, token)
  const fixture = {
    session: validSession,
    user: { id: userId, tenantId, organizationId },
    links: [{ role: { id: adminRoleId, name: 'admin' } }],
    roleAcl: { isSuperAdmin: true },
  }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.OM_STAFF_AUTH_TTL_MS = '1000'
    mockFindOneByEntity(fixture)
  })

  afterEach(() => {
    invalidateStaffAuth()
    jest.restoreAllMocks()
    if (previous === undefined) delete process.env.OM_STAFF_AUTH_TTL_MS
    else process.env.OM_STAFF_AUTH_TTL_MS = previous
  })

  it('reuses only grants, isolates tokens and expires without extending on hits', async () => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    const result = await resolve()
    result?.roles?.push('mutated')
    mockFindOneByEntity({ ...fixture, links: [] })
    clock.mockReturnValue(now + 999)
    expect(await resolve()).toMatchObject({ roles: ['admin'], isSuperAdmin: true })
    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(findOneWithDecryption.mock.calls.filter(([, entity]) => entity === UserAcl)).toHaveLength(1)
    expect(await resolve('second')).toMatchObject({ roles: [], isSuperAdmin: false })
    clock.mockReturnValue(now + 1000)
    expect(await resolve()).toMatchObject({ roles: [], isSuperAdmin: false })
  })

  it('keeps session, subject, expiry, SSO, tenant and user eligibility live on hits', async () => {
    expect(await resolve()).toBeTruthy()
    for (const change of [
      { session: null },
      { session: { ...validSession, user: impostorRoleId } },
      { session: { ...validSession, expiresAt: new Date(0) } },
      { session: { ...validSession, ssoProvenance: {} } },
      { tenant: null },
      { user: { ...fixture.user, isConfirmed: false } },
      { user: { ...fixture.user, organizationId: scopedOrganizationId } },
    ]) {
      mockFindOneByEntity({ ...fixture, ...change })
      expect(await resolve()).toBeNull()
    }
    mockFindOneByEntity(fixture)
    expect(await resolve()).toBeTruthy()
  })

  it.each(['0', '-1', 'invalid', ''])('disables caching for TTL %s', async (value) => {
    process.env.OM_STAFF_AUTH_TTL_MS = value
    await resolve()
    await resolve()
    expect(findWithDecryption).toHaveBeenCalledTimes(4)
  })

  it('bypasses legacy sessions and direct calls without a verified JWT', async () => {
    const legacy = { ...claims, sid: undefined, _legacyToken: true }
    for (const attempt of [1, 2]) {
      await resolveCanonicalStaffAuthContext(em, legacy, undefined, 'legacy')
      await resolveCanonicalStaffAuthContext(em, claims)
      expect(findWithDecryption).toHaveBeenCalledTimes(attempt * 4)
    }
  })

  it('drops cached grants on session purge and RBAC invalidation', async () => {
    const rbac = new RbacService(em)
    for (const invalidate of [
      () => new AuthService(em).deleteAllUserSessions(userId),
      () => rbac.invalidateUserCache(userId),
      () => rbac.invalidateTenantCache(tenantId),
    ]) {
      mockFindOneByEntity(fixture)
      expect((await resolve())?.roles).toEqual(['admin'])
      await invalidate()
      mockFindOneByEntity({ ...fixture, links: [] })
      expect((await resolve())?.roles).toEqual([])
      invalidateStaffAuth()
    }
  })
})
