import { asValue, createContainer } from 'awilix'
import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { ACCESS_SCOPE_QUERY_HOOK_DI_KEY } from '@open-mercato/shared/lib/access/types'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { attachmentAccessResolvers } from '../attachment-access'
import { CustomerDeal, CustomerEntity } from '../entities'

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

  function useRows(rows: { interactions?: Row[]; shares?: Row[]; channels?: Row[] }) {
    findOwner.mockImplementation(async (_em, _entity, where) => (rows.interactions ?? []).filter((row) => matches(row, where as Row)) as never)
    return {
      find: jest.fn(async (entity: unknown, where: Row) => (
        (entity === 'CommunicationChannel' ? rows.channels : rows.shares) ?? []
      ).filter((row) => matches(row, where))),
    } as unknown as NonNullable<AttachmentAccessInput['em']>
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
    const withDecision = (kind: 'deny' | 'unrestricted') => {
      const hook = { governs: (entityId: string) => entityId === interactionResolver.targetEntity, decide: async () => ({ kind }) }
      return createContainer().register({ [ACCESS_SCOPE_QUERY_HOOK_DI_KEY]: asValue(hook) }) as AttachmentAccessInput['container']
    }
    await expect(interactionResolver.resolve(input(em, { container: withDecision('unrestricted') }))).resolves.toEqual({ ok: true })
    await expect(interactionResolver.resolve(input(em, { container: withDecision('deny') }))).resolves.toMatchObject({ ok: false, status: 404 })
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
})
