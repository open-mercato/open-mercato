import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const PRODUCTS_PATH = '/api/catalog/products'
const DEFINITIONS_PATH = '/api/entities/definitions'
const PRODUCT_ENTITY_ID = 'catalog:catalog_product'

async function readPersistedProduct(token: string, id: string, fieldKey: string) {
  const { organizationId, tenantId } = getTokenContext(token)
  return withClient(async (client) => {
    const result = await client.query<{ title: string; updated_at: string; label: string }>(
      `select product.title, product.updated_at::text, field.value_text as label
       from catalog_products as product
       join custom_field_values as field
         on field.record_id = product.id::text
         and field.tenant_id = product.tenant_id
         and field.organization_id = product.organization_id
         and field.entity_id = $4 and field.field_key = $5 and field.deleted_at is null
       where product.id = $1 and product.tenant_id = $2 and product.organization_id = $3
         and product.deleted_at is null`,
      [id, tenantId, organizationId, PRODUCT_ENTITY_ID, fieldKey],
    )
    expect(result.rows).toHaveLength(1)
    return result.rows[0]
  })
}

test('TC-CAT-11762: product writes are atomic on custom field rejection', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
  const key = `qa_product_label_${stamp}`
  const field = `cf_${key}`
  const title = `QA product ${stamp}`
  const sku = `QA-${stamp}`
  const message = 'Choose a label other than Reserved'
  let productId: string | null = null
  let createdDefinition = false

  try {
    const definition = await apiRequest(request, 'POST', DEFINITIONS_PATH, {
      token,
      data: {
        entityId: PRODUCT_ENTITY_ID,
        key,
        kind: 'text',
        configJson: { label: 'Product label', validation: [{ rule: 'ne', param: 'Reserved', message }] },
      },
    })
    expect(definition.status()).toBe(200)
    createdDefinition = true
    const rejectedCreate = await apiRequest(request, 'POST', PRODUCTS_PATH, {
      token,
      data: { title, sku, description: 'A catalog product for the custom field transaction test.', [field]: 'Reserved' },
    })
    const { organizationId, tenantId } = getTokenContext(token)
    productId = await withClient(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `select id from catalog_products where sku = $1 and tenant_id = $2 and organization_id = $3`,
        [sku, tenantId, organizationId],
      )
      return rows[0]?.id ?? null
    })
    expect(rejectedCreate.status()).toBe(400)
    expect(await readJsonSafe(rejectedCreate)).toMatchObject({ fields: { [field]: message } })
    expect(productId).toBeNull()

    productId = await createProductFixture(request, token, { title, sku })
    const initialUpdate = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, [field]: 'Original label' },
    })
    expect(initialUpdate.status()).toBe(200)
    const before = await readPersistedProduct(token, productId, key)
    expect(before).toMatchObject({ title, label: 'Original label' })

    const rejected = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, title: `${title} rejected`, [field]: 'Reserved' },
    })
    expect(rejected.status()).toBe(400)
    expect(await readJsonSafe(rejected)).toMatchObject({ fields: { [field]: message } })
    expect(await readPersistedProduct(token, productId, key)).toEqual(before)

    const acceptedTitle = `${title} updated`
    const accepted = await apiRequest(request, 'PUT', PRODUCTS_PATH, {
      token,
      data: { id: productId, title: acceptedTitle, [field]: 'Updated label' },
    })
    expect(accepted.status()).toBe(200)
    const after = await readPersistedProduct(token, productId, key)
    expect(after).toMatchObject({ title: acceptedTitle, label: 'Updated label' })
    expect(after.updated_at).not.toBe(before.updated_at)
  } finally {
    await deleteCatalogProductIfExists(request, token, productId)
    if (createdDefinition) {
      const deleted = await apiRequest(request, 'DELETE', DEFINITIONS_PATH, {
        token,
        data: { entityId: PRODUCT_ENTITY_ID, key },
      })
      expect(deleted.ok()).toBe(true)
    }
  }
})
