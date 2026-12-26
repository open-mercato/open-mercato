import { withOnetimeApiKey } from '../apiKeyService'

describe('withOnetimeApiKey — expiry guard', () => {
  let createdInput: Record<string, unknown> | null = null
  let createdRecord: Record<string, unknown> | null = null

  const flushSpy = jest.fn(async () => undefined)
  const persistSpy = jest.fn((_entity: unknown) => ({ flush: flushSpy }))
  const removeSpy = jest.fn((_entity: unknown) => ({ flush: flushSpy }))
  const mockEm: any = {
    create: jest.fn((_Entity: unknown, data: Record<string, unknown>) => {
      createdInput = data
      createdRecord = { id: 'key-1', ...data, deletedAt: null }
      return createdRecord
    }),
    persist: persistSpy,
    remove: removeSpy,
    find: jest.fn(async (_entity: unknown, _where: unknown, options?: { lockMode?: unknown }) => (
      options?.lockMode && createdRecord ? [createdRecord] : []
    )),
    findOne: jest.fn(async () => createdRecord),
    flush: flushSpy,
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => false),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    createdInput = null
    createdRecord = null
  })

  it('caps expiresAt to max 5 minutes even when caller passes null', async () => {
    await withOnetimeApiKey(
      mockEm,
      { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'], expiresAt: null } as any,
      async () => 'done',
    )

    expect(createdInput).not.toBeNull()
    const expiresAt = createdInput!.expiresAt as Date
    expect(expiresAt).toBeInstanceOf(Date)
    const ttlMs = expiresAt.getTime() - Date.now()
    expect(ttlMs).toBeLessThanOrEqual(5 * 60 * 1000 + 2000)
    expect(ttlMs).toBeGreaterThan(0)
  })

  it('soft-deletes the key after execution', async () => {
    await withOnetimeApiKey(
      mockEm,
      { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'] } as any,
      async () => 'done',
    )

    expect(createdRecord!.deletedAt).toBeInstanceOf(Date)
    expect(persistSpy).toHaveBeenCalledWith(createdRecord)
    expect(flushSpy).toHaveBeenCalled()
  })

  it('soft-deletes even when the function throws', async () => {
    await expect(
      withOnetimeApiKey(
        mockEm,
        { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'] } as any,
        async () => { throw new Error('boom') },
      ),
    ).rejects.toThrow('boom')

    expect(createdRecord!.deletedAt).toBeInstanceOf(Date)
    expect(persistSpy).toHaveBeenCalledWith(createdRecord)
    expect(flushSpy).toHaveBeenCalled()
  })

  it('does not exceed 5 minute TTL even when caller requests longer', async () => {
    const farFuture = new Date(Date.now() + 60 * 60 * 1000)

    await withOnetimeApiKey(
      mockEm,
      { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'], expiresAt: farFuture } as any,
      async () => 'done',
    )

    const expiresAt = createdInput!.expiresAt as Date
    const ttlMs = expiresAt.getTime() - Date.now()
    expect(ttlMs).toBeLessThanOrEqual(5 * 60 * 1000 + 2000)
  })

  it('trims and persists actingUserId while keeping sessionUserId null', async () => {
    await withOnetimeApiKey(
      mockEm,
      { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'], actingUserId: '  user-1  ' } as any,
      async () => 'done',
    )

    expect(createdInput!.actingUserId).toBe('user-1')
    expect(createdInput!.sessionUserId).toBeNull()
  })

  it('rejects blank actingUserId and conflicting sessionUserId/actingUserId bindings', async () => {
    await expect(
      withOnetimeApiKey(
        mockEm,
        { name: 'test', tenantId: 't1', organizationId: 'o1', roles: ['r1'], actingUserId: '   ' } as any,
        async () => 'done',
      ),
    ).rejects.toThrow('actingUserId must be a non-empty string when provided.')

    await expect(
      withOnetimeApiKey(
        mockEm,
        {
          name: 'test',
          tenantId: 't1',
          organizationId: 'o1',
          roles: ['r1'],
          sessionUserId: 'user-a',
          actingUserId: 'user-b',
        } as any,
        async () => 'done',
      ),
    ).rejects.toThrow('actingUserId must match sessionUserId when both are provided.')
  })
})
