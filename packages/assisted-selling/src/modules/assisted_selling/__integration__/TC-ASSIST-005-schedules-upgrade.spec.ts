import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue';
import { createTenantFixture, deleteTenantIfExists, uniqueStamp } from '@open-mercato/cart/modules/cart/__integration__/helpers';
import { ASSISTED_SELLING_IDLE_CLOSE_QUEUE, ASSISTED_SELLING_RETENTION_QUEUE } from '../lib/scheduling';

export const integrationMeta = {
  dependsOnModules: ['cart', 'configs', 'directory', 'scheduler', 'upgrade_actions'],
};

/**
 * TC-ASSIST-005: the two sweeper schedules of selling conversations (spec §5.10, §11b, step AS6).
 * A new organization gets one idle-close and one retention schedule from `onOrganizationCreated`.
 * For an organization that existed before AS6, the upgrade action `assisted_selling.register-schedules`
 * registers the same two schedules, and running it again leaves exactly two.
 *
 * Gated: needs the opt-in `upgrade_actions` module and an app server started with
 * `UPGRADE_ACTIONS_ENABLED=true` (see `.ai/qa/gated-integration-tests.md`). The spec checks the
 * module inventory and the upgrade API before it creates fixtures.
 */
const ACTION_ID = 'assisted_selling.register-schedules';
const ACTIONS_PATH = '/api/upgrade_actions/actions';
const QUEUES = [ASSISTED_SELLING_IDLE_CLOSE_QUEUE, ASSISTED_SELLING_RETENTION_QUEUE];

type ScheduleRow = {
  id: string;
  organization_id: string | null;
  scope_type: string;
  schedule_type: string;
  schedule_value: string;
  timezone: string;
  target_queue: string;
  target_payload: unknown;
  is_enabled: boolean;
};

test('TC-ASSIST-005: new and existing organizations get the two selling-conversation sweeper schedules', async ({ request }) => {
  test.setTimeout(180_000);
  const token = await getAuthToken(request, 'superadmin');
  const inventory = await apiRequest(request, 'GET', '/api/configs/modules', { token });
  expect(inventory.status()).toBe(200);
  const modules = (await readJsonSafe<{ modules: { id: string }[] }>(inventory))?.modules;
  expect(Array.isArray(modules)).toBe(true);
  test.skip(!modules?.some(({ id }) => id === 'upgrade_actions'), 'Requires the opt-in upgrade_actions module.');

  const probe = await apiRequest(request, 'POST', ACTIONS_PATH, { token, data: { actionId: '' } });
  if (probe.status() === 403) {
    expect(await readJsonSafe(probe)).toMatchObject({ error: 'Upgrade actions are disabled' });
    test.skip(true, 'Requires the app server to run with UPGRADE_ACTIONS_ENABLED=true.');
  }
  expect(probe.status()).toBe(400);

  const tenantId = await createTenantFixture(request, token, `QA ASSIST schedules ${uniqueStamp()}`);
  let organizationId: string | null = null;
  const findSchedules = () => withClient(async (client) => {
    const result = await client.query<ScheduleRow>(
      `select id, organization_id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, is_enabled
         from scheduled_jobs
        where tenant_id = $1 and target_queue = any($2::text[]) and deleted_at is null
        order by target_queue`,
      [tenantId, QUEUES],
    );
    return result.rows;
  });
  const runAction = async (expectedStatus: 'completed' | 'already_completed') => {
    const response = await apiRequest(request, 'POST', ACTIONS_PATH, {
      token,
      headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
      data: { actionId: ACTION_ID },
    });
    expect(response.status(), await response.text()).toBe(200);
    expect(await readJsonSafe(response)).toMatchObject({ status: expectedStatus });
  };
  const expectTwoSchedules = async () => {
    const scope = { scope: { tenantId, organizationId } };
    expect(await findSchedules()).toEqual([
      expect.objectContaining({
        organization_id: organizationId, scope_type: 'organization', schedule_type: 'interval', schedule_value: '3600s',
        timezone: 'UTC', target_queue: ASSISTED_SELLING_IDLE_CLOSE_QUEUE, target_payload: scope, is_enabled: true,
      }),
      expect.objectContaining({
        organization_id: organizationId, scope_type: 'organization', schedule_type: 'cron', schedule_value: '0 4 * * *',
        timezone: 'UTC', target_queue: ASSISTED_SELLING_RETENTION_QUEUE, target_payload: scope, is_enabled: true,
      }),
    ]);
  };

  try {
    await test.step('a new organization gets both schedules', async () => {
      organizationId = await createOrganizationFixture(request, token, { name: `QA ASSIST schedules org ${uniqueStamp()}`, tenantId });
      await expect.poll(async () => {
        await drainIntegrationQueue('events').catch(() => 0);
        return (await findSchedules()).length;
      }, { timeout: 60_000, intervals: [500, 1_000, 2_000] }).toBe(2);
      await expectTwoSchedules();
    });

    await test.step('an organization without schedules gets them from the upgrade action', async () => {
      await withClient(async (client) => {
        await client.query('delete from scheduled_jobs where tenant_id = $1 and target_queue = any($2::text[])', [tenantId, QUEUES]);
      });
      expect(await findSchedules()).toEqual([]);
      await runAction('completed');
      await expectTwoSchedules();
    });

    await test.step('running the action again leaves exactly two schedules', async () => {
      await runAction('already_completed');
      await withClient(async (client) => {
        await client.query('delete from upgrade_action_runs where tenant_id = $1 and action_id = $2', [tenantId, ACTION_ID]);
      });
      await runAction('completed');
      await expectTwoSchedules();
    });
  } finally {
    try {
      await withClient(async (client) => {
        await client.query('delete from upgrade_action_runs where tenant_id = $1 and action_id = $2', [tenantId, ACTION_ID]);
        await client.query('delete from scheduled_jobs where tenant_id = $1 and target_queue = any($2::text[])', [tenantId, QUEUES]);
      });
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteTenantIfExists(request, token, tenantId);
    }
  }
});
