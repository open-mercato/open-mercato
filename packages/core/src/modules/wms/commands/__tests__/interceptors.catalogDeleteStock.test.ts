/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, InventoryReservation } from '../../data/entities'
import interceptors from '../interceptors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    em.findOne(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'
const SECOND_VARIANT_ID = '55555555-5555-4555-8555-555555555555'

const [variantGuard, productGuard] = interceptors

const catalogRows: Record<string, Array<{ id: string; organization_id: string; product_id?: string }>> = {
  [E.catalog.catalog_product]: [{ id: PRODUCT_ID, organization_id: ORG }],
  [E.catalog.catalog_product_variant]: [
    { id: VARIANT_ID, organization_id: ORG, product_id: PRODUCT_ID },
    { id: SECOND_VARIANT_ID, organization_id: ORG, product_id: PRODUCT_ID },
  ],
}

function setup(stock: { balance?: boolean; reservation?: boolean }, allowedIds: string[] | null = null) {
  const catalogQueries: QueryOptions[] = []
  const wmsQueries: Array<{ entity: unknown; filters: Record<string, unknown> }> = []
  const queryEngine = {
    query: async (entityId: string, opts: QueryOptions) => {
      catalogQueries.push(opts)
      const filters = opts.filters as Record<string, { $eq?: string }>
      const visible = !opts.organizationIds || opts.organizationIds.includes(ORG)
      const items = (catalogRows[entityId] ?? []).filter((row) => visible && (
        filters.id ? row.id === filters.id.$eq : row.product_id === filters.product_id?.$eq
      ))
      return { items, page: 1, pageSize: items.length, total: items.length }
    },
  }
  const em = {
    fork: () => em,
    findOne: async (entity: unknown, filters: Record<string, unknown>) => {
      wmsQueries.push({ entity, filters })
      if (entity === InventoryBalance) return stock.balance ? { id: 'balance' } : null
      if (entity === InventoryReservation) return stock.reservation ? { id: 'reservation' } : null
      return null
    },
  }
  const container = createContainer()
  container.register({ queryEngine: asValue(queryEngine), em: asValue(em) })
  const context: CommandInterceptorContext = {
    commandId: 'catalog.variants.delete',
    auth: { sub: 'user', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationScope: { selectedId: ORG, filterIds: allowedIds, allowedIds, tenantId: TENANT },
    container,
  }
  return { context, catalogQueries, wmsQueries }
}

describe('wms stock guard on catalog delete commands (#11787)', () => {
  it.each([
    { stock: { balance: true }, label: 'a stocked balance' },
    { stock: { reservation: true }, label: 'only an active reservation' },
  ])('refuses deleting a variant with $label, scoped to the variant organization', async ({ stock }) => {
    const { context, wmsQueries } = setup(stock)

    const result = await variantGuard.beforeExecute!({ query: { id: VARIANT_ID } }, context)

    expect(result).toEqual({
      ok: false,
      status: 409,
      message: 'wms.validation.catalogVariant.deleteHasStock',
      body: { error: 'wms.validation.catalogVariant.deleteHasStock', code: 'variant_has_stock' },
    })
    expect(wmsQueries.at(-1)?.filters).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      catalogVariantId: { $in: [VARIANT_ID] },
      deletedAt: null,
      ...(stock.reservation ? { status: 'active' } : {}),
    })
  })

  it('lets a variant without stock or active reservations be deleted', async () => {
    const { context, wmsQueries } = setup({})

    await expect(variantGuard.beforeExecute!({ body: { id: VARIANT_ID } }, context)).resolves.toBeUndefined()
    expect(wmsQueries.map((query) => query.entity)).toEqual([InventoryBalance, InventoryReservation])
  })

  it('leaves a variant outside the caller organizations to the delete command', async () => {
    const { context, catalogQueries, wmsQueries } = setup({ balance: true }, ['66666666-6666-4666-8666-666666666666'])

    await expect(variantGuard.beforeExecute!({ body: { id: VARIANT_ID } }, context)).resolves.toBeUndefined()
    expect(catalogQueries[0]).toMatchObject({ tenantId: TENANT, organizationIds: ['66666666-6666-4666-8666-666666666666'], withDeleted: true })
    expect(wmsQueries).toHaveLength(0)
  })

  it('refuses deleting a product when any of its variants still holds stock', async () => {
    const { context, catalogQueries, wmsQueries } = setup({ balance: true })

    const result = await productGuard.beforeExecute!({ body: { id: PRODUCT_ID } }, context)

    expect(result).toMatchObject({
      ok: false,
      status: 409,
      body: { error: 'wms.validation.catalogProduct.deleteHasStock', code: 'product_has_stock' },
    })
    expect(catalogQueries[1]).toMatchObject({ tenantId: TENANT, organizationId: ORG, withDeleted: true, filters: { product_id: { $eq: PRODUCT_ID } } })
    expect(wmsQueries[0].filters).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      catalogVariantId: { $in: [VARIANT_ID, SECOND_VARIANT_ID] },
    })
  })

  it('fails closed to selectedOrganizationId when organizationScope is null for a non-superadmin', async () => {
    const { context, catalogQueries, wmsQueries } = setup({ balance: true })
    const otherOrg = '66666666-6666-4666-8666-666666666666'
    context.organizationScope = null
    context.selectedOrganizationId = otherOrg
    context.auth = { sub: 'user', tenantId: TENANT, orgId: otherOrg }

    await expect(variantGuard.beforeExecute!({ body: { id: VARIANT_ID } }, context)).resolves.toBeUndefined()
    expect(catalogQueries[0]).toMatchObject({ tenantId: TENANT, organizationIds: [otherOrg], withDeleted: true })
    expect(wmsQueries).toHaveLength(0)
  })

  it('skips non-UUID ids instead of querying PostgreSQL with malformed input', async () => {
    const { context, catalogQueries, wmsQueries } = setup({ balance: true })

    await expect(variantGuard.beforeExecute!({ query: { id: 'not-a-uuid' } }, context)).resolves.toBeUndefined()
    expect(catalogQueries).toHaveLength(0)
    expect(wmsQueries).toHaveLength(0)
  })
})
