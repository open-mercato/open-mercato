/** @jest-environment node */

import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerEntity, CustomerPersonProfile, CustomerTag } from '../../data/entities'
import { POST as createPerson } from '../people/route'
import { POST as createTag } from '../tags/route'
import '../../commands/people'
import '../../commands/tags'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/commands/helpers')>('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => {}),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (entity: unknown, where: unknown) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  findWithDecryption: (em: { find: (entity: unknown, where: unknown) => unknown }, entity: unknown, where: unknown) =>
    em.find(entity, where),
}))

const tenantId = '550e8400-e29b-41d4-a716-446655440001'
const selectedId = '550e8400-e29b-41d4-a716-446655440002'
const siblingId = '550e8400-e29b-41d4-a716-446655440003'
const foreignId = '550e8400-e29b-41d4-a716-446655440004'
const missingId = '550e8400-e29b-41d4-a716-446655440005'
const deletedId = '550e8400-e29b-41d4-a716-446655440006'
const otherTenantId = '550e8400-e29b-41d4-a716-446655440007'
const userId = '550e8400-e29b-41d4-a716-446655440008'

function harness() {
  const organizations = [
    { id: selectedId, tenant: tenantId, deletedAt: null },
    { id: siblingId, tenant: tenantId, deletedAt: null },
    { id: foreignId, tenant: otherTenantId, deletedAt: null },
    { id: deletedId, tenant: tenantId, deletedAt: new Date() },
  ]
  const entityIds = new Map<unknown, string>([
    [CustomerEntity, 'person-entity'],
    [CustomerPersonProfile, 'person-profile'],
    [CustomerTag, 'tag'],
  ])
  const em = {
    fork: () => em,
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity !== Organization) return null
      return organizations.find((row) =>
        Object.entries(row).every(([key, value]) => where[key] === undefined || where[key] === value),
      ) ?? null
    }),
    find: jest.fn(async () => []),
    create: jest.fn((entity: unknown, values: Record<string, unknown>) => ({ id: entityIds.get(entity), ...values })),
    persist: jest.fn(),
    flush: jest.fn(async () => {}),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
  }
  const eventBus = { emitEvent: jest.fn(async () => {}) }
  const commandBus = {
    execute: jest.fn(async (commandId: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) => {
      const command = commandRegistry.get(commandId)
      if (!command) throw new Error(`[internal] Missing command ${commandId}`)
      return { result: await command.execute(input, ctx), logEntry: null }
    }),
  }
  const dependencies = { em, commandBus, eventBus, dataEngine: {} }
  const ctx: CommandRuntimeContext = {
    auth: { sub: userId, tenantId, orgId: selectedId },
    selectedOrganizationId: selectedId,
    organizationIds: null,
    organizationScope: { tenantId, selectedId, allowedIds: null, filterIds: null },
    container: {
      resolve: (name: keyof typeof dependencies) => dependencies[name],
    } as unknown as CommandRuntimeContext['container'],
  }
  jest.mocked(getAuthFromRequest).mockResolvedValue(ctx.auth)
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(ctx.organizationScope!)
  jest.mocked(createRequestContainer).mockResolvedValue(ctx.container)
  return { em, ctx, commandBus, eventBus }
}

beforeEach(() => jest.clearAllMocks())

describe.each([
  {
    resource: 'people', post: createPerson,
    body: { firstName: 'Ada', lastName: 'Lovelace' },
    response: { id: 'person-entity', personId: 'person-profile' },
    entities: [CustomerEntity, CustomerPersonProfile],
  },
  {
    resource: 'tags', post: createTag,
    body: { label: 'Sample tag', slug: 'sample-tag' },
    response: { id: 'tag' },
    entities: [CustomerTag],
  },
])('customers.$resource organization ownership', ({ resource, post, body, response, entities }) => {
  const commandId = `customers.${resource}.create`
  const request = (organizationId: string) => new Request(`https://customers.invalid/api/customers/${resource}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, organizationId }),
  })

  it.each([['foreign', foreignId], ['missing', missingId], ['deleted', deletedId]])(
    'rejects a %s organization before any writes or events',
    async (_kind, organizationId) => {
      const { em, ctx, commandBus, eventBus } = harness()
      await expect(commandBus.execute(commandId, { ctx, input: { ...body, organizationId, tenantId } }))
        .rejects.toMatchObject({ status: 403, body: { error: 'Forbidden' } })
      expect(em.findOne).toHaveBeenCalledWith(Organization, { id: organizationId, tenant: tenantId, deletedAt: null })
      expect(em.begin).not.toHaveBeenCalled()
      expect(em.create).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
      expect(eventBus.emitEvent).not.toHaveBeenCalled()
    },
  )

  it('returns a generic 403 through the create route', async () => {
    const { commandBus } = harness()
    const result = await post(request(foreignId))
    expect(commandBus.execute).toHaveBeenCalledWith(commandId, expect.objectContaining({
      input: expect.objectContaining({ organizationId: foreignId, tenantId }),
    }))
    expect(result.status).toBe(403)
    await expect(result.json()).resolves.toEqual({ error: 'Forbidden' })
  })

  it('creates a record through the route in another organization of the same tenant', async () => {
    const { em } = harness()
    const result = await post(request(siblingId))
    expect(result.status).toBe(201)
    await expect(result.json()).resolves.toEqual(response)
    for (const entity of entities) {
      expect(em.create).toHaveBeenCalledWith(entity, expect.objectContaining({ organizationId: siblingId, tenantId }))
    }
    expect(em.persist).toHaveBeenCalledTimes(entities.length)
    expect(em.flush).toHaveBeenCalled()
    expect(emitCrudSideEffects).toHaveBeenCalledTimes(1)
  })
})
