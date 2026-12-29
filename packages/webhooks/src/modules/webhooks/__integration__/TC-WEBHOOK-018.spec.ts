import { expect, test, type Page } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { createWebhookFixture, deleteWebhookIfExists, getWebhookDetail } from './helpers/fixtures';

/**
 * TC-WEBHOOK-018: Cancel and Back on Edit Webhook return to the webhook detail view
 * Source: https://github.com/open-mercato/open-mercato/issues/12728
 *
 * The edit form lives on the detail route. Its header Cancel, footer Cancel and Back link must
 * leave the form and show the read-only Webhook Detail view again, without saving the changes.
 */

async function openEditForm(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Actions' }).hover();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await expect(page.getByRole('heading', { name: 'Edit Webhook', level: 1 })).toBeVisible();
}

async function expectDetailView(page: Page, detailPath: string, name: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Edit Webhook' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
}

test.describe('TC-WEBHOOK-018: Cancel and Back on Edit Webhook return to the detail view', () => {
  test('header Cancel, footer Cancel and Back leave edit mode without saving', async ({ page, request }) => {
    test.setTimeout(120_000);
    const adminToken = await getAuthToken(request);
    const name = `Webhook cancel ${Date.now()}`;
    let webhookId: string | null = null;

    try {
      const created = await createWebhookFixture(request, adminToken, {
        name,
        url: 'https://example.com/tc-webhook-018',
        subscribedEvents: ['catalog.product.created'],
      });
      webhookId = created.id;
      const detailPath = `/backend/webhooks/${created.id}`;

      await login(page, 'admin');
      await page.goto(detailPath);
      await expectDetailView(page, detailPath, name);

      const nameInput = page.getByPlaceholder('My Webhook');
      const cancelLinks = page.locator('a[data-crud-form-cancel]');
      const backLink = page.locator(`a[href="${detailPath}"]:not([data-crud-form-cancel])`);

      await openEditForm(page);
      await nameInput.fill(`${name} header cancel`);
      await expect(cancelLinks).toHaveCount(2);
      await cancelLinks.first().click();
      await expectDetailView(page, detailPath, name);

      await openEditForm(page);
      await nameInput.fill(`${name} footer cancel`);
      await cancelLinks.last().click();
      await expectDetailView(page, detailPath, name);

      await openEditForm(page);
      await backLink.click();
      await expectDetailView(page, detailPath, name);

      const stored = await getWebhookDetail(request, adminToken, created.id);
      expect(stored.name).toBe(name);
    } finally {
      await deleteWebhookIfExists(request, adminToken, webhookId);
    }
  });
});
