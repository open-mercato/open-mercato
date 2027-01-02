import { asValue, createContainer } from 'awilix'
import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { ACCESS_SCOPE_QUERY_HOOK_DI_KEY, type RowAccessDecision } from '@open-mercato/shared/lib/access/types'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { attachmentAccessResolvers } from '../attachment-access'
import { CustomerActivity, CustomerDeal, CustomerEntity, CustomerInteraction } from '../entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

const contactResolver = attachmentAccessResolvers[0]
const dealResolver = attachmentAccessResolvers[1]
const recordId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const em = {} as NonNullable<AttachmentAccessInput['em']>
const findOwner = jest.mocked(findWithDecryption)

function makeInput(entityId: string, userFeatures: string[], id = recordId): AttachmentAccessInput {
  return {
    action: 'read',
    subject: {
      auth: { sub: 'staff-user', tenantId, orgId: organizationId },
      tenantId,
      organizationId,
      userFeatures,
      isSuperAdmin: false,
    },
    attachment: { id: 'attachment', entityId, recordId: id, partitionCode: 'privateAttachments', tenantId, organizationId, fileName: 'file.txt', mimeType: 'text/plain' },
    partition: { code: 'privateAttachments', isPublic: false },
    targets: [{ entityId, recordId: id, origin: 'primary' }],
    container: {} as AttachmentAccessInput['container'],
    em,
    cache: new Map(),
    signal: new AbortController().signal,
  }
}

/** A container whose record access rules give the same answer for every record of one entity. */
function containerDeciding(entityId: string, kind: 'deny' | 'unrestricted') {
  const decision: RowAccessDecision = kind === 'deny' ? { kind, reason: 'test' } : { kind }
  const decide = jest.fn(async () => decision)
  const hook = { governs: (candidate: string) => candidate === entityId, decide }
  const container = createContainer().register({ [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook) }) as AttachmentAccessInput['container']
  return { container, decide }
}

beforeEach(() => findOwner.mockReset())

it.each([
  ['person', 'customers.people.view'],
  ['company', 'customers.companies.view'],
])('allows a %s attachment under its current detail permission', async (kind, feature) => {
  findOwner.mockResolvedValue([{ id: recordId, kind }])
  await expect(contactResolver.resolve(makeInput(contactResolver.targetEntity, [feature]))).resolves.toEqual({ ok: true })
  expect(findOwner).toHaveBeenCalledWith(
    em, CustomerEntity, { id: { $in: [recordId] }, tenantId, organizationId, deletedAt: null },
    { fields: ['id', 'kind'] }, { tenantId, organizationId },
  )
})

it('requires the permission for the stored contact kind', async () => {
  findOwner.mockResolvedValue([{ id: recordId, kind: 'company' }])
  await expect(contactResolver.resolve(makeInput(contactResolver.targetEntity, ['customers.people.view'])))
    .resolves.toMatchObject({ ok: false, status: 404 })
})

it('denies a deal that cannot be found in the attachment scope', async () => {
  findOwner.mockResolvedValue([])
  await expect(dealResolver.resolve(makeInput(dealResolver.targetEntity, ['customers.deals.view'])))
    .resolves.toMatchObject({ ok: false, status: 404 })
  expect(findOwner).toHaveBeenCalledWith(
    em, CustomerDeal, { id: { $in: [recordId] }, tenantId, organizationId, deletedAt: null },
    { fields: ['id'] }, { tenantId, organizationId },
  )
})

it('rejects attachments without a valid owner identifier before loading records', async () => {
  await expect(dealResolver.resolve(makeInput(dealResolver.targetEntity, ['customers.deals.view'], 'invalid')))
    .resolves.toMatchObject({ ok: false, status: 404 })
  expect(findOwner).not.toHaveBeenCalled()
})

it('loads assignment owners together and reuses the owner lookup in the same operation', async () => {
  const assignedId = '44444444-4444-4444-8444-444444444444'
  const input = makeInput(contactResolver.targetEntity, ['customers.people.view'])
  findOwner.mockResolvedValue([
    { id: recordId, kind: 'person' },
    { id: assignedId, kind: 'person' },
  ])

  await expect(contactResolver.resolve({
    ...input,
    targets: [...input.targets, { entityId: contactResolver.targetEntity, recordId: assignedId, origin: 'assignment' }],
  })).resolves.toEqual({ ok: true })
  expect(findOwner).toHaveBeenCalledWith(
    em, CustomerEntity, { id: { $in: [recordId, assignedId] }, tenantId, organizationId, deletedAt: null },
    { fields: ['id', 'kind'] }, { tenantId, organizationId },
  )
  await expect(contactResolver.resolve(input)).resolves.toEqual({ ok: true })
  expect(findOwner).toHaveBeenCalledTimes(1)
})

it.each([
  ['person', contactResolver, 'customers.people'],
  ['company', contactResolver, 'customers.companies'],
  ['deal', dealResolver, 'customers.deals'],
] as const)('applies the record access rule of the %s detail route', async (kind, resolver, feature) => {
  findOwner.mockResolvedValue([{ id: recordId, kind }])
  const features = [`${feature}.view`, `${feature}.manage`]
  const open = containerDeciding(resolver.targetEntity, 'unrestricted')
  const closed = containerDeciding(resolver.targetEntity, 'deny')

  await expect(resolver.resolve({ ...makeInput(resolver.targetEntity, features), container: open.container }))
    .resolves.toEqual({ ok: true })
  expect(open.decide).toHaveBeenCalledWith(
    resolver.targetEntity,
    expect.objectContaining({ userId: 'staff-user', effectiveOrganizationId: organizationId, requiredFeatures: [`${feature}.view`] }),
  )
  await expect(resolver.resolve({ ...makeInput(resolver.targetEntity, features), container: closed.container }))
    .resolves.toMatchObject({ ok: false, status: 404 })
  await expect(resolver.resolve({ ...makeInput(resolver.targetEntity, features), container: closed.container, action: 'delete' }))
    .resolves.toMatchObject({ ok: false, status: 403 })
  expect(closed.decide).toHaveBeenLastCalledWith(
    resolver.targetEntity, expect.objectContaining({ requiredFeatures: [`${feature}.manage`] }),
  )
})

describe('prefetch', () => {
  const otherId = '44444444-4444-4444-8444-444444444444'
  const targetsOf = (entityId: string, ids: string[]) => ids.map((id) => ({ entityId, recordId: id, origin: 'primary' as const }))

  it('loads the owners of a batch in one query that later checks reuse', async () => {
    findOwner.mockResolvedValue([{ id: recordId, kind: 'person' }])
    const input = makeInput(contactResolver.targetEntity, ['customers.people.view'])
    await contactResolver.prefetch?.({
      ...input,
      action: 'metadata',
      targets: [
        ...targetsOf(contactResolver.targetEntity, [recordId, otherId, 'invalid', recordId]),
        ...targetsOf('customers:customer_deal', ['55555555-5555-4555-8555-555555555555']),
      ],
    })
    expect(findOwner).toHaveBeenCalledTimes(1)
    expect(findOwner.mock.calls[0][2]).toMatchObject({ id: { $in: [recordId, otherId] } })

    await expect(contactResolver.resolve(input)).resolves.toEqual({ ok: true })
    await expect(contactResolver.resolve({ ...input, targets: targetsOf(contactResolver.targetEntity, [otherId]) }))
      .resolves.toMatchObject({ ok: false, status: 404 })
    expect(findOwner).toHaveBeenCalledTimes(1)
  })

  it('reads nothing for a caller without a matching permission or without valid ids', async () => {
    await contactResolver.prefetch?.(makeInput(contactResolver.targetEntity, ['customers.deals.view']))
    await contactResolver.prefetch?.(makeInput(contactResolver.targetEntity, ['customers.people.view'], 'invalid'))
    expect(findOwner).not.toHaveBeenCalled()
  })

  it('leaves the check to read again after a failed prefetch', async () => {
    const input = makeInput(contactResolver.targetEntity, ['customers.people.view'])
    findOwner.mockRejectedValueOnce(new Error('database down'))
    await expect(contactResolver.prefetch?.(input)).rejects.toThrow('database down')

    findOwner.mockResolvedValue([{ id: recordId, kind: 'person' }])
    await expect(contactResolver.resolve(input)).resolves.toEqual({ ok: true })
  })
})

it.each(['delete', 'reassign'] as const)(
  'requires concrete manage permission and denies view-only callers with 403 for %s',
  async (action) => {
    findOwner.mockResolvedValue([{ id: recordId, kind: 'person' }])

    await expect(
      contactResolver.resolve({ ...makeInput(contactResolver.targetEntity, ['customers.people.view']), action }),
    ).resolves.toMatchObject({ ok: false, status: 403, reason: 'customer_manage_required' })

    await expect(
      contactResolver.resolve({ ...makeInput(contactResolver.targetEntity, ['customers.companies.manage']), action }),
    ).resolves.toMatchObject({ ok: false, status: 403, reason: 'customer_manage_required' })

    await expect(
      contactResolver.resolve({ ...makeInput(contactResolver.targetEntity, ['customers.people.manage']), action }),
    ).resolves.toEqual({ ok: true })

    findOwner.mockResolvedValue([{ id: recordId }])
    await expect(
      dealResolver.resolve({ ...makeInput(dealResolver.targetEntity, ['customers.deals.view']), action }),
    ).resolves.toMatchObject({ ok: false, status: 403, reason: 'customer_manage_required' })
    await expect(
      dealResolver.resolve({ ...makeInput(dealResolver.targetEntity, ['customers.deals.manage']), action }),
    ).resolves.toEqual({ ok: true })
  },
)

describe('interaction attachments', () => {
  const authorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const personId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const channelId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const interactionResolver = attachmentAccessResolvers[2]
  const view = 'customers.interactions.view'
  const manage = 'customers.interactions.manage'
  const privateEmail = {
    id: recordId, tenantId, organizationId, deletedAt: null,
    interactionType: 'email', visibility: 'private', authorUserId: authorId, entity: personId, channelId,
  }
  type Row = Record<string, unknown>

  /** Evaluates the filter operators the resolver sends to the ORM against in-memory rows. */
  function matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, expected]) => {
      if (key === '$or') return (expected as Row[]).some((arm) => matches(row, arm))
      const actual = row[key] ?? null
      if (expected === null || typeof expected !== 'object') return actual === expected
      if ('$in' in expected) return (expected.$in as unknown[]).includes(actual)
      if ('$ne' in expected) return actual !== expected.$ne
      throw new Error(`Unsupported filter: ${JSON.stringify(expected)}`)
    })
  }

  function useRows(rows: { interactions?: Row[]; activities?: Row[]; shares?: Row[]; channels?: Row[] }) {
    findOwner.mockImplementation(async (_em, entity, where) => (
      ((entity as unknown) === CustomerActivity ? rows.activities : rows.interactions) ?? []
    ).filter((row) => matches(row, where as Row)) as never)
    return {
      find: jest.fn(async (entity: unknown, where: Row) => (
        (entity === 'CommunicationChannel' ? rows.channels : rows.shares) ?? []
      ).filter((row) => matches(row, where))),
    } as unknown as NonNullable<AttachmentAccessInput['em']> & { find: jest.Mock }
  }

  function input(em: NonNullable<AttachmentAccessInput['em']>, overrides: Partial<AttachmentAccessInput> = {}, features = [view]) {
    return { ...makeInput(interactionResolver.targetEntity, features), em, ...overrides }
  }

  const asUser = (sub: string, isApiKey = false): Pick<AttachmentAccessInput, 'subject'> => ({
    subject: {
      auth: { sub, tenantId, orgId: organizationId, isApiKey }, tenantId, organizationId, userFeatures: [view, manage], isSuperAdmin: false,
    },
  })

  it.each([
    ['a call', { interactionType: 'call' }],
    ['a shared e-mail', { visibility: 'shared' }],
    ['an e-mail without a visibility setting', { visibility: null }],
  ])('follows %s for everybody who may view interactions', async (_label, overrides) => {
    const em = useRows({ interactions: [{ ...privateEmail, ...overrides }] })
    await expect(interactionResolver.resolve(input(em))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em, {}, ['customers.people.view']))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it('follows a private e-mail for its author only', async () => {
    const em = useRows({ interactions: [privateEmail] })
    await expect(interactionResolver.resolve(input(em, asUser(authorId)))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em))).resolves.toMatchObject({ ok: false, status: 404 })
    await expect(interactionResolver.resolve(input(em, asUser(authorId, true)))).resolves.toMatchObject({ ok: false, status: 404 })

    const superAdmin = makeInput(interactionResolver.targetEntity, [])
    await expect(interactionResolver.resolve({
      ...superAdmin, em, subject: { ...superAdmin.subject, isSuperAdmin: true },
    })).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it.each([
    ['conversation', { shares: [{ tenantId, organizationId, deletedAt: null, ownerUserId: authorId, personEntity: { id: personId } }] }],
    ['mailbox', { channels: [{ id: channelId, tenantId, organizationId, deletedAt: null, visibility: 'shared', userId: authorId }] }],
  ])('follows a private e-mail for colleagues its author shared the %s with', async (_label, shared) => {
    const em = useRows({ interactions: [privateEmail], ...shared })
    await expect(interactionResolver.resolve(input(em))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em, asUser('api_key:key', true)))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it.each([
    ['another tenant', { tenantId: '55555555-5555-4555-8555-555555555555' }],
    ['another organization', { organizationId: '55555555-5555-4555-8555-555555555555' }],
    ['a deleted record', { deletedAt: new Date('2026-01-01T00:00:00Z') }],
  ])('denies an interaction of %s', async (_label, overrides) => {
    const em = useRows({ interactions: [{ ...privateEmail, interactionType: 'call', ...overrides }] })
    await expect(interactionResolver.resolve(input(em))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it.each(['create', 'reassign', 'delete'] as const)('requires manage permission and a listed interaction for %s', async (action) => {
    const call = useRows({ interactions: [{ ...privateEmail, interactionType: 'call' }] })
    await expect(interactionResolver.resolve(input(call, { action }))).resolves.toMatchObject({ ok: false, status: 403 })
    await expect(interactionResolver.resolve(input(call, { action }, [manage]))).resolves.toEqual({ ok: true })

    const hidden = useRows({ interactions: [privateEmail] })
    await expect(interactionResolver.resolve(input(hidden, { action }, [manage]))).resolves.toMatchObject({ ok: false, status: 403 })
  })

  it('denies an attachment when one of its interactions is not listed', async () => {
    const listedId = '44444444-4444-4444-8444-444444444444'
    const em = useRows({ interactions: [privateEmail, { ...privateEmail, id: listedId, interactionType: 'call' }] })
    const targets = [recordId, listedId].map((id) => ({
      entityId: interactionResolver.targetEntity, recordId: id, origin: 'primary' as const,
    }))
    await expect(interactionResolver.resolve(input(em, { targets }))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it('applies the record access rule of the list', async () => {
    const em = useRows({ interactions: [{ ...privateEmail, interactionType: 'call' }] })
    const open = containerDeciding(interactionResolver.targetEntity, 'unrestricted')
    const closed = containerDeciding(interactionResolver.targetEntity, 'deny')
    await expect(interactionResolver.resolve(input(em, open))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em, closed))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it('reads the shares of a caller once for a whole list and again right before a write', async () => {
    const shares = [{ tenantId, organizationId, deletedAt: null, ownerUserId: authorId, personEntity: { id: personId } }]
    const otherId = '44444444-4444-4444-8444-444444444444'
    const em = useRows({ interactions: [privateEmail, { ...privateEmail, id: otherId }], shares })
    const cache = new Map<string, unknown>()
    const forRecord = (id: string, overrides: Partial<AttachmentAccessInput> = {}) => input(em, {
      cache, targets: [{ entityId: interactionResolver.targetEntity, recordId: id, origin: 'primary' }], ...overrides,
    }, [view, manage])

    await expect(interactionResolver.resolve(forRecord(recordId))).resolves.toEqual({ ok: true })
    const readsPerCaller = em.find.mock.calls.length
    await expect(interactionResolver.resolve(forRecord(otherId))).resolves.toEqual({ ok: true })
    expect(em.find).toHaveBeenCalledTimes(readsPerCaller)

    await expect(interactionResolver.resolve(forRecord(recordId, asUser('another-user')))).resolves.toEqual({ ok: true })
    expect(em.find).toHaveBeenCalledTimes(2 * readsPerCaller)

    shares.length = 0
    await expect(interactionResolver.resolve(forRecord(recordId, { action: 'delete', commitBoundary: true })))
      .resolves.toMatchObject({ ok: false, status: 403 })
    expect(em.find).toHaveBeenCalledTimes(3 * readsPerCaller)
  })

  it('never reuses the answer of another user', async () => {
    const em = useRows({ interactions: [privateEmail] })
    const cache = new Map<string, unknown>()
    await expect(interactionResolver.resolve(input(em, { cache, ...asUser(authorId) }))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em, { cache }))).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it('reads the interaction again right before a write', async () => {
    const cache = new Map<string, unknown>()
    const shared = useRows({ interactions: [{ ...privateEmail, visibility: 'shared' }] })
    await expect(interactionResolver.resolve(input(shared, { cache, action: 'create' }, [manage]))).resolves.toEqual({ ok: true })

    const madePrivate = useRows({ interactions: [privateEmail] })
    await expect(interactionResolver.resolve(input(madePrivate, { cache, action: 'create', commitBoundary: true }, [manage])))
      .resolves.toMatchObject({ ok: false, status: 403 })
  })

  it('does not answer when the lookup fails', async () => {
    const em = useRows({})
    findOwner.mockRejectedValue(new Error('database down'))
    await expect(interactionResolver.resolve(input(em))).rejects.toThrow('database down')
  })

  describe('stored under the former activity entity', () => {
    const activityResolver = attachmentAccessResolvers[3]
    const viewActivities = 'customers.activities.view'
    const manageActivities = 'customers.activities.manage'
    const activity = { id: recordId, tenantId, organizationId }
    const activityInput = (
      em: NonNullable<AttachmentAccessInput['em']>,
      overrides: Partial<AttachmentAccessInput> = {},
      id = recordId,
      sub = 'staff-user',
    ): AttachmentAccessInput => {
      const base = makeInput(activityResolver.targetEntity, [viewActivities, manageActivities], id)
      return { ...base, em, subject: { ...base.subject, auth: { ...base.subject.auth, sub } }, ...overrides }
    }

    it('follow the visibility of the interaction', async () => {
      const em = useRows({ interactions: [privateEmail] })
      await expect(activityResolver.resolve(activityInput(em, {}, recordId, authorId))).resolves.toEqual({ ok: true })
      await expect(activityResolver.resolve(activityInput(em))).resolves.toMatchObject({ ok: false, status: 404 })
      await expect(activityResolver.resolve(activityInput(em, {}, recordId.toUpperCase()))).resolves.toMatchObject({ ok: false, status: 404 })
      await expect(activityResolver.resolve(activityInput(em, { action: 'delete' }))).resolves.toMatchObject({ ok: false, status: 403 })

      const shared = useRows({ interactions: [{ ...privateEmail, visibility: 'shared' }] })
      await expect(activityResolver.resolve(activityInput(shared))).resolves.toEqual({ ok: true })
    })

    it('apply the record access rule of the interaction', async () => {
      const em = useRows({ interactions: [{ ...privateEmail, interactionType: 'call' }] })
      const { container } = containerDeciding(interactionResolver.targetEntity, 'deny')
      await expect(activityResolver.resolve(activityInput(em, { container }))).resolves.toMatchObject({ ok: false, status: 404 })
    })

    it.each([
      ['deleted', { deletedAt: new Date('2026-01-01T00:00:00Z') }],
      ['in another organization', { organizationId: '55555555-5555-4555-8555-555555555555' }],
    ])('stay hidden when the interaction is %s', async (_label, overrides) => {
      const em = useRows({ interactions: [{ ...privateEmail, interactionType: 'call', ...overrides }], activities: [activity] })
      await expect(activityResolver.resolve(activityInput(em))).resolves.toMatchObject({ ok: false, status: 404 })
    })

    it.each([
      ['no longer exists', []],
      ['belongs to another organization', [{ ...activity, organizationId: '55555555-5555-4555-8555-555555555555' }]],
    ])('stay hidden when the record %s', async (_label, activities) => {
      const em = useRows({ activities })
      await expect(activityResolver.resolve(activityInput(em))).resolves.toMatchObject({ ok: false, status: 404 })
      await expect(activityResolver.resolve(activityInput(em, { action: 'create' }))).resolves.toMatchObject({ ok: false, status: 403 })
    })

    it.each([
      ['an activity that is not an interaction', recordId],
      ['an id that is not a UUID', 'activity-7'],
    ])('need only the activity permission for %s', async (_label, id) => {
      const em = useRows({ interactions: [{ ...privateEmail, id: '44444444-4444-4444-8444-444444444444' }], activities: [activity] })
      await expect(activityResolver.resolve(activityInput(em, {}, id))).resolves.toEqual({ ok: true })
      await expect(activityResolver.resolve(activityInput(em, { action: 'delete' }, id))).resolves.toEqual({ ok: true })
      await expect(activityResolver.resolve({ ...makeInput(activityResolver.targetEntity, [view, manage], id), em }))
        .resolves.toMatchObject({ ok: false, status: 404 })
    })

    it('recognize activities and their interactions in one query each per batch', async () => {
      const otherId = '44444444-4444-4444-8444-444444444444'
      const em = useRows({ interactions: [privateEmail], activities: [activity] })
      const base = activityInput(em)
      await activityResolver.prefetch?.({
        ...base,
        action: 'metadata',
        targets: [recordId, otherId, 'activity-7'].map((id) => ({
          entityId: activityResolver.targetEntity, recordId: id, origin: 'primary' as const,
        })),
      })
      expect(findOwner).toHaveBeenCalledTimes(3)
      expect(findOwner).toHaveBeenNthCalledWith(
        2, em, CustomerActivity, { tenantId, organizationId, id: { $in: [recordId, otherId] } }, { fields: ['id'] }, { tenantId, organizationId },
      )
      expect(findOwner).toHaveBeenLastCalledWith(
        em, CustomerInteraction, { tenantId, id: { $in: [recordId] } }, { fields: ['id'] }, { tenantId, organizationId },
      )
      await expect(activityResolver.resolve(base)).resolves.toMatchObject({ ok: false, status: 404 })
      expect(findOwner).toHaveBeenCalledTimes(3)
    })
  })
})
