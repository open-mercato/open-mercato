import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, createVariantFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

test('undo of a product delete restores translations of the product and its variant', async ({ request }) => {
  skipIfUndoTestsDisabled()
  const token = await getAuthToken(request, 'admin')
  const sku = `QA-8330-${randomUUID()}`
  const productId = await createProductFixture(request, token, { title: 'QA product translation', sku })
  const { organizationId, tenantId } = getTokenScope(token)
  let replacementVariantId: string | null = null
  try {
    const variantId = await createVariantFixture(request, token, { productId, name: 'QA variant', sku: sku + '-1' })
    replacementVariantId = await createVariantFixture(request, token, { productId, name: 'QA replacement variant', sku: sku + '-2' })
    const replacementPath = `/api/translations/catalog:catalog_product_variant/${replacementVariantId}`
    const replacement = { de: { name: 'Neuere Variante' } }
    const translations = [
      { path: `/api/translations/catalog:catalog_product/${productId}`, values: { pl: { title: 'Przykładowy produkt' } } },
      { path: `/api/translations/catalog:catalog_product_variant/${variantId}`, values: { de: { name: 'Beispielvariante' } } },
    ]
    const originalSecondVariant = { path: replacementPath, values: { de: { name: 'Ursprüngliche Variante' } } }
    for (const { path, values } of [...translations, originalSecondVariant]) {
      const saved = await apiRequest(request, 'PUT', path, { token, data: values })
      expect(saved.ok(), 'save translations before deleting product').toBeTruthy()
    }
    const deleted = await apiRequest(request, 'DELETE', `/api/catalog/products?id=${productId}`, { token })
    expect(deleted.ok()).toBeTruthy()
    const deleteOperation = expectOperation(deleted, 'catalog.products.delete')
    const remainingTranslations = await withClient(async (client) => client.query(
      `select id from entity_translations where tenant_id = $1 and organization_id = $2 and
       ((entity_type = $3 and entity_id = $4) or (entity_type = $5 and entity_id in ($6, $7)))`,
      [tenantId, organizationId, 'catalog:catalog_product', productId, 'catalog:catalog_product_variant', variantId, replacementVariantId],
    ))
    expect(remainingTranslations.rows).toEqual([])

    // The translation API requires a live owner. Seed the replacement in the
    // same scope during the window where product delete has removed that owner.
    await withClient(async (client) => client.query(
      `insert into entity_translations (entity_type, entity_id, organization_id, tenant_id, translations)
       values ($1, $2, $3, $4, $5::jsonb)`,
      ['catalog:catalog_product_variant', replacementVariantId, organizationId, tenantId, JSON.stringify(replacement)],
    ))
    await undoOk(request, token, deleteOperation.undoToken, 'catalog.products.delete undo')
    for (const { path, values } of [...translations, { path: replacementPath, values: replacement }]) {
      const response = await apiRequest(request, 'GET', path, { token })
      expect(response.ok()).toBeTruthy()
      expect((await response.json()).translations).toEqual(values)
    }
  } finally {
    await deleteCatalogProductIfExists(request, token, productId)
    if (replacementVariantId) {
      await withClient(async (client) => client.query(
        `delete from entity_translations where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4`,
        ['catalog:catalog_product_variant', replacementVariantId, tenantId, organizationId],
      ))
    }
  }
})
