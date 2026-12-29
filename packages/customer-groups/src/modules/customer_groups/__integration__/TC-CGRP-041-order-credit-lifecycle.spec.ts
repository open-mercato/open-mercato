import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  createCustomerGroupTermsFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures'
import { createRandomCurrencyFixture, deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { CREDIT_ACCOUNTS_PATH, createCreditAccountViaApi, type CreditAccountRow } from './creditAccountFixtures'

/**
 * TC-CGRP-041 (spec §6.5 "Order lifecycle", §13 Phase 3, step CG5b). Real sales commands move an
 * order's linked credit through the persistent lifecycle subscribers, and the credit-account list
 * served with the CRUD cache (`ENABLE_CRUD_API_CACHE=true`, as CI sets it) shows each new exposure.
 * The list URL is read twice before every transition, and the second read must be a cache hit, so
 * the poll that follows reads the cached entry: the list's `afterList` hook computes exposure from
 * the ledger on every read, a cache hit included. With the cache off (no `x-om-cache` header) the
 * hit check is recorded as an annotation and the exposure checks still run.
 * - (a) #8404: cancel, then the undo of that update, releases and reinstates the open 70.
 * - (b) #9073: Canceled → On hold → Confirmed reinstates once.
 * - (c) SA4d: the undo of an order create releases, and its redo reinstates.
 * The reservation is seeded by SQL with `linked_order_id` until checkout links one (CH6a).
 */
export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies', 'sales', 'audit_logs'] }

const ORDER_STATUSES_PATH = '/api/sales/order-statuses'
const LIFECYCLE_TIMEOUT_MS = 20_000

type Fixture = {
  token: string
  tenantId: string
  organizationId: string
  companyId: string | null
  currencyId: string | null
  currencyCode: string
  groupId: string | null
  membershipId: string | null
  accountId: string | null
  orderIds: string[]
  createdStatusIds: string[]
}

let fixture: Fixture | null = null

function current(): Fixture {
  if (!fixture) throw new Error('[internal] TC-CGRP-041 fixture is not initialized')
  return fixture
}

async function sqlExposure(): Promise<number> {
  const state = current()
  return withClient(async (client) => {
    const result = await client.query<{ total: string }>(
      'select coalesce(sum(amount_amount), 0)::text as total from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3',
      [state.tenantId, state.organizationId, state.accountId],
    )
    return Number(result.rows[0].total)
  })
}

async function readList(request: APIRequestContext): Promise<{ exposure: number | null; cache: string | null }> {
  const state = current()
  const response = await apiRequest(request, 'GET', `${CREDIT_ACCOUNTS_PATH}?id=${state.accountId}`, { token: state.token })
  expect(response.status(), 'credit-account list should be 200').toBe(200)
  const body = await readJsonSafe<{ items?: CreditAccountRow[] }>(response)
  const row = (body?.items ?? []).find((item) => item.id === state.accountId)
  return {
    exposure: row?.exposure ? Number(row.exposure.amount) : null,
    cache: response.headers()['x-om-cache'] ?? null,
  }
}

async function listExposure(request: APIRequestContext): Promise<number | null> {
  return (await readList(request)).exposure
}

async function primeList(request: APIRequestContext, expected: number): Promise<void> {
  expect((await readList(request)).exposure, 'the credit-account list shows the current exposure').toBe(expected)
  const second = await readList(request)
  expect(second.exposure, 'the second read of the same list URL shows the current exposure').toBe(expected)
  if (second.cache === null) {
    test.info().annotations.push({ type: 'x-om-cache', description: 'CRUD cache disabled: the cache-hit check did not run' })
    return
  }
  expect(second.cache, 'the second read of the same list URL is served from the CRUD cache').toBe('hit')
}

async function expectExposure(request: APIRequestContext, expected: number, message: string): Promise<void> {
  await expect.poll(
    async () => ({ sql: await sqlExposure(), list: await listExposure(request) }),
    { message, timeout: LIFECYCLE_TIMEOUT_MS },
  ).toEqual({ sql: expected, list: expected })
}

async function countEntries(where: 'reinstate' | 'release'): Promise<number> {
  const state = current()
  return withClient(async (client) => {
    const pattern = where === 'reinstate' ? 'reinstate:%' : 'release:%'
    const result = await client.query<{ count: number }>(
      'select count(*)::integer as count from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3 and idempotency_key like $4',
      [state.tenantId, state.organizationId, state.accountId, pattern],
    )
    return result.rows[0].count
  })
}

async function seedLinkedReservation(orderId: string): Promise<void> {
  const state = current()
  const stamp = randomUUID()
  const reservationId = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into customer_credit_ledger_entries
        (id, tenant_id, organization_id, credit_account_id, entry_type,
         amount_amount, amount_currency_code, amount_currency_decimal_places,
         source_type, source_id, related_entry_id, linked_order_id, idempotency_key,
         balance_after_amount, balance_after_currency_code, balance_after_currency_decimal_places,
         created_by_actor_type, created_at)
       values ($1, $2, $3, $4, 'reserve', 100, $5, 2, 'order', $6, null, $6, $7, 100, $5, 2, 'system', now() - interval '2 seconds'),
              ($8, $2, $3, $4, 'settle', -30, $5, 2, 'order', $6, $1, null, $9, 70, $5, 2, 'system', now() - interval '1 second')`,
      [reservationId, state.tenantId, state.organizationId, state.accountId, state.currencyCode, orderId, `reserve:${stamp}`, randomUUID(), `settle:${stamp}`],
    )
  })
  expect(await sqlExposure()).toBe(70)
}

async function resolveOrderStatusId(request: APIRequestContext, value: string, label: string): Promise<string> {
  const state = current()
  const response = await apiRequest(request, 'GET', `${ORDER_STATUSES_PATH}?search=${encodeURIComponent(value)}&pageSize=100`, { token: state.token })
  expect(response.status(), `GET ${ORDER_STATUSES_PATH} should be 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: unknown; value?: unknown }> }>(response)
  const existing = (body?.items ?? []).find((item) => item.value === value)
  if (existing && typeof existing.id === 'string') return existing.id
  const created = await apiRequest(request, 'POST', ORDER_STATUSES_PATH, { token: state.token, data: { value, label } })
  expect(created.status(), `POST ${ORDER_STATUSES_PATH} should be 201`).toBe(201)
  const createdId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, `created ${value} status id`)
  state.createdStatusIds.push(createdId)
  return createdId
}

async function setOrderStatus(request: APIRequestContext, orderId: string, statusEntryId: string) {
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token: current().token, data: { id: orderId, statusEntryId } })
  expect(response.status(), 'PUT /api/sales/orders changing the order status should return 200').toBe(200)
  return response
}

async function createTrackedOrder(request: APIRequestContext): Promise<string> {
  const orderId = await createSalesOrderFixture(request, current().token, current().currencyCode)
  current().orderIds.push(orderId)
  return orderId
}

test.beforeEach(async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(token)
  fixture = {
    token, tenantId, organizationId, companyId: null, currencyId: null, currencyCode: '',
    groupId: null, membershipId: null, accountId: null, orderIds: [], createdStatusIds: [],
  }
  const stamp = randomUUID()
  const currency = await createRandomCurrencyFixture(request, token, { name: `QA credit lifecycle 041 ${stamp}`, decimalPlaces: 2 })
  fixture.currencyId = currency.id
  fixture.currencyCode = currency.code
  fixture.companyId = await createCompanyFixture(request, token, `QA credit lifecycle 041 ${stamp}`)
  fixture.groupId = await createCustomerGroupFixture(request, token, { code: `credit-041-${stamp}`, name: `QA credit 041 ${stamp}`, kind: 'b2b' })
  await createCustomerGroupTermsFixture(request, token, { groupId: fixture.groupId, allowPurchaseOnAccount: true })
  fixture.membershipId = await createCustomerGroupMembershipFixture(request, token, { groupId: fixture.groupId, customerId: fixture.companyId })
  const account = await createCreditAccountViaApi(request, token, { customerId: fixture.companyId, amount: '1000', currencyCode: currency.code })
  fixture.accountId = account.id
})

test.afterEach(async ({ request }) => {
  const state = fixture
  fixture = null
  if (!state) return
  if (state.accountId) {
    await withClient(async (client) => {
      await client.query('delete from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3', [state.tenantId, state.organizationId, state.accountId])
      await client.query('delete from customer_credit_accounts where tenant_id = $1 and organization_id = $2 and id = $3', [state.tenantId, state.organizationId, state.accountId])
    })
  }
  for (const orderId of state.orderIds) await deleteSalesEntityIfExists(request, state.token, '/api/sales/orders', orderId)
  for (const statusId of state.createdStatusIds) await deleteSalesEntityIfExists(request, state.token, ORDER_STATUSES_PATH, statusId)
  await deleteCustomerGroupMembershipIfExists(request, state.token, state.membershipId)
  await deleteCustomerGroupIfExists(request, state.token, state.groupId)
  await deleteEntityIfExists(request, state.token, '/api/customers/companies', state.companyId)
  await deleteCurrenciesEntityIfExists(request, state.token, '/api/currencies/currencies', state.currencyId)
})

test.describe('TC-CGRP-041: order lifecycle moves credit and the cached credit-account list follows', () => {
  test('(a) #8404: a cancellation releases the open 70 and the undo of that update reinstates it', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const confirmed = await resolveOrderStatusId(request, 'confirmed', 'Confirmed')
    const canceled = await resolveOrderStatusId(request, 'canceled', 'Canceled')
    const orderId = await createTrackedOrder(request)
    await setOrderStatus(request, orderId, confirmed)
    await seedLinkedReservation(orderId)

    await primeList(request, 70)
    const cancellation = expectOperation(await setOrderStatus(request, orderId, canceled), 'order cancellation')
    await expectExposure(request, 0, 'the cancellation releases the open 70 and the list shows it')

    await primeList(request, 0)
    await undoOk(request, current().token, cancellation.undoToken, 'order cancellation')
    await expectExposure(request, 70, 'the undo of the cancellation reinstates 70 and the list shows it')
    expect(await countEntries('reinstate')).toBe(1)
    expect(await countEntries('release')).toBe(1)
  })

  test('(b) #9073: Canceled, then On hold, then Confirmed reinstates the open 70 once', async ({ request }) => {
    const confirmed = await resolveOrderStatusId(request, 'confirmed', 'Confirmed')
    const canceled = await resolveOrderStatusId(request, 'canceled', 'Canceled')
    const onHold = await resolveOrderStatusId(request, 'on_hold', 'On hold')
    const orderId = await createTrackedOrder(request)
    await setOrderStatus(request, orderId, confirmed)
    await seedLinkedReservation(orderId)

    await primeList(request, 70)
    await setOrderStatus(request, orderId, canceled)
    await expectExposure(request, 0, 'the cancellation releases the open 70')

    await primeList(request, 0)
    await setOrderStatus(request, orderId, onHold)
    await expectExposure(request, 70, 'the revival to On hold reinstates 70')

    await primeList(request, 70)
    await setOrderStatus(request, orderId, confirmed)
    await expect.poll(() => countEntries('reinstate'), { timeout: LIFECYCLE_TIMEOUT_MS }).toBe(1)
    await expectExposure(request, 70, 'the later confirmation reinstates nothing more')
  })

  test('(c) SA4d: the undo of an order create releases its credit and the redo reinstates it', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const created = await apiRequest(request, 'POST', '/api/sales/orders', {
      token: current().token,
      data: {
        currencyCode: current().currencyCode,
        lines: [{ currencyCode: current().currencyCode, quantity: 1, name: `QA 041 line ${Date.now()}`, unitPriceNet: 0, unitPriceGross: 0 }],
      },
    })
    expect(created.status(), 'POST /api/sales/orders should be 201').toBe(201)
    const creation = expectOperation(created, 'order create')
    const body = await readJsonSafe<{ id?: string; orderId?: string }>(created)
    const orderId = expectId(body?.orderId ?? body?.id, 'created order id')
    current().orderIds.push(orderId)
    await seedLinkedReservation(orderId)

    await primeList(request, 70)
    await undoOk(request, current().token, creation.undoToken, 'order create')
    await expectExposure(request, 0, 'the undo of the create removes the order and releases the open 70')

    await primeList(request, 0)
    await redoOk(request, current().token, creation.logId, 'order create')
    await expectExposure(request, 70, 'the redo of the create revives the order and reinstates 70')
    expect(await countEntries('reinstate')).toBe(1)
  })
})
