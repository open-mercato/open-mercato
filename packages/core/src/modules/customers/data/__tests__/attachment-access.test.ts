import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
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

it('enforces record access read and write modes on deal attachments without leaking cache across modes', async () => {
  const decide = jest.fn(async () => ({ kind: 'unrestricted' as const }))
  const decideWrite = jest.fn(async () => ({ kind: 'deny' as const, reason: 'read-only-share' }))
  const queryHook = {
    governs: (entityId: string) => entityId === 'customers:customer_deal',
    decide,
    decideWrite,
  }
  const container = {
    hasRegistration: (key: string) => key === 'accessScopeQueryHook',
    resolve: (key: string) => (key === 'accessScopeQueryHook' ? queryHook : null),
  } as unknown as AttachmentAccessInput['container']
  const sharedCache = new Map<string, unknown>()
  findOwner.mockResolvedValue([{ id: recordId }])

  const readInput = {
    ...makeInput(dealResolver.targetEntity, ['customers.deals.view', 'customers.deals.manage']),
    container,
    cache: sharedCache,
  }
  await expect(dealResolver.resolve(readInput)).resolves.toEqual({ ok: true })
  expect(decide).toHaveBeenCalledTimes(1)

  await expect(dealResolver.resolve({ ...readInput, action: 'delete' }))
    .resolves.toMatchObject({ ok: false, status: 403, reason: 'customer_manage_required' })
  expect(decideWrite).toHaveBeenCalledTimes(1)

  decide.mockResolvedValueOnce({ kind: 'deny', reason: 'not-owner' })
  await expect(dealResolver.resolve({ ...readInput, cache: new Map() }))
    .resolves.toMatchObject({ ok: false, status: 404, reason: 'customer_record_not_found' })
})

describe('record access of attachment owners', () => {
  const unrestricted = { kind: 'unrestricted' as const }
  const deny = { kind: 'deny' as const, reason: 'not-shared' }

  function governedInput(
    entityId: string,
    features: string[],
    action: AttachmentAccessInput['action'],
    decisions: { read: typeof unrestricted | typeof deny; write: typeof unrestricted | typeof deny },
  ): AttachmentAccessInput {
    const queryHook = {
      governs: (governed: string) => governed === entityId,
      decide: jest.fn(async () => decisions.read),
      decideWrite: jest.fn(async () => decisions.write),
    }
    const container = {
      hasRegistration: (name: string) => name === 'accessScopeQueryHook',
      resolve: (name: string) => (name === 'accessScopeQueryHook' ? queryHook : null),
    } as unknown as AttachmentAccessInput['container']
    return { ...makeInput(entityId, features), action, container }
  }

  const contactFeatures = ['customers.people.view', 'customers.people.manage']
  const dealFeatures = ['customers.deals.view', 'customers.deals.manage']

  it.each([
    ['contact', contactResolver, contactFeatures, [{ id: recordId, kind: 'person' }]],
    ['deal', dealResolver, dealFeatures, [{ id: recordId }]],
  ] as const)('applies the read and write decisions to a %s attachment', async (_label, resolver, features, owners) => {
    findOwner.mockResolvedValue([...owners])
    const resolve = (action: AttachmentAccessInput['action'], read: typeof unrestricted | typeof deny, write: typeof unrestricted | typeof deny) =>
      resolver.resolve(governedInput(resolver.targetEntity, [...features], action, { read, write }))
    await expect(resolve('read', unrestricted, deny)).resolves.toEqual({ ok: true })
    await expect(resolve('read', deny, unrestricted)).resolves.toMatchObject({ ok: false })
    await expect(resolve('delete', unrestricted, unrestricted)).resolves.toEqual({ ok: true })
    await expect(resolve('delete', unrestricted, deny)).resolves.toMatchObject({ ok: false })
    await expect(resolve('delete', deny, unrestricted)).resolves.toMatchObject({ ok: false })
  })
})
