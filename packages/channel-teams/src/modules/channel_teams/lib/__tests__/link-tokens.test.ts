import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  LINK_TOKEN_TTL_MS,
  confirmLinkToken,
  findUsableLink,
  hashLinkToken,
  isWellFormedLinkToken,
  issueLinkToken,
  linkTokenHashMatches,
  type TeamsUserLinkCreate,
} from '../link-tokens'
import { createInMemoryLinkRepo } from './in-memory-link-repo'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_A2 = 'abababab-abab-4bab-8bab-abababababab'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_1 = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1'
const USER_2 = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2'
const NOW = new Date('2026-12-02T12:00:00.000Z')

function pendingRow(overrides: Partial<TeamsUserLinkCreate> = {}) {
  const issued = issueLinkToken(NOW)
  const data: TeamsUserLinkCreate = {
    tenantId: TENANT_A,
    organizationId: ORG_A,
    userId: null,
    status: 'pending',
    teamsTenantId: 'entra',
    aadObjectId: 'aad-1',
    teamsUserId: '29:user-1',
    conversationId: 'a:conv-1',
    serviceUrl: 'https://smba.trafficmanager.net/emea',
    displayName: 'Ada Lovelace',
    linkTokenHash: issued.hash,
    linkTokenExpiresAt: issued.expiresAt,
    ...overrides,
  }
  return { data, token: issued.token }
}

describe('link token primitives', () => {
  it('issues a 32-byte base64url token, stores only its sha256 and expires after 30 minutes', () => {
    const issued = issueLinkToken(NOW)
    expect(isWellFormedLinkToken(issued.token)).toBe(true)
    expect(issued.hash).toBe(hashLinkToken(issued.token))
    expect(issued.hash).not.toContain(issued.token)
    expect(issued.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(issued.expiresAt.getTime() - NOW.getTime()).toBe(LINK_TOKEN_TTL_MS)
    expect(LINK_TOKEN_TTL_MS).toBe(30 * 60 * 1000)
    expect(issueLinkToken(NOW).token).not.toBe(issued.token)
  })

  it('compares hashes in constant time and rejects garbage', () => {
    const issued = issueLinkToken(NOW)
    expect(linkTokenHashMatches(issued.hash, issued.token)).toBe(true)
    expect(linkTokenHashMatches(issued.hash, issueLinkToken(NOW).token)).toBe(false)
    expect(linkTokenHashMatches(null, issued.token)).toBe(false)
    expect(linkTokenHashMatches('not-hex', issued.token)).toBe(false)
  })

  it('rejects malformed tokens before any lookup', async () => {
    const { repo } = createInMemoryLinkRepo()
    const spy = jest.spyOn(repo, 'findByTokenHash')
    for (const token of [undefined, '', 'short', 'x'.repeat(44), 'a'.repeat(42) + '=', 42]) {
      expect(await findUsableLink(repo, { tenantId: TENANT_A, organizationId: ORG_A }, token, NOW)).toBeNull()
    }
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('confirmLinkToken', () => {
  it('binds the pending link to the caller and makes the token single use (replay -> not_found)', async () => {
    const { repo, rows } = createInMemoryLinkRepo()
    const { data, token } = pendingRow()
    await repo.create(data)
    const scope = { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }

    const first = await confirmLinkToken(repo, scope, token, { now: NOW })
    expect(first.ok).toBe(true)
    expect(rows[0]).toMatchObject({ userId: USER_1, status: 'active', linkTokenHash: null, linkTokenExpiresAt: null })
    expect(rows[0].linkedAt).toEqual(NOW)

    expect(await confirmLinkToken(repo, scope, token, { now: NOW })).toEqual({ ok: false, reason: 'not_found' })
    expect(await confirmLinkToken(repo, { ...scope, userId: USER_2 }, token, { now: NOW })).toEqual({
      ok: false,
      reason: 'not_found',
    })
  })

  it('rejects an expired token', async () => {
    const { repo } = createInMemoryLinkRepo()
    const { data, token } = pendingRow()
    await repo.create(data)
    const later = new Date(NOW.getTime() + LINK_TOKEN_TTL_MS)
    expect(await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: later }))
      .toEqual({ ok: false, reason: 'not_found' })
  })

  it('never resolves a token from tenant A for a caller in tenant B or another organization', async () => {
    const { repo, rows } = createInMemoryLinkRepo()
    const { data, token } = pendingRow()
    await repo.create(data)
    for (const scope of [
      { tenantId: TENANT_B, organizationId: ORG_B, userId: USER_2 },
      { tenantId: TENANT_B, organizationId: ORG_A, userId: USER_2 },
      { tenantId: TENANT_A, organizationId: ORG_A2, userId: USER_2 },
    ]) {
      expect(await confirmLinkToken(repo, scope, token, { now: NOW })).toEqual({ ok: false, reason: 'not_found' })
      expect(await findUsableLink(repo, scope, token, NOW)).toBeNull()
    }
    expect(rows[0]).toMatchObject({ status: 'pending', userId: null })
  })

  it('rejects a token whose link is not pending (e.g. uninstalled meanwhile)', async () => {
    const { repo } = createInMemoryLinkRepo()
    const { data, token } = pendingRow({ status: 'uninstalled' })
    await repo.create(data)
    expect((await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW })).ok)
      .toBe(false)
  })

  it('returns conflict when the Teams account is already bound to another OM user', async () => {
    const { repo } = createInMemoryLinkRepo()
    const { data, token } = pendingRow({ userId: USER_2 })
    await repo.create(data)
    expect(await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW }))
      .toEqual({ ok: false, reason: 'conflict' })
  })

  it('keeps one active link per user: the caller\'s previous link is soft-deleted on relink', async () => {
    const { repo, rows } = createInMemoryLinkRepo()
    await repo.create(pendingRow({ aadObjectId: 'aad-old', userId: USER_1, status: 'active', linkTokenHash: null, linkTokenExpiresAt: null }).data)
    const { data, token } = pendingRow({ aadObjectId: 'aad-new' })
    await repo.create(data)

    const result = await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW })
    expect(result.ok).toBe(true)
    const live = rows.filter((row) => !row.deletedAt)
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ aadObjectId: 'aad-new', userId: USER_1, status: 'active' })
  })

  it('treats a lost claim race as not_found (single use under concurrency)', async () => {
    const { repo } = createInMemoryLinkRepo({ loseClaimRace: true })
    const { data, token } = pendingRow()
    await repo.create(data)
    expect(await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW }))
      .toEqual({ ok: false, reason: 'not_found' })
  })

  it('honours the optimistic-lock header: stale version -> 409 and nothing changes', async () => {
    const { repo, rows } = createInMemoryLinkRepo()
    const { data, token } = pendingRow()
    await repo.create(data)
    const stale = new Request('http://localhost/api/channel_teams/link/confirm', {
      method: 'POST',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' },
    })
    const lock = (request: Request) => (link: { id: string; updatedAt: Date }) =>
      enforceCommandOptimisticLock({ resourceKind: 'channel_teams.user_link', resourceId: link.id, current: link.updatedAt, request, envValue: 'all' })

    await expect(
      confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW, beforeClaim: lock(stale) }),
    ).rejects.toBeInstanceOf(CrudHttpError)
    expect(rows[0]).toMatchObject({ status: 'pending', userId: null })

    const fresh = new Request('http://localhost/x', {
      method: 'POST',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: rows[0].updatedAt.toISOString() },
    })
    const ok = await confirmLinkToken(repo, { tenantId: TENANT_A, organizationId: ORG_A, userId: USER_1 }, token, { now: NOW, beforeClaim: lock(fresh) })
    expect(ok.ok).toBe(true)
  })
})
