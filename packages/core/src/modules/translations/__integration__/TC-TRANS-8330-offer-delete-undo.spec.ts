import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, getTokenScope, readJsonSafe, expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

const entityType = 'catalog:catalog_offer'
const offersPath = '/api/catalog/offers'
const channelsPath = '/api/sales/channels'

for (const preserveReplacement of [false, true]) {
  test(preserveReplacement
    ? 'offer delete undo preserves a newer scoped translation'
    : 'offer delete undo restores the original scoped translation', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)
    const stamp = randomUUID()
    const productId = await createProductFixture(request, token, { title: 'QA offer translation', sku: `QA-${stamp}` })
    let channelId: string | null = null
    let offerId: string | null = null
    try {
      const channel = await apiRequest(request, 'POST', channelsPath, {
        token, data: { name: 'QA offer translation', code: `qa-${stamp}` },
      })
      expect(channel.ok()).toBeTruthy()
      const channelBody = await readJsonSafe<{ channelId?: string; id?: string }>(channel)
      channelId = expectId(channelBody?.channelId ?? channelBody?.id, 'channel id')
      const offer = await apiRequest(request, 'POST', offersPath, {
        token, data: { productId, channelId, title: 'QA offer' },
      })
      expect(offer.ok()).toBeTruthy()
      offerId = expectId((await readJsonSafe<{ id?: string }>(offer))?.id, 'offer id')
      const translationPath = `/api/translations/${entityType}/${offerId}`
      const original = { pl: { title: 'Pierwotna oferta' } }
      const replacement = { pl: { title: 'Nowsza oferta' } }
      const saved = await apiRequest(request, 'PUT', translationPath, { token, data: original })
      expect(saved.ok()).toBeTruthy()

      const deleted = await apiRequest(request, 'DELETE', `${offersPath}?id=${offerId}`, { token })
      expect(deleted.ok()).toBeTruthy()
      const operation = expectOperation(deleted, 'catalog.offers.delete')
      const remaining = await withClient((client) => client.query(
        'select id from entity_translations where tenant_id = $1 and organization_id = $2 and entity_type = $3 and entity_id = $4',
        [tenantId, organizationId, entityType, offerId],
      ))
      expect(remaining.rows).toEqual([])

      if (preserveReplacement) {
        await withClient((client) => client.query(
          `insert into entity_translations (tenant_id, organization_id, entity_type, entity_id, translations)
           values ($1, $2, $3, $4, $5::jsonb)`,
          [tenantId, organizationId, entityType, offerId, JSON.stringify(replacement)],
        ))
      }
      await undoOk(request, token, operation.undoToken, 'catalog.offers.delete undo')
      const response = await apiRequest(request, 'GET', translationPath, { token })
      expect(response.ok()).toBeTruthy()
      expect((await readJsonSafe<{ translations: unknown }>(response))?.translations).toEqual(
        preserveReplacement ? replacement : original,
      )
    } finally {
      if (offerId) {
        await deleteGeneralEntityIfExists(request, token, offersPath, offerId)
        await withClient((client) => client.query(
          'delete from entity_translations where tenant_id = $1 and organization_id = $2 and entity_type = $3 and entity_id = $4',
          [tenantId, organizationId, entityType, offerId],
        ))
      }
      await deleteCatalogProductIfExists(request, token, productId)
      if (channelId) await deleteGeneralEntityIfExists(request, token, channelsPath, channelId)
    }
  })
}
