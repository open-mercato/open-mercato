import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createPgSalesSecretCleanupExecutor,
  stripSalesProviderSecrets,
} from '../lib/providers/secretCleanup'

export const integrationMeta = {
  description:
    'Payment/shipping provider secrets are stripped from snapshots, APIs, quote conversion, and audit logs while preserving fee/total parity (#13924)',
  dependsOnModules: ['sales', 'audit_logs', 'auth', 'directory'],
}

const FAKE_SECRET_KEY = 'sk_test_fake_integration_secret_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_integration_webhook_13924'
const FAKE_SHIPPING_TOKEN = 'ship_tok_fake_integration_13924'
const FAKE_LEGACY_DB_SECRET = 'sk_test_fake_legacy_db_row_13924'

function assertNoSecrets(payload: unknown, label: string): void {
  const serialized = JSON.stringify(payload)
  expect(serialized, `${label} must not leak secretKey value`).not.toContain(FAKE_SECRET_KEY)
  expect(serialized, `${label} must not leak webhookSecret value`).not.toContain(FAKE_WEBHOOK_SECRET)
  expect(serialized, `${label} must not leak shipping secret token`).not.toContain(FAKE_SHIPPING_TOKEN)
  expect(serialized, `${label} must not leak legacy DB secret`).not.toContain(FAKE_LEGACY_DB_SECRET)
  expect(serialized, `${label} must not contain secretKey key`).not.toContain('"secretKey"')
  expect(serialized, `${label} must not contain webhookSecret key`).not.toContain('"webhookSecret"')
}

/**
 * TC-SALES-13924: Payment & shipping provider secret stripping and redaction
 * Covers:
 * - Payment & shipping method APIs never store or return secret keys while keeping non-secret fee settings
 * - View-only user (sales.orders.view + sales.quotes.view) gets 403 on payment/shipping methods and sees zero secrets on orders, quotes, and adjustments
 * - Quote-to-order conversion preserves fee/total parity and emits zero secrets
 * - Audit-log viewer (audit_logs.view_self + audit_logs.view_tenant) gets 403 on payment methods and sees zero secrets in sales.* action logs
 * - Existing unmigrated DB rows containing legacy secrets are redacted on read AND cleaned idempotently by stripSalesProviderSecrets
 */
test.describe('TC-SALES-13924: Sales provider secret stripping and redaction', () => {
  test('strips secrets across methods, orders, quotes, conversion, audit logs, and legacy DB rows while keeping fee/total parity', async ({
    request,
  }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const password = `QaSales13924!${stamp}`

    let tenantId: string | null = null
    let orgId: string | null = null
    let salesAdminRoleId: string | null = null
    let salesAdminUserId: string | null = null
    let orderViewerRoleId: string | null = null
    let orderViewerUserId: string | null = null
    let auditViewerRoleId: string | null = null
    let auditViewerUserId: string | null = null

    let paymentMethodId: string | null = null
    let shippingMethodId: string | null = null
    let quoteId: string | null = null
    let unconvertedQuoteId: string | null = null
    let orderId: string | null = null
    let convertedOrderId: string | null = null
    let legacyLogId: string | null = null

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA TC-SALES-13924 ${stamp}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SALES-13924 Org ${stamp}`,
        tenantId,
      })

      // 1. Sales admin user
      salesAdminRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-13924-admin-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesAdminRoleId,
        features: [
          'sales.settings.manage',
          'sales.orders.view',
          'sales.orders.manage',
          'sales.quotes.view',
          'sales.quotes.manage',
        ],
        organizations: [orgId],
      })
      const salesAdminEmail = `qa-sales-13924-admin-${stamp}@example.test`
      salesAdminUserId = await createUserFixture(request, superadminToken, {
        email: salesAdminEmail,
        password,
        organizationId: orgId,
        roles: [salesAdminRoleId],
        name: 'QA Sales Admin 13924',
      })
      const salesAdminToken = await getAuthToken(request, salesAdminEmail, password)

      // 2. View-only order/quote user (NO sales.settings.manage)
      orderViewerRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-13924-viewer-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orderViewerRoleId,
        features: ['sales.orders.view', 'sales.quotes.view'],
        organizations: [orgId],
      })
      const orderViewerEmail = `qa-sales-13924-viewer-${stamp}@example.test`
      orderViewerUserId = await createUserFixture(request, superadminToken, {
        email: orderViewerEmail,
        password,
        organizationId: orgId,
        roles: [orderViewerRoleId],
        name: 'QA Order Viewer 13924',
      })
      const orderViewerToken = await getAuthToken(request, orderViewerEmail, password)

      // 3. Audit-logs-only user (NO sales.settings.manage)
      auditViewerRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-13924-audit-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: auditViewerRoleId,
        features: ['audit_logs.view_self', 'audit_logs.view_tenant'],
        organizations: [orgId],
      })
      const auditViewerEmail = `qa-sales-13924-audit-${stamp}@example.test`
      auditViewerUserId = await createUserFixture(request, superadminToken, {
        email: auditViewerEmail,
        password,
        organizationId: orgId,
        roles: [auditViewerRoleId],
        name: 'QA Audit Viewer 13924',
      })
      const auditViewerToken = await getAuthToken(request, auditViewerEmail, password)

      // Create Stripe payment method with injected secret keys + non-secret fee settings
      const pmCreateRes = await apiRequest(request, 'POST', '/api/sales/payment-methods', {
        token: salesAdminToken,
        data: {
          name: `Stripe 13924 ${stamp}`,
          code: `stripe-13924-${stamp}`,
          providerKey: 'stripe',
          isActive: true,
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            webhookSecret: FAKE_WEBHOOK_SECRET,
            publishableKey: 'pk_test_fake_13924',
            applicationFeePercent: 2.9,
            applicationFeeFlat: '0.30',
            captureMethod: 'automatic',
          },
        },
      })
      expect(pmCreateRes.status(), 'POST /api/sales/payment-methods should return 201').toBe(201)
      paymentMethodId = expectId((await readJsonSafe<{ id?: string }>(pmCreateRes))?.id, 'payment method id')

      // Create flat-rate shipping method with injected secret token + non-secret rate settings
      const smCreateRes = await apiRequest(request, 'POST', '/api/sales/shipping-methods', {
        token: salesAdminToken,
        data: {
          name: `Flat 13924 ${stamp}`,
          code: `flat-13924-${stamp}`,
          providerKey: 'flat-rate',
          currencyCode: 'USD',
          baseRateNet: '10.00',
          baseRateGross: '10.00',
          isActive: true,
          providerSettings: {
            apiToken: FAKE_SHIPPING_TOKEN,
            applyBaseRate: true,
          },
        },
      })
      expect(smCreateRes.status(), 'POST /api/sales/shipping-methods should return 201').toBe(201)
      shippingMethodId = expectId((await readJsonSafe<{ id?: string }>(smCreateRes))?.id, 'shipping method id')

      // Verify payment-methods and shipping-methods GET strip secrets and preserve non-secret fee settings
      const pmListRes = await apiRequest(request, 'GET', '/api/sales/payment-methods?page=1&pageSize=50', {
        token: salesAdminToken,
      })
      expect(pmListRes.status()).toBe(200)
      const pmListBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(pmListRes)
      assertNoSecrets(pmListBody, 'GET /api/sales/payment-methods')
      const pmRow = (pmListBody?.items ?? []).find((item) => item.id === paymentMethodId)
      expect(pmRow).toBeTruthy()
      expect(pmRow?.providerSettings).toMatchObject({
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
        captureMethod: 'automatic',
      })

      const smListRes = await apiRequest(request, 'GET', '/api/sales/shipping-methods?page=1&pageSize=50', {
        token: salesAdminToken,
      })
      expect(smListRes.status()).toBe(200)
      const smListBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(smListRes)
      assertNoSecrets(smListBody, 'GET /api/sales/shipping-methods')
      const smRow = (smListBody?.items ?? []).find((item) => item.id === shippingMethodId)
      expect(smRow?.providerSettings).toMatchObject({ applyBaseRate: true })

      // Create quote and order with both methods and a $100 line
      const lineItem = {
        currencyCode: 'USD',
        quantity: 1,
        name: 'QA Security Widget',
        unitPriceNet: 100,
        unitPriceGross: 100,
      }
      const quoteCreateRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token: salesAdminToken,
        data: {
          currencyCode: 'USD',
          paymentMethodId,
          shippingMethodId,
          lines: [lineItem],
        },
      })
      expect(quoteCreateRes.status(), 'POST /api/sales/quotes should succeed').toBe(201)
      const quoteCreateBody = await readJsonSafe<{ id?: string; quoteId?: string }>(quoteCreateRes)
      quoteId = expectId(quoteCreateBody?.id ?? quoteCreateBody?.quoteId, 'quote id')

      const orderCreateRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: salesAdminToken,
        data: {
          currencyCode: 'USD',
          paymentMethodId,
          shippingMethodId,
          lines: [lineItem],
        },
      })
      expect(orderCreateRes.status(), 'POST /api/sales/orders should succeed').toBe(201)
      const orderCreateBody = await readJsonSafe<{ id?: string; orderId?: string }>(orderCreateRes)
      orderId = expectId(orderCreateBody?.id ?? orderCreateBody?.orderId, 'order id')

      // Separate unconverted quote used to verify legacy snapshot redaction on quote reads and full exports (#14637)
      const unconvertedQuoteCreateRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token: salesAdminToken,
        data: {
          currencyCode: 'USD',
          paymentMethodId,
          shippingMethodId,
          lines: [lineItem],
        },
      })
      expect(unconvertedQuoteCreateRes.status(), 'POST /api/sales/quotes (unconverted) should succeed').toBe(201)
      const unconvertedQuoteCreateBody = await readJsonSafe<{ id?: string; quoteId?: string }>(unconvertedQuoteCreateRes)
      unconvertedQuoteId = expectId(
        unconvertedQuoteCreateBody?.id ?? unconvertedQuoteCreateBody?.quoteId,
        'unconverted quote id',
      )

      // View-only user control checks: payment-methods and shipping-methods must return 403
      const viewerPmControl = await apiRequest(request, 'GET', '/api/sales/payment-methods', {
        token: orderViewerToken,
      })
      expect(viewerPmControl.status(), 'orderViewer must get 403 on payment-methods').toBe(403)
      const viewerSmControl = await apiRequest(request, 'GET', '/api/sales/shipping-methods', {
        token: orderViewerToken,
      })
      expect(viewerSmControl.status(), 'orderViewer must get 403 on shipping-methods').toBe(403)

      // View-only user reads order, quote, and adjustments: zero secrets & exact fee/total parity (100 + 10 + 3.49 = 113.49)
      const viewerOrderRes = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(orderId)}`,
        { token: orderViewerToken },
      )
      expect(viewerOrderRes.status()).toBe(200)
      const viewerOrderBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerOrderRes)
      assertNoSecrets(viewerOrderBody, 'GET /api/sales/orders (orderViewer)')
      const viewedOrder = (viewerOrderBody?.items ?? []).find((item) => item.id === orderId)
      expect(viewedOrder).toBeTruthy()
      expect(Number(viewedOrder?.grandTotalGrossAmount ?? viewedOrder?.grand_total_gross_amount)).toBeCloseTo(113.49, 2)
      expect((viewedOrder?.paymentMethodSnapshot as Record<string, unknown> | undefined)?.metadata).toBeUndefined()
      expect((viewedOrder?.paymentMethodSnapshot as Record<string, unknown> | undefined)?.providerSettings).toMatchObject({
        applicationFeePercent: 2.9,
      })

      const viewerQuoteRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`,
        { token: orderViewerToken },
      )
      expect(viewerQuoteRes.status()).toBe(200)
      const viewerQuoteBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerQuoteRes)
      assertNoSecrets(viewerQuoteBody, 'GET /api/sales/quotes (orderViewer)')

      const viewerOrderAdjRes = await apiRequest(
        request,
        'GET',
        `/api/sales/order-adjustments?orderId=${encodeURIComponent(orderId)}`,
        { token: orderViewerToken },
      )
      expect(viewerOrderAdjRes.status()).toBe(200)
      const viewerOrderAdjBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerOrderAdjRes)
      assertNoSecrets(viewerOrderAdjBody, 'GET /api/sales/order-adjustments (orderViewer)')

      const viewerQuoteAdjRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quote-adjustments?quoteId=${encodeURIComponent(quoteId)}`,
        { token: orderViewerToken },
      )
      expect(viewerQuoteAdjRes.status()).toBe(200)
      const viewerQuoteAdjBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerQuoteAdjRes)
      assertNoSecrets(viewerQuoteAdjBody, 'GET /api/sales/quote-adjustments (orderViewer)')

      // Quote-to-order conversion preserves fees/totals and leaks zero secrets
      const convertRes = await apiRequest(request, 'POST', '/api/sales/quotes/convert', {
        token: salesAdminToken,
        data: { quoteId },
      })
      expect(convertRes.status(), 'POST /api/sales/quotes/convert should succeed').toBe(200)
      const convertBody = await readJsonSafe<{ orderId?: string; id?: string }>(convertRes)
      convertedOrderId = expectId(convertBody?.orderId ?? convertBody?.id, 'converted order id')

      const viewerConvertedRes = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(convertedOrderId)}`,
        { token: orderViewerToken },
      )
      expect(viewerConvertedRes.status()).toBe(200)
      const viewerConvertedBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerConvertedRes)
      assertNoSecrets(viewerConvertedBody, 'GET /api/sales/orders (converted order)')
      const convertedOrder = (viewerConvertedBody?.items ?? []).find((item) => item.id === convertedOrderId)
      expect(Number(convertedOrder?.grandTotalGrossAmount ?? convertedOrder?.grand_total_gross_amount)).toBeCloseTo(
        113.49,
        2,
      )

      // Audit viewer control check + audit_logs inspection
      const auditPmControl = await apiRequest(request, 'GET', '/api/sales/payment-methods', {
        token: auditViewerToken,
      })
      expect(auditPmControl.status(), 'auditViewer must get 403 on payment-methods').toBe(403)

      for (const kind of ['sales.payment-method', 'sales.shipping-method', 'sales.order', 'sales.quote']) {
        const auditRes = await apiRequest(
          request,
          'GET',
          `/api/audit_logs/audit-logs/actions?resourceKind=${encodeURIComponent(kind)}`,
          { token: auditViewerToken },
        )
        expect(auditRes.status(), `GET audit_logs for ${kind} should return 200`).toBe(200)
        const auditBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(auditRes)
        assertNoSecrets(auditBody, `GET /api/audit_logs/audit-logs/actions (${kind})`)
      }

      // Existing-row (legacy unmigrated DB row) read-path redaction + idempotent cleanup migration
      legacyLogId = randomUUID()
      await withClient(async (client) => {
        await client.query(
          `update "sales_payment_methods"
           set "metadata" = $1::jsonb
           where "id" = $2`,
          [
            JSON.stringify({
              providerSettings: {
                secretKey: FAKE_LEGACY_DB_SECRET,
                webhookSecret: FAKE_WEBHOOK_SECRET,
                applicationFeePercent: 2.9,
                applicationFeeFlat: '0.30',
              },
            }),
            paymentMethodId,
          ],
        )
        await client.query(
          `update "sales_orders"
           set "payment_method_snapshot" = $1::jsonb,
               "shipping_method_snapshot" = $2::jsonb
           where "id" = $3`,
          [
            JSON.stringify({
              id: paymentMethodId,
              code: `stripe-13924-${stamp}`,
              providerKey: 'stripe',
              metadata: {
                providerSettings: {
                  secretKey: FAKE_LEGACY_DB_SECRET,
                  applicationFeePercent: 2.9,
                },
              },
            }),
            JSON.stringify({
              id: shippingMethodId,
              code: `flat-13924-${stamp}`,
              providerKey: 'flat-rate',
              metadata: {
                providerSettings: {
                  apiToken: FAKE_SHIPPING_TOKEN,
                  applyBaseRate: true,
                },
              },
            }),
            orderId,
          ],
        )
        await client.query(
          `update "sales_quotes"
           set "payment_method_snapshot" = $1::jsonb,
               "shipping_method_snapshot" = $2::jsonb
           where "id" = $3`,
          [
            JSON.stringify({
              id: paymentMethodId,
              code: `stripe-13924-${stamp}`,
              providerKey: 'stripe',
              metadata: {
                providerSettings: {
                  secretKey: FAKE_LEGACY_DB_SECRET,
                  applicationFeePercent: 2.9,
                },
              },
            }),
            JSON.stringify({
              id: shippingMethodId,
              code: `flat-13924-${stamp}`,
              providerKey: 'flat-rate',
              metadata: {
                providerSettings: {
                  apiToken: FAKE_SHIPPING_TOKEN,
                  applyBaseRate: true,
                },
              },
            }),
            unconvertedQuoteId,
          ],
        )
        await client.query(
          `update "sales_order_adjustments"
           set "metadata" = $1::jsonb
           where "order_id" = $2 and "calculator_key" = 'payment-provider:stripe'`,
          [
            JSON.stringify({
              secretKey: FAKE_LEGACY_DB_SECRET,
              applicationFeePercent: 2.9,
            }),
            orderId,
          ],
        )
        await client.query(
          `insert into "action_logs" (
             id, tenant_id, organization_id, actor_user_id,
             command_id, action_label, resource_kind, resource_id,
             execution_state, undo_token, command_payload,
             snapshot_before, snapshot_after, changes_json, context_json,
             created_at, updated_at
           ) values (
             $1, $2, $3, $4,
             'sales.payment-methods.create', 'Legacy create payment method',
             'sales.payment-method', $5,
             'done', null, $6::jsonb,
             null, $7::jsonb, $8::jsonb, '{}'::jsonb,
             now(), now()
           )`,
          [
            legacyLogId,
            tenantId,
            orgId,
            salesAdminUserId,
            paymentMethodId,
            JSON.stringify({ __redoInput: { providerSettings: { secretKey: FAKE_LEGACY_DB_SECRET, applicationFeePercent: 2.9 } } }),
            JSON.stringify({ providerKey: 'stripe', providerSettings: { secretKey: FAKE_LEGACY_DB_SECRET, applicationFeePercent: 2.9 } }),
            JSON.stringify({ providerSettings: { from: null, to: { secretKey: FAKE_LEGACY_DB_SECRET, applicationFeePercent: 2.9 } } }),
          ],
        )
      })

      // Before migration runs, read APIs must ALREADY redact legacy secrets from existing rows
      const preCleanupPmRes = await apiRequest(request, 'GET', '/api/sales/payment-methods?page=1&pageSize=50', {
        token: salesAdminToken,
      })
      expect(preCleanupPmRes.status()).toBe(200)
      assertNoSecrets(await readJsonSafe(preCleanupPmRes), 'pre-cleanup payment-methods GET')

      const preCleanupOrderRes = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(orderId)}`,
        { token: orderViewerToken },
      )
      expect(preCleanupOrderRes.status()).toBe(200)
      assertNoSecrets(await readJsonSafe(preCleanupOrderRes), 'pre-cleanup orders GET')

      const preCleanupQuoteRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quotes?id=${encodeURIComponent(unconvertedQuoteId)}`,
        { token: orderViewerToken },
      )
      expect(preCleanupQuoteRes.status()).toBe(200)
      assertNoSecrets(await readJsonSafe(preCleanupQuoteRes), 'pre-cleanup quotes GET')

      // Full exports (JSON & CSV, real id & random UUID id) must also redact legacy snapshots (#14637)
      for (const target of [
        { resource: 'orders', id: orderId },
        { resource: 'quotes', id: unconvertedQuoteId },
      ]) {
        for (const queryId of [target.id, randomUUID()]) {
          const fullJsonRes = await apiRequest(
            request,
            'GET',
            `/api/sales/${target.resource}?id=${encodeURIComponent(queryId)}&format=json&exportScope=full`,
            { token: orderViewerToken },
          )
          expect(fullJsonRes.status(), `pre-cleanup ${target.resource} full JSON export (${queryId})`).toBe(200)
          const fullJsonRows = (await readJsonSafe<Array<Record<string, unknown>>>(fullJsonRes)) ?? []
          expect(Array.isArray(fullJsonRows)).toBe(true)
          assertNoSecrets(fullJsonRows, `pre-cleanup ${target.resource} full JSON export (${queryId})`)
          const exportedRow = fullJsonRows.find((row) => (row.Id ?? row.id) === target.id)
          expect(exportedRow, `${target.resource} full JSON export must contain ${target.id}`).toBeTruthy()
          const paymentSnapshot = (exportedRow?.['Payment Method Snapshot'] ??
            exportedRow?.payment_method_snapshot) as Record<string, unknown> | undefined
          expect(paymentSnapshot?.metadata).toBeUndefined()
          expect(paymentSnapshot?.providerSettings).toMatchObject({ applicationFeePercent: 2.9 })
          const shippingSnapshot = (exportedRow?.['Shipping Method Snapshot'] ??
            exportedRow?.shipping_method_snapshot) as Record<string, unknown> | undefined
          expect(shippingSnapshot?.metadata).toBeUndefined()
          expect(shippingSnapshot?.providerSettings).toMatchObject({ applyBaseRate: true })
        }

        const fullCsvRes = await apiRequest(
          request,
          'GET',
          `/api/sales/${target.resource}?id=${encodeURIComponent(target.id)}&format=csv&exportScope=full`,
          { token: orderViewerToken },
        )
        expect(fullCsvRes.status(), `pre-cleanup ${target.resource} full CSV export`).toBe(200)
        const fullCsvText = await fullCsvRes.text()
        expect(fullCsvText, `${target.resource} full CSV export must not leak legacy DB secret`).not.toContain(
          FAKE_LEGACY_DB_SECRET,
        )
        expect(fullCsvText, `${target.resource} full CSV export must not leak secretKey value`).not.toContain(
          FAKE_SECRET_KEY,
        )
        expect(fullCsvText, `${target.resource} full CSV export must not leak webhookSecret value`).not.toContain(
          FAKE_WEBHOOK_SECRET,
        )
        expect(fullCsvText, `${target.resource} full CSV export must not leak shipping secret token`).not.toContain(
          FAKE_SHIPPING_TOKEN,
        )
        expect(fullCsvText, `${target.resource} full CSV export must not contain secretKey`).not.toContain('secretKey')
        expect(fullCsvText, `${target.resource} full CSV export must not contain webhookSecret`).not.toContain(
          'webhookSecret',
        )
        expect(fullCsvText, `${target.resource} full CSV export must not contain apiToken`).not.toContain('apiToken')
        expect(fullCsvText, `${target.resource} full CSV export must preserve applicationFeePercent`).toContain(
          'applicationFeePercent',
        )
        expect(fullCsvText, `${target.resource} full CSV export must preserve applyBaseRate`).toContain('applyBaseRate')
      }

      const preCleanupAdjRes = await apiRequest(
        request,
        'GET',
        `/api/sales/order-adjustments?orderId=${encodeURIComponent(orderId)}`,
        { token: orderViewerToken },
      )
      expect(preCleanupAdjRes.status()).toBe(200)
      assertNoSecrets(await readJsonSafe(preCleanupAdjRes), 'pre-cleanup order-adjustments GET')

      const preCleanupAuditRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?ids=${encodeURIComponent(legacyLogId)}`,
        { token: auditViewerToken },
      )
      expect(preCleanupAuditRes.status()).toBe(200)
      assertNoSecrets(await readJsonSafe(preCleanupAuditRes), 'pre-cleanup audit_logs GET')

      // Run idempotent cleanup helper scoped to our disposable tenant
      await withClient(async (client) => {
        const exec = createPgSalesSecretCleanupExecutor(client)
        const firstPass = await stripSalesProviderSecrets(exec, { tenantId: tenantId!, batchSize: 50 })
        expect(firstPass.paymentMethodsUpdated).toBe(1)
        expect(firstPass.ordersUpdated).toBe(1)
        expect(firstPass.quotesUpdated).toBe(1)
        expect(firstPass.orderAdjustmentsUpdated).toBe(1)
        expect(firstPass.auditLogsUpdated).toBeGreaterThanOrEqual(1)

        // Verify raw DB rows no longer store secrets while retaining non-secret fee settings
        const pmDb = await client.query<{ metadata: Record<string, unknown> }>(
          'select metadata from sales_payment_methods where id = $1',
          [paymentMethodId],
        )
        assertNoSecrets(pmDb.rows[0]?.metadata, 'post-cleanup DB sales_payment_methods.metadata')
        expect((pmDb.rows[0]?.metadata?.providerSettings as Record<string, unknown> | undefined)?.applicationFeePercent).toBe(
          2.9,
        )

        const orderDb = await client.query<{ payment_method_snapshot: Record<string, unknown> }>(
          'select payment_method_snapshot from sales_orders where id = $1',
          [orderId],
        )
        assertNoSecrets(orderDb.rows[0]?.payment_method_snapshot, 'post-cleanup DB sales_orders.payment_method_snapshot')
        expect(
          (orderDb.rows[0]?.payment_method_snapshot?.providerSettings as Record<string, unknown> | undefined)
            ?.applicationFeePercent,
        ).toBe(2.9)

        const logDb = await client.query<{
          snapshot_after: unknown
          changes_json: unknown
          command_payload: unknown
        }>('select snapshot_after, changes_json, command_payload from action_logs where id = $1', [legacyLogId])
        assertNoSecrets(logDb.rows[0], 'post-cleanup DB action_logs')

        // Second pass must be strictly idempotent (zero updates)
        const secondPass = await stripSalesProviderSecrets(exec, { tenantId: tenantId!, batchSize: 50 })
        expect(secondPass).toEqual({
          paymentMethodsUpdated: 0,
          shippingMethodsUpdated: 0,
          ordersUpdated: 0,
          quotesUpdated: 0,
          orderAdjustmentsUpdated: 0,
          quoteAdjustmentsUpdated: 0,
          auditLogsUpdated: 0,
        })
      })
    } finally {
      await withClient(async (client) => {
        if (legacyLogId) {
          await client.query('delete from action_logs where id = $1', [legacyLogId])
        }
        if (tenantId) {
          await client.query('delete from action_logs where tenant_id = $1', [tenantId])
          await client.query('delete from sales_order_adjustments where tenant_id = $1', [tenantId])
          await client.query('delete from sales_order_lines where tenant_id = $1', [tenantId])
          await client.query('delete from sales_orders where tenant_id = $1', [tenantId])
          await client.query('delete from sales_quote_adjustments where tenant_id = $1', [tenantId])
          await client.query('delete from sales_quote_lines where tenant_id = $1', [tenantId])
          await client.query('delete from sales_quotes where tenant_id = $1', [tenantId])
          await client.query('delete from sales_payment_methods where tenant_id = $1', [tenantId])
          await client.query('delete from sales_shipping_methods where tenant_id = $1', [tenantId])
        }
      }).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, salesAdminUserId)
      await deleteUserIfExists(request, superadminToken, orderViewerUserId)
      await deleteUserIfExists(request, superadminToken, auditViewerUserId)
      await deleteRoleIfExists(request, superadminToken, salesAdminRoleId)
      await deleteRoleIfExists(request, superadminToken, orderViewerRoleId)
      await deleteRoleIfExists(request, superadminToken, auditViewerRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
      await deleteEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId)
    }
  })
})
