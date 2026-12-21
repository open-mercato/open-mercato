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
import { cleanupWebhooksUser, provisionWebhooksUser, type ProvisionedWebhooksUser } from './helpers/fixtures';

test('TC-WEBHOOK-017: both webhook routes apply the secrets grant to each record', async ({ request }) => {
  test.setTimeout(60_000);
  const adminToken = await getAuthToken(request, 'superadmin');
  const { tenantId } = getTokenContext(adminToken);
  const stamp = randomUUID();
  const namePrefix = `Webhook visibility ${stamp}`;
  const endpoints = ['/api/webhooks', '/api/webhooks/webhooks'];
  const orgIds: string[] = [];
  const roleIds: string[] = [];
  const webhookFixtures: Array<{ id: string; organizationId: string }> = [];
  const managers: ProvisionedWebhooksUser[] = [];
  let viewerId: string | null = null;
  try {
    for (const label of ['A', 'B']) {
      orgIds.push(await createOrganizationFixture(request, adminToken, { tenantId, name: `${namePrefix} ${label}` }));
    }
    const [orgA] = orgIds;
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
    const headers = { Authorization: 'Bearer fixture-only', 'x-fixture-source': 'integration' };
    for (const [index, endpoint] of endpoints.entries()) {
      const organizationId = orgIds[index];
      const manager = await provisionWebhooksUser(request, adminToken, {
        tenantId, organizationId, features: ['webhooks.view', 'webhooks.manage'], slug: `writer-${index}`,
      });
      managers.push(manager);
      const response = await apiRequestWithSelectedOrg(request, 'POST', endpoint, {
        token: manager.token,
        selectedOrgId: organizationId,
        data: {
          name: `${namePrefix} ${index}`,
          url: `https://example.com/fixture-${stamp}-${index}`,
          subscribedEvents: ['catalog.product.updated'],
          customHeaders: headers,
        },
      });
      expect(response.status()).toBe(201);
      const created = await readJsonSafe<{ id: string }>(response);
      if (!created?.id) throw new Error('Expected the webhook fixture ID');
      webhookFixtures.push({ id: created.id, organizationId });
    }

    for (const endpoint of endpoints) {
      for (const { id, organizationId } of webhookFixtures) {
        const response = await apiRequestWithSelectedOrg(request, 'GET', `${endpoint}/${id}`, {
          token: viewerToken, selectedOrgId: organizationId,
        });
        expect(response.status()).toBe(200);
        const detail = await readJsonSafe<{ customHeaders: Record<string, string> }>(response);
        expect(detail?.customHeaders).toEqual(organizationId === orgA
          ? headers
          : { Authorization: '••••••••', 'x-fixture-source': '••••••••' });
      }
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
      await Promise.all(managers.map(manager => cleanupWebhooksUser(request, adminToken, manager)));
      await deleteUserIfExists(request, adminToken, viewerId);
      await Promise.all(roleIds.map((roleId) => deleteRoleIfExists(request, adminToken, roleId)));
      await Promise.all(orgIds.map((organizationId) => deleteOrganizationIfExists(request, adminToken, organizationId)));
    }
  }
});
