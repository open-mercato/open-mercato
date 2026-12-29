import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { capturePayment, createPaymentSession, refundPayment } from './helpers/fixtures'

async function deleteTransactions(ids: string[]) {
  await withClient(async (client) => {
    await client.query("delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)", [ids])
    await client.query('delete from gateway_payment_operations where transaction_id = any($1::uuid[])', [ids])
    await client.query('delete from gateway_transactions where id = any($1::uuid[])', [ids])
  })
}

test('localizes invalid cancellation and refund transitions with the same stable code', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const ids: string[] = []
  try {
    const captured = await createPaymentSession(request, token)
    ids.push(captured.transactionId)
    await capturePayment(request, token, captured.transactionId)
    const cancel = await apiRequest(request, 'POST', '/api/payment_gateways/cancel', {
      token,
      headers: { 'Accept-Language': 'pl' },
      data: { transactionId: captured.transactionId, operationId: randomUUID() },
    })
    expect(cancel.status()).toBe(409)
    expect(await cancel.json()).toMatchObject({ code: 'payment_invalid_status', error: expect.stringContaining('Nie można anulować') })

    const cancelled = await createPaymentSession(request, token)
    ids.push(cancelled.transactionId)
    const accepted = await apiRequest(request, 'POST', '/api/payment_gateways/cancel', {
      token,
      data: { transactionId: cancelled.transactionId, operationId: randomUUID() },
    })
    expect(accepted.ok()).toBe(true)
    const refund = await apiRequest(request, 'POST', '/api/payment_gateways/refund', {
      token,
      headers: { 'Accept-Language': 'pl' },
      data: { transactionId: cancelled.transactionId, operationId: randomUUID() },
    })
    expect(refund.status()).toBe(409)
    expect(await refund.json()).toMatchObject({ code: 'payment_invalid_status', error: expect.stringContaining('Nie można zwrócić') })
  } finally {
    await deleteTransactions(ids)
  }
})

test('shows captured and refundable amounts while hiding changes from a view-only operator', async ({ page, request }, testInfo) => {
  const adminToken = await getAuthToken(request, 'admin')
  const viewer = await createMinimalRoleUser(request, { label: 'payment-details', features: ['payment_gateways.view'] })
  const ids: string[] = []
  try {
    const session = await createPaymentSession(request, adminToken, { amount: 100, currencyCode: 'USD', captureMethod: 'manual' })
    ids.push(session.transactionId)
    await capturePayment(request, adminToken, session.transactionId, 40)

    const details = await apiRequest(request, 'GET', `/api/payment_gateways/transactions/${session.transactionId}`, { token: viewer.token })
    expect(details.ok()).toBe(true)
    expect(await details.json()).toMatchObject({ transaction: {
      amount: '100',
      captured: { amount: '40', currencyCode: 'USD' },
      refundable: { amount: '40', currencyCode: 'USD' },
    } })

    const path = `/backend/payment-gateways?transactionId=${session.transactionId}`
    await setAuthSessionCookies(page, adminToken, { locale: 'en' })
    await page.goto(path, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Refresh status' })).toBeVisible()

    await viewer.openSession(page, { locale: 'en' })
    await page.goto(path, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Captured amount', { exact: true })).toBeVisible()
    await expect(page.getByText('Refundable amount', { exact: true })).toBeVisible()
    await expect(page.getByText('40 USD', { exact: true })).toHaveCount(2)
    await expect(page.getByRole('button', { name: 'Refresh status' })).toHaveCount(0)
    await testInfo.attach('payment-amounts-view-only', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
  } finally {
    try { await deleteTransactions(ids) } finally { await viewer.cleanup() }
  }
})

test('withholds the refundable amount after a polled partial refund and a later local refund', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { transactionId } = await createPaymentSession(request, token, { amount: 100, currencyCode: 'USD' })
  try {
    await capturePayment(request, token, transactionId)
    await withClient(async (client) => {
      await client.query(
        `update gateway_transactions set unified_status = 'partially_refunded', last_polled_at = now() - interval '1 minute'
         where id = $1`,
        [transactionId],
      )
    })
    const refund = await refundPayment(request, token, transactionId, 10)
    expect(refund.status).toBe('partially_refunded')

    const details = await apiRequest(request, 'GET', `/api/payment_gateways/transactions/${transactionId}`, { token })
    expect(details.ok()).toBe(true)
    expect(await details.json()).toMatchObject({ transaction: {
      captured: { amount: '100', currencyCode: 'USD' },
      refundable: null,
    } })
  } finally {
    await deleteTransactions([transactionId])
  }
})

test('capture-only and manage-only operators see their own transaction action', async ({ page, request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const captureOperator = await createMinimalRoleUser(request, {
    label: 'capture-only', features: ['payment_gateways.view', 'payment_gateways.capture'],
  })
  const ids: string[] = []
  try {
    const manageOperator = await createMinimalRoleUser(request, {
      label: 'manage-only', features: ['payment_gateways.view', 'payment_gateways.manage'],
    })
    try {
      const session = await createPaymentSession(request, adminToken)
      ids.push(session.transactionId)
      const path = `/backend/payment-gateways?transactionId=${session.transactionId}`
      await captureOperator.openSession(page, { locale: 'en' })
      await page.goto(path, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Capture payment' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Refresh status' })).toHaveCount(0)

      await manageOperator.openSession(page, { locale: 'en' })
      await page.goto(path, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Refresh status' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Capture payment' })).toHaveCount(0)
    } finally {
      await manageOperator.cleanup()
    }
  } finally {
    try { await deleteTransactions(ids) } finally { await captureOperator.cleanup() }
  }
})
