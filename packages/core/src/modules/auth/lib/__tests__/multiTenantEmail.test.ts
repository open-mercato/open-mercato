/** @jest-environment node */
import {
  MAX_UNHINTED_STAFF_PASSWORD_CHECKS,
  MAX_UNHINTED_STAFF_RESET_TARGETS,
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
