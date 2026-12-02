import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures';
import {
  cleanupOrder,
  createOrderFixture,
  createOrderLineFixtureForLock,
  createShipmentFixture,
  getOrderUpdatedAt,
  getRecordLockSettings,
  saveRecordLockSettings,
  updateShipmentCarrier,
  type RecordLockSettings,
} from './helpers/recordLocks';

/**
 * TC-LOCK-SALES-shipment: Phase 3 record-locks coverage for sales SHIPMENTS
 * (Gap B) — shipments guard the PARENT ORDER's aggregate version.
 *
 * A shipment mutation guards the PARENT ORDER's aggregate version, so the order
 * is the consistency boundary. Phase 3 wraps shipment create/update/delete with
 * `enforceSalesDocumentOptimisticLock(ctx, order, 'sales.order')` and redirects
 * the CRUD-layer guard's reader to the parent order, so the single optimistic-lock
 * header always carries the ORDER version. A shipment write carrying a stale order
 * version (after a concurrent write advanced it) 409s.
 *
 * Note: shipment-create does NOT bump the order's `updated_at`, so the order
 * version is advanced OUT-OF-BAND with a second line (mirroring TC-LOCK-OSS-026's
 * shipment case) to make `baseUpdatedAt` genuinely stale before the stale PUT.
 *
 * Self-contained: creates its own order + line, restores settings and deletes
 * the order (cascading shipments) in `finally`.
 */
test.describe('TC-LOCK-SALES-shipment: optimistic conflict on shipment vs parent order', () => {
  test.describe.configure({ timeout: 120_000 });

  const CONFLICT_CODES = ['optimistic_lock_conflict', 'record_lock_conflict'];

  test('adds a line without a reload after this session creates a shipment and shipping cost', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const previousSettings = await getRecordLockSettings(request, superadminToken);
    const suffix = Date.now();
    const methodName = `QA shipping ${suffix}`;
    let methodId: string | null = null;
    let orderId: string | null = null;

    try {
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['sales.order'],
      });
      const method = await apiRequest(request, 'POST', '/api/sales/shipping-methods', {
        token: adminToken,
        data: { name: methodName, code: `qa-${suffix}`, baseRateNet: 5, baseRateGross: 5, currencyCode: 'USD', isActive: true },
      });
      expect(method.status()).toBe(201);
      methodId = expectId((await method.json() as { id?: unknown }).id, 'Expected a shipping method');

      const order = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'USD',
          shippingAddressSnapshot: {
            addressLine1: '32 Test Street', city: 'Portland', region: 'OR', postalCode: '97201', country: 'US',
          },
          lines: [{ currencyCode: 'USD', name: 'Original item', quantity: 2, unitPriceNet: 20, unitPriceGross: 20 }],
        },
      });
      expect(order.status()).toBe(201);
      orderId = expectId((await order.json() as { id?: unknown }).id, 'Expected an order');

      await login(page, 'admin');
      await page.goto(`/backend/sales/orders/${orderId}`);
      await page.getByRole('button', { name: 'Shipments', exact: true }).click();
      await page.getByRole('button', { name: 'Add shipment', exact: true }).first().click();
      const shipmentDialog = page.getByRole('dialog', { name: 'Add shipment' });
      await shipmentDialog.locator('[data-crud-field-id="shipmentNumber"] input').fill(`SHIP-${suffix}`);
      const shippingSelect = shipmentDialog.locator('[data-crud-field-id="shippingMethodId"]').getByRole('combobox');
      await shippingSelect.fill(methodName);
      await page.getByRole('option', { name: methodName, exact: true }).click();
      await shipmentDialog.locator('[data-crud-field-id="items"] input').first().fill('1');
      await expect(shipmentDialog.getByRole('switch', { name: /shipping cost adjustment/i })).toBeChecked();
      const adjustmentSaved = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST',
      );
      await shipmentDialog.getByRole('button', { name: /^Save/ }).click();
      expect((await adjustmentSaved).status()).toBe(201);
      await expect(shipmentDialog).toBeHidden();

      await page.getByRole('button', { name: 'Items', exact: true }).click();
      await page.getByRole('main').getByRole('button', { name: 'Add item', exact: true }).first().click();
      const lineDialog = page.getByRole('dialog', { name: 'Add line' });
      await lineDialog.getByRole('button', { name: 'Custom line', exact: true }).click();
      await lineDialog.getByPlaceholder('Optional line name').fill('Line after shipment');
      await lineDialog.getByPlaceholder('0.00', { exact: true }).fill('10');
      const lineSaved = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/sales/order-lines' && response.request().method() === 'POST',
      );
      await lineDialog.getByRole('button', { name: 'Add item', exact: true }).click();
      expect((await lineSaved).status()).toBe(201);
      await expect(page.getByRole('dialog', { name: 'Conflict detected' })).toBeHidden();
      await expect(page.getByRole('main').getByText('Line after shipment', { exact: true })).toBeVisible();
    } finally {
      try {
        await cleanupOrder(request, adminToken, orderId);
        await deleteSalesEntityIfExists(request, adminToken, '/api/sales/shipping-methods', methodId);
      } finally {
        await saveRecordLockSettings(request, superadminToken, previousSettings);
      }
    }
  });

  test('a shipment write with a stale parent-order version 409s; a fresh-version write succeeds', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');

    let previousSettings: RecordLockSettings | null = null;
    let orderId: string | null = null;

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken);
      await saveRecordLockSettings(request, superadminToken, {
        ...previousSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['sales.order'],
      });

      const suffix = `${Date.now()}`;
      orderId = await createOrderFixture(request, adminToken, 'USD');
      let currentUpdatedAt = await getOrderUpdatedAt(request, adminToken, orderId);
      expect(currentUpdatedAt).toBeTruthy();

      const orderLineId = await createOrderLineFixtureForLock(request, adminToken, orderId, currentUpdatedAt);

      // Re-read: the line write advanced the order aggregate version.
      currentUpdatedAt = await getOrderUpdatedAt(request, adminToken, orderId);
      expect(currentUpdatedAt).toBeTruthy();

      // Create the shipment with the current order version. Shipment-create does
      // NOT bump the order's `updated_at`, so this version is not yet stale.
      const shipmentId = await createShipmentFixture(request, adminToken, orderId, orderLineId, currentUpdatedAt);

      // t0: the order version captured by the editor (after the shipment exists).
      const baseUpdatedAt = await getOrderUpdatedAt(request, adminToken, orderId);
      expect(baseUpdatedAt).toBeTruthy();

      // Advance the ORDER out-of-band with a SECOND line → totals recalc dirties
      // the order → its aggregate version moves away from `baseUpdatedAt`.
      await createOrderLineFixtureForLock(request, adminToken, orderId, baseUpdatedAt);
      const advancedUpdatedAt = await getOrderUpdatedAt(request, adminToken, orderId);
      expect(advancedUpdatedAt, "adding a line should advance the parent order's updated_at").not.toBe(baseUpdatedAt);

      // A shipment write carrying the now-stale order version → 409.
      const stale = await updateShipmentCarrier(request, adminToken, shipmentId, orderId, `Stale ${suffix}`, baseUpdatedAt);
      expect(stale.status).toBe(409);
      expect(CONFLICT_CODES).toContain(stale.body?.code as string);

      const freshUpdatedAt = await getOrderUpdatedAt(request, adminToken, orderId);
      expect(freshUpdatedAt).toBeTruthy();
      expect(freshUpdatedAt).not.toBe(baseUpdatedAt);

      const resaved = await updateShipmentCarrier(request, adminToken, shipmentId, orderId, `Resaved ${suffix}`, freshUpdatedAt);
      expect(resaved.status).toBeLessThan(300);
    } finally {
      await cleanupOrder(request, adminToken, orderId);
      if (previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => {});
      }
    }
  });
});
