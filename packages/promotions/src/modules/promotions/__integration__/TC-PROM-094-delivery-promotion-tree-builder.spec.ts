import { expect, test, type Page, type Request } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createPromotionFixture, deletePromotionIfExists, promotionTreePath, uniqueStamp } from './helpers';

/**
 * TC-PROM-094: the tree builder offers "Delivery method" and "Delivery discount"; a tree
 * using both saves through `PUT /api/promotions/[id]/tree` and reloads unchanged, and a
 * quantity cap on a delivery discount is rejected 422.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Release 5 acceptance RD3, RD5.
 */
async function saveAndAwaitPromotionRefetch(page: Page, promotionId: string, save: () => Promise<void>): Promise<void> {
  const refetched = new Promise<void>((resolve) => {
    let finished = 0;
    const onFinished = (finishedRequest: Request) => {
      if (finishedRequest.method() !== 'GET') return;
      if (new URL(finishedRequest.url()).pathname !== `/api/promotions/${promotionId}`) return;
      finished += 1;
      if (finished < 2) return;
      page.off('requestfinished', onFinished);
      resolve();
    };
    page.on('requestfinished', onFinished);
  });
  await save();
  await refetched;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

type TreePutBody = {
  root?: {
    rules?: Array<{ ruleType?: string; config?: Record<string, unknown> }>;
    benefits?: Array<{ benefitType?: string; appliesTo?: string; config?: Record<string, unknown> }>;
  };
};

test.describe('TC-PROM-094: delivery promotion tree-builder round trip', () => {
  test('a delivery_method rule and a delivery_discount benefit save and reload through the UI', async ({ page, request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'admin');
    let promotionId: string | null = null;

    try {
      const fixture = await createPromotionFixture(request, token, {
        name: `QA PROM 094 ${uniqueStamp()}`,
        eligibleCurrencies: ['USD'],
      });
      promotionId = fixture.id;

      await login(page, 'admin');
      await page.goto(`/backend/promotions/${promotionId}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Rules & Benefits')).toBeVisible();
      await expect(page.getByText('Loading rule tree...')).toHaveCount(0, { timeout: 20_000 });

      await page.getByRole('button', { name: 'Add rule' }).first().click();
      await page.locator('label').filter({ hasText: /^Rule type/ }).getByRole('combobox').click();
      await page.getByRole('option', { name: 'Delivery method', exact: true }).click();
      const deliveryCodeFields = page.locator('label').filter({ hasText: /^Delivery method code/ });
      await expect(deliveryCodeFields).toHaveCount(1);
      await deliveryCodeFields.nth(0).locator('input').fill('standard');

      await page.getByRole('button', { name: 'Add benefit' }).first().click();
      await page.locator('label').filter({ hasText: /^Benefit type/ }).getByRole('combobox').click();
      await page.getByRole('option', { name: 'Delivery discount', exact: true }).click();
      await expect(deliveryCodeFields).toHaveCount(2);
      await deliveryCodeFields.nth(1).locator('input').fill('standard');
      await expect(page.getByRole('radiogroup', { name: 'Applies to' }).getByRole('radio')).toHaveText(['Whole order']);

      const discountTypeField = page.locator('label').filter({ hasText: /^Discount type/ });
      await discountTypeField.getByRole('combobox').click();
      await page.getByRole('option', { name: 'Fixed amount', exact: true }).click();
      const valueField = page.locator('label').filter({ hasText: /^Value/ });
      await expect(valueField).toHaveCount(1);
      await valueField.locator('input').fill('5');

      await page.getByRole('combobox', { name: 'Locale code (e.g. en)' }).click();
      await page.getByRole('option', { name: 'en', exact: true }).click();
      await page.getByRole('button', { name: 'Add locale' }).click();
      await page.getByPlaceholder('Label text').fill('Cheaper delivery');
      await expect(page.getByText(/off — the delivery charge$/)).toBeVisible();

      const treePut = page.waitForRequest(
        (sent) => sent.method() === 'PUT' && new URL(sent.url()).pathname === promotionTreePath(fixture.id),
      );
      await saveAndAwaitPromotionRefetch(page, fixture.id, async () => {
        await page.getByRole('button', { name: 'Save rules' }).click();
        await expect(page.getByText('Rule tree saved').first()).toBeVisible();
      });
      const sentBody = (await treePut).postDataJSON() as TreePutBody;
      expect(sentBody.root?.rules).toEqual([
        expect.objectContaining({ ruleType: 'delivery_method', config: { deliveryMethodCode: 'standard' } }),
      ]);
      expect(sentBody.root?.benefits).toEqual([
        expect.objectContaining({
          benefitType: 'delivery_discount',
          appliesTo: 'order',
          config: expect.objectContaining({
            deliveryMethodCode: 'standard',
            discountType: 'fixed',
            value: '5',
            labels: { en: 'Cheaper delivery' },
          }),
        }),
      ]);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Loading rule tree...')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.locator('label').filter({ hasText: /^Rule type/ }).getByRole('combobox')).toContainText('Delivery method');
      await expect(page.locator('label').filter({ hasText: /^Benefit type/ }).getByRole('combobox')).toContainText('Delivery discount');
      await expect(deliveryCodeFields).toHaveCount(2);
      await expect(deliveryCodeFields.nth(0).locator('input')).toHaveValue('standard');
      await expect(deliveryCodeFields.nth(1).locator('input')).toHaveValue('standard');
      await expect(discountTypeField.getByRole('combobox')).toContainText('Fixed amount');
      await expect(valueField.locator('input')).toHaveValue('5');
      await expect(page.getByText(/off — the delivery charge$/)).toBeVisible();
      await expect(page.getByText('All changes saved')).toBeVisible();
    } finally {
      await deletePromotionIfExists(request, token, promotionId);
    }
  });

  test('a quantity cap on a delivery_discount is rejected 422', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    let promotionId: string | null = null;

    try {
      const fixture = await createPromotionFixture(request, token, {
        name: `QA PROM 094 cap ${uniqueStamp()}`,
        eligibleCurrencies: ['USD'],
      });
      promotionId = fixture.id;

      const response = await apiRequest(request, 'PUT', promotionTreePath(promotionId), {
        token,
        data: {
          updatedAt: fixture.updatedAt,
          root: {
            id: fixture.rootGroupId,
            operator: 'and',
            sortOrder: 0,
            rules: [{ ruleType: 'delivery_method', config: { deliveryMethodCode: 'standard' } }],
            benefits: [
              {
                benefitType: 'delivery_discount',
                appliesTo: 'order',
                config: {
                  deliveryMethodCode: 'standard',
                  discountType: 'fixed',
                  value: '5',
                  labels: { en: 'Cheaper delivery' },
                  maxQuantity: 5,
                  selector: 'cart_order',
                },
              },
            ],
            children: [],
          },
        },
      });
      expect(response.status(), 'a capped delivery_discount must be rejected 422').toBe(422);
      const body = await readJsonSafe<{ issues?: Array<{ path?: Array<string | number>; message?: string }> }>(response);
      expect(body?.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(['config', 'maxQuantity']),
            message: expect.stringContaining('Quantity caps are not meaningful'),
          }),
        ]),
      );
    } finally {
      await deletePromotionIfExists(request, token, promotionId);
    }
  });
});
