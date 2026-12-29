const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AssistedSellingParticipant } from '../../data/entities'
import {
  loadActiveStaffUserIds,
  resolveDisplayName,
  resolveOrBuildBuyerParticipant,
  resolveOrBuildRepParticipant,
  resolveParticipantDisplayLabel,
  resolveStaffNames,
} from '../participants'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1', threadId: 'thread-1' }

function makeEm() {
  return {
    findOne: jest.fn(async () => {
      throw new Error('[internal] plain findOne must not be used')
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
  } as unknown as EntityManager
}

describe('resolveDisplayName', () => {
  it('returns the trimmed name, or null when blank or missing', () => {
    expect(resolveDisplayName({ name: '  Anna Rep  ' })).toBe('Anna Rep')
    expect(resolveDisplayName({ name: '   ' })).toBeNull()
    expect(resolveDisplayName({ name: null })).toBeNull()
    expect(resolveDisplayName(null)).toBeNull()
  })
})

describe('resolveOrBuildRepParticipant', () => {
  beforeEach(() => mockFindOneWithDecryption.mockReset())

  it('returns the existing rep participant read with findOneWithDecryption', async () => {
    const existing = { id: 'participant-1', actorType: 'rep', actorId: 'rep-1' }
    mockFindOneWithDecryption.mockResolvedValueOnce(existing)
    const em = makeEm()

    const result = await resolveOrBuildRepParticipant(em, scope, 'rep-1')

    expect(result).toEqual({ participant: existing, isNew: false })
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      AssistedSellingParticipant,
      { tenantId: 'tenant-1', organizationId: 'org-1', threadId: 'thread-1', actorType: 'rep', actorId: 'rep-1', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(em.create).not.toHaveBeenCalled()
  })

  it('builds a new participant with the decrypted user name, read within the tenant', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'rep-1', name: 'Rep One', email: 'rep1@example.com' })
    const em = makeEm()

    const { participant, isNew } = await resolveOrBuildRepParticipant(em, scope, 'rep-1')

    expect(isNew).toBe(true)
    expect(participant).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      threadId: 'thread-1',
      actorType: 'rep',
      actorId: 'rep-1',
      displayName: 'Rep One',
    })
    expect(participant.id).toEqual(expect.any(String))
    expect(mockFindOneWithDecryption).toHaveBeenLastCalledWith(
      em,
      User,
      { id: 'rep-1', tenantId: 'tenant-1', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it.each([
    ['a blank name', { id: 'rep-2', name: '  ', email: 'rep2@example.com' }],
    ['a missing name', { id: 'rep-2', name: null, email: 'rep2@example.com' }],
    ['an unknown user', null],
  ])('stores NULL for %s and never the e-mail or a label', async (_label, user) => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null).mockResolvedValueOnce(user)

    const { participant } = await resolveOrBuildRepParticipant(makeEm(), scope, 'rep-2')

    expect(participant.displayName).toBeNull()
    expect(JSON.stringify(participant)).not.toContain('@')
    expect(JSON.stringify(participant)).not.toContain('Rep"')
  })
})

describe('resolveOrBuildBuyerParticipant (§5.2)', () => {
  beforeEach(() => mockFindOneWithDecryption.mockReset())

  it.each([
    ['a guest', null],
    ['an identified buyer', 'customer-user-1'],
  ])('returns the existing participant of %s read with findOneWithDecryption', async (_label, customerUserId) => {
    const existing = { id: 'participant-2', actorType: 'buyer', actorId: customerUserId }
    mockFindOneWithDecryption.mockResolvedValueOnce(existing)
    const em = makeEm()

    const result = await resolveOrBuildBuyerParticipant(em, scope, customerUserId)

    expect(result).toEqual({ participant: existing, isNew: false })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      AssistedSellingParticipant,
      { tenantId: 'tenant-1', organizationId: 'org-1', threadId: 'thread-1', actorType: 'buyer', actorId: customerUserId, deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(em.create).not.toHaveBeenCalled()
  })

  it.each([
    ['a guest', null],
    ['an identified buyer', 'customer-user-1'],
  ])('builds a new participant for %s with no stored name or label', async (_label, customerUserId) => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const { participant, isNew } = await resolveOrBuildBuyerParticipant(makeEm(), scope, customerUserId)

    expect(isNew).toBe(true)
    expect(participant).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      threadId: 'thread-1',
      actorType: 'buyer',
      actorId: customerUserId,
      displayName: null,
    })
    expect(participant.id).toEqual(expect.any(String))
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
  })
})

describe('resolveParticipantDisplayLabel (§5.2, D-AS2b-1)', () => {
  const translate = (key: string, fallback?: string) => `${key}|${fallback}`
  const active = new Set(['rep-current'])

  it('returns the stored name when there is one', () => {
    expect(resolveParticipantDisplayLabel({ actorType: 'rep', actorId: 'rep-gone', displayName: ' Anna ' }, active, translate)).toBe('Anna')
  })

  it.each([
    ['a guest buyer', { actorType: 'buyer' as const, actorId: null, displayName: null }, 'assisted_selling.participants.roleLabel.guest|Guest'],
    ['an identified buyer', { actorType: 'buyer' as const, actorId: 'customer-user-1', displayName: null }, 'assisted_selling.participants.roleLabel.customer|Customer'],
    ['a rep whose user is deleted or gone', { actorType: 'rep' as const, actorId: 'rep-gone', displayName: null }, 'assisted_selling.participants.roleLabel.formerTeamMember|Former team member'],
    ['a current rep without a name', { actorType: 'rep' as const, actorId: 'rep-current', displayName: '  ' }, 'assisted_selling.participants.roleLabel.teamMember|Team member'],
  ])('labels %s', (_label, participant, expected) => {
    expect(resolveParticipantDisplayLabel(participant, active, translate)).toBe(expected)
  })
})

describe('staff user reads', () => {
  beforeEach(() => mockFindWithDecryption.mockReset())

  it('loadActiveStaffUserIds reads ids and deletedAt in one batch without a deletedAt filter', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([
      { id: 'rep-1', deletedAt: null },
      { id: 'rep-2', deletedAt: new Date('2026-12-20T00:00:00.000Z') },
    ])
    const em = makeEm()

    const active = await loadActiveStaffUserIds(em, 'tenant-1', ['rep-1', 'rep-2', 'rep-3', 'rep-1', null])

    expect([...active]).toEqual(['rep-1'])
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      User,
      { id: { $in: ['rep-1', 'rep-2', 'rep-3'] }, tenantId: 'tenant-1' },
      { fields: ['id', 'deletedAt'] },
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  it('resolveStaffNames reads only users that are not deleted and never the e-mail', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'rep-1', name: ' Rep One ' }, { id: 'rep-2', name: '' }])
    const em = makeEm()

    const names = await resolveStaffNames(em, { tenantId: 'tenant-1', organizationId: 'org-1' }, ['rep-1', 'rep-2'])

    expect(names).toEqual(new Map([['rep-1', 'Rep One'], ['rep-2', null]]))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      User,
      { id: { $in: ['rep-1', 'rep-2'] }, tenantId: 'tenant-1', deletedAt: null },
      { fields: ['id', 'name'] },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('reads nothing for an empty id list', async () => {
    expect(await loadActiveStaffUserIds(makeEm(), 'tenant-1', [null])).toEqual(new Set())
    expect(await resolveStaffNames(makeEm(), { tenantId: 'tenant-1', organizationId: null }, [])).toEqual(new Map())
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
