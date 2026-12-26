import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, RelationshipTenant } from '../helpers/relationshipTenant'
import {
  accessLevel,
  clearFieldPolicies,
  DEFAULT_MASK,
  dealDetail,
  exportDeals,
  FIELD_QUERY_DENIED,
  fieldValue,
  grantUserFeatures,
  hasAccessFields,
  hasField,
  listDeal,
  revealFeature,
  SELLER_FEATURES,
  setFieldPolicy,
} from '../helpers/fieldPolicies'

/**
 * TC-ACCESS-SCOPES-015: field access on reads.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 7 integration tests).
 * The deal field binding comes from the test-only `access_scope_fixtures` module (`value_amount`,
 * `probability`, `description`, and `weighted_value` derived from `value_amount` + `probability`).
 * Field policies are tenant-wide, so every test runs in its own tenant (`RelationshipTenant`).
 *
 * Covers: masked and hidden values in the deal list, detail, export and search, `_access.fields`
 * levels, a derived field taking the strictest level of its sources, a reveal feature held in one
 * company only, filter and sort denial (and a tenant-wide holder who may filter), the deal timeline,
 * and a tenant without field policies (inert by data).
 */

const ALL = '__all__'
const SEARCH_POLL_TIMEOUT_MS = 30_000

function filterByValueAbove(amount: number): string {
  const query = new URLSearchParams({
    'filter[v]': '2',
    'filter[root][combinator]': 'and',
    'filter[root][children][0][type]': 'rule',
    'filter[root][children][0][field]': 'value_amount',
    'filter[root][children][0][op]': 'greater_than',
    'filter[root][children][0][value]': String(amount),
    pageSize: '100',
  })
  return `/api/customers/deals?${query}`
}

type TimelineItem = Record<string, unknown> & { id?: string }
type TimelineBody = {
  columns?: Array<{ amounts?: unknown[] }>
  lanes?: Array<{ amounts?: unknown[]; cells?: Array<{ items?: TimelineItem[] }> }>
}

function timelineItems(body: TimelineBody | null): TimelineItem[] {
  return (body?.lanes ?? []).flatMap((lane) => (lane.cells ?? []).flatMap((cell) => cell.items ?? []))
}

test.describe('TC-ACCESS-SCOPES-015: field access on reads', () => {
  test('masked and hidden deal fields in list, detail, export and search; a derived field takes the strictest source', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-reads')
    try {
      const rep = await tenant.user('rep', [...SELLER_FEATURES, 'search.view'], null)
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      await setFieldPolicy(tenant, 'description', 'hidden')
      const word = `Qafield${tenant.marker}`
      const secret = `Hush${tenant.marker}`
      const deal = await tenant.deal(word, null, { valueAmount: 98765, valueCurrency: 'USD', probability: 40, description: secret })

      const row = await listDeal(tenant, rep.token, deal)
      expect(fieldValue(row, 'value_amount'), 'list masks the value').toBe(DEFAULT_MASK)
      expect(hasField(row, 'description'), 'list drops the hidden field').toBe(false)
      expect(fieldValue(row, 'probability'), 'an ungoverned field stays clear').toBe(40)
      expect(accessLevel(row, 'value_amount')).toBe('masked')
      expect(accessLevel(row, 'valueAmount'), 'levels are reported under the camelCase key too').toBe('masked')
      expect(accessLevel(row, 'description')).toBe('hidden')
      expect(accessLevel(row, 'weighted_value'), 'derived from a masked source').toBe('masked')

      const detail = await dealDetail(tenant, rep.token, deal)
      expect(detail.valueAmount).toBe(DEFAULT_MASK)
      expect(hasField(detail, 'description')).toBe(false)
      expect(accessLevel(detail, 'valueAmount')).toBe('masked')
      expect(accessLevel(detail, 'description')).toBe('hidden')

      const exported = await exportDeals(tenant, rep.token, [deal])
      const exportedText = JSON.stringify(exported)
      expect(exported.map((item) => item.Id ?? item.id)).toEqual([deal])
      expect(exportedText, 'export carries the mask').toContain(DEFAULT_MASK)
      expect(exportedText).not.toContain('98765')
      expect(exportedText).not.toContain(secret)
      expect(exportedText, 'export rows carry no _access metadata').not.toContain('_access')

      const searchRep = async (query: string) => {
        const params = new URLSearchParams({ q: query, limit: '20', entityTypes: DEAL_ENTITY, strategies: 'tokens' })
        const response = await tenant.call('GET', `/api/search/search?${params}`, undefined, rep.token)
        const body = await readJsonSafe<{ results?: Array<{ recordId?: string; presenter?: Record<string, unknown> }> }>(response)
        expect(response.status(), `search ${query}`).toBe(200)
        return body?.results ?? []
      }
      await expect.poll(async () => (await searchRep(word)).map((result) => result.recordId), {
        message: 'search indexes the deal by its title',
        timeout: SEARCH_POLL_TIMEOUT_MS,
      }).toContain(deal)
      const presenter = JSON.stringify((await searchRep(word)).find((result) => result.recordId === deal)?.presenter ?? {})
      expect(presenter, 'the search presenter shows the mask').toContain(DEFAULT_MASK)
      expect(presenter).not.toContain('98765')
      expect((await searchRep(secret)).map((result) => result.recordId), 'a hidden field is not indexed').not.toContain(deal)

      const adminRow = await listDeal(tenant, tenant.admin.token, deal)
      expect(String(fieldValue(adminRow, 'value_amount')), 'a holder of every unlock sees the value').toBe('98765')
      expect(fieldValue(adminRow, 'description')).toBe(secret)

      await setFieldPolicy(tenant, 'probability', 'hidden')
      const strictest = await listDeal(tenant, rep.token, deal)
      expect(hasField(strictest, 'probability')).toBe(false)
      expect(accessLevel(strictest, 'value_amount')).toBe('masked')
      expect(accessLevel(strictest, 'weighted_value'), 'masked + hidden sources make the derived field hidden').toBe('hidden')
      expect(accessLevel(adminRow, 'weighted_value'), 'a derived field is never editable').toBe('read_only')
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('a reveal feature in one company shows the value there and the mask elsewhere; the timeline follows', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-company')
    try {
      const companyB = await tenant.organization('B')
      const rep = await tenant.user('rep', SELLER_FEATURES, null)
      await grantUserFeatures(tenant, rep.id, [revealFeature('value_amount')], [tenant.organizationId])
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      const today = new Date().toISOString().slice(0, 10)
      const dealA = await tenant.deal('company A', null, { valueAmount: 1250, valueCurrency: 'USD', probability: 40, expectedCloseAt: today })
      const dealB = await tenant.deal('company B', null, { valueAmount: 777, valueCurrency: 'USD', probability: 30, expectedCloseAt: today }, companyB)

      const query = new URLSearchParams({ ids: [dealA, dealB].join(','), pageSize: '100' })
      const listResponse = await tenant.call('GET', `/api/customers/deals?${query}`, undefined, rep.token, ALL)
      const listBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(listResponse)
      expect(listResponse.status()).toBe(200)
      const rowA = (listBody?.items ?? []).find((item) => item.id === dealA)
      const rowB = (listBody?.items ?? []).find((item) => item.id === dealB)
      expect(rowA && rowB, 'both companies are listed').toBeTruthy()
      expect(String(fieldValue(rowA!, 'value_amount')), 'clear in the company of the reveal grant').toBe('1250')
      expect(accessLevel(rowA!, 'value_amount'), 'readable but not editable without the edit feature').toBe('read_only')
      expect(fieldValue(rowB!, 'value_amount'), 'masked in the other company').toBe(DEFAULT_MASK)
      expect(accessLevel(rowB!, 'value_amount')).toBe('masked')

      expect(String((await dealDetail(tenant, rep.token, dealA)).valueAmount)).toBe('1250')
      expect((await dealDetail(tenant, rep.token, dealB)).valueAmount).toBe(DEFAULT_MASK)

      const timeline = await tenant.call('GET', '/api/customers/deals/timeline?bucket=week&groupBy=owner', undefined, rep.token, ALL)
      const timelineBody = await readJsonSafe<TimelineBody>(timeline)
      expect(timeline.status()).toBe(200)
      const items = timelineItems(timelineBody)
      const itemA = items.find((item) => item.id === dealA)
      const itemB = items.find((item) => item.id === dealB)
      expect(itemA && itemB, 'both deals are on the timeline').toBeTruthy()
      expect(itemA!.valueAmount, 'timeline value in the reveal company').toBe(1250)
      expect(itemB!.valueAmount, 'timeline value elsewhere is withheld').toBeNull()
      expect(accessLevel(itemB!, 'valueAmount')).toBe('masked')
      for (const lane of timelineBody?.lanes ?? []) expect(lane.amounts ?? [], 'lane totals would leak masked values').toEqual([])
      for (const column of timelineBody?.columns ?? []) expect(column.amounts ?? []).toEqual([])
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('filtering or sorting by a masked field is refused unless the reveal covers every reachable company', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'field-query')
    try {
      const companyB = await tenant.organization('B')
      const partial = await tenant.user('partial', SELLER_FEATURES, null)
      await grantUserFeatures(tenant, partial.id, [revealFeature('value_amount')], [tenant.organizationId])
      const holder = await tenant.user('holder', [...SELLER_FEATURES, revealFeature('value_amount')], null)
      await setFieldPolicy(tenant, 'value_amount', 'masked')
      const dealA = await tenant.deal('query A', null, { valueAmount: 1250, valueCurrency: 'USD' })
      const dealB = await tenant.deal('query B', null, { valueAmount: 777, valueCurrency: 'USD' }, companyB)

      const sorted = await tenant.call('GET', '/api/customers/deals?sortField=valueAmount&sortDir=desc', undefined, partial.token, ALL)
      expect(sorted.status(), `sort by a masked field: ${await sorted.text()}`).toBe(403)
      expect(await readErrorCode(sorted)).toBe(FIELD_QUERY_DENIED)
      const filtered = await tenant.call('GET', filterByValueAbove(1000), undefined, partial.token, ALL)
      expect(filtered.status(), `filter by a masked field: ${await filtered.text()}`).toBe(403)
      expect(await readErrorCode(filtered)).toBe(FIELD_QUERY_DENIED)
      const unrelated = await tenant.call('GET', '/api/customers/deals?sortField=title', undefined, partial.token, ALL)
      expect(unrelated.status(), 'other fields stay sortable').toBe(200)

      const holderFiltered = await tenant.call('GET', filterByValueAbove(1000), undefined, holder.token, ALL)
      const holderBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(holderFiltered)
      expect(holderFiltered.status(), 'a tenant-wide reveal holder may filter').toBe(200)
      const ids = (holderBody?.items ?? []).map((item) => item.id)
      expect(ids).toContain(dealA)
      expect(ids).not.toContain(dealB)
      const holderSorted = await tenant.call('GET', '/api/customers/deals?sortField=valueAmount&sortDir=desc', undefined, holder.token, ALL)
      expect(holderSorted.status(), 'and sort').toBe(200)
    } finally {
      await clearFieldPolicies(tenant)
      await tenant.cleanup()
    }
  })

  test('inert by data: without a field policy values are clear and no field levels are reported', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'field-inert')
    try {
      const rep = await tenant.user('rep', SELLER_FEATURES, null)
      const deal = await tenant.deal('inert', null, { valueAmount: 4321, valueCurrency: 'USD', probability: 20, description: 'open plan' })
      const row = await listDeal(tenant, rep.token, deal)
      expect(String(fieldValue(row, 'value_amount'))).toBe('4321')
      expect(fieldValue(row, 'description')).toBe('open plan')
      expect(hasAccessFields(row), 'no _access.fields in the list').toBe(false)
      const detail = await dealDetail(tenant, rep.token, deal)
      expect(String(detail.valueAmount)).toBe('4321')
      expect(hasAccessFields(detail), 'no _access.fields in the detail').toBe(false)
      const sorted = await tenant.call('GET', '/api/customers/deals?sortField=valueAmount', undefined, rep.token)
      expect(sorted.status(), 'sorting by the bound field is allowed').toBe(200)
    } finally {
      await tenant.cleanup()
    }
  })
})
