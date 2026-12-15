import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { readJsonSafe as parseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe';
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import {
  createCustomerGroupFixture,
  deleteCustomerGroupIfExists,
  uniqueCustomerGroupPriority,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';

export const integrationMeta = { dependsOnModules: ['sales', 'customer_groups'] };

/**
 * TC-CGRP-032: the sales tax-rate form exposes the `customerGroupId` field
 * through the `customer_groups` group picker (issue #6414).
 *
 * `TaxRatesSettings` renders its `CrudForm` with `entityId="sales.sales_tax_rate"`,
 * so the `crud-form:sales.sales_tax_rate:fields` injection spot resolves and the
 * customer group widget replaces the host
 * free-text `customerGroupId` input — the same mechanism already proven on the
 * catalog price editor (`TC-CAT-PRICES-001`). Selecting a group in the UI must
 * persist `customerGroupId` on create. Clearing it on edit must persist null.
 *
 * Self-contained: creates its own customer-group fixture and deletes it (plus
 * the tax rate it created) in `finally`.
 */
const TAX_RATES_PATH = '/api/sales/tax-rates';
const SALES_CONFIG_PATH = '/backend/config/sales';

async function readTaxRate(request: APIRequestContext, token: string, id: string) {
  const response = await apiRequest(
    request, 'GET', `${TAX_RATES_PATH}?id=${encodeURIComponent(id)}&pageSize=1`, { token },
  );
  expect(response.status()).toBe(200);
  const body = await readJsonSafe<{ items?: Array<{
    id: string;
    name: string;
    customerGroupId: string | null;
    updatedAt: string;
  }> }>(response);
  const row = body?.items?.[0];
  if (!row || row.id !== id) throw new Error('[internal] Expected to read back the tax rate by ID');
  return row;
}

async function openTaxRateEditor(page: Page, rateName: string) {
  await page.getByRole('row', { name: new RegExp(rateName) }).getByRole('button', { name: 'Open actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  return page.getByRole('dialog', { name: 'Edit tax rate' });
}

function uniqueStamp(): string {
  return `${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

async function pickComboboxByText(
  page: Page,
  fieldId: string,
  query: string,
  optionName: string | RegExp,
): Promise<void> {
  const field = page.locator(`[data-crud-field-id="${fieldId}"]`);
  const input = field.getByRole('combobox');
  await input.click();
  await input.fill(query);
  // The suggestion popover is portaled out of the field's DOM subtree, so the
  // option is a page-level element, not a descendant of `field`.
  await page.getByRole('option', { name: optionName }).first().click();
}

async function deleteTaxRateIfExists(
  request: APIRequestContext,
  token: string | null,
  taxRateId: string | null,
): Promise<void> {
  if (!token || !taxRateId) return;
  await apiRequest(request, 'DELETE', TAX_RATES_PATH, {
    token,
    data: { id: taxRateId },
  }).catch(() => undefined);
}

test.describe('TC-CGRP-032: sales tax-rate customer-group picker', () => {
  test('selecting and clearing a tax rate group persists across reloads', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin');
    await login(page, 'admin');
    const stamp = uniqueStamp();
    const searchStamp = stamp.split('_')[0];
    const groupName = `QA Tax Rate Group ${stamp}`;
    const rateName = `QA Tax Rate ${stamp}`;
    const rateCode = `qa-tax-${searchStamp}`;

    let customerGroupId: string | null = null;
    let taxRateId: string | null = null;
    try {
      customerGroupId = await createCustomerGroupFixture(request, token, {
        code: `qa_tax_grp_${stamp}`,
        name: groupName,
        priority: uniqueCustomerGroupPriority(),
      });

      await page.goto(SALES_CONFIG_PATH);
      await page.getByRole('button', { name: 'Add tax rate' }).click();

      await page.locator('[data-crud-field-id="name"] input').fill(rateName);
      await page.locator('[data-crud-field-id="code"] input').fill(rateCode);
      await page.locator('[data-crud-field-id="rate"] input').fill('21');
      await pickComboboxByText(page, 'customerGroupId', searchStamp, new RegExp(groupName));
      await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Customer group ID' })).toHaveCount(0);

      const createResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === TAX_RATES_PATH && response.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Save' }).click();
      const saved = await createResponse;
      expect(saved.status()).toBe(201);
      const savedBody = await parseJsonSafe<{ id?: string }>(await saved.text());
      taxRateId = expectId(savedBody?.id, 'created tax rate should have an id');

      const created = await readTaxRate(request, token, taxRateId);
      expect(created.name).toBe(rateName);
      expect(created.customerGroupId).toBe(customerGroupId);

      const updatedRateName = `${rateName} updated`;
      const updateWithoutGroup = await apiRequest(request, 'PUT', TAX_RATES_PATH, {
        token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: created.updatedAt },
        data: { id: taxRateId, name: updatedRateName },
      });
      expect(updateWithoutGroup.status()).toBe(200);
      expect(await readTaxRate(request, token, taxRateId)).toMatchObject({
        name: updatedRateName, customerGroupId,
      });

      await page.reload();
      const editor = await openTaxRateEditor(page, updatedRateName);
      const group = editor.getByRole('group', { name: 'Customer group', exact: true });
      const picker = group.getByRole('combobox');
      await expect(picker).toHaveValue(new RegExp(groupName));
      await group.getByRole('button', { name: 'Clear value' }).click();
      await expect(picker).toHaveValue('');

      const updateResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === TAX_RATES_PATH && response.request().method() === 'PUT',
      );
      await editor.getByRole('button', { name: 'Save' }).click();
      const updated = await updateResponse;
      expect(updated.status()).toBe(200);
      expect(updated.request().postDataJSON()).toMatchObject({ customerGroupId: null });
      expect((await readTaxRate(request, token, taxRateId)).customerGroupId).toBeNull();

      await page.reload();
      const reopened = await openTaxRateEditor(page, updatedRateName);
      await expect(reopened.getByRole('combobox')).toHaveValue('');
    } finally {
      await deleteTaxRateIfExists(request, token, taxRateId);
      await deleteCustomerGroupIfExists(request, token, customerGroupId);
    }
  });
});
