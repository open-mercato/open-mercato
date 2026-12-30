import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-023 to TC-DASH-027: declared dashboard filters, phase 1 of
 * `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`.
 *
 * Drives the real chain (route, declared filter resolution, aggregation SQL, PostgreSQL) for view
 * filters by dimension, block filters by filter id, the date a request counts by, group sort, the
 * catalog declarations and the filter values route.
 *
 * Self-contained: every deal it counts is created here and deleted in `finally`. Each data request
 * also carries the run's own deal ids as a raw filter, so neither other records nor the two-minute
 * widget-data cache of an earlier run can change a count.
 */

const API = {
  deals: '/api/customers/deals',
  widgetData: '/api/dashboards/widgets/data',
  catalog: '/api/dashboards/analytics/catalog',
  filterValues: '/api/dashboards/analytics/filter-values',
}

type GroupItem = { groupKey: unknown; groupLabel?: string; value: number | null }
type WidgetDataBody = { value?: number | null; data?: GroupItem[]; skippedViewFilters?: string[]; error?: string }
type FilterValuesBody = { items?: Array<{ value: string; label: string }>; truncated?: boolean }
type CatalogBody = {
  entities?: Array<{
    entityType: string
    dateFields?: Array<{ field: string; label: string; isDefault: boolean }>
    filterFields?: Array<{ id: string; kind: string; label: string; dimension: string; shared: boolean; via: boolean }>
  }>
}

function userIdFromToken(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown }
  expect(typeof payload.sub, 'the auth token should carry the user id').toBe('string')
  return payload.sub as string
}

async function postWidgetData(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: WidgetDataBody | null }> {
  const response = await apiRequest(request, 'POST', API.widgetData, { token, data })
  return { status: response.status(), body: await readJsonSafe<WidgetDataBody>(response) }
}

async function countDeals(
  request: APIRequestContext,
  token: string,
  dealIds: string[],
  extra: Record<string, unknown>,
): Promise<number | null | undefined> {
  const { status, body } = await postWidgetData(request, token, {
    entityType: 'customers:deals',
    metric: { field: 'id', aggregate: 'count' },
    filters: [{ field: 'id', operator: 'in', value: dealIds }],
    ...extra,
  })
  expect(status, `widget data should answer 200, got ${JSON.stringify(body)}`).toBe(200)
  return body?.value
}

test.describe('TC-DASH-023 to 027: declared dashboard filters', () => {
  test('TC-DASH-023: a view filter narrows by dimension and reports where it cannot apply', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const adminId = userIdFromToken(adminToken)
    const employeeId = userIdFromToken(employeeToken)
    const stamp = Date.now()
    const dealIds: string[] = []

    try {
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-023 admin ${stamp}`, ownerUserId: adminId }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-023 employee ${stamp}`, ownerUserId: employeeId }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-023 unowned ${stamp}` }))

      const owner = (operator: 'in' | 'not_in', includeEmpty?: boolean) => ({
        viewFilters: [{ dimension: 'owner', operator, values: [adminId], ...(includeEmpty ? { includeEmpty } : {}) }],
      })

      expect(await countDeals(request, adminToken, dealIds, owner('in'))).toBe(1)
      expect(await countDeals(request, adminToken, dealIds, owner('in', true))).toBe(2)
      expect(await countDeals(request, adminToken, dealIds, owner('not_in'))).toBe(2)
      expect(await countDeals(request, adminToken, dealIds, owner('not_in', true))).toBe(1)

      const applied = await postWidgetData(request, adminToken, {
        entityType: 'customers:deals',
        metric: { field: 'id', aggregate: 'count' },
        filters: [{ field: 'id', operator: 'in', value: dealIds }],
        ...owner('in'),
      })
      expect(applied.body, 'a filter the entity applies must not be reported as skipped').not.toHaveProperty('skippedViewFilters')

      const skipped = await postWidgetData(request, adminToken, {
        entityType: 'sales:orders',
        metric: { field: 'id', aggregate: 'count' },
        viewFilters: [
          { dimension: 'owner', operator: 'in', values: [adminId] },
          { dimension: 'customers:deals.status', operator: 'in', values: ['open'] },
        ],
      })
      expect(skipped.status).toBe(200)
      expect(
        skipped.body?.skippedViewFilters,
        'orders have no owner field, and a filter scoped to deals is not theirs to report',
      ).toEqual(['owner'])

      const invalidId = await postWidgetData(request, adminToken, {
        entityType: 'customers:deals',
        metric: { field: 'id', aggregate: 'count' },
        viewFilters: [{ dimension: 'owner', operator: 'in', values: ['not-a-record-id'] }],
      })
      expect(invalidId.status, 'a value that is not a record id must be refused, never sent to PostgreSQL').toBe(400)

      const tooMany = await postWidgetData(request, adminToken, {
        entityType: 'customers:deals',
        metric: { field: 'id', aggregate: 'count' },
        viewFilters: Array.from({ length: 6 }, () => ({ dimension: 'owner', operator: 'in', values: [adminId] })),
      })
      expect(tooMany.status).toBe(400)
    } finally {
      for (const dealId of dealIds) await deleteEntityIfExists(request, adminToken, API.deals, dealId)
    }
  })

  test('TC-DASH-024: a request counts by the date it names', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const dealIds: string[] = []

    try {
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-024 march ${stamp}`, expectedCloseAt: '2031-03-10T12:00:00.000Z' }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-024 june ${stamp}`, expectedCloseAt: '2031-06-10T12:00:00.000Z' }))

      const march = { from: '2031-03-01', to: '2031-03-31' }
      expect(
        await countDeals(request, adminToken, dealIds, { dateRange: { field: 'expectedCloseAt', ...march } }),
        'one deal is expected to close in March 2031',
      ).toBe(1)
      expect(
        await countDeals(request, adminToken, dealIds, { dateRange: { field: 'createdAt', ...march } }),
        'no deal was created in March 2031',
      ).toBe(0)

      expect(
        await countDeals(request, adminToken, dealIds, { dateRange: { field: 'closedAt', ...march } }),
        'a forecast date alone does not count as a realized close',
      ).toBe(0)

      const catalogResponse = await apiRequest(request, 'GET', API.catalog, { token: adminToken })
      expect(catalogResponse.status()).toBe(200)
      const catalog = await readJsonSafe<CatalogBody>(catalogResponse)
      const deals = catalog?.entities?.find((entity) => entity.entityType === 'customers:deals')
      expect(deals?.dateFields?.map(({ field, isDefault }) => ({ field, isDefault }))).toEqual([
        { field: 'createdAt', isDefault: true },
        { field: 'closedAt', isDefault: false },
        { field: 'expectedCloseAt', isDefault: false },
      ])
    } finally {
      for (const dealId of dealIds) await deleteEntityIfExists(request, adminToken, API.deals, dealId)
    }
  })

  test('TC-DASH-025: a block filter narrows by filter id and groups follow the requested order', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const dealIds: string[] = []

    try {
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-025 open a ${stamp}`, status: 'open' }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-025 open b ${stamp}`, status: 'open' }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-025 progress ${stamp}`, status: 'in_progress' }))

      expect(
        await countDeals(request, adminToken, dealIds, {
          fieldFilters: [{ filterId: 'status', operator: 'in', values: ['open'] }],
        }),
      ).toBe(2)
      expect(
        await countDeals(request, adminToken, dealIds, {
          fieldFilters: [{ filterId: 'status', operator: 'not_in', values: ['open'] }],
        }),
      ).toBe(1)

      const unknown = await postWidgetData(request, adminToken, {
        entityType: 'customers:deals',
        metric: { field: 'id', aggregate: 'count' },
        fieldFilters: [{ filterId: 'missingFilter', operator: 'in', values: ['open'] }],
      })
      expect(unknown.status, 'an unknown block filter must be refused, never skipped').toBe(400)

      const grouped = async (groupBy: Record<string, unknown>) => {
        const { status, body } = await postWidgetData(request, adminToken, {
          entityType: 'customers:deals',
          metric: { field: 'id', aggregate: 'count' },
          filters: [{ field: 'id', operator: 'in', value: dealIds }],
          groupBy: { field: 'status', ...groupBy },
        })
        expect(status, `grouped widget data should answer 200, got ${JSON.stringify(body)}`).toBe(200)
        return (body?.data ?? []).map((item) => item.groupKey)
      }

      expect(await grouped({ limit: 1 }), 'the default keeps the largest group').toEqual(['open'])
      expect(
        await grouped({ limit: 1, sort: { by: 'value', direction: 'asc' } }),
        'ascending by value keeps the smallest group under a limit',
      ).toEqual(['in_progress'])
      expect(await grouped({ sort: { by: 'label', direction: 'asc' } })).toEqual(['in_progress', 'open'])
      expect(await grouped({ sort: { by: 'label', direction: 'desc' } })).toEqual(['open', 'in_progress'])
    } finally {
      for (const dealId of dealIds) await deleteEntityIfExists(request, adminToken, API.deals, dealId)
    }
  })

  test('TC-DASH-026: the catalog lists filter fields with the dimension a view filter uses', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')

    const response = await apiRequest(request, 'GET', API.catalog, { token: adminToken })
    expect(response.status()).toBe(200)
    const catalog = await readJsonSafe<CatalogBody>(response)
    const byEntity = new Map((catalog?.entities ?? []).map((entity) => [entity.entityType, entity]))

    const dealFilters = byEntity.get('customers:deals')?.filterFields ?? []
    expect(dealFilters.find((filterField) => filterField.id === 'owner')).toMatchObject({
      kind: 'user',
      dimension: 'owner',
      shared: true,
      via: false,
    })
    expect(dealFilters.find((filterField) => filterField.id === 'status')).toMatchObject({
      kind: 'option',
      dimension: 'customers:deals.status',
      shared: false,
    })
    for (const filterField of dealFilters) {
      expect(filterField.label.length, `filter ${filterField.id} should have a label`).toBeGreaterThan(0)
    }

    const customerFilters = byEntity.get('customers:entities')?.filterFields ?? []
    expect(customerFilters.find((filterField) => filterField.id === 'owner')?.dimension).toBe('owner')

    const orderFilters = byEntity.get('sales:orders')?.filterFields ?? []
    expect(orderFilters.find((filterField) => filterField.id === 'channel')).toMatchObject({
      kind: 'reference',
      dimension: 'salesChannel',
      shared: true,
    })
    expect(orderFilters.some((filterField) => filterField.dimension === 'owner'), 'orders gain an owner filter in phase 4').toBe(false)
    expect(byEntity.get('sales:orders')?.dateFields).toEqual([
      expect.objectContaining({ field: 'placedAt', isDefault: true }),
    ])
  })

  test('TC-DASH-027: filter values come from the data and carry resolved labels', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const adminId = userIdFromToken(adminToken)
    const employeeId = userIdFromToken(employeeToken)
    const stamp = Date.now()
    const dealIds: string[] = []

    const filterValues = async (data: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', API.filterValues, { token: adminToken, data })
      return { status: response.status(), body: await readJsonSafe<FilterValuesBody>(response) }
    }

    try {
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-027 admin ${stamp}`, ownerUserId: adminId, status: 'open' }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-027 employee ${stamp}`, ownerUserId: employeeId, status: 'open' }))
      dealIds.push(await createDealFixture(request, adminToken, { title: `QA DASH-027 unowned ${stamp}`, status: 'open' }))

      const owners = await filterValues({ entityTypes: ['customers:deals', 'sales:orders'], dimension: 'owner' })
      expect(owners.status, `filter values should answer 200, got ${JSON.stringify(owners.body)}`).toBe(200)
      const ownerItems = owners.body?.items ?? []
      const adminItem = ownerItems.find((item) => item.value === adminId)
      const employeeItem = ownerItems.find((item) => item.value === employeeId)
      expect(adminItem, 'the admin owns a deal, so the admin is offered').toBeTruthy()
      expect(employeeItem, 'the employee owns a deal, so the employee is offered').toBeTruthy()
      expect(adminItem?.label, 'an owner is offered by name or email, not by id').not.toBe(adminId)
      expect(employeeItem?.label).not.toBe(employeeId)
      expect(ownerItems.every((item) => item.value.length > 0), 'the empty owner is not a listed value').toBe(true)

      const searched = await filterValues({
        entityTypes: ['customers:deals'],
        dimension: 'owner',
        search: (adminItem?.label ?? '').toUpperCase(),
      })
      expect(searched.body?.items?.some((item) => item.value === adminId), 'search matches labels without regard to case').toBe(true)

      const statuses = await filterValues({ entityTypes: ['customers:deals'], filterId: 'status' })
      expect(statuses.status).toBe(200)
      expect(statuses.body?.items?.some((item) => item.value === 'open')).toBe(true)

      const both = await filterValues({ entityTypes: ['customers:deals'], dimension: 'owner', filterId: 'status' })
      expect(both.status, 'exactly one of dimension and filterId is accepted').toBe(400)
      const neither = await filterValues({ entityTypes: ['customers:deals'] })
      expect(neither.status).toBe(400)
    } finally {
      for (const dealId of dealIds) await deleteEntityIfExists(request, adminToken, API.deals, dealId)
    }
  })
})
