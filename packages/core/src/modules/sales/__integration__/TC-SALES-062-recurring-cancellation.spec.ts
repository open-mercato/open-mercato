import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  addDaysIso,
  addMonthsIso,
  createRecurringOrder,
  decimal,
  deleteRecurringOrderGraph,
  isoDayFromToday,
  monthlyStartMonthsAgo,
  readJson,
  readLedger,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
  type JsonRecord,
} from './helpers/recurringInvoicingFixtures'

/**
 * TC-SALES-062 — cancelling a recurring order (spec 2026-10-21-sales-recurring-orders, R4, R14).
 *
 * `effectiveOn` is the first day no longer served. The preview and the cancel use the same plan;
 * credits are credit memos linked to the period; billing continues until a future cutoff; the
 * idempotency key, the schedule version and both required features are enforced.
 */

async function scheduleVersion(request: APIRequestContext, token: string, orderId: string): Promise<number> {
  const detail = await readRecurrence(request, token, orderId)
  return (detail.recurrence as { scheduleVersion: number }).scheduleVersion
}

async function cancel(
  request: APIRequestContext,
  token: string,
  orderId: string,
  body: JsonRecord,
) {
  return apiRequest(request, 'POST', `/api/sales/orders/${orderId}/recurrence/cancel`, { token, data: body })
}

async function creditMemoTotal(creditMemoId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query('select grand_total_gross_amount::text as value from sales_credit_memos where id = $1', [creditMemoId])
    return decimal(result.rows[0]?.value)
  })
}

test.describe('TC-SALES-062: recurring order cancellation', () => {
  test('cancelling today with prorate credits the unused remainder, exactly as previewed, once per key', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      const startsOn = monthlyStartMonthsAgo(0, 10)
      orderId = await createRecurringOrder(request, token, { startsOn, label: 'TC-SALES-062 today' })
      runRecurringInvoicing(orderId)
      const [invoice] = await readOrderInvoices(orderId)
      const effectiveOn = isoDayFromToday(0)

      const preview = await apiRequest(request, 'POST', `/api/sales/orders/${orderId}/recurrence/cancel/preview`, {
        token,
        data: { effectiveOn, settlement: 'prorate' },
      })
      expect(preview.status()).toBe(200)
      const plan = await readJson(preview)
      const previewedCredits = plan.creditMemos as Array<{ invoiceId: string; total: { amount: string } }>
      expect(previewedCredits).toHaveLength(1)
      expect(previewedCredits[0].invoiceId).toBe(invoice.id)
      expect(plan.resultingStatus).toBe('cancelled')

      const idempotencyKey = randomUUID()
      const version = await scheduleVersion(request, token, orderId)
      const stale = await cancel(request, token, orderId, { effectiveOn, settlement: 'prorate', idempotencyKey, scheduleVersion: version + 5 })
      expect(stale.status()).toBe(409)
      expect((await readJson(stale)).code).toBe('recurring_order_stale')

      const response = await cancel(request, token, orderId, { effectiveOn, settlement: 'prorate', idempotencyKey, scheduleVersion: version })
      expect(response.status(), await response.text()).toBe(200)
      const result = await readJson(response)
      expect(result.status).toBe('cancelled')
      const creditMemoIds = result.creditMemoIds as string[]
      expect(creditMemoIds).toHaveLength(1)
      const credited = await creditMemoTotal(creditMemoIds[0])
      expect(credited).toBe(decimal(previewedCredits[0].total.amount))
      expect(credited).toBeGreaterThan(0)
      expect(credited).toBeLessThan(decimal(invoice.grand_total_gross_amount))
      expect((await readLedger(orderId))[0].credit_memo_id).toBe(creditMemoIds[0])
      const [creditedInvoice] = await readOrderInvoices(orderId)
      expect(decimal(creditedInvoice.outstanding_amount)).toBe(decimal(decimal(invoice.grand_total_gross_amount) - credited))

      const repeat = await cancel(request, token, orderId, { effectiveOn, settlement: 'prorate', idempotencyKey, scheduleVersion: version })
      expect(repeat.status()).toBe(200)
      expect((await readJson(repeat)).creditMemoIds).toEqual(creditMemoIds)

      const another = await cancel(request, token, orderId, { effectiveOn, idempotencyKey: randomUUID(), scheduleVersion: version + 1 })
      expect(another.status()).toBe(409)
      expect((await readJson(another)).code).toBe('recurring_order_already_cancelled')

      const deleteCredit = await apiRequest(request, 'DELETE', `/api/sales/credit-memos?id=${creditMemoIds[0]}`, { token })
      expect(deleteCredit.status(), 'a settlement credit memo is protected').toBe(409)
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('a past effective date credits the later issued period in full and leaves the earlier one alone', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      const startsOn = monthlyStartMonthsAgo(1)
      orderId = await createRecurringOrder(request, token, { startsOn, label: 'TC-SALES-062 past' })
      runRecurringInvoicing(orderId)
      const invoices = await readOrderInvoices(orderId)
      expect(invoices).toHaveLength(2)
      const response = await cancel(request, token, orderId, {
        effectiveOn: addMonthsIso(startsOn, 1),
        settlement: 'keep',
        idempotencyKey: randomUUID(),
        scheduleVersion: await scheduleVersion(request, token, orderId),
      })
      expect(response.status(), await response.text()).toBe(200)
      const result = await readJson(response)
      expect(result.status).toBe('cancelled')
      const creditMemoIds = result.creditMemoIds as string[]
      expect(creditMemoIds).toHaveLength(1)
      expect(await creditMemoTotal(creditMemoIds[0])).toBe(decimal(invoices[1].grand_total_gross_amount))
      const ledger = await readLedger(orderId)
      expect(ledger[0].credit_memo_id).toBeNull()
      expect(ledger[1].credit_memo_id).toBe(creditMemoIds[0])
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('a future effective date keeps billing until the cutoff; a period start settles nothing', async ({ request }) => {
    test.setTimeout(240_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      const startsOn = monthlyStartMonthsAgo(0)
      orderId = await createRecurringOrder(request, token, { startsOn, label: 'TC-SALES-062 future' })
      runRecurringInvoicing(orderId)

      const futurePreview = await apiRequest(request, 'POST', `/api/sales/orders/${orderId}/recurrence/cancel/preview`, {
        token,
        data: { effectiveOn: addDaysIso(addMonthsIso(startsOn, 1), 10), settlement: 'credit_full' },
      })
      expect(futurePreview.status()).toBe(200)
      const futurePlan = await readJson(futurePreview)
      expect(futurePlan.skipPeriods).toEqual([1])
      expect(futurePlan.creditMemos).toEqual([])
      expect(futurePlan.resultingStatus).toBe('cancelling')

      const cutoff = addMonthsIso(startsOn, 2)
      const pending = await cancel(request, token, orderId, {
        effectiveOn: cutoff,
        settlement: 'keep',
        idempotencyKey: randomUUID(),
        scheduleVersion: await scheduleVersion(request, token, orderId),
      })
      expect(pending.status(), await pending.text()).toBe(200)
      const pendingResult = await readJson(pending)
      expect(pendingResult.status).toBe('cancelling')
      expect(pendingResult.creditMemoIds).toEqual([])

      const later = await cancel(request, token, orderId, {
        effectiveOn: addMonthsIso(startsOn, 3),
        idempotencyKey: randomUUID(),
        scheduleVersion: pendingResult.scheduleVersion,
      })
      expect(later.status()).toBe(409)
      expect((await readJson(later)).code).toBe('recurring_order_cancel_later')

      const earlier = await cancel(request, token, orderId, {
        effectiveOn: addMonthsIso(startsOn, 1),
        settlement: 'keep',
        idempotencyKey: randomUUID(),
        scheduleVersion: pendingResult.scheduleVersion,
      })
      expect(earlier.status(), await earlier.text()).toBe(200)
      const earlierResult = await readJson(earlier)
      expect(earlierResult.status, 'nothing is left to bill before a period-start cutoff').toBe('cancelled')
      expect(earlierResult.creditMemoIds).toEqual([])
      expect(await readOrderInvoices(orderId)).toHaveLength(1)
    } finally {
      await deleteRecurringOrderGraph(request, token, orderId)
    }
  })

  test('requires sales.credit_memos.manage and stores the organization default settlement', async ({ request }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const stamp = Date.now()
    const email = `qa-sales-recurring-cancel-${stamp}@acme.com`
    const password = `QaCancel1!${stamp}`
    let roleId: string | null = null
    let userId: string | null = null
    let orderId: string | null = null
    let previousSettlement: string | null = null
    try {
      const settings = await apiRequest(request, 'GET', '/api/sales/settings/recurring', { token: adminToken })
      expect(settings.status()).toBe(200)
      previousSettlement = (await readJson(settings)).cancelSettlement as string
      const saved = await apiRequest(request, 'PUT', '/api/sales/settings/recurring', { token: adminToken, data: { cancelSettlement: 'credit_full' } })
      expect(saved.status(), await saved.text()).toBe(200)
      expect((await readJson(saved)).cancelSettlement).toBe('credit_full')

      orderId = await createRecurringOrder(request, adminToken, { startsOn: monthlyStartMonthsAgo(0, 5), label: 'TC-SALES-062 acl' })
      runRecurringInvoicing(orderId)
      const defaultPreview = await apiRequest(request, 'POST', `/api/sales/orders/${orderId}/recurrence/cancel/preview`, { token: adminToken, data: {} })
      expect((await readJson(defaultPreview)).settlement, 'the organization default pre-sets the settlement').toBe('credit_full')

      roleId = await createRoleFixture(request, adminToken, { name: `QA Recurring Cancel Denied ${stamp}`, tenantId: scope.tenantId ?? undefined })
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['sales.orders.view', 'sales.orders.manage'] })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: scope.organizationId!,
        roles: [roleId],
        name: `QA Recurring Cancel Denied ${stamp}`,
      })
      const deniedToken = await getAuthToken(request, email, password)
      const denied = await cancel(request, deniedToken, orderId, {
        idempotencyKey: randomUUID(),
        scheduleVersion: await scheduleVersion(request, adminToken, orderId),
      })
      expect(denied.status()).toBe(403)
      const detail = await readRecurrence(request, deniedToken, orderId)
      expect(detail.canCancel).toBe(false)
    } finally {
      if (previousSettlement) {
        await apiRequest(request, 'PUT', '/api/sales/settings/recurring', { token: adminToken, data: { cancelSettlement: previousSettlement } }).catch(() => undefined)
      }
      await deleteRecurringOrderGraph(request, adminToken, orderId)
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
