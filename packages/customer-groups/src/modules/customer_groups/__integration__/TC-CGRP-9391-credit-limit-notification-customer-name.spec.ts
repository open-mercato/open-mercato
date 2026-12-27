import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { createQueue } from '@open-mercato/queue';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue';
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE } from '../lib/queues';
import {
  CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY,
  CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY,
  CREDIT_PANEL_TAB_ID,
} from '../lib/creditNotifications';
import { uniqueStamp } from './helpers';
import {
  cleanupScopedActor,
  createCreditAccountViaApi,
  createScopedActor,
  deleteCreditAccountsInDb,
  seedLedgerEntries,
  type ScopedActor,
} from './creditAccountFixtures';

export const integrationMeta = {
  dependsOnModules: ['customer_groups', 'customers', 'currencies', 'notifications', 'events'],
};

/**
 * TC-CGRP-9391: credit-limit-exceeded notifications include the customer/company display name
 * (decrypted when tenant data encryption is enabled) and link to `/backend/customers/companies-v2/{id}`
 * with the Credit tab selected (`customer_groups.injection.credit-panel`).
 *
 * Exercises both producers end-to-end against the live app & database:
 * - Refused reservation subscriber (`customer_groups.credit.limit_exceeded` event on `events` queue)
 * - Over-limit exposure audit worker (`customer_groups:credit-exposure-audit` queue)
 */

const CURRENCIES_PATH = '/api/currencies/currencies';
const COMPANIES_PATH = '/api/customers/companies';
const NOTIFICATIONS_PATH = '/api/notifications';
const SUBSCRIBER_ID = 'customer_groups:credit-limit-exceeded-notification';

type NotificationRow = {
  id: string;
  type: string;
  bodyKey?: string | null;
  bodyVariables?: Record<string, string> | null;
  sourceEntityType?: string | null;
  sourceEntityId?: string | null;
  linkHref?: string | null;
};

function resolveQueueBaseDir(): string {
  const explicit = process.env.QUEUE_BASE_DIR?.trim();
  if (explicit) return explicit;
  const appRoot = process.env.OM_TEST_APP_ROOT?.trim() || path.resolve(process.cwd(), 'apps/mercato');
  return path.resolve(appRoot, '.mercato/queue');
}

async function listCreditLimitNotifications(
  request: APIRequestContext,
  token: string,
  accountId: string,
): Promise<NotificationRow[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${NOTIFICATIONS_PATH}?type=customer_groups.credit.limit_exceeded&pageSize=50`,
    { token },
  );
  expect(response.status(), 'GET /api/notifications should succeed').toBe(200);
  const body = await readJsonSafe<{ items?: NotificationRow[] }>(response);
  return (body?.items ?? []).filter((item) => item.sourceEntityId === accountId);
}

async function deleteNotificationsForAccount(accountId: string | null): Promise<void> {
  if (!accountId) return;
  await withClient(async (client) => {
    await client.query(
      "delete from notifications where source_entity_type = 'customer_groups:credit_account' and source_entity_id = $1",
      [accountId],
    );
  }).catch(() => undefined);
}

test.describe('TC-CGRP-9391: credit-limit-exceeded notifications include company name and credit-tab link', () => {
  test.describe.configure({ timeout: 180_000 });

  test('persisted refusal and audit notifications include company displayName and navigate to companies-v2 Credit tab', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();
    const companyName = `QA Credit Alert Co ${stamp}`;
    let currencyId: string | null = null;
    let companyId: string | null = null;
    let accountId: string | null = null;
    let manager: ScopedActor | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 9391 ${stamp}`,
        decimalPlaces: 2,
      });
      currencyId = currency.id;
      companyId = await createCompanyFixture(request, adminToken, companyName);
      accountId = (
        await createCreditAccountViaApi(request, adminToken, {
          customerId: companyId,
          amount: '100.00',
          currencyCode: currency.code,
        })
      ).id;
      manager = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId,
        features: [
          'customer_groups.credit.manage',
          'customer_groups.credit.view',
          'customers.companies.view',
          'notifications.view',
        ],
        label: 'credit-notif',
        stamp,
      });

      const expectedHref = `/backend/customers/companies-v2/${companyId}?tab=${CREDIT_PANEL_TAB_ID}`;

      // 1. Refused checkout reservation path via persistent subscriber
      const eventsQueue = createQueue<Record<string, unknown>>('events', 'local', {
        baseDir: resolveQueueBaseDir(),
      });
      try {
        await eventsQueue.enqueue({
          event: 'customer_groups.credit.limit_exceeded',
          payload: {
            tenantId,
            organizationId,
            creditAccountId: accountId,
            customerId: companyId,
            currencyCode: currency.code,
            requestedAmount: { amount: '65.00', currencyCode: currency.code, currencyDecimalPlaces: 2 },
            exposure: { amount: '80.00', currencyCode: currency.code, currencyDecimalPlaces: 2 },
            creditLimit: { amount: '100.00', currencyCode: currency.code, currencyDecimalPlaces: 2 },
            sourceType: 'checkout',
            sourceId: randomUUID(),
          },
          options: { tenantId, organizationId },
          targetSubscriberIds: [SUBSCRIBER_ID],
        });
      } finally {
        await eventsQueue.close();
      }
      await drainIntegrationQueue('events');

      await expect
        .poll(async () => (await listCreditLimitNotifications(request, manager!.token, accountId!)).length, {
          timeout: 30_000,
          message: 'refused credit reservation should persist a credit-limit-exceeded notification',
        })
        .toBe(1);

      const [refusalNotification] = await listCreditLimitNotifications(request, manager.token, accountId);
      expect(refusalNotification.bodyKey).toBe(CREDIT_LIMIT_EXCEEDED_BODY_WITH_CUSTOMER_KEY);
      expect(refusalNotification.bodyVariables).toEqual({
        customerName: companyName,
        requestedAmount: '65',
        exposure: '80',
        creditLimit: '100',
        currencyCode: currency.code,
      });
      expect(refusalNotification.linkHref).toBe(expectedHref);

      // Verify rendered notification in the UI shows the company name and opens the Credit tab
      await setAuthSessionCookies(page, manager.token, { locale: 'en' });
      await page.goto('/backend/notifications', { waitUntil: 'domcontentloaded' });
      const gdprNotice = page.getByTestId('enterprise-gdpr-notice');
      if (await gdprNotice.isVisible().catch(() => false)) {
        await gdprNotice.getByRole('button', { name: 'Acknowledge' }).click();
        await expect(gdprNotice).toHaveCount(0);
      }
      const dialog = page.getByRole('dialog', { name: /notifications/i });
      await expect(dialog).toBeVisible({ timeout: 20_000 });
      await expect(dialog).toContainText(companyName);
      await dialog.getByText(companyName).first().click();
      await expect(page).toHaveURL(new RegExp(`/backend/customers/companies-v2/${companyId}\\?tab=`), {
        timeout: 20_000,
      });
      await expect(page.getByTestId(`credit-account-${accountId}`)).toBeVisible({ timeout: 20_000 });

      // 2. Exposure audit drift path via worker refreshes the grouped notification with audit copy + companyName
      await seedLedgerEntries({
        tenantId,
        organizationId,
        accountId,
        currencyCode: currency.code,
        stamp,
        entries: [
          {
            type: 'reserve',
            amount: '150.00',
            balance: '50.00',
            note: 'Drifting over-limit ledger entry',
            minutesAgo: 5,
            sourceType: 'manual',
          },
        ],
      });

      const auditQueue = createQueue<{ scope: { tenantId: string; organizationId: string } }>(
        CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
        'local',
        { baseDir: resolveQueueBaseDir() },
      );
      try {
        await auditQueue.enqueue({ scope: { tenantId, organizationId } });
      } finally {
        await auditQueue.close();
      }
      await drainIntegrationQueue(CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE);

      await expect
        .poll(
          async () => {
            const rows = await listCreditLimitNotifications(request, manager!.token, accountId!);
            return rows[0]?.bodyKey ?? null;
          },
          {
            timeout: 30_000,
            message: 'credit-exposure-audit worker should persist the named audit body',
          },
        )
        .toBe(CREDIT_LIMIT_EXCEEDED_AUDIT_BODY_WITH_CUSTOMER_KEY);

      const [auditNotification] = await listCreditLimitNotifications(request, manager.token, accountId);
      expect(auditNotification.bodyVariables).toEqual({
        customerName: companyName,
        exposure: '150',
        creditLimit: '100',
        currencyCode: currency.code,
      });
      expect(auditNotification.linkHref).toBe(expectedHref);
    } finally {
      await deleteNotificationsForAccount(accountId);
      await deleteCreditAccountsInDb([accountId]);
      await cleanupScopedActor(request, adminToken, manager);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
    }
  });
});
