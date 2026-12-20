const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AssistedSellingParticipant } from '../../data/entities'
import { resolveDisplayName, resolveOrBuildRepParticipant } from '../participants'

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
