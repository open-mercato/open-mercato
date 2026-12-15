import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv';
import {
  buildMockInboundUrl,
  cleanupWebhooksUser,
  provisionWebhooksUser,
  type ProvisionedWebhooksUser,
  type WebhookDetailResponse,
} from './helpers/fixtures';

test('TC-WEBHOOK-017: both webhook routes apply the secrets grant to each record', async ({ request }) => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The app-owned mock receiver requires private URLs in the integration environment');
  const adminToken = await getAuthToken(request, 'superadmin');
  const { tenantId } = getTokenContext(adminToken);
  const stamp = randomUUID();
  const namePrefix = `Webhook visibility ${stamp}`;
  const pathMarker = `receiver-${stamp}`;
  const endpoints = ['/api/webhooks', '/api/webhooks/webhooks'];
  const orgIds: string[] = [];
  const roleIds: string[] = [];
  const webhookFixtures: Array<{ id: string; organizationId: string; url: string }> = [];
  let viewerId: string | null = null;
  let manager: ProvisionedWebhooksUser | null = null;
  let denied: ProvisionedWebhooksUser | null = null;

  try {
    for (const label of ['A', 'B']) {
      orgIds.push(await createOrganizationFixture(request, adminToken, { tenantId, name: `${namePrefix} ${label}` }));
    }
    const [orgA, orgB] = orgIds;
    for (const grant of [
      { name: 'view', features: ['webhooks.view'], organizations: null },
      { name: 'secrets', features: ['webhooks.secrets'], organizations: [orgA] },
    ]) {
      const roleId = await createRoleFixture(request, adminToken, { tenantId, name: `qa-webhook-${grant.name}-${stamp}` });
      roleIds.push(roleId);
      await setRoleAclFeatures(request, adminToken, { roleId, features: grant.features, organizations: grant.organizations });
    }
    const email = `qa-webhook-view-${stamp}@example.com`;
    const password = 'Valid1!Webhooks';
    viewerId = await createUserFixture(request, adminToken, {
      email, password, organizationId: orgA, roles: roleIds,
    });
    const viewerToken = await getAuthToken(request, email, password);
    manager = await provisionWebhooksUser(request, adminToken, {
      tenantId,
      organizationId: orgA,
      features: ['webhooks.view', 'webhooks.manage'],
      slug: 'scope-writer',
    });
    denied = await provisionWebhooksUser(request, adminToken, {
      tenantId,
      organizationId: orgA,
      organizations: [],
      features: ['webhooks.view'],
      slug: 'no-visible-organizations',
    });

    for (const [index, endpoint] of endpoints.entries()) {
      const organizationId = orgIds[index];
      const url = `${buildMockInboundUrl()}?fixture=${pathMarker}-${index}`;
      const response = await apiRequestWithSelectedOrg(request, 'POST', endpoint, {
        token: manager.token,
        selectedOrgId: organizationId,
        data: {
          name: `${namePrefix} ${index}`,
          url,
          subscribedEvents: ['catalog.product.updated'],
          strategyConfig: { fixtureMode: 'standard' },
          customHeaders: { Authorization: 'Bearer fixture-only', 'x-fixture-source': 'integration' },
        },
      });
      expect(response.status()).toBe(201);
      const created = await readJsonSafe<{ id: string; url: string }>(response);
      if (!created?.id) throw new Error('Expected the webhook fixture ID');
      webhookFixtures.push({ id: created.id, organizationId, url });
      expect(created.url).toBe('about:blank');

      const description = `Description through route ${index}`;
      const updated = await apiRequestWithSelectedOrg(request, 'PUT', `${endpoint}/${created.id}`, {
        token: manager.token, selectedOrgId: organizationId, data: { description },
      });
      expect(updated.status()).toBe(200);
      expect(await readJsonSafe<WebhookDetailResponse>(updated)).toMatchObject({
        id: created.id,
        description,
        url: 'about:blank',
        strategyConfig: null,
        customHeaders: { Authorization: '••••••••', 'x-fixture-source': 'integration' },
      });
    }
    const [visible, restricted] = webhookFixtures;
    const list = (path: string) => apiRequestWithSelectedOrg(request, 'GET', path, {
      token: viewerToken, selectedOrgId: '__all__',
    });

    for (const endpoint of endpoints) {
      const byName = await list(`${endpoint}?search=${encodeURIComponent(namePrefix)}`);
      expect(byName.status()).toBe(200);
      expect(await readJsonSafe(byName)).toMatchObject({
        total: 2,
        items: expect.arrayContaining([
          expect.objectContaining({ id: visible.id, url: visible.url }),
          expect.objectContaining({ id: restricted.id, url: 'about:blank' }),
        ]),
      });
      const byUrl = await list(`${endpoint}?search=${encodeURIComponent(pathMarker)}`);
      expect(byUrl.status()).toBe(200);
      expect(await readJsonSafe(byUrl)).toMatchObject({
        total: 1,
        items: [expect.objectContaining({ id: visible.id, url: visible.url })],
      });
      const visibleDetail = await list(`${endpoint}/${visible.id}`);
      expect(visibleDetail.status()).toBe(200);
      expect(await readJsonSafe<WebhookDetailResponse>(visibleDetail)).toMatchObject({
        id: visible.id,
        url: visible.url,
        strategyConfig: { fixtureMode: 'standard' },
        customHeaders: { Authorization: 'Bearer fixture-only', 'x-fixture-source': 'integration' },
      });
      const restrictedDetail = await list(`${endpoint}/${restricted.id}`);
      expect(restrictedDetail.status()).toBe(200);
      expect(await readJsonSafe<WebhookDetailResponse>(restrictedDetail)).toMatchObject({
        id: restricted.id,
        url: 'about:blank',
        strategyConfig: null,
        customHeaders: { Authorization: '••••••••', 'x-fixture-source': 'integration' },
      });
      const deniedDetail = await apiRequestWithSelectedOrg(request, 'GET', `${endpoint}/${visible.id}`, {
        token: denied.token, selectedOrgId: '__all__',
      });
      expect(deniedDetail.status()).toBe(403);
    }
  } finally {
    try {
      const deletions = await Promise.allSettled(webhookFixtures.map(({ id, organizationId }) => (
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/webhooks/${id}`, {
          token: adminToken, selectedOrgId: organizationId,
        })
      )));
      for (const deletion of deletions) {
        if (deletion.status === 'rejected') throw deletion.reason;
        expect(deletion.value.status()).toBe(200);
      }
    } finally {
      await Promise.all([
        cleanupWebhooksUser(request, adminToken, denied),
        cleanupWebhooksUser(request, adminToken, manager),
        deleteUserIfExists(request, adminToken, viewerId),
      ]);
      await Promise.all(roleIds.map((roleId) => deleteRoleIfExists(request, adminToken, roleId)));
      await Promise.all(orgIds.map((organizationId) => deleteOrganizationIfExists(request, adminToken, organizationId)));
    }
  }
});
