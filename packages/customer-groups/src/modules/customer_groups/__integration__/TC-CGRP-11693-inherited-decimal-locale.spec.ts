import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import {
  createCustomerGroupFixture,
  deleteCustomerGroupIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { fixturePriority, uniqueStamp } from './helpers';

type LocaleCase = {
  locale: 'pl' | 'de' | 'es' | 'en' | 'ko';
  setTermsAction: string;
  expectedApproval: string;
  expectedMinOrder: string;
  expectedApprovalHint: (parentName: string) => string;
  expectedMinOrderHint: (parentName: string) => string;
};

const LOCALE_CASES: readonly LocaleCase[] = [
  {
    locale: 'pl',
    setTermsAction: 'Ustaw warunki dla tej grupy',
    expectedApproval: '1234,5',
    expectedMinOrder: '99,9',
    expectedApprovalHint: (name) => `Dziedziczone: 1234,5 (z ${name})`,
    expectedMinOrderHint: (name) => `Dziedziczone: 99,9 (z ${name})`,
  },
  {
    locale: 'de',
    setTermsAction: 'Konditionen für diese Gruppe festlegen',
    expectedApproval: '1234,5',
    expectedMinOrder: '99,9',
    expectedApprovalHint: (name) => `Geerbt: 1234,5 (von ${name})`,
    expectedMinOrderHint: (name) => `Geerbt: 99,9 (von ${name})`,
  },
  {
    locale: 'es',
    setTermsAction: 'Establecer condiciones para este grupo',
    expectedApproval: '1234,5',
    expectedMinOrder: '99,9',
    expectedApprovalHint: (name) => `Heredado: 1234,5 (de ${name})`,
    expectedMinOrderHint: (name) => `Heredado: 99,9 (de ${name})`,
  },
  {
    locale: 'en',
    setTermsAction: 'Set terms for this group',
    expectedApproval: '1234.5',
    expectedMinOrder: '99.9',
    expectedApprovalHint: (name) => `Inherited: 1234.5 (from ${name})`,
    expectedMinOrderHint: (name) => `Inherited: 99.9 (from ${name})`,
  },
  {
    locale: 'ko',
    setTermsAction: '이 그룹의 조건 설정',
    expectedApproval: '1234.5',
    expectedMinOrder: '99.9',
    expectedApprovalHint: (name) => `상속됨: 1234.5 (${name}에서)`,
    expectedMinOrderHint: (name) => `상속됨: 99.9 (${name}에서)`,
  },
];

/**
 * TC-CGRP-11693: inherited decimal terms hints (`approvalRequiredAbove` and `minOrderValue`)
 * match the decimal separator of the active interface locale, matching the parent group's field.
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/11693
 */
test.describe('TC-CGRP-11693: inherited terms decimal separator matches locale', () => {
  for (const localeCase of LOCALE_CASES) {
    test(`renders inherited approval threshold and minimum order value in ${localeCase.locale}`, async ({
      page,
      request,
      baseURL,
    }) => {
      const token = await getAuthToken(request, 'admin');
      const stamp = uniqueStamp();
      const parentCode = `qa-cgrp-11693-parent-${stamp}`;
      const parentName = `QA Parent 11693 ${stamp}`;
      const childCode = `qa-cgrp-11693-child-${stamp}`;
      let parentId: string | null = null;
      let childId: string | null = null;

      try {
        parentId = await createCustomerGroupFixture(request, token, {
          code: parentCode,
          name: parentName,
          kind: 'b2b',
          priority: fixturePriority(stamp, 1),
        });
        const seededTerms = await apiRequest(
          request,
          'PUT',
          `/api/customer_groups/customer-groups/${parentId}/terms`,
          {
            token,
            data: {
              approvalRequiredAbove: '1234.50',
              minOrderValue: '99.90',
              termsCurrencyCode: 'EUR',
            },
          },
        );
        expect(seededTerms.status(), 'seeding parent terms should succeed').toBe(200);

        childId = await createCustomerGroupFixture(request, token, {
          code: childCode,
          name: `QA Child 11693 ${stamp}`,
          kind: 'b2b',
          priority: fixturePriority(stamp, 2),
          parentId,
        });
        await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: localeCase.locale });

        await page.goto(`/backend/customer-groups/${parentId}/edit`);
        await expect(page.locator('[data-crud-field-id="code"] input')).toHaveValue(parentCode, {
          timeout: 15_000,
        });
        await expect(page.locator('[data-crud-field-id="approvalRequiredAbove"] input')).toHaveValue(
          localeCase.expectedApproval,
          { timeout: 10_000 },
        );
        await expect(page.locator('[data-crud-field-id="minOrderValue"] input')).toHaveValue(
          localeCase.expectedMinOrder,
          { timeout: 10_000 },
        );

        await page.goto(`/backend/customer-groups/${childId}/edit`);
        await expect(page.locator('[data-crud-field-id="code"] input')).toHaveValue(childCode, {
          timeout: 15_000,
        });
        await page.getByRole('button', { name: localeCase.setTermsAction, exact: true }).click();
        await expect(page.getByTestId('customer-group-terms-inherited-approvalRequiredAbove')).toHaveText(
          localeCase.expectedApprovalHint(parentName),
          { timeout: 10_000 },
        );
        await expect(page.getByTestId('customer-group-terms-inherited-minOrderValue')).toHaveText(
          localeCase.expectedMinOrderHint(parentName),
          { timeout: 10_000 },
        );
      } finally {
        await deleteCustomerGroupIfExists(request, token, childId);
        await deleteCustomerGroupIfExists(request, token, parentId);
      }
    });
  }
});
