import { createNotificationService } from '../notificationService'
import { getRecipientUserIdsForFeature } from '../notificationRecipients'

jest.mock('../notificationRecipients', () => ({
  getRecipientUserIdsForFeature: jest.fn(),
  getRecipientUserIdsForRole: jest.fn(),
  getScopedNotificationRecipientUserIds: jest.fn(),
}))

const getRecipientsMock = getRecipientUserIdsForFeature as jest.MockedFunction<
  typeof getRecipientUserIdsForFeature
>

const tenantId = '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e'
const organizationId = '09a2c9be-4a41-47a5-a67c-4ebf6d318024'
const requiredFeature = 'eudr.statements.manage'

type MockEntityManager = {
  fork: jest.Mock
  transactional: jest.Mock
  create: jest.Mock
  flush: jest.Mock
  findOne: jest.Mock
  getKysely: jest.Mock
}

function buildKyselyStub() {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.where = () => chain
  chain.execute = async () => []
  return { selectFrom: () => chain }
}

function buildEntityManager(): MockEntityManager {
  const entityManager: MockEntityManager = {
    fork: jest.fn(),
    transactional: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: `notification-${String(data.recipientUserId)}`,
      createdAt: new Date('2026-07-22T12:00:00.000Z'),
      status: 'unread',
      ...data,
    })),
    flush: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn().mockResolvedValue(null),
    // Channel resolution reads `notification_type_overrides` through Kysely before the write
    // transaction opens; no override rows keeps every recipient on the registered defaults.
    getKysely: jest.fn().mockReturnValue(buildKyselyStub()),
  }
  entityManager.fork.mockReturnValue(entityManager)
  entityManager.transactional.mockImplementation(
    async (callback: (tx: MockEntityManager) => Promise<unknown>) => callback(entityManager),
  )
  return entityManager
}

function buildInput(restrictRecipientsToOrganization = true) {
  return {
    type: 'eudr.statement.submitted',
    title: 'eudr.notifications.statement.submitted.title',
    requiredFeature,
    restrictRecipientsToOrganization,
  }
}

describe('notification service createForFeature organization filtering', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('creates notifications only for candidates authorized in the target organization', async () => {
    const entityManager = buildEntityManager()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const filterUsersByOrganizationFeatures = jest.fn().mockResolvedValue(['user-allowed'])
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return { filterUsersByOrganizationFeatures }
        throw new Error(`Unexpected service: ${name}`)
      }),
    }
    getRecipientsMock.mockResolvedValue(['user-allowed', 'user-denied'])

    const service = createNotificationService({
      em: entityManager as never,
      eventBus,
      container,
    })
    const result = await service.createForFeature(buildInput(), { tenantId, organizationId })

    expect(result).toHaveLength(1)
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledTimes(1)
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledWith(
      ['user-allowed', 'user-denied'],
      { tenantId, organizationId },
      [requiredFeature],
    )
    expect(entityManager.create).toHaveBeenCalledTimes(1)
    expect(entityManager.create.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      recipientUserId: 'user-allowed',
      tenantId,
      organizationId,
    }))
    expect(entityManager.create.mock.calls[0]?.[1]).not.toHaveProperty('requiredFeature')
    expect(entityManager.create.mock.calls[0]?.[1]).not.toHaveProperty('restrictRecipientsToOrganization')
  })

  it('fails closed when the RBAC service cannot be resolved', async () => {
    const entityManager = buildEntityManager()
    getRecipientsMock.mockResolvedValue(['user-1'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container: { resolve: jest.fn(() => { throw new Error('rbac unavailable') }) },
    })

    await expect(service.createForFeature(buildInput(), { tenantId, organizationId })).resolves.toEqual([])
    expect(entityManager.create).not.toHaveBeenCalled()
    expect(entityManager.transactional).not.toHaveBeenCalled()
  })

  it('fails closed when the service was constructed without a container', async () => {
    const entityManager = buildEntityManager()
    getRecipientsMock.mockResolvedValue(['user-1'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
    })

    await expect(service.createForFeature(buildInput(), { tenantId, organizationId })).resolves.toEqual([])
    expect(entityManager.create).not.toHaveBeenCalled()
  })

  it('fails closed when organization context is null', async () => {
    const entityManager = buildEntityManager()
    const container = { resolve: jest.fn() }
    getRecipientsMock.mockResolvedValue(['user-1'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container,
    })

    await expect(service.createForFeature(buildInput(), { tenantId, organizationId: null })).resolves.toEqual([])
    expect(container.resolve).not.toHaveBeenCalled()
    expect(entityManager.create).not.toHaveBeenCalled()
  })

  it('authorizes every candidate in bounded batches', async () => {
    const entityManager = buildEntityManager()
    const candidateIds = Array.from({ length: 201 }, (_, index) => `user-${index}`)
    const filterUsersByOrganizationFeatures = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['user-200'])
    getRecipientsMock.mockResolvedValue(candidateIds)
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container: { resolve: jest.fn(() => ({ filterUsersByOrganizationFeatures })) },
    })

    const { restrictRecipientsToOrganization: _restriction, ...input } = buildInput()
    const scope = { tenantId, organizationId }
    const result = await service.createForFeature(input, scope)

    expect(result.map((notification) => notification.recipientUserId)).toEqual(['user-200'])
    expect(filterUsersByOrganizationFeatures.mock.calls).toEqual([
      [candidateIds.slice(0, 200), scope, [requiredFeature]],
      [candidateIds.slice(200), scope, [requiredFeature]],
    ])
  })

  it('preserves tenant-wide fan-out when organization filtering is not requested', async () => {
    const entityManager = buildEntityManager()
    getRecipientsMock.mockResolvedValue(['user-1', 'user-2'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
    })

    const result = await service.createForFeature(buildInput(false), { tenantId, organizationId })

    expect(result).toHaveLength(2)
    expect(entityManager.create).toHaveBeenCalledTimes(2)
    expect(entityManager.create.mock.calls.map((call) => call[1]?.recipientUserId)).toEqual([
      'user-1',
      'user-2',
    ])
  })

  it('requires the additional features too and keeps them out of the stored notification', async () => {
    const entityManager = buildEntityManager()
    const filterUsersByOrganizationFeatures = jest.fn().mockResolvedValue(['user-both'])
    const container = { resolve: jest.fn(() => ({ filterUsersByOrganizationFeatures })) }
    getRecipientsMock.mockResolvedValue(['user-both', 'user-one'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
      container,
    })

    const result = await service.createForFeature(
      { ...buildInput(), additionalRequiredFeatures: ['trace.view'] },
      { tenantId, organizationId },
    )

    expect(result).toHaveLength(1)
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledWith(
      ['user-both', 'user-one'], { tenantId, organizationId }, [requiredFeature, 'trace.view'],
    )
    expect(entityManager.create.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ recipientUserId: 'user-both' }))
    expect(entityManager.create.mock.calls[0]?.[1]).not.toHaveProperty('additionalRequiredFeatures')
  })

  it('fails closed when additional features are asked for without organization filtering', async () => {
    const entityManager = buildEntityManager()
    getRecipientsMock.mockResolvedValue(['user-1'])
    const service = createNotificationService({
      em: entityManager as never,
      eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
    })

    await expect(
      service.createForFeature({ ...buildInput(false), additionalRequiredFeatures: ['trace.view'] }, { tenantId, organizationId }),
    ).resolves.toEqual([])
    expect(entityManager.create).not.toHaveBeenCalled()
  })
})
