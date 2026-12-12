import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { readJsonSafe as parseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe';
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
 * `customer_groups.injection.group-picker-field` widget replaces the host
 * free-text `customerGroupId` input — the same mechanism already proven on the
 * catalog price editor (`TC-CAT-PRICES-001`). Selecting a group in the UI must
 * persist `customerGroupId` on the created `sales_tax_rates` row.
 *
 * Self-contained: creates its own customer-group fixture and deletes it (plus
 * the tax rate it created) in `finally`.
 */
const TAX_RATES_PATH = '/api/sales/tax-rates';
const SALES_CONFIG_PATH = '/backend/config/sales';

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
  test('selecting a group on a tax rate persists customerGroupId', async ({ page, request }) => {
    test.setTimeout(90_000);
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

      const createResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === TAX_RATES_PATH && response.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Save' }).click();
      const saved = await createResponse;
      expect(saved.status()).toBe(201);
      const savedBody = await parseJsonSafe<{ id?: string }>(await saved.text());
      taxRateId = expectId(savedBody?.id, 'created tax rate should have an id');

      // The list route returns `customerGroupId` in camelCase.
      const listResponse = await apiRequest(
        request,
        'GET',
        `${TAX_RATES_PATH}?search=${encodeURIComponent(rateCode)}&pageSize=100`,
        { token },
      );
      expect(listResponse.status(), `list tax rates failed: ${listResponse.status()}`).toBe(200);
      const listBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(listResponse);
      const created = (listBody?.items ?? []).find((item) => {
        const name = (item.name ?? item.Name) as string | undefined;
        const cg = (item.customerGroupId ?? item.customer_group_id) as string | undefined;
        return name === rateName && cg === customerGroupId;
      });
      expect(created, 'the UI-created tax rate should be findable via the API with the picked group').toBeTruthy();
      expect(created?.id).toBe(taxRateId);

      const raw = await apiRequest(
        request,
        'GET',
        `${TAX_RATES_PATH}?id=${encodeURIComponent(taxRateId)}&pageSize=1`,
        { token },
      );
      expect(raw.status(), `read-back tax rate failed: ${raw.status()}`).toBe(200);
      const rawBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(raw);
      const row = (rawBody?.items ?? [])[0];
      expect(row, 'read-back tax rate should be present').toBeTruthy();
      expect(row?.customerGroupId ?? row?.customer_group_id).toBe(customerGroupId);
    } finally {
      await deleteTaxRateIfExists(request, token, taxRateId);
      await deleteCustomerGroupIfExists(request, token, customerGroupId);
    }
  });
});
