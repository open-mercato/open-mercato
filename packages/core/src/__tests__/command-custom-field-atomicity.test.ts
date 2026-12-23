import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CatalogProduct, CatalogProductVariant } from '../modules/catalog/data/entities'
import { StaffTeam } from '../modules/staff/data/entities'
import '../modules/catalog/commands/products'
import '../modules/catalog/commands/variants'
import '../modules/staff/commands/teams'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (entity: unknown) => unknown }, entity: unknown) => em.findOne(entity),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const recordId = '33333333-3333-4333-8333-333333333333'
const productId = '44444444-4444-4444-8444-444444444444'

describe('Catalog and Staff command custom-field transactions', () => {
  it.each([
    ['catalog.products.create', { title: 'Product' }],
    ['catalog.variants.create', { productId, name: 'Variant' }],
    ['catalog.variants.update', { id: recordId, name: 'Variant' }],
    ['staff.teams.create', { name: 'Team' }],
    ['staff.teams.update', { id: recordId, name: 'Team' }],
  ] as const)('rolls back %s when its custom-field write is rejected', async (commandId, input) => {
    const scope = { tenantId, organizationId }
    const product = { id: productId, ...scope }
    const records = new Map<unknown, object>([
      [CatalogProduct, product],
      [CatalogProductVariant, { id: recordId, ...scope, product }],
      [StaffTeam, { id: recordId, ...scope }],
    ])
    const em = {
      begin: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      flush: jest.fn(),
      persist: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(async (entity: unknown) => records.get(entity) ?? null),
      create: jest.fn((_entity: unknown, values: object) => ({ id: recordId, ...values })),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const rejected = new CrudHttpError(400, { error: '[internal] mocked custom-field validation rejection' })
    const dataEngine = {
      setCustomFields: jest.fn().mockRejectedValue(rejected),
      markOrmEntityChange: jest.fn(),
    }
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return dataEngine
      return undefined
    })
    const ctx = {
      container: { resolve },
      auth: { sub: 'actor', tenantId, orgId: organizationId },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    const command = commandRegistry.get(commandId) as { execute: (input: unknown, ctx: unknown) => Promise<unknown> }

    await expect(command.execute({ ...scope, ...input, cf_note: 'Reviewed' }, ctx)).rejects.toBe(rejected)

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      transactionalEm: em,
      values: { note: 'Reviewed' },
    }))
    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })
})
