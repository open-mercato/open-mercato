/** @jest-environment node */
import {
  MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
  MAX_UNHINTED_STAFF_RESET_TARGETS,
  MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS,
  MAX_UNHINTED_STAFF_TENANT_LOOKUP_BATCH_SIZE,
  classifyStaffCandidatesByTenantActivity,
  isEligibleStaffPasswordLoginCandidate,
  isEligibleStaffResetTarget,
  resolveUnhintedStaffLoginCandidate,
  selectUnhintedStaffResetTargets,
  sortStaffUsersOldestFirst,
  type StaffLoginCandidateUser,
} from '@open-mercato/core/modules/auth/lib/multiTenantEmail'

function makeUser(overrides: Partial<StaffLoginCandidateUser> & { id: string }): StaffLoginCandidateUser {
  return {
    email: 'staff@example.com',
    passwordHash: 'stored-hash',
    tenantId: `tenant-${overrides.id}`,
    organizationId: `org-${overrides.id}`,
    isConfirmed: true,
    kind: 'human',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

describe('multiTenantEmail helpers', () => {
  describe('candidate eligibility', () => {
    it('excludes passwordless, deactivated, and non-human rows from password login candidates', () => {
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '1' }))).toBe(true)
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '2', passwordHash: null }))).toBe(false)
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '3', passwordHash: '   ' }))).toBe(false)
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '4', isConfirmed: false }))).toBe(false)
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '5', kind: 'agent' }))).toBe(false)
      expect(isEligibleStaffPasswordLoginCandidate(makeUser({ id: '6', kind: 'service' }))).toBe(false)
    })

    it('excludes deactivated and non-human rows from password reset targets while keeping invited users', () => {
      expect(isEligibleStaffResetTarget(makeUser({ id: '1' }))).toBe(true)
      expect(isEligibleStaffResetTarget(makeUser({ id: '2', passwordHash: null }))).toBe(true)
      expect(isEligibleStaffResetTarget(makeUser({ id: '3', isConfirmed: false }))).toBe(false)
      expect(isEligibleStaffResetTarget(makeUser({ id: '4', kind: 'agent' }))).toBe(false)
      expect(isEligibleStaffResetTarget(makeUser({ id: '5', kind: 'service' }))).toBe(false)
    })
  })

  describe('sortStaffUsersOldestFirst', () => {
    it('orders by createdAt ascending and then id ascending without mutating input', () => {
      const newer = makeUser({ id: 'b', createdAt: new Date('2026-06-02T00:00:00.000Z') })
      const olderB = makeUser({ id: 'b', createdAt: new Date('2026-01-01T00:00:00.000Z') })
      const olderA = makeUser({ id: 'a', createdAt: new Date('2026-01-01T00:00:00.000Z') })
      const input = [newer, olderB, olderA]

      const sorted = sortStaffUsersOldestFirst(input)

      expect(sorted).toEqual([olderA, olderB, newer])
      expect(input[0]).toBe(newer)
    })

    it('preserves input order when createdAt is absent on fixtures', () => {
      const first = makeUser({ id: 'z', createdAt: undefined as never })
      const second = makeUser({ id: 'a', createdAt: undefined as never })
      expect(sortStaffUsersOldestFirst([first, second])).toEqual([first, second])
    })
  })

  describe('resolveUnhintedStaffLoginCandidate', () => {
    it.each([0, 1, 2, MAX_UNHINTED_STAFF_PASSWORD_CHECKS, MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 3])(
      'runs exactly MAX_UNHINTED_STAFF_PASSWORD_CHECKS verifications when %i active accounts match',
      async (count) => {
        const users = Array.from({ length: count }, (_, i) => makeUser({
          id: `u-${i}`,
          createdAt: new Date(Date.UTC(2026, 0, i + 1)),
        }))
        const verifyPassword = jest.fn(async () => false)
        const isTenantActive = jest.fn(async () => true)

        const result = await resolveUnhintedStaffLoginCandidate({
          users,
          password: 'wrong',
          verifyPassword,
          isTenantActive,
        })

        expect(result.ok).toBe(false)
        expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
      },
    )

    it('resolves the unique matching account without short-circuiting padding checks', async () => {
      const victim = makeUser({ id: 'victim', passwordHash: 'h-victim', tenantId: 't-victim', createdAt: new Date('2026-01-01T00:00:00.000Z') })
      const other = makeUser({ id: 'other', passwordHash: 'h-other', tenantId: 't-other', createdAt: new Date('2026-01-02T00:00:00.000Z') })
      const verifyPassword = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'victim')
      const isTenantActive = jest.fn(async () => true)

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [victim, other],
        password: 'victim-password',
        verifyPassword,
        isTenantActive,
      })

      expect(result).toMatchObject({ ok: true, user: victim })
      expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
      expect(verifyPassword).toHaveBeenNthCalledWith(1, victim, 'victim-password')
      expect(verifyPassword).toHaveBeenNthCalledWith(2, other, 'victim-password')
      expect(verifyPassword).toHaveBeenNthCalledWith(3, null, 'victim-password')
    })

    it('does not let passwordless or deactivated rows consume check slots', async () => {
      const invitedRows = Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 2 }, (_, i) =>
        makeUser({ id: `inv-${i}`, passwordHash: null, createdAt: new Date(Date.UTC(2025, 0, i + 1)) }),
      )
      const deactivatedRows = Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 2 }, (_, i) =>
        makeUser({ id: `off-${i}`, isConfirmed: false, createdAt: new Date(Date.UTC(2025, 1, i + 1)) }),
      )
      const victim = makeUser({ id: 'victim', createdAt: new Date(Date.UTC(2026, 0, 1)) })
      const verifyPassword = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'victim')

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [...invitedRows, ...deactivatedRows, victim],
        password: 'secret',
        verifyPassword,
        isTenantActive: async () => true,
      })

      expect(result).toMatchObject({ ok: true, user: victim })
      expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
      expect(verifyPassword).toHaveBeenNthCalledWith(1, victim, 'secret')
    })

    it('rejects ambiguous same-password matches across two active tenants', async () => {
      const userA = makeUser({ id: 'a', tenantId: 't-a' })
      const userB = makeUser({ id: 'b', tenantId: 't-b' })

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [userA, userB],
        password: 'shared-password',
        verifyPassword: async (u) => u !== null,
        isTenantActive: async () => true,
      })

      expect(result).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
    })

    it('ignores a matching account in an inactive tenant when another matching account is in an active tenant', async () => {
      const activeUser = makeUser({ id: 'active', tenantId: 't-active' })
      const inactiveTenantUser = makeUser({ id: 'inactive', tenantId: 't-inactive' })

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [inactiveTenantUser, activeUser],
        password: 'shared-password',
        verifyPassword: async (u) => u !== null,
        isTenantActive: async (tenantId) => tenantId === 't-active',
      })

      expect(result).toMatchObject({ ok: true, user: activeUser })
    })

    it('keeps the oldest victim account reachable even when newer colliding rows exceed the cap', async () => {
      const victim = makeUser({ id: 'victim', createdAt: new Date('2025-01-01T00:00:00.000Z') })
      const attackerRows = Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS + 4 }, (_, i) =>
        makeUser({ id: `atk-${i}`, createdAt: new Date(Date.UTC(2026, 6, i + 1)) }),
      )
      const verifyPassword = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'victim')

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [...attackerRows, victim],
        password: 'victim-password',
        verifyPassword,
        isTenantActive: async () => true,
      })

      expect(result).toMatchObject({ ok: true, user: victim })
      expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    })

    it('prioritizes active tenants ahead of inactive tenants when eligible rows exceed the cap', async () => {
      const inactiveRows = Array.from({ length: MAX_UNHINTED_STAFF_PASSWORD_CHECKS }, (_, i) =>
        makeUser({
          id: `inactive-${i}`,
          tenantId: `tenant-inactive-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, i + 1)),
        }),
      )
      const activeVictim = makeUser({
        id: 'active-victim',
        tenantId: 'tenant-active',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })
      const verifyPassword = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'active-victim')

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [...inactiveRows, activeVictim],
        password: 'victim-password',
        verifyPassword,
        isTenantActive: async (tid) => tid === 'tenant-active',
      })

      expect(result).toMatchObject({ ok: true, user: activeVictim })
      expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    })

    it('bulk-resolves many inactive tenants in one lookup instead of serializing per-tenant DB round trips', async () => {
      const inactiveRows = Array.from({ length: 50 }, (_, i) =>
        makeUser({
          id: `inactive-${i}`,
          tenantId: `tenant-inactive-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, i + 1)),
        }),
      )
      const activeVictim = makeUser({
        id: 'active-victim',
        tenantId: 'tenant-active',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })
      const verifyPassword = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'active-victim')
      const isTenantActive = jest.fn(async (tid: string | null | undefined) => tid === 'tenant-active')
      const resolveActiveTenantIds = jest.fn(async (ids: readonly string[]) => (
        new Set(ids.filter((id) => id === 'tenant-active'))
      ))

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [...inactiveRows, activeVictim],
        password: 'victim-password',
        verifyPassword,
        isTenantActive,
        resolveActiveTenantIds,
      })

      expect(result).toMatchObject({ ok: true, user: activeVictim })
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(1)
      expect(resolveActiveTenantIds.mock.calls[0]?.[0]).toHaveLength(51)
      expect(isTenantActive).not.toHaveBeenCalled()
      expect(verifyPassword).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    })

    it('chunks bulk tenant resolution across batches and bounds total distinct lookups', async () => {
      const inactiveRows = Array.from({ length: MAX_UNHINTED_STAFF_TENANT_LOOKUP_BATCH_SIZE + 10 }, (_, i) =>
        makeUser({
          id: `inactive-${i}`,
          tenantId: `tenant-inactive-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
        }),
      )
      const activeVictim = makeUser({
        id: 'active-victim',
        tenantId: 'tenant-active',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })
      const resolveActiveTenantIds = jest.fn(async (ids: readonly string[]) => (
        new Set(ids.filter((id) => id === 'tenant-active'))
      ))

      const found = await resolveUnhintedStaffLoginCandidate({
        users: [...inactiveRows, activeVictim],
        password: 'victim-password',
        verifyPassword: async (u) => u?.id === 'active-victim',
        isTenantActive: async () => false,
        resolveActiveTenantIds,
      })
      expect(found).toMatchObject({ ok: true, user: activeVictim })
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(2)

      // Respects explicit hard cap when collisions exceed maxTenantLookups.
      resolveActiveTenantIds.mockClear()
      const capped = await resolveUnhintedStaffLoginCandidate({
        users: [...inactiveRows, activeVictim],
        password: 'victim-password',
        verifyPassword: async (u) => u?.id === 'active-victim',
        isTenantActive: async () => false,
        resolveActiveTenantIds,
        maxTenantLookups: 30,
      })
      expect(capped).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(1)
      expect(resolveActiveTenantIds.mock.calls[0]?.[0]).toHaveLength(30)
    })

    it('caps serial tenant lookups when resolveActiveTenantIds is omitted', async () => {
      const inactiveRows = Array.from({ length: MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS + 20 }, (_, i) =>
        makeUser({
          id: `inactive-${i}`,
          tenantId: `tenant-inactive-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
        }),
      )
      const isTenantActive = jest.fn(async () => false)

      const result = await resolveUnhintedStaffLoginCandidate({
        users: inactiveRows,
        password: 'wrong',
        verifyPassword: async () => false,
        isTenantActive,
      })

      expect(result).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
      expect(isTenantActive).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_SERIAL_TENANT_LOOKUPS)
    })

    it('handles batch lookup errors via onLookupError without crashing, poisoning cache, or re-querying failed IDs', async () => {
      const tenantActiveCache = new Map<string, boolean>()
      const candidates = [
        makeUser({ id: 'u-1', tenantId: 't-fail' }),
        makeUser({ id: 'u-2', tenantId: 't-fail-2' }),
        makeUser({ id: 'u-3', tenantId: 't-fail' }),
        makeUser({ id: 'u-4', tenantId: 't-ok' }),
      ]
      const onLookupError = jest.fn()
      const resolveActiveTenantIds = jest.fn(async (ids: readonly string[]) => {
        if (ids.includes('t-fail')) throw new Error('db timeout')
        return new Set(ids.filter((id) => id === 't-ok'))
      })
      const { activeCandidates, inactiveCandidates } = await classifyStaffCandidatesByTenantActivity({
        candidates,
        targetActiveCount: 2,
        batchSize: 2,
        isTenantActive: async () => false,
        resolveActiveTenantIds,
        tenantActiveCache,
        onLookupError,
      })

      expect(onLookupError).toHaveBeenCalledTimes(1)
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(2)
      expect(resolveActiveTenantIds).toHaveBeenNthCalledWith(1, ['t-fail', 't-fail-2'])
      expect(resolveActiveTenantIds).toHaveBeenNthCalledWith(2, ['t-ok'])
      expect(tenantActiveCache.has('t-fail')).toBe(false)
      expect(tenantActiveCache.get('t-ok')).toBe(true)
      expect(activeCandidates.map((u) => u.id)).toEqual(['u-4'])
      expect(inactiveCandidates.map((u) => u.id)).toEqual(['u-1', 'u-2', 'u-3'])
    })

    it('routes trailing size-1 batches through resolveActiveTenantIds at the exact batch boundary', async () => {
      const inactiveRows = Array.from({ length: MAX_UNHINTED_STAFF_TENANT_LOOKUP_BATCH_SIZE }, (_, i) =>
        makeUser({
          id: `inactive-${i}`,
          tenantId: `tenant-inactive-${i}`,
          createdAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
        }),
      )
      const activeVictim = makeUser({
        id: 'active-victim',
        tenantId: 'tenant-active',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })
      const isTenantActive = jest.fn(async () => false)
      const resolveActiveTenantIds = jest.fn(async (ids: readonly string[]) => (
        new Set(ids.filter((id) => id === 'tenant-active'))
      ))

      const found = await resolveUnhintedStaffLoginCandidate({
        users: [...inactiveRows, activeVictim],
        password: 'victim-password',
        verifyPassword: async (u) => u?.id === 'active-victim',
        isTenantActive,
        resolveActiveTenantIds,
      })

      expect(found).toMatchObject({ ok: true, user: activeVictim })
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(2)
      expect(resolveActiveTenantIds).toHaveBeenNthCalledWith(2, ['tenant-active'])
      expect(isTenantActive).not.toHaveBeenCalled()
    })

    it('deduplicates many rows sharing one inactive tenant and stops early once targetActiveCount is satisfied', async () => {
      const sharedInactive = Array.from({ length: 1_050 }, (_, i) =>
        makeUser({ id: `dup-${i}`, tenantId: 'shared-inactive' }),
      )
      const batch1Active = Array.from({ length: 2 }, (_, i) =>
        makeUser({ id: `active-1-${i}`, tenantId: `t-active-1-${i}` }),
      )
      const batch2Active = Array.from({ length: 3 }, (_, i) =>
        makeUser({ id: `active-2-${i}`, tenantId: `t-active-2-${i}` }),
      )
      const trailing = Array.from({ length: 10 }, (_, i) =>
        makeUser({ id: `trailing-${i}`, tenantId: `t-trailing-${i}` }),
      )
      const resolveActiveTenantIds = jest.fn(async (ids: readonly string[]) => (
        new Set(ids.filter((id) => id.startsWith('t-active-')))
      ))

      const { activeCandidates } = await classifyStaffCandidatesByTenantActivity({
        candidates: [...sharedInactive, ...batch1Active, ...batch2Active, ...trailing],
        targetActiveCount: 5,
        batchSize: 3,
        isTenantActive: async () => false,
        resolveActiveTenantIds,
      })

      expect(activeCandidates).toHaveLength(5)
      expect(resolveActiveTenantIds).toHaveBeenCalledTimes(2)
      expect(resolveActiveTenantIds.mock.calls.flatMap((c) => c[0])).not.toContain('t-trailing-0')
    })

    it('memoizes repeated null-tenant and serial errors under onLookupError and handles empty/whitespace tenant IDs', async () => {
      const nullErrors = jest.fn()
      const nullLookup = jest.fn(async (tid: string | null | undefined) => {
        if (tid === null || tid === 't-err') throw new Error('boom')
        return tid === 't-good'
      })
      const candidates = [
        makeUser({ id: 'n-1', tenantId: null }),
        makeUser({ id: 'n-2', tenantId: null }),
        makeUser({ id: 'e-1', tenantId: '' }),
        makeUser({ id: 'e-2', tenantId: '   ' }),
        makeUser({ id: 'f-1', tenantId: 't-err' }),
        makeUser({ id: 'f-2', tenantId: 't-err' }),
        makeUser({ id: 'g-1', tenantId: '  t-good  ' }),
      ]

      const { activeCandidates, inactiveCandidates } = await classifyStaffCandidatesByTenantActivity({
        candidates,
        targetActiveCount: 5,
        isTenantActive: nullLookup,
        onLookupError: nullErrors,
      })

      expect(nullErrors).toHaveBeenCalledTimes(2)
      expect(nullLookup).toHaveBeenCalledTimes(3)
      expect(nullLookup).toHaveBeenCalledWith('t-good')
      expect(activeCandidates.map((u) => u.id)).toEqual(['g-1'])
      expect(inactiveCandidates.map((u) => u.id)).toEqual(['n-1', 'n-2', 'e-1', 'e-2', 'f-1', 'f-2'])
    })

    it('does not leak cross-tenant audit attribution on wrong password when a second deactivated or invited row exists', async () => {
      const activeA = makeUser({ id: 'a', tenantId: 'tenant-a' })
      const deactivatedB = makeUser({ id: 'b', tenantId: 'tenant-b', isConfirmed: false })
      const invitedB = makeUser({ id: 'c', tenantId: 'tenant-c', passwordHash: null })

      const withDeactivated = await resolveUnhintedStaffLoginCandidate({
        users: [activeA, deactivatedB],
        password: 'wrong',
        verifyPassword: async () => false,
        isTenantActive: async () => true,
      })
      const withInvited = await resolveUnhintedStaffLoginCandidate({
        users: [activeA, invitedB],
        password: 'wrong',
        verifyPassword: async () => false,
        isTenantActive: async () => true,
      })

      expect(withDeactivated).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
      expect(withInvited).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
    })

    it('does not attribute account_deactivated to a non-human agent principal', async () => {
      const agent = makeUser({ id: 'agent-1', kind: 'agent', isConfirmed: false, passwordHash: null })

      const result = await resolveUnhintedStaffLoginCandidate({
        users: [agent],
        password: 'any',
        verifyPassword: async () => false,
        isTenantActive: async () => true,
      })

      expect(result).toEqual({ ok: false, auditUser: null, reason: 'invalid_credentials' })
    })

    it('supports unpadded checks when padToMaxChecks is false and falls back cleanly on NaN maxChecks', async () => {
      const user = makeUser({ id: 'u-1' })
      const verifyUnpadded = jest.fn(async (u: StaffLoginCandidateUser | null) => u?.id === 'u-1')
      const unpadded = await resolveUnhintedStaffLoginCandidate({
        users: [user],
        password: 'secret',
        verifyPassword: verifyUnpadded,
        isTenantActive: async () => true,
        padToMaxChecks: false,
      })
      expect(unpadded).toMatchObject({ ok: true, user })
      expect(verifyUnpadded).toHaveBeenCalledTimes(1)

      const verifyFallback = jest.fn(async () => false)
      await resolveUnhintedStaffLoginCandidate({
        users: [],
        password: 'secret',
        verifyPassword: verifyFallback,
        isTenantActive: async () => true,
        maxChecks: Number.NaN,
      })
      expect(verifyFallback).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_PASSWORD_CHECKS)
    })

    it('runs equalizeTenantLookupId only when no non-null tenant lookup occurred and preserves tenantless login (#13969)', async () => {
      const sentinel = '00000000-0000-0000-0000-000000000000'

      const unknownLookup = jest.fn(async () => false)
      await resolveUnhintedStaffLoginCandidate({
        users: [],
        password: 'secret',
        verifyPassword: async () => false,
        isTenantActive: unknownLookup,
        equalizeTenantLookupId: sentinel,
      })
      expect(unknownLookup).toHaveBeenCalledTimes(1)
      expect(unknownLookup).toHaveBeenCalledWith(sentinel)

      const matchedLookup = jest.fn(async (id: string | null | undefined) => id === 'tenant-a')
      const matchedUser = makeUser({ id: 'u-1', tenantId: 'tenant-a' })
      const matchedResult = await resolveUnhintedStaffLoginCandidate({
        users: [matchedUser],
        password: 'secret',
        verifyPassword: async (u) => u?.id === 'u-1',
        isTenantActive: matchedLookup,
        equalizeTenantLookupId: sentinel,
      })
      expect(matchedResult).toMatchObject({ ok: true, user: matchedUser })
      expect(matchedLookup).toHaveBeenCalledTimes(1)
      expect(matchedLookup).toHaveBeenCalledWith('tenant-a')

      const tenantlessLookup = jest.fn(async (id: string | null | undefined) => id == null)
      const tenantlessUser = makeUser({ id: 'u-root', tenantId: null })
      const tenantlessResult = await resolveUnhintedStaffLoginCandidate({
        users: [tenantlessUser],
        password: 'secret',
        verifyPassword: async (u) => u?.id === 'u-root',
        isTenantActive: tenantlessLookup,
        equalizeTenantLookupId: sentinel,
      })
      expect(tenantlessResult).toMatchObject({ ok: true, user: tenantlessUser })
      expect(tenantlessLookup).toHaveBeenCalledWith(sentinel)
    })
  })

  describe('selectUnhintedStaffResetTargets', () => {
    it('filters out deactivated/non-human accounts, deduplicates, and bounds oldest-first', () => {
      const oldest = makeUser({ id: 'u-0', createdAt: new Date('2025-01-01T00:00:00.000Z') })
      const deactivated = makeUser({ id: 'u-off', isConfirmed: false, createdAt: new Date('2024-01-01T00:00:00.000Z') })
      const agent = makeUser({ id: 'u-agent', kind: 'agent', createdAt: new Date('2024-01-02T00:00:00.000Z') })
      const extras = Array.from({ length: MAX_UNHINTED_STAFF_RESET_TARGETS + 2 }, (_, i) =>
        makeUser({ id: `u-${i + 1}`, createdAt: new Date(Date.UTC(2026, 0, i + 1)) }),
      )

      const selected = selectUnhintedStaffResetTargets([deactivated, agent, ...extras, oldest, oldest])

      expect(selected).toHaveLength(MAX_UNHINTED_STAFF_RESET_TARGETS)
      expect(selected[0]).toBe(oldest)
      expect(selected.map((u) => u.id)).not.toContain('u-off')
      expect(selected.map((u) => u.id)).not.toContain('u-agent')
    })
  })
})
