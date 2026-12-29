import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createCustomerGroupFixture,
  deleteCustomerGroupIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui';
import { fixturePriority, uniqueStamp } from './helpers';

const EXPECTED_TERMS_FIELD_IDS = [
  'priceKindId',
  'paymentTermsDays',
  'allowPurchaseOnAccount',
  'defaultCreditLimit',
  'creditCurrencyCode',
  'approvalRequiredAbove',
  'minOrderValue',
  'termsCurrencyCode',
  'approvalPolicy',
  'allowQuoteRequests',
  'requiresPoNumber',
  'categoryIds',
  'tagIds',
  'excludeProductIds',
  'excludeCategoryIds',
  'excludeTagIds',
] as const;

/**
 * TC-CGRP-11694: Commercial terms CrudForm exposes its canonical UMES handle
 * (`crud-form:customer_groups.customer_group_terms`) alongside the group details
 * CrudForm (`crud-form:customer_groups.customer_group`) so modules can inject,
 * hide, and reorder fields on the Commercial terms form.
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/11694
 */
test.describe('TC-CGRP-11694: Commercial terms form exposes CrudForm extension host', () => {
  test('mounts crud-form:customer_groups.customer_group_terms with stable field ids on create and reload', async ({
    page,
  }) => {
    const token = await getAuthToken(page.request, 'admin');
    const stamp = uniqueStamp();
    const code = `qa-cgrp-11694-${stamp}`;
    let groupId: string | null = null;

    try {
      groupId = await createCustomerGroupFixture(page.request, token, {
        code,
        name: `QA CGRP 11694 Group ${stamp}`,
        kind: 'b2b',
        priority: fixturePriority(stamp, 1),
      });

      await login(page, 'admin');
      await page.goto(`/backend/customer-groups/${groupId}/edit`);

      const groupForm = page.locator('[data-component-handle="crud-form:customer_groups.customer_group"]');
      await expect(groupForm).toBeVisible({ timeout: 15_000 });
      await expect(groupForm.locator('[data-crud-field-id="code"] input')).toHaveValue(code, {
        timeout: 15_000,
      });

      await page.getByRole('button', { name: 'Set terms for this group' }).click();

      const termsForm = page.locator('[data-component-handle="crud-form:customer_groups.customer_group_terms"]');
      await expect(termsForm).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[data-component-handle="crud-form:unknown"]')).toHaveCount(0);

      for (const fieldId of EXPECTED_TERMS_FIELD_IDS) {
        await expect(termsForm.locator(`[data-crud-field-id="${fieldId}"]`)).toBeVisible();
      }

      await fillControlledInput(termsForm.locator('[data-crud-field-id="paymentTermsDays"] input'), '45');
      await termsForm.locator('[data-crud-field-id="allowQuoteRequests"]').getByRole('combobox').click();
      await page.getByRole('option', { name: 'Allow', exact: true }).click();
      await termsForm.getByRole('button', { name: 'Save terms' }).click();

      await expect(
        page.getByRole('alert').filter({ hasText: 'Commercial terms saved.' }),
      ).toBeVisible({ timeout: 10_000 });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(groupForm.locator('[data-crud-field-id="code"] input')).toHaveValue(code, {
        timeout: 15_000,
      });
      await expect(termsForm).toBeVisible({ timeout: 10_000 });
      await expect(termsForm.locator('[data-crud-field-id="paymentTermsDays"] input')).toHaveValue('45');
      await expect(
        termsForm.locator('[data-crud-field-id="allowQuoteRequests"]').getByRole('combobox'),
      ).toContainText('Allow');
    } finally {
      await deleteCustomerGroupIfExists(page.request, token, groupId);
    }
  });
});
