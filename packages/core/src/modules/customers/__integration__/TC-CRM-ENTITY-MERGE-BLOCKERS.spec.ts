import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  cleanupOwned,
  createOwned,
  createPerson,
  createViewOnlyUser,
  deleteByIds,
  insertIntegrationMapping,
  insertPortalUser,
  loadPreview,
  mergeBody,
  postMerge,
  scopeOf,
  sqlRows,
  exec,
  type OwnedRecord,
  type Scope,
} from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'catalog', 'customer_accounts', 'integrations', 'auth'] }

const PORTAL_CONFIRMATION = 'customer_accounts.portal_transfer'
const count = async (sql: string, params: unknown[]) => Number((await sqlRows<{ n: string }>(sql, params))[0].n)

async function twoPeople(request: APIRequestContext, token: string, stamp: string, owned: OwnedRecord[]) {
  const leftId = await createPerson(request, token, stamp, 'Left', owned)
  const rightId = await createPerson(request, token, stamp, 'Right', owned)
  return { leftId, rightId }
}

type PriceFixture = { productId: string; priceKindId: string }

async function createPriceFixture(request: APIRequestContext, token: string, stamp: string, owned: OwnedRecord[]): Promise<PriceFixture> {
  const productId = await createProductFixture(request, token, { title: `Merge blockers ${stamp}`, sku: `mb-${stamp}` })
  owned.push({ path: '/api/catalog/products', id: productId })
  const priceKindId = await createOwned(request, token, '/api/catalog/price-kinds', { code: `mb-${stamp}`, title: `Merge blockers ${stamp}`, currencyCode: 'PLN' }, owned)
  return { productId, priceKindId }
}

async function createPrice(
  request: APIRequestContext,
  token: string,
  fixture: PriceFixture,
  customerId: string,
  owned: OwnedRecord[],
  input: { net: number; minQuantity?: number; maxQuantity?: number },
): Promise<string> {
  return createOwned(request, token, '/api/catalog/prices', {
    productId: fixture.productId, customerId, priceKindId: fixture.priceKindId, currencyCode: 'PLN',
    minQuantity: input.minQuantity ?? 1, ...(input.maxQuantity ? { maxQuantity: input.maxQuantity } : {}),
    unitPriceNet: String(input.net), taxRate: 0,
  }, owned)
}

async function mergeCode(response: Awaited<ReturnType<typeof postMerge>>) {
  return (await readJsonSafe<{ code?: string }>(response))?.code
}

test.describe('TC-CRM-ENTITY-MERGE-BLOCKERS: blockers, confirmations and price conflicts', () => {
  test('two people with portal accounts are blocked in preview and rejected with 409 merge_blocked', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const userIds: string[] = []
    try {
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      userIds.push(await insertPortalUser(scope, leftId, `mq-left-${stamp}@example.com`), await insertPortalUser(scope, rightId, `mq-right-${stamp}@example.com`))
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.preflight.blockers.map((entry) => entry.code)).toContain('customer_accounts.both_linked')
      const response = await postMerge(request, token, 'people', mergeBody(preview))
      expect(response.status()).toBe(409)
      expect(await mergeCode(response)).toBe('merge_blocked')
      expect(await count('select count(*) n from customer_entities where id = any($1::uuid[]) and deleted_at is null', [[leftId, rightId]])).toBe(2)
    } finally {
      await deleteByIds('customer_users', userIds)
      await cleanupOwned(request, token, owned)
    }
  })

  test('a portal account only on the source needs confirmation (422), then moves to the survivor on 200', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const userIds: string[] = []
    try {
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const userId = await insertPortalUser(scope, rightId, `mq-source-${stamp}@example.com`)
      userIds.push(userId)
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.preflight.blockers).toHaveLength(0)
      expect(preview.preflight.confirmations.map((entry) => entry.code)).toEqual([PORTAL_CONFIRMATION])
      const rejected = await postMerge(request, token, 'people', mergeBody(preview))
      expect(rejected.status()).toBe(422)
      expect(await mergeCode(rejected)).toBe('merge_confirmation_required')
      expect(await count('select count(*) n from customer_entities where id = $1 and deleted_at is null', [rightId])).toBe(1)
      const accepted = await postMerge(request, token, 'people', mergeBody(preview, { confirmations: [PORTAL_CONFIRMATION] }))
      expect(accepted.status(), await accepted.text()).toBe(200)
      const [user] = await sqlRows<{ person_entity_id: string; is_active: boolean }>('select person_entity_id, is_active from customer_users where id = $1', [userId])
      expect(user.person_entity_id).toBe(leftId)
      expect(user.is_active, 'the portal user keeps their login').toBe(true)
    } finally {
      await deleteByIds('customer_users', userIds)
      await cleanupOwned(request, token, owned)
    }
  })

  test('mappings in the same integration block with the integration name, different integrations both move', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const mappingIds: string[] = []
    try {
      const same = await twoPeople(request, token, stamp, owned)
      mappingIds.push(await insertIntegrationMapping(scope, same.leftId, 'sync_excel', `mq-l-${stamp}`), await insertIntegrationMapping(scope, same.rightId, 'sync_excel', `mq-r-${stamp}`))
      const sameBlocked = await loadPreview(request, token, 'people', same.leftId, same.rightId)
      const blocker = sameBlocked.preflight.blockers.find((entry) => entry.code === 'integrations.both_mapped') as { params?: { integration?: string } } | undefined
      expect(blocker, 'both_mapped blocker is reported').toBeTruthy()
      expect(blocker?.params?.integration, 'the blocker names the integration').toBeTruthy()
      const rejected = await postMerge(request, token, 'people', mergeBody(sameBlocked))
      expect(rejected.status()).toBe(409)
      const body = await readJsonSafe<{ code?: string; blockers?: Array<{ params?: { integration?: string } }> }>(rejected)
      expect(body?.code).toBe('merge_blocked')
      expect(body?.blockers?.[0]?.params?.integration).toBe(blocker?.params?.integration)

      const different = await twoPeople(request, token, stamp, owned)
      mappingIds.push(await insertIntegrationMapping(scope, different.leftId, 'sync_excel', `mq-dl-${stamp}`), await insertIntegrationMapping(scope, different.rightId, 'example_customers_sync', `mq-dr-${stamp}`))
      const preview = await loadPreview(request, token, 'people', different.leftId, different.rightId)
      expect(preview.preflight.blockers).toHaveLength(0)
      const merged = await postMerge(request, token, 'people', mergeBody(preview))
      expect(merged.status(), await merged.text()).toBe(200)
      const rows = await sqlRows<{ internal_entity_id: string }>('select internal_entity_id from sync_external_id_mappings where external_id = any($1::text[])', [[`mq-dl-${stamp}`, `mq-dr-${stamp}`]])
      expect(rows.map((row) => row.internal_entity_id)).toEqual([different.leftId, different.leftId])
    } finally {
      await deleteByIds('sync_external_id_mappings', mappingIds)
      await cleanupOwned(request, token, owned)
    }
  })

  test('a price conflict is a required choice: missing choice returns 422 and writes nothing', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const priceIds = [await createPrice(request, token, fixture, leftId, owned, { net: 100 }), await createPrice(request, token, fixture, rightId, owned, { net: 90 })]
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.preflight.choices).toHaveLength(1)
      const response = await postMerge(request, token, 'people', mergeBody(preview, { choices: {} }))
      expect(response.status()).toBe(422)
      expect(await mergeCode(response)).toBe('merge_choice_required')
      expect(await count('select count(*) n from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds])).toBe(2)
      expect(await count('select count(*) n from customer_entities where id = $1 and deleted_at is null', [rightId])).toBe(1)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('explicitly keeping the left group preserves it and hard-deletes the right group', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const leftPrices = [await createPrice(request, token, fixture, leftId, owned, { net: 100, maxQuantity: 10 }), await createPrice(request, token, fixture, leftId, owned, { net: 80, minQuantity: 11 })]
      const rightPrices = [await createPrice(request, token, fixture, rightId, owned, { net: 90, maxQuantity: 10 }), await createPrice(request, token, fixture, rightId, owned, { net: 70, minQuantity: 11 })]
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const response = await postMerge(request, token, 'people', mergeBody(preview, {}, 'left'))
      expect(response.status(), await response.text()).toBe(200)
      const rows = await sqlRows<{ id: string; customer_id: string }>('select id, customer_id from catalog_product_variant_prices where id = any($1::uuid[])', [[...leftPrices, ...rightPrices]])
      expect(rows.map((row) => row.id).sort()).toEqual([...leftPrices].sort())
      expect(rows.every((row) => row.customer_id === leftId)).toBe(true)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('a price changed in any way after the preview invalidates the acceptance with 409 merge_prices_changed', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      await createPrice(request, token, fixture, leftId, owned, { net: 100, maxQuantity: 10 })
      const rightPrice = await createPrice(request, token, fixture, rightId, owned, { net: 90, maxQuantity: 10 })
      const expectInvalidated = async (label: string, mutate: () => Promise<void>) => {
        const preview = await loadPreview(request, token, 'people', leftId, rightId)
        const body = mergeBody(preview, {}, 'right')
        await mutate()
        const response = await postMerge(request, token, 'people', body)
        expect(response.status(), label).toBe(409)
        expect(await mergeCode(response), label).toBe('merge_prices_changed')
        expect(await count('select count(*) n from customer_entities where id = $1 and deleted_at is null', [rightId]), `${label}: source untouched`).toBe(1)
      }
      let addedPrice = ''
      await expectInvalidated('a price added to a group', async () => {
        addedPrice = await createPrice(request, token, fixture, rightId, owned, { net: 60, maxQuantity: 20 })
      })
      await expectInvalidated('a price removed from a group', async () => {
        const removed = await apiRequest(request, 'DELETE', `/api/catalog/prices?id=${addedPrice}`, { token })
        expect(removed.ok(), await removed.text()).toBeTruthy()
      })
      let replacement = ''
      await expectInvalidated('a price deleted and replaced by an identical new row', async () => {
        const removed = await apiRequest(request, 'DELETE', `/api/catalog/prices?id=${rightPrice}`, { token })
        expect(removed.ok(), await removed.text()).toBeTruthy()
        replacement = await createPrice(request, token, fixture, rightId, owned, { net: 90, maxQuantity: 10 })
      })
      const fresh = await loadPreview(request, token, 'people', leftId, rightId)
      expect(fresh.preflight.choices[0].right.map((row) => row.id), 'the refreshed preview shows the replacement').toEqual([replacement])
      const accepted = await postMerge(request, token, 'people', mergeBody(fresh, {}, 'right'))
      expect(accepted.status(), 'renewed acceptance succeeds').toBe(200)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('prices with different minimum quantities stay separate and both move to the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const priceIds = [await createPrice(request, token, fixture, leftId, owned, { net: 100, minQuantity: 1 }), await createPrice(request, token, fixture, rightId, owned, { net: 95, minQuantity: 10 })]
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.preflight.choices, 'different minimum quantities do not conflict').toHaveLength(0)
      const response = await postMerge(request, token, 'people', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      const rows = await sqlRows<{ customer_id: string }>('select customer_id from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds])
      expect(rows).toHaveLength(2)
      expect(rows.every((row) => row.customer_id === leftId)).toBe(true)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('a caller who cannot view prices is blocked without any price data being disclosed', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope: Scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const merger = await createViewOnlyUser(request, superadminToken, scope, stamp, ['customers.people.view', 'customers.people.manage', 'customers.people.merge'])
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const priceIds = [await createPrice(request, token, fixture, leftId, owned, { net: 111 }), await createPrice(request, token, fixture, rightId, owned, { net: 222 })]
      const adminPreview = await loadPreview(request, token, 'people', leftId, rightId)
      const preview = await loadPreview(request, merger.token, 'people', leftId, rightId)
      expect(preview.preflight.blockers.map((entry) => entry.code)).toContain('catalog_price_access_required')
      expect(preview.preflight.choices).toHaveLength(0)
      const serialized = JSON.stringify(preview)
      for (const secret of ['111', '222', ...priceIds]) expect(serialized, `no price data (${secret}) is disclosed`).not.toContain(secret)
      const response = await postMerge(request, merger.token, 'people', mergeBody(adminPreview, {}, 'left'))
      expect(response.status()).toBe(409)
      expect(await mergeCode(response)).toBe('merge_blocked')
      expect(await count('select count(*) n from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds])).toBe(2)
    } finally {
      await merger.cleanup()
      await cleanupOwned(request, token, owned)
    }
  })

  test('UI: submission stays disabled until every price conflict has an explicit choice, with no default', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const fixture = await createPriceFixture(request, token, stamp, owned)
      const { leftId, rightId } = await twoPeople(request, token, stamp, owned)
      const priceIds = [await createPrice(request, token, fixture, leftId, owned, { net: 100 }), await createPrice(request, token, fixture, rightId, owned, { net: 90 })]
      await login(page, 'admin')
      await page.goto(`/backend/customers/people/merge?left=${leftId}&right=${rightId}`)
      const submit = page.getByRole('button', { name: 'Merge people' })
      await expect(submit).toBeVisible()
      const keepLeft = page.getByRole('radio', { name: 'Keep all Left prices' })
      const keepRight = page.getByRole('radio', { name: 'Keep all Right prices' })
      await expect(keepLeft).not.toBeChecked()
      await expect(keepRight).not.toBeChecked()
      await expect(submit, 'no default price selection blocks submission').toBeDisabled()
      await keepRight.click()
      await expect(submit).toBeEnabled()
      await submit.click()
      await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Merge records' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/people-v2\/[0-9a-f-]{36}/)
      const rows = await sqlRows<{ id: string }>('select id from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds])
      expect(rows.map((row) => row.id), 'the right group was kept').toEqual([priceIds[1]])
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })
})
