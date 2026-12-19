import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

type MoneyInputBody = { amount: string; currencyCode: string }

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies', 'sales', 'audit_logs'] }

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
  orderId: string | null
}

let fixture: Fixture | null = null

async function exposureMatches(amount: string): Promise<boolean> {
  const current = fixture!
  return withClient(async (client) => {
    const result = await client.query<{ matches: boolean }>(
      'select coalesce(sum(amount_amount), 0) = $4::numeric as matches from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3',
      [current.tenantId, current.organizationId, current.accountId, amount],
    )
    return result.rows[0].matches
  })
}

test.beforeEach(async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(token)
  fixture = { token, tenantId, organizationId, companyId: null, currencyId: null, currencyCode: '', groupId: null, membershipId: null, accountId: null, orderId: null }
  const stamp = randomUUID()
  const currency = await createRandomCurrencyFixture(request, token, { name: `QA credit lifecycle ${stamp}`, decimalPlaces: 2 })
  fixture.currencyId = currency.id
  fixture.currencyCode = currency.code
  fixture.companyId = await createCompanyFixture(request, token, `QA credit lifecycle ${stamp}`)
  fixture.groupId = await createCustomerGroupFixture(request, token, { code: `credit-${stamp}`, name: `QA credit ${stamp}`, kind: 'b2b' })
  await createCustomerGroupTermsFixture(request, token, { groupId: fixture.groupId, allowPurchaseOnAccount: true })
  fixture.membershipId = await createCustomerGroupMembershipFixture(request, token, { groupId: fixture.groupId, customerId: fixture.companyId })
  const account = { id: randomUUID() }
  fixture.accountId = account.id
  fixture.orderId = await createSalesOrderFixture(request, token, currency.code)
  const reservationId = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into customer_credit_accounts
        (id, tenant_id, organization_id, customer_id, currency_code, credit_limit_amount,
         credit_limit_currency_code, credit_limit_currency_decimal_places, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 1000, $5, 2, now(), now())`,
      [account.id, tenantId, organizationId, fixture!.companyId, currency.code],
    )
    await client.query(
      `insert into customer_credit_ledger_entries
        (id, tenant_id, organization_id, credit_account_id, entry_type,
         amount_amount, amount_currency_code, amount_currency_decimal_places,
         source_type, source_id, related_entry_id, linked_order_id, idempotency_key,
         balance_after_amount, balance_after_currency_code, balance_after_currency_decimal_places,
         created_by_actor_type, created_at)
       values ($1, $2, $3, $4, 'reserve', 100, $5, 2, 'order', $6, null, $6, $7, 100, $5, 2, 'system', now() - interval '2 seconds'),
              ($8, $2, $3, $4, 'settle', -30, $5, 2, 'order', $6, $1, null, $9, 70, $5, 2, 'system', now() - interval '1 second')`,
      [reservationId, tenantId, organizationId, account.id, currency.code, fixture!.orderId, `reserve:${stamp}`, randomUUID(), `settle:${stamp}`],
    )
  })
  expect(await exposureMatches('70')).toBe(true)
})

test.afterEach(async ({ request }) => {
  const current = fixture
  fixture = null
  if (!current) return
  if (current.accountId) {
    await withClient(async (client) => {
      await client.query('delete from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3', [current.tenantId, current.organizationId, current.accountId])
      await client.query('delete from customer_credit_accounts where tenant_id = $1 and organization_id = $2 and id = $3', [current.tenantId, current.organizationId, current.accountId])
    })
  }
  await deleteSalesEntityIfExists(request, current.token, '/api/sales/orders', current.orderId)
  await deleteCustomerGroupMembershipIfExists(request, current.token, current.membershipId)
  await deleteCustomerGroupIfExists(request, current.token, current.groupId)
  await deleteEntityIfExists(request, current.token, '/api/customers/companies', current.companyId)
  await deleteCurrenciesEntityIfExists(request, current.token, '/api/currencies/currencies', current.currencyId)
})

for (const cycles of [1, 2]) {
  test(`TC-CGRP-8406: actual order delete/undo ${cycles} cycle(s) release and restore only unsettled credit through persistent workers`, async ({ request }, testInfo) => {
    const current = fixture!
    const observations: Array<{ cycle: number; state: string; exposure: MoneyInputBody }> = []
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      const deleted = await apiRequest(request, 'DELETE', `/api/sales/orders?id=${current.orderId}`, { token: current.token })
      expect(deleted.ok(), `order delete returned ${deleted.status()}`).toBe(true)
      const operation = expectOperation(deleted, 'credit lifecycle order delete')
      await expect.poll(() => exposureMatches('0'), { message: 'Persistent deletion subscriber releases the unsettled 70' }).toBe(true)
      observations.push({ cycle, state: 'deleted', exposure: { amount: '0', currencyCode: current.currencyCode } })
      await undoOk(request, current.token, operation.undoToken, 'credit lifecycle order restoration')
      await expect.poll(() => exposureMatches('70'), { message: 'Persistent revival subscriber restores only unsettled credit' }).toBe(true)
      observations.push({ cycle, state: 'restored', exposure: { amount: '70', currencyCode: current.currencyCode } })
    }
    await withClient(async (client) => {
      const result = await client.query<{ reserves: number; releases: number; settlements: number; correctAmounts: boolean }>(
        `select count(*) filter (where entry_type = 'reserve')::integer as reserves,
                count(*) filter (where entry_type = 'release')::integer as releases,
                count(*) filter (where entry_type = 'settle')::integer as settlements,
                bool_and(case when entry_type = 'release' then amount_amount = -70
                              when entry_type = 'settle' then amount_amount = -30
                              else amount_amount in (100, 70) end) as "correctAmounts"
         from customer_credit_ledger_entries where tenant_id = $1 and organization_id = $2 and credit_account_id = $3`,
        [current.tenantId, current.organizationId, current.accountId],
      )
      expect(result.rows).toEqual([{ reserves: 1 + cycles, releases: cycles, settlements: 1, correctAmounts: true }])
    })
    await testInfo.attach('credit-lifecycle-observations', { body: JSON.stringify(observations), contentType: 'application/json' })
  })
}
