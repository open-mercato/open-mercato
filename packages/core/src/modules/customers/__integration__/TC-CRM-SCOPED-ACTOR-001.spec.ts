import { expect, test } from '@playwright/test';
import { apiRequest } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures';

test.describe('TC-CRM-SCOPED-ACTOR-001: Multi-org non-superadmin company creation', () => {
  test('creates a company in the selected organization rather than the actor home organization', async ({ request }) => {
    let actor: ScopedActor | null = null;
    let companyId: string | null = null;

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['customers.companies.view', 'customers.companies.manage'],
        label: 'crm-scoped-actor',
      });

      expect(actor.otherOrgId).toBeTruthy();
      expect(actor.otherOrgId).not.toBe(actor.homeOrgId);

      const displayName = `QA Scoped Company ${Date.now()}`;
      const createResponse = await apiRequest(request, 'POST', '/api/customers/companies', {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: { displayName },
      });
      const createBody = await readJsonSafe<{ id?: string; entityId?: string; companyId?: string }>(createResponse);
      expect(createResponse.status(), 'POST /api/customers/companies should return 201').toBe(201);
      companyId = createBody?.id ?? createBody?.entityId ?? createBody?.companyId ?? null;
      expect(companyId, 'Created company response should include id').toBeTruthy();

      const listResponse = await apiRequest(
        request,
        'GET',
        `/api/customers/companies?id=${encodeURIComponent(companyId as string)}&pageSize=1`,
        {
          token: actor.token,
          headers: actor.selectedOrgHeaders,
        },
      );
      expect(listResponse.status(), 'GET /api/customers/companies should return 200').toBe(200);
      const listBody = await readJsonSafe<{
        items?: Array<{ id?: string; organization_id?: string }>;
      }>(listResponse);
      const createdRecord = listBody?.items?.find((item) => item.id === companyId);
      expect(createdRecord, 'Created company should be visible in selected organization').toBeTruthy();
      expect(createdRecord?.organization_id).toBe(actor.otherOrgId);
    } finally {
      if (actor && companyId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/customers/companies?id=${encodeURIComponent(companyId)}`,
          {
            token: actor.token,
            headers: actor.selectedOrgHeaders,
          },
        ).catch(() => undefined);
      }
      if (actor) {
        await actor.cleanup();
      }
    }
  });
});
