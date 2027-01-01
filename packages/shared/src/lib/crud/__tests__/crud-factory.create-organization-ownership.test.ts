/** @jest-environment node */
import { z } from 'zod'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>(
    '@open-mercato/core/modules/directory/utils/organizationScope',
  ),
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
  getAuthFromCookies: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, where: unknown, options?: unknown) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
  findWithDecryption: (
    em: { find: (entity: unknown, where: unknown, options?: unknown) => unknown },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.find(entity, where, options),
}))

class SampleEntity {}

const tenantOneId = '550e8400-e29b-41d4-a716-446655440101'
const tenantTwoId = '550e8400-e29b-41d4-a716-446655440102'
const selectedOrgId = '550e8400-e29b-41d4-a716-446655440201'
const siblingOrgId = '550e8400-e29b-41d4-a716-446655440202'
const foreignOrgId = '550e8400-e29b-41d4-a716-446655440203'
const missingOrgId = '550e8400-e29b-41d4-a716-446655440204'
const deletedOrgId = '550e8400-e29b-41d4-a716-446655440205'
const userId = '550e8400-e29b-41d4-a716-446655440301'

const createPayloadSchema = z.object({
  name: z.string().min(1),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

function buildHarness(options: {
  isSuperAdmin?: boolean
  selectedId?: string | null
  allowedIds?: string[] | null
  filterIds?: string[] | null
  orgId?: string | null
} = {}) {
  const organizations = [
    { id: selectedOrgId, tenant: tenantOneId, deletedAt: null },
    { id: siblingOrgId, tenant: tenantOneId, deletedAt: null },
    { id: foreignOrgId, tenant: tenantTwoId, deletedAt: null },
    { id: deletedOrgId, tenant: tenantOneId, deletedAt: new Date('2025-01-01T00:00:00.000Z') },
  ]
  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity !== Organization) return null
      return organizations.find((row) =>
        Object.entries(row).every(([key, value]) => where[key] === undefined || where[key] === value),
      ) ?? null
    }),
  }
  const commandBus = {
    execute: jest.fn(async () => ({ result: { id: 'created-record-id' }, logEntry: null })),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      return undefined
    }),
    hasRegistration: jest.fn((name: string) => name === 'em' || name === 'commandBus'),
  }
  const selectedId = options.selectedId === undefined ? selectedOrgId : options.selectedId
  const allowedIds = options.allowedIds === undefined ? null : options.allowedIds
  const filterIds = options.filterIds === undefined ? (selectedId ? [selectedId] : null) : options.filterIds
  const auth = {
    sub: userId,
    tenantId: tenantOneId,
    orgId: options.orgId === undefined ? selectedId : options.orgId,
    isSuperAdmin: options.isSuperAdmin === true,
  }
  const scope = {
    tenantId: tenantOneId,
    selectedId,
    allowedIds,
    filterIds,
  }
  jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scope)
  jest.mocked(createRequestContainer).mockResolvedValue(container as never)

  const route = makeCrudRoute({
    metadata: { POST: { requireAuth: true } },
    orm: {
      entity: SampleEntity,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: 'deletedAt',
    },
    indexer: { entityType: 'sales:sample_item' },
    actions: {
      create: {
        commandId: 'sales.sample_items.create',
        schema: z.object({}).passthrough(),
        mapInput: async ({ raw, ctx }) =>
          parseScopedCommandInput(
            createPayloadSchema,
            raw ?? {},
            ctx,
            (_key, fallback) => fallback ?? _key,
          ),
        response: ({ result }) => ({ id: (result as { id: string }).id }),
        status: 201,
      },
    },
  })

  return { em, commandBus, route }
}

function makePostRequest(body: Record<string, unknown>, headers?: Record<string, string>) {
  return new Request('https://example.invalid/api/sales/sample-items', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  registerMutationGuards([])
})

describe('makeCrudRoute POST organization-tenant ownership enforcement (#14963)', () => {
  it.each([
    ['foreign tenant organization', foreignOrgId],
    ['nonexistent random UUID', missingOrgId],
    ['soft-deleted organization in same tenant', deletedOrgId],
  ])('rejects %s for an unrestricted admin with 403 before running guards or commandBus', async (_label, organizationId) => {
    const guardValidate = jest.fn(async () => ({ ok: true }))
    registerMutationGuards([{
      moduleId: 'sales',
      guards: [{
        id: 'sales.sample_item.guard',
        targetEntity: '*',
        operations: ['create'],
        validate: guardValidate,
      }],
    }])
    const { em, commandBus, route } = buildHarness()

    const res = await route.POST(makePostRequest({ name: 'Test', organizationId }))

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: organizationId, tenant: tenantOneId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(guardValidate).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects a foreign organization supplied via snake_case organization_id when forwarded by mapInput', async () => {
    const { em, commandBus } = buildHarness({ selectedId: null, filterIds: null, orgId: null })
    const snakeRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: {
        entity: SampleEntity,
        idField: 'id',
        orgField: 'organizationId',
        tenantField: 'tenantId',
        softDeleteField: 'deletedAt',
      },
      indexer: { entityType: 'sales:sample_item' },
      actions: {
        create: {
          commandId: 'sales.sample_items.create',
          schema: z.object({}).passthrough(),
          mapInput: async ({ raw }) => raw,
          response: ({ result }) => ({ id: (result as { id: string }).id }),
          status: 201,
        },
      },
    })

    const res = await snakeRoute.POST(makePostRequest(
      { name: 'Test', organization_id: foreignOrgId },
      { cookie: 'om_selected_org=__all__' },
    ))

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: foreignOrgId, tenant: tenantOneId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('allows an unrestricted admin to create in a sibling live organization of the same tenant', async () => {
    const { em, commandBus, route } = buildHarness()

    const res = await route.POST(makePostRequest({ name: 'Sibling', organizationId: siblingOrgId }))

    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toEqual({ id: 'created-record-id' })
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: siblingOrgId, tenant: tenantOneId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(commandBus.execute).toHaveBeenCalledWith(
      'sales.sample_items.create',
      expect.objectContaining({
        input: expect.objectContaining({ tenantId: tenantOneId, organizationId: siblingOrgId }),
      }),
    )
  })

  it('skips the extra lookup when creating in the already-verified selected organization', async () => {
    const { em, commandBus, route } = buildHarness()

    const omittedRes = await route.POST(makePostRequest({ name: 'Default Org' }))
    expect(omittedRes.status).toBe(201)

    const matchingRes = await route.POST(makePostRequest({ name: 'Same Org', organizationId: selectedOrgId }))
    expect(matchingRes.status).toBe(201)

    expect(em.findOne).not.toHaveBeenCalled()
    expect(commandBus.execute).toHaveBeenCalledTimes(2)
  })

  it('rejects foreign and missing organizations when an unrestricted admin is in All organizations view', async () => {
    const { em, commandBus, route } = buildHarness({ selectedId: null, filterIds: null, orgId: null })

    const foreignRes = await route.POST(makePostRequest(
      { name: 'Foreign', organizationId: foreignOrgId },
      { cookie: 'om_selected_org=__all__' },
    ))
    expect(foreignRes.status).toBe(403)

    const missingRes = await route.POST(makePostRequest(
      { name: 'Missing', organizationId: missingOrgId },
      { cookie: 'om_selected_org=__all__' },
    ))
    expect(missingRes.status).toBe(403)

    const ownRes = await route.POST(makePostRequest(
      { name: 'Own', organizationId: selectedOrgId },
      { cookie: 'om_selected_org=__all__' },
    ))
    expect(ownRes.status).toBe(201)
    expect(em.findOne).toHaveBeenCalledTimes(3)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('rejects a superadmin pairing tenant 1 with tenant 2 organization, while allowing matching tenant 2 pair', async () => {
    const { commandBus, route } = buildHarness({ isSuperAdmin: true })

    const mismatchedRes = await route.POST(makePostRequest({
      name: 'Mismatched',
      organizationId: foreignOrgId,
    }))
    expect(mismatchedRes.status).toBe(403)

    const matchedRes = await route.POST(makePostRequest({
      name: 'Matched',
      tenantId: tenantTwoId,
      organizationId: foreignOrgId,
    }))
    expect(matchedRes.status).toBe(201)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('keeps restricted admins denied with 403 by ensureOrganizationScope without DB lookup', async () => {
    const { em, commandBus, route } = buildHarness({ allowedIds: [selectedOrgId], filterIds: [selectedOrgId] })

    const res = await route.POST(makePostRequest({ name: 'Restricted', organizationId: siblingOrgId }))

    expect(res.status).toBe(403)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('re-validates if a mutation guard rewrites organizationId to a foreign organization', async () => {
    registerMutationGuards([{
      moduleId: 'sales',
      guards: [{
        id: 'sales.sample_item.rewrite-org',
        targetEntity: '*',
        operations: ['create'],
        validate: async () => ({
          ok: true,
          modifiedPayload: { organizationId: foreignOrgId },
        }),
      }],
    }])
    const { em, commandBus, route } = buildHarness()

    const res = await route.POST(makePostRequest({ name: 'Tampered' }))

    expect(res.status).toBe(403)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: foreignOrgId, tenant: tenantOneId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects a superadmin switching tenantId in body while omitting organizationId (selected org belongs to tenant 1)', async () => {
    const { em, commandBus, route } = buildHarness({ isSuperAdmin: true })

    const res = await route.POST(makePostRequest({
      name: 'CrossTenantOmittedOrg',
      tenantId: tenantTwoId,
    }))

    expect(res.status).toBe(403)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: selectedOrgId, tenant: tenantTwoId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects a non-superadmin supplying a foreign tenantId+organizationId pair even on a raw mapInput route', async () => {
    const { em, commandBus } = buildHarness({ isSuperAdmin: false })
    const rawRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: {
        entity: SampleEntity,
        idField: 'id',
        orgField: 'organizationId',
        tenantField: 'tenantId',
        softDeleteField: 'deletedAt',
      },
      indexer: { entityType: 'sales:sample_item' },
      actions: {
        create: {
          commandId: 'sales.sample_items.create',
          schema: z.object({}).passthrough(),
          mapInput: async ({ raw }) => raw,
          response: ({ result }) => ({ id: (result as { id: string }).id }),
          status: 201,
        },
      },
    })

    const res = await rawRoute.POST(makePostRequest({
      name: 'SpoofedTenant',
      tenantId: tenantTwoId,
      organizationId: foreignOrgId,
    }))

    expect(res.status).toBe(403)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('validates wrapped { body } mapInput payloads and rejects conflicting org keys', async () => {
    const { em, commandBus } = buildHarness({ isSuperAdmin: true })
    const wrappedRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: {
        entity: SampleEntity,
        idField: 'id',
        orgField: 'organizationId',
        tenantField: 'tenantId',
        softDeleteField: 'deletedAt',
      },
      indexer: { entityType: 'sales:sample_item' },
      actions: {
        create: {
          commandId: 'sales.sample_items.create',
          schema: z.object({}).passthrough(),
          mapInput: async ({ raw }) => ({ body: raw }),
          response: ({ result }) => ({ id: (result as { id: string }).id }),
          status: 201,
        },
      },
    })

    const validSuperRes = await wrappedRoute.POST(makePostRequest({
      name: 'WrappedValid',
      tenantId: tenantTwoId,
      organizationId: foreignOrgId,
    }))
    expect(validSuperRes.status).toBe(201)

    const mismatchRes = await wrappedRoute.POST(makePostRequest({
      name: 'WrappedMismatch',
      tenantId: tenantOneId,
      organizationId: foreignOrgId,
    }))
    expect(mismatchRes.status).toBe(403)

    const conflictingKeysRes = await wrappedRoute.POST(makePostRequest({
      name: 'ConflictingKeys',
      tenantId: tenantOneId,
      organizationId: selectedOrgId,
      organization_id: foreignOrgId,
    }))
    expect(conflictingKeysRes.status).toBe(403)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: foreignOrgId, tenant: tenantOneId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('rejects a restricted admin when a mutation guard rewrites organizationId outside allowedIds without DB lookup', async () => {
    registerMutationGuards([{
      moduleId: 'sales',
      guards: [{
        id: 'sales.sample_item.restricted-rewrite',
        targetEntity: '*',
        operations: ['create'],
        validate: async () => ({
          ok: true,
          modifiedPayload: { organizationId: siblingOrgId },
        }),
      }],
    }])
    const { em, commandBus, route } = buildHarness({ allowedIds: [selectedOrgId], filterIds: [selectedOrgId] })

    const res = await route.POST(makePostRequest({ name: 'RestrictedRewrite' }))

    expect(res.status).toBe(403)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('enforces tenant pinning and superadmin implicit-org validation on raw routes omitting organizationId', async () => {
    const rawRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: {
        entity: SampleEntity,
        idField: 'id',
        orgField: 'organizationId',
        tenantField: 'tenantId',
        softDeleteField: 'deletedAt',
      },
      indexer: { entityType: 'sales:sample_item' },
      actions: {
        create: {
          commandId: 'sales.sample_items.create',
          schema: z.object({}).passthrough(),
          response: ({ result }) => ({ id: (result as { id: string }).id }),
          status: 201,
        },
      },
    })

    // Non-superadmin sending foreign tenantId without organizationId -> 403
    const nonSuper = buildHarness({ isSuperAdmin: false })
    const nonSuperRes = await rawRoute.POST(makePostRequest({ name: 'NoOrgForeignTenant', tenantId: tenantTwoId }))
    expect(nonSuperRes.status).toBe(403)
    expect(nonSuper.em.findOne).not.toHaveBeenCalled()
    expect(nonSuper.commandBus.execute).not.toHaveBeenCalled()

    // Superadmin sending foreign tenantId without organizationId while selected in tenant 1 org -> 403
    const superAdmin = buildHarness({ isSuperAdmin: true })
    const superRes = await rawRoute.POST(makePostRequest({ name: 'SuperNoOrgForeignTenant', tenantId: tenantTwoId }))
    expect(superRes.status).toBe(403)
    expect(superAdmin.em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: selectedOrgId, tenant: tenantTwoId, deletedAt: null },
      { fields: ['id'] },
    )
    expect(superAdmin.commandBus.execute).not.toHaveBeenCalled()

    // Superadmin explicitly targeting organizationId: null in foreign tenant -> 201 (tenant-level create preserved)
    const superNullOrg = buildHarness({ isSuperAdmin: true })
    const superNullOrgRes = await rawRoute.POST(makePostRequest({
      name: 'SuperTenantLevel',
      tenantId: tenantTwoId,
      organizationId: null,
    }))
    expect(superNullOrgRes.status).toBe(201)
    expect(superNullOrg.commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('falls back symmetrically to body tenantId when mapInput nests payload under a non-body key', async () => {
    const customNestedRoute = makeCrudRoute({
      metadata: { POST: { requireAuth: true } },
      orm: {
        entity: SampleEntity,
        idField: 'id',
        orgField: 'organizationId',
        tenantField: 'tenantId',
        softDeleteField: 'deletedAt',
      },
      indexer: { entityType: 'sales:sample_item' },
      actions: {
        create: {
          commandId: 'sales.sample_items.create',
          schema: z.object({}).passthrough(),
          mapInput: async ({ raw }) => ({ payload: raw }),
          response: ({ result }) => ({ id: (result as { id: string }).id }),
          status: 201,
        },
      },
    })

    // Superadmin valid (tenantTwoId, foreignOrgId) -> 201
    const superAdmin = buildHarness({ isSuperAdmin: true })
    const superOk = await customNestedRoute.POST(makePostRequest({
      name: 'NestedSuper',
      tenantId: tenantTwoId,
      organizationId: foreignOrgId,
    }))
    expect(superOk.status).toBe(201)
    expect(superAdmin.commandBus.execute).toHaveBeenCalledTimes(1)

    // Non-superadmin foreign tenantId with own orgId -> 403
    const nonSuper = buildHarness({ isSuperAdmin: false })
    const nonSuperRes = await customNestedRoute.POST(makePostRequest({
      name: 'NestedSpoof',
      tenantId: tenantTwoId,
      organizationId: selectedOrgId,
    }))
    expect(nonSuperRes.status).toBe(403)
    expect(nonSuper.commandBus.execute).not.toHaveBeenCalled()
  })
})
