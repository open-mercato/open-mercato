import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv';
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe';
import {
  cleanupWebhooksUser,
  createWebhookFixture,
  deleteWebhookIfExists,
  getDeliveryDetail,
  getWebhookDetail,
  provisionWebhooksUser,
  type ProvisionedWebhooksUser,
  type WebhookDeliveryDetailResponse,
  type WebhookTestDeliveryResponse,
} from './helpers/fixtures';

const MANAGEMENT_FEATURES = ['webhooks.view', 'webhooks.manage', 'webhooks.test'];
const RESPONSE_BODY = JSON.stringify({ result: 'webhook-fixture-response' });
const RESPONSE_TRACE = 'webhook-fixture-trace';

async function startReceiver(path: string) {
  const statuses: number[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.url !== path) {
        response.writeHead(404).end();
        return;
      }
      const status = statuses.length === 0 ? 400 : 200;
      statuses.push(status);
      response.writeHead(status, {
        'content-type': 'application/json',
        'x-fixture-trace': RESPONSE_TRACE,
      }).end(RESPONSE_BODY);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    statuses,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

async function selectOrganization(page: Page, name: string) {
  const scope = page.getByRole('button', { name: /^Organization:/ });
  await scope.click();
  await page.getByRole('button', { name, exact: true }).click();
  await expect(scope).toContainText(name);
}

function waitForResponse(page: Page, method: string, pathname: string) {
  return page.waitForResponse((response) => (
    response.request().method() === method && new URL(response.url()).pathname === pathname
  ));
}

function expectRestrictedDelivery(delivery: WebhookDeliveryDetailResponse | null) {
  expect(delivery).toMatchObject({
    targetUrl: 'about:blank',
    responseBody: null,
    responseHeaders: null,
    errorMessage: null,
  });
}

test('TC-WEBHOOK-016: managers can act on a non-home webhook while response diagnostics stay scoped', async ({ page, request }) => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The loopback receiver requires private URLs in the integration environment');
  const adminToken = await getAuthToken(request, 'superadmin');
  const { tenantId } = getTokenContext(adminToken);
  const stamp = randomUUID();
  const homeName = `Webhook home ${stamp}`;
  const webhookName = `Webhook receiver ${stamp}`;
  const receiver = await startReceiver(`/receiver/${stamp}`);
  let homeOrg: string | null = null;
  let destinationOrg: string | null = null;
  let manager: ProvisionedWebhooksUser | null = null;
  let owner: ProvisionedWebhooksUser | null = null;
  let webhookId: string | null = null;

  try {
    homeOrg = await createOrganizationFixture(request, adminToken, { tenantId, name: homeName });
    destinationOrg = await createOrganizationFixture(request, adminToken, { tenantId, name: `Webhook destination ${stamp}` });
    manager = await provisionWebhooksUser(request, adminToken, {
      tenantId,
      organizationId: homeOrg,
      features: MANAGEMENT_FEATURES,
      slug: 'scope-manager',
    });
    const managerToken = manager.token;
    owner = await provisionWebhooksUser(request, adminToken, {
      tenantId,
      organizationId: destinationOrg,
      organizations: [destinationOrg],
      features: [...MANAGEMENT_FEATURES, 'webhooks.secrets'],
      slug: 'scope-owner',
    });
    const ownerToken = owner.token;
    const webhook = await createWebhookFixture(request, ownerToken, {
      name: webhookName,
      url: receiver.url,
      subscribedEvents: ['catalog.product.updated'],
      httpMethod: 'PUT',
      timeoutMs: 4_000,
      customHeaders: { Authorization: 'Bearer fixture-only', 'x-fixture-source': 'integration' },
    });
    webhookId = webhook.id;
    const webhookApi = `/api/webhooks/${webhook.id}`;
    const strategyConfig = { fixtureMode: 'standard' };
    const configured = await apiRequest(request, 'PUT', webhookApi, {
      token: ownerToken,
      data: { strategyConfig },
    });
    expect(configured.status()).toBe(200);
    const baseline = await getWebhookDetail(request, ownerToken, webhook.id);
    expect(baseline.strategyConfig).toEqual(strategyConfig);

    await acknowledgeGlobalNotices(page);
    const login = await page.request.post('/api/auth/login', { form: { email: manager.email, password: manager.password } });
    expect(login.status()).toBe(200);
    await page.goto('/backend/webhooks', { waitUntil: 'domcontentloaded' });
    await selectOrganization(page, 'All organizations');
    const webhookRow = page.getByRole('row').filter({ hasText: webhookName });
    await expect(webhookRow).toContainText('about:blank');
    await webhookRow.getByRole('link', { name: webhookName }).click();
    await expect(page.getByRole('heading', { name: webhookName })).toBeVisible();

    await test.step('Edit only the description and preserve every other detail field', async () => {
      await page.getByRole('button', { name: 'Actions', exact: true }).hover();
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
      const description = 'Updated by the home organization manager';
      await page.getByPlaceholder('Optional description for this webhook').fill(description);
      const updated = waitForResponse(page, 'PUT', webhookApi);
      await page.getByRole('button', { name: 'Save', exact: true }).first().click();
      const result = await updated;
      expect(result.status()).toBe(200);
      expect(await result.json()).toMatchObject({ id: webhook.id, description, url: 'about:blank' });
      await expect(page.getByRole('heading', { name: webhookName })).toBeVisible();
      const persisted = await getWebhookDetail(request, ownerToken, webhook.id);
      expect(persisted.updatedAt).not.toBe(baseline.updatedAt);
      expect(persisted).toEqual({ ...baseline, description, updatedAt: persisted.updatedAt });
    });

    const deliveryId = await test.step('Send a test and inspect its restricted response', async () => {
      await page.getByRole('button', { name: 'Actions', exact: true }).hover();
      const sent = waitForResponse(page, 'POST', `${webhookApi}/test`);
      await page.getByRole('menuitem', { name: 'Send Test', exact: true }).click();
      const result = await sent;
      expect(result.status()).toBe(200);
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(await result.text());
      expect(body?.delivery).toMatchObject({ webhookId: webhook.id, status: 'expired', responseStatus: 400 });
      expectRestrictedDelivery(body?.delivery ?? null);
      expect(receiver.statuses).toEqual([400]);
      if (!body?.delivery.id) throw new Error('Expected the test delivery ID');
      const privileged = await getDeliveryDetail(request, ownerToken, body.delivery.id);
      expect(privileged).toMatchObject({
        targetUrl: receiver.url,
        responseBody: RESPONSE_BODY,
        responseHeaders: { 'x-fixture-trace': RESPONSE_TRACE },
      });
      return body.delivery.id;
    });

    const row = page.getByRole('row').filter({ hasText: 'Expired' });
    const deliveryApi = `/api/webhooks/deliveries/${deliveryId}`;
    const inspected = waitForResponse(page, 'GET', deliveryApi);
    await row.click();
    const detail = await inspected;
    expect(detail.status()).toBe(200);
    expectRestrictedDelivery(await readJsonSafe<WebhookDeliveryDetailResponse>(await detail.text()));
    await expect(page.getByRole('heading', { name: 'Delivery Detail' })).toBeVisible();
    await expect(page.getByText('Response Body', { exact: true })).toBeVisible();
    await expect(page.getByText(RESPONSE_TRACE, { exact: false })).toHaveCount(0);
    await expect(page.getByText(RESPONSE_BODY, { exact: true })).toHaveCount(0);

    const allOrganizations = { token: managerToken, selectedOrgId: '__all__' };
    const canonicalDelivery = await apiRequestWithSelectedOrg(
      request, 'GET', `/api/webhooks/webhook-deliveries/${deliveryId}`, allOrganizations,
    );
    expect(canonicalDelivery.status()).toBe(200);
    expectRestrictedDelivery(await readJsonSafe<WebhookDeliveryDetailResponse>(await canonicalDelivery.text()));
    for (const resource of ['deliveries', 'webhook-deliveries']) {
      const deliveries = await apiRequestWithSelectedOrg(
        request, 'GET', `/api/webhooks/${resource}?webhookId=${webhook.id}`, allOrganizations,
      );
      expect(deliveries.status()).toBe(200);
      expect(await deliveries.json()).toMatchObject({
        items: [expect.objectContaining({ id: deliveryId, targetUrl: 'about:blank', errorMessage: null })],
      });
    }

    await test.step('Retry the delivery from the non-home record', async () => {
      await row.getByRole('button', { name: 'Open actions' }).click();
      const retried = waitForResponse(page, 'POST', `${deliveryApi}/retry`);
      await page.getByRole('menuitem', { name: 'Retry', exact: true }).click();
      const result = await retried;
      expect(result.status()).toBe(200);
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(await result.text());
      expect(body?.delivery.id).toBe(deliveryId);
      expectRestrictedDelivery(body?.delivery ?? null);
      await expect.poll(async () => (await getDeliveryDetail(request, ownerToken, deliveryId)).status).toBe('delivered');
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect(page.getByRole('row').filter({ hasText: 'Delivered' })).toBeVisible();
      expect(receiver.statuses).toEqual([400, 200]);
    });

    const homeScope = { token: managerToken, selectedOrgId: homeOrg };
    await test.step('Selecting the home organization excludes both records', async () => {
      await selectOrganization(page, homeName);
      expect((await apiRequestWithSelectedOrg(request, 'GET', webhookApi, homeScope)).status()).toBe(404);
      expect((await apiRequestWithSelectedOrg(request, 'GET', deliveryApi, homeScope)).status()).toBe(404);
      await page.goto(`/backend/webhooks/${webhook.id}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Webhook not found.', { exact: true })).toBeVisible();
    });
  } finally {
    try {
      if (webhookId) {
        await deleteWebhookIfExists(request, owner?.token ?? null, webhookId);
        await withClient((client) => client.query(
          'delete from webhook_deliveries where webhook_id = $1 and tenant_id = $2 and organization_id = $3',
          [webhookId, tenantId, destinationOrg],
        ));
      }
    } finally {
      await Promise.all([
        cleanupWebhooksUser(request, adminToken, manager),
        cleanupWebhooksUser(request, adminToken, owner),
        receiver.close(),
      ]);
      await Promise.all([
        deleteOrganizationIfExists(request, adminToken, homeOrg),
        deleteOrganizationIfExists(request, adminToken, destinationOrg),
      ]);
    }
  }
});
