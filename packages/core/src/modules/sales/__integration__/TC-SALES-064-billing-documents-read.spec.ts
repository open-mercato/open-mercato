import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createRecurringOrder,
  deleteRecurringOrderGraph,
  monthlyStartMonthsAgo,
  readOrderInvoices,
  readRecurrence,
  runRecurringInvoicing,
} from './helpers/recurringInvoicingFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'auth'] }

/**
 * TC-SALES-064 — reading invoices and credit memos (spec 2026-12-21-sales-invoices-credit-memos-backend-ui).
 *
 * The list, detail and notes routes read with `sales.invoices.view` / `sales.credit_memos.view`
 * and still accept the legacy *manage* features; writes stay on *manage*. List filters narrow by
 * status, issue date and order number; detail routes return lines, related documents and totals.
 */

type Json = Record<string, unknown>

const INVOICES = '/api/sales/invoices'
const CREDIT_MEMOS = '/api/sales/credit-memos'
const ISSUE_DAY = '2026-03-15'

async function json(response: Awaited<ReturnType<typeof apiRequest>>): Promise<Json> {
  return (await readJsonSafe<Json>(response)) ?? {}
}

async function createUserWithFeatures(
  request: APIRequestContext,
  adminToken: string,
  label: string,
  features: string[],
): Promise<{ roleId: string; userId: string; token: string }> {
  const scope = getTokenScope(adminToken)
  const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const email = `qa-sales-billing-${label}-${stamp}@acme.com`
  const password = `QaBilling1!${stamp}`
  const roleId = await createRoleFixture(request, adminToken, { name: `QA Billing ${label} ${stamp}`, tenantId: scope.tenantId ?? undefined })
  await setRoleAclFeatures(request, adminToken, { roleId, features })
  const userId = await createUserFixture(request, adminToken, {
    email,
    password,
    organizationId: scope.organizationId!,
    roles: [roleId],
    name: `QA Billing ${label} ${stamp}`,
  })
  return { roleId, userId, token: await getAuthToken(request, email, password) }
}

test.describe('TC-SALES-064: invoice and credit memo read routes', () => {
  test('view features read lists, details and notes; manage stays required for writes', async ({ request }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const users: Array<{ roleId: string; userId: string }> = []
    let orderId: string | null = null
    let invoiceId: string | null = null
    let creditMemoId: string | null = null
    try {
      orderId = await createSalesOrderFixture(request, adminToken)
      const order = await json(await apiRequest(request, 'GET', `/api/sales/orders?id=${orderId}`, { token: adminToken }))
      const orderNumber = String(((order.items as Json[])[0].order_number ?? (order.items as Json[])[0].orderNumber))

      const invoiceResponse = await apiRequest(request, 'POST', INVOICES, {
        token: adminToken,
        data: {
          orderId,
          currencyCode: 'USD',
          issueDate: ISSUE_DAY,
          lines: [{ name: 'QA billing service', quantity: 1, currencyCode: 'USD', unitPriceNet: 10, unitPriceGross: 12.3, taxRate: 23, totalNetAmount: 10, totalGrossAmount: 12.3 }],
          subtotalNetAmount: 10,
          subtotalGrossAmount: 12.3,
          taxTotalAmount: 2.3,
          grandTotalNetAmount: 10,
          grandTotalGrossAmount: 12.3,
          outstandingAmount: 12.3,
        },
      })
      expect(invoiceResponse.status(), await invoiceResponse.text()).toBe(201)
      const createdInvoice = await json(invoiceResponse)
      invoiceId = expectId(createdInvoice.invoiceId ?? createdInvoice.id, 'created invoice')

      const memoResponse = await apiRequest(request, 'POST', CREDIT_MEMOS, {
        token: adminToken,
        data: {
          orderId,
          invoiceId,
          currencyCode: 'USD',
          reason: 'QA partial credit',
          lines: [{ name: 'QA billing credit', quantity: 1, currencyCode: 'USD', unitPriceNet: 2, unitPriceGross: 2.46, taxRate: 23, totalNetAmount: 2, totalGrossAmount: 2.46 }],
          subtotalNetAmount: 2,
          taxTotalAmount: 0.46,
          grandTotalNetAmount: 2,
          grandTotalGrossAmount: 2.46,
        },
      })
      expect(memoResponse.status(), await memoResponse.text()).toBe(201)
      const createdMemo = await json(memoResponse)
      creditMemoId = expectId(createdMemo.creditMemoId ?? createdMemo.id, 'created credit memo')

      const note = await apiRequest(request, 'POST', '/api/sales/notes', {
        token: adminToken,
        data: { contextType: 'invoice', contextId: invoiceId, orderId, body: 'QA invoice note' },
      })
      expect(note.status(), await note.text()).toBe(201)

      const viewer = await createUserWithFeatures(request, adminToken, 'viewer', ['sales.orders.view', 'sales.invoices.view', 'sales.credit_memos.view'])
      users.push(viewer)
      const legacy = await createUserWithFeatures(request, adminToken, 'legacy', ['sales.orders.view', 'sales.invoices.manage', 'sales.credit_memos.manage'])
      users.push(legacy)
      const outsider = await createUserWithFeatures(request, adminToken, 'outsider', ['sales.orders.view'])
      users.push(outsider)

      for (const reader of [viewer, legacy]) {
        const invoices = await apiRequest(request, 'GET', `${INVOICES}?orderId=${orderId}`, { token: reader.token })
        expect(invoices.status()).toBe(200)
        const [invoiceRow] = (await json(invoices)).items as Json[]
        expect(invoiceRow).toMatchObject({ id: invoiceId, order_number: orderNumber, credited: { amount: '2.46', currencyCode: 'USD' } })

        const memos = await apiRequest(request, 'GET', `${CREDIT_MEMOS}?invoiceId=${invoiceId}`, { token: reader.token })
        expect(memos.status()).toBe(200)
        expect((await json(memos)).items).toEqual([expect.objectContaining({ id: creditMemoId, order_number: orderNumber })])

        const detail = await apiRequest(request, 'GET', `${INVOICES}/${invoiceId}`, { token: reader.token })
        expect(detail.status(), await detail.text()).toBe(200)
        const invoiceDetail = await json(detail)
        expect(invoiceDetail.lines).toHaveLength(1)
        expect(invoiceDetail.creditMemos).toEqual([expect.objectContaining({ id: creditMemoId })])
        expect(invoiceDetail.order).toMatchObject({ id: orderId, orderNumber })
        expect((invoiceDetail.totals as Json).credited).toEqual({ amount: '2.46', currencyCode: 'USD' })
        expect(invoiceDetail.recurringPeriod).toBeNull()
        expect(invoiceDetail.protected).toBe(false)
        expect(invoiceDetail.canManage).toBe(reader === legacy)

        const memoDetail = await apiRequest(request, 'GET', `${CREDIT_MEMOS}/${creditMemoId}`, { token: reader.token })
        expect(memoDetail.status()).toBe(200)
        expect((await json(memoDetail)).invoice).toMatchObject({ id: invoiceId })

        const notes = await apiRequest(request, 'GET', `/api/sales/notes?contextType=invoice&contextId=${invoiceId}`, { token: reader.token })
        expect(notes.status()).toBe(200)
        expect((await json(notes)).items).toEqual([expect.objectContaining({ body: 'QA invoice note' })])
      }

      const create = await apiRequest(request, 'POST', INVOICES, { token: viewer.token, data: { orderId, currencyCode: 'USD' } })
      expect(create.status()).toBe(403)
      const update = await apiRequest(request, 'PUT', INVOICES, { token: viewer.token, data: { id: invoiceId, invoiceNumber: 'QA-NOPE' } })
      expect(update.status()).toBe(403)
      const remove = await apiRequest(request, 'DELETE', `${CREDIT_MEMOS}?id=${creditMemoId}`, { token: viewer.token })
      expect(remove.status()).toBe(403)

      for (const path of [`${INVOICES}?orderId=${orderId}`, `${INVOICES}/${invoiceId}`, `${CREDIT_MEMOS}/${creditMemoId}`, `/api/sales/notes?contextType=invoice&contextId=${invoiceId}`]) {
        const denied = await apiRequest(request, 'GET', path, { token: outsider.token })
        expect(denied.status(), `${path} without view or manage`).toBe(403)
      }

      const missing = await apiRequest(request, 'GET', `${INVOICES}/${randomUUID()}`, { token: viewer.token })
      expect(missing.status()).toBe(404)
    } finally {
      for (const user of users) {
        await deleteUserIfExists(request, adminToken, user.userId)
        await deleteRoleIfExists(request, adminToken, user.roleId)
      }
      await deleteSalesEntityIfExists(request, adminToken, CREDIT_MEMOS, creditMemoId)
      await deleteSalesEntityIfExists(request, adminToken, INVOICES, invoiceId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
    }
  })

  test('list filters narrow by issue date, status and order number', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    let invoiceId: string | null = null
    try {
      orderId = await createSalesOrderFixture(request, token)
      const order = await json(await apiRequest(request, 'GET', `/api/sales/orders?id=${orderId}`, { token }))
      const orderNumber = String(((order.items as Json[])[0].order_number ?? (order.items as Json[])[0].orderNumber))
      const created = await apiRequest(request, 'POST', INVOICES, {
        token,
        data: { orderId, currencyCode: 'USD', issueDate: ISSUE_DAY, grandTotalGrossAmount: 5, outstandingAmount: 5 },
      })
      expect(created.status(), await created.text()).toBe(201)
      const body = await json(created)
      invoiceId = expectId(body.invoiceId ?? body.id, 'created invoice')

      const ids = async (query: string) => {
        const response = await apiRequest(request, 'GET', `${INVOICES}?${query}`, { token })
        expect(response.status(), query).toBe(200)
        return ((await json(response)).items as Json[]).map((item) => item.id)
      }

      expect(await ids(`orderId=${orderId}&issueDateFrom=${ISSUE_DAY}&issueDateTo=${ISSUE_DAY}`)).toEqual([invoiceId])
      expect(await ids(`orderId=${orderId}&issueDateFrom=2026-03-16`)).toEqual([])
      expect(await ids(`orderId=${orderId}&issueDateTo=2026-03-14`)).toEqual([])
      expect(await ids(`orderId=${orderId}&status=qa-no-such-status`)).toEqual([])
      expect(await ids(`search=${encodeURIComponent(orderNumber)}&pageSize=100`)).toContain(invoiceId)

      const invalid = await apiRequest(request, 'GET', `${INVOICES}?issueDateFrom=15-03-2026`, { token })
      expect(invalid.status()).toBe(400)
    } finally {
      await deleteSalesEntityIfExists(request, token, INVOICES, invoiceId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('a generated invoice reports its billing period and the recurrence view flags', async ({ request }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    let viewer: { roleId: string; userId: string; token: string } | null = null
    try {
      orderId = await createRecurringOrder(request, adminToken, { startsOn: monthlyStartMonthsAgo(0, 5), label: 'TC-SALES-064 period' })
      runRecurringInvoicing(orderId)
      const [invoice] = await readOrderInvoices(orderId)

      const detail = await apiRequest(request, 'GET', `${INVOICES}/${invoice.id}`, { token: adminToken })
      expect(detail.status()).toBe(200)
      const body = await json(detail)
      expect(body.protected).toBe(true)
      expect(body.recurringPeriod).toMatchObject({ periodIndex: 0 })

      const adminRecurrence = await readRecurrence(request, adminToken, orderId)
      expect(adminRecurrence).toMatchObject({ canViewInvoices: true, canViewCreditMemos: true })

      viewer = await createUserWithFeatures(request, adminToken, 'period', ['sales.orders.view', 'sales.invoices.view'])
      const viewerRecurrence = await readRecurrence(request, viewer.token, orderId)
      expect(viewerRecurrence).toMatchObject({ canViewInvoices: true, canViewCreditMemos: false })
    } finally {
      if (viewer) {
        await deleteUserIfExists(request, adminToken, viewer.userId)
        await deleteRoleIfExists(request, adminToken, viewer.roleId)
      }
      await deleteRecurringOrderGraph(request, adminToken, orderId)
    }
  })
})
