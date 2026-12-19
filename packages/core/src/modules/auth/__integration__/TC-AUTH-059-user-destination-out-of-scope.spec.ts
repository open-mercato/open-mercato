import { expect, test } from '@playwright/test';
import { apiRequest } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { createUserDestinationFixture } from './helpers/userDestinationFixtures';

test.describe('TC-AUTH-059: out-of-scope user destination', () => {
  test('denies a same-tenant move outside the actor organization scope', async ({ request }) => {
    const fixture = await createUserDestinationFixture(request, 'AUTH-059');

    try {
      const targetUserId = await fixture.createUser({ emailPrefix: 'target' });
      const response = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: fixture.actorToken,
        data: { id: targetUserId, organizationId: fixture.siblingOrganizationId },
      });

      expect(response.status(), 'same-tenant destination outside canonical actor scope should be denied').toBe(403);
      const persisted = await withClient(async (client) => {
        const result = await client.query<{ organization_id: string }>(
          'select organization_id from users where id = $1 and tenant_id = $2 and deleted_at is null',
          [targetUserId, fixture.tenantId],
        );
        return result.rows;
      });
      expect(persisted).toEqual([{ organization_id: fixture.parentOrganizationId }]);
    } finally {
      await fixture.cleanup();
    }
  });
});
