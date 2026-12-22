import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, createPersonFixture, createDealFixture, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import { createProductFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { EntityMergeParticipantChoice, EntityMergeParticipantChoiceSelection } from '@open-mercato/shared/lib/entities/merge-participants'

export const integrationMeta = { dependsOnModules: ['customers', 'catalog', 'auth', 'documents', 'staff', 'cart', 'integrations', 'customer_accounts', 'warranty_claims', 'customer_groups', 'translations', 'messages', 'workflows', 'communication_channels', 'attachments'] }

type Kind = 'people' | 'companies'
type PreviewRecord = { id: string; updatedAt: string; fields: Record<string, unknown>; customFields: Record<string, unknown> }
type Preview = { left: PreviewRecord; right: PreviewRecord; preflight: { choices: EntityMergeParticipantChoice[]; blockers: unknown[] } }
type OwnedRecord = { path: string; id: string }

async function preview(request: APIRequestContext, token: string, kind: Kind, leftId: string, rightId: string): Promise<Preview> {
  const response = await apiRequest(request, 'GET', `/api/customers/${kind}/merge?left=${leftId}&right=${rightId}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<Preview>(response)
  expect(body?.left.id).toBe(leftId)
  expect(body?.right.id).toBe(rightId)
  return body!
}

function bodyFor(value: Preview, selected: 'left' | 'right' = 'left') {
  const choices: Record<string, EntityMergeParticipantChoiceSelection> = {}
  for (const choice of value.preflight.choices) {
    choices[choice.key] = {
      side: selected,
      left: choice.left.map(({ id, updatedAt }) => ({ id, updatedAt })),
      right: choice.right.map(({ id, updatedAt }) => ({ id, updatedAt })),
    }
  }
  return {
    leftId: value.left.id, rightId: value.right.id,
    survivorId: value.left.id, sourceId: value.right.id,
    survivorUpdatedAt: value.left.updatedAt, sourceUpdatedAt: value.right.updatedAt,
    values: value.left.fields, customFields: value.left.customFields,
    primaryAddressId: null, confirmations: [], choices,
  }
}

async function cleanup(request: APIRequestContext, token: string, records: OwnedRecord[]) {
  const failures: string[] = []
  for (const record of [...records].reverse()) {
    const response = await apiRequest(request, 'DELETE', `${record.path}?id=${record.id}`, { token })
    if (![200, 204, 404].includes(response.status())) failures.push(`${record.path}: ${response.status()}`)
  }
  expect(failures, 'All owned fixtures should be removed').toEqual([])
}

async function create(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>, records: OwnedRecord[]) {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.ok(), await response.text()).toBeTruthy()
  const body = await readJsonSafe<{ id: string }>(response)
  expect(body?.id).toBeTruthy()
  records.push({ path, id: body!.id })
  return body!.id
}

for (const kind of ['people', 'companies'] as const) {
  test(`${kind}: stale versions reject without changes, then merge moves deal links`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const records: OwnedRecord[] = []
    const stamp = randomUUID()
    try {
      const ids: string[] = []
      for (const side of ['left', 'right']) {
        const name = `Merge ${side} ${stamp}`
        const id = kind === 'companies'
          ? await createCompanyFixture(request, token, name)
          : await createPersonFixture(request, token, { firstName: 'Merge', lastName: side, displayName: name })
        ids.push(id)
        records.push({ path: `/api/customers/${kind}`, id })
      }
      const dealId = await createDealFixture(request, token, {
        title: `Merge deal ${stamp}`,
        ...(kind === 'companies' ? { companyIds: ids } : { personIds: ids }),
      })
      records.push({ path: '/api/customers/deals', id: dealId })
      const before = await preview(request, token, kind, ids[0], ids[1])
      const payload = bodyFor(before)
      const rejected = await apiRequest(request, 'POST', `/api/customers/${kind}/merge`, {
        token, data: { ...payload, sourceUpdatedAt: '2000-01-01T00:00:00.000Z' },
      })
      expect(rejected.status()).toBe(409)
      await preview(request, token, kind, ids[0], ids[1])
      const merged = await apiRequest(request, 'POST', `/api/customers/${kind}/merge`, { token, data: payload })
      expect(merged.status(), await merged.text()).toBe(200)
      await withClient(async (client) => {
        const source = await client.query<{ deleted_at: string | null }>('select deleted_at from customer_entities where id = $1', [ids[1]])
        expect(source.rows[0].deleted_at).not.toBeNull()
        const query = kind === 'companies'
          ? 'select company_entity_id as entity_id from customer_deal_companies where deal_id = $1'
          : 'select person_entity_id as entity_id from customer_deal_people where deal_id = $1'
        const links = await client.query<{ entity_id: string }>(query, [dealId])
        expect(links.rows.map((row) => row.entity_id)).toEqual([ids[0]])
      })
    } finally {
      await cleanup(request, token, records)
    }
  })
}

for (const kind of ['people', 'companies'] as const) {
  test(`${kind}: a merge drops the stored email thread summaries of both records and leaves the erasure epoch alone`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(token)
    const records: OwnedRecord[] = []
    const stamp = randomUUID()
    const summaryIds = [randomUUID(), randomUUID(), randomUUID()]
    try {
      const ids: string[] = []
      for (const side of ['left', 'right', 'other']) {
        const name = `Merge summaries ${side} ${stamp}`
        const id = kind === 'companies'
          ? await createCompanyFixture(request, token, name)
          : await createPersonFixture(request, token, { firstName: 'Merge', lastName: side, displayName: name })
        ids.push(id)
        records.push({ path: `/api/customers/${kind}`, id })
      }
      const readEpoch = () => withClient(async (client) => (await client.query<{ epoch: number }>(
        'select epoch from customer_email_thread_summary_epochs where tenant_id = $1', [tenantId],
      )).rows[0]?.epoch ?? 0)
      await withClient(async (client) => {
        for (const [index, entityId] of ids.entries()) {
          await client.query(
            `insert into customer_email_thread_summaries
               (id, tenant_id, organization_id, entity_id, thread_key, message_set_digest, locale, summary, sentiment, message_count, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, 'en', 'QA summary', 'neutral', 1, now(), now())`,
            [summaryIds[index], tenantId, organizationId, entityId, `thread-${stamp}`, 'a'.repeat(64)],
          )
        }
      })
      const epochBefore = await readEpoch()
      const merged = await apiRequest(request, 'POST', `/api/customers/${kind}/merge`, {
        token, data: bodyFor(await preview(request, token, kind, ids[0], ids[1])),
      })
      expect(merged.status(), await merged.text()).toBe(200)
      await withClient(async (client) => {
        const remaining = await client.query<{ entity_id: string }>(
          'select entity_id from customer_email_thread_summaries where id = any($1::uuid[])', [summaryIds],
        )
        expect(remaining.rows.map((row) => row.entity_id)).toEqual([ids[2]])
      })
      expect(await readEpoch(), 'a merge is not an erasure').toBe(epochBefore)
    } finally {
      await withClient((client) => client.query('delete from customer_email_thread_summaries where id = any($1::uuid[])', [summaryIds]))
      await cleanup(request, token, records)
    }
  })
}

test('price groups require fresh acceptance and delete only the rejected complete group', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const records: OwnedRecord[] = []
  const stamp = randomUUID()
  try {
    const productId = await createProductFixture(request, token, { title: `Merge prices ${stamp}`, sku: `merge-${stamp}` })
    records.push({ path: '/api/catalog/products', id: productId })
    const priceKindId = await create(request, token, '/api/catalog/price-kinds', { code: `merge-${stamp}`, title: `Merge ${stamp}`, currencyCode: 'PLN' }, records)
    const ids: string[] = []
    for (const side of ['left', 'right']) {
      const id = await createCompanyFixture(request, token, `Prices ${side} ${stamp}`)
      ids.push(id)
      records.push({ path: '/api/customers/companies', id })
    }
    const priceIds: string[][] = [[], []]
    for (const [side, customerId] of ids.entries()) {
      for (const maxQuantity of [10, 20]) {
        const id = await create(request, token, '/api/catalog/prices', {
          productId, customerId, priceKindId, currencyCode: 'PLN', minQuantity: 1, maxQuantity,
          unitPriceNet: String(100 + side * 10 + maxQuantity), taxRate: 0,
        }, records)
        priceIds[side].push(id)
      }
    }
    const before = await preview(request, token, 'companies', ids[0], ids[1])
    expect(before.preflight.choices).toHaveLength(1)
    expect(before.preflight.choices[0].left).toHaveLength(2)
    expect(before.preflight.choices[0].right).toHaveLength(2)
    const stale = bodyFor(before, 'right')
    const changedPrice = before.preflight.choices[0].left.find((row) => row.id === priceIds[0][0])!
    const update = await apiRequest(request, 'PUT', '/api/catalog/prices', {
      token, data: { id: changedPrice.id, unitPriceNet: '999' },
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: changedPrice.updatedAt },
    })
    expect(update.ok(), await update.text()).toBeTruthy()
    const rejected = await apiRequest(request, 'POST', '/api/customers/companies/merge', { token, data: stale })
    expect(rejected.status()).toBe(409)
    expect((await readJsonSafe<{ code: string }>(rejected))?.code).toBe('merge_prices_changed')
    await withClient(async (client) => {
      const rows = await client.query('select id from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds.flat()])
      expect(rows.rows).toHaveLength(4)
      const source = await client.query<{ deleted_at: string | null }>('select deleted_at from customer_entities where id = $1', [ids[1]])
      expect(source.rows[0].deleted_at).toBeNull()
    })
    const fresh = await preview(request, token, 'companies', ids[0], ids[1])
    const accepted = await apiRequest(request, 'POST', '/api/customers/companies/merge', { token, data: bodyFor(fresh, 'right') })
    expect(accepted.status(), await accepted.text()).toBe(200)
    await withClient(async (client) => {
      const prices = await client.query<{ id: string; customer_id: string }>('select id, customer_id from catalog_product_variant_prices where id = any($1::uuid[])', [priceIds.flat()])
      expect(prices.rows.map((row) => row.id).sort()).toEqual([...priceIds[1]].sort())
      expect(prices.rows.every((row) => row.customer_id === ids[0])).toBe(true)
    })
  } finally {
    await cleanup(request, token, records)
  }
})
