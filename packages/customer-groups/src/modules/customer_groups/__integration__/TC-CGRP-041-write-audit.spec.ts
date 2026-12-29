import { expect, test, type APIResponse } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { expectOperation, listUndoable, undoOk } from '@open-mercato/core/helpers/integration/undoHarness';
import {
  cleanupSecondTenantActor, createSecondTenantActor, CUSTOMER_GROUPS_FEATURES, uniqueStamp, type SecondTenantActor,
} from './helpers';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'audit_logs'] };

const GROUPS = '/api/customer_groups/customer-groups';
const MEMBERSHIPS = `${GROUPS}/memberships`;

test('audits and undoes groups, memberships, terms and reorder in an isolated tenant', async ({ request }) => {
  test.slow();
  const admin = await getAuthToken(request, 'superadmin');
  const stamp = uniqueStamp();
  const groupIds: string[] = [];
  let actor: SecondTenantActor | null = null;
  let personId: string | null = null;
  try {
    actor = await createSecondTenantActor(request, admin, stamp, [
      ...CUSTOMER_GROUPS_FEATURES, 'customer_groups.terms.view', 'customer_groups.terms.manage',
      'customers.people.view', 'customers.people.manage', 'audit_logs.view_self', 'audit_logs.undo_self',
    ]);
    const { token } = actor;
    async function undo(response: APIResponse, command: string, status = 200) {
      expect(response.status(), command).toBe(status);
      const operation = expectOperation(response, command);
      expect(operation.commandId).toBe(command);
      await expect.poll(() => listUndoable(request, token, { ids: operation.logId })).toMatchObject({
        items: [expect.objectContaining({ id: operation.logId, commandId: command })],
      });
      await undoOk(request, token, operation.undoToken, command);
    }
    async function createGroup(name: string, priority: number, isDefault = false) {
      const response = await apiRequest(request, 'POST', GROUPS, { token, data: { code: name, name, kind: 'b2b', priority, isDefault } });
      expect(response.status()).toBe(201);
      const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'customer group id');
      groupIds.push(id);
      return { id, response };
    }
    async function list(path: string) {
      const response = await apiRequest(request, 'GET', path, { token });
      expect(response.ok()).toBeTruthy();
      return (await readJsonSafe<{ items: Record<string, unknown>[] }>(response))?.items ?? [];
    }

    const group = await createGroup('first', 15, true);
    const replacement = await createGroup('replacement', 25, true);
    await undo(replacement.response, 'customer_groups.groups.create', 201);
    await expect.poll(() => list(`${GROUPS}?id=${group.id}`)).toEqual([expect.objectContaining({ is_default: true })]);
    await expect.poll(() => list(`${GROUPS}?id=${replacement.id}`)).toEqual([]);

    const renamed = await apiRequest(request, 'PUT', GROUPS, { token, data: { id: group.id, name: 'Updated' } });
    await undo(renamed, 'customer_groups.groups.update');
    await expect.poll(() => list(`${GROUPS}?id=${group.id}`)).toEqual([expect.objectContaining({ name: 'first' })]);

    personId = await createPersonFixture(request, token, { firstName: 'Sample', lastName: 'Member', displayName: `Sample Member ${stamp}` });
    const membership = () => apiRequest(request, 'POST', MEMBERSHIPS, { token, data: { groupId: group.id, customerId: personId, notes: 'Original' } });
    await undo(await membership(), 'customer_group.memberships.create', 201);
    await expect.poll(() => list(`${MEMBERSHIPS}?groupId=${group.id}`)).toEqual([]);
    const memberResponse = await membership();
    expect(memberResponse.status()).toBe(201);
    const memberId = expectId((await readJsonSafe<{ id: string }>(memberResponse))?.id, 'membership id');
    await undo(await apiRequest(request, 'PUT', MEMBERSHIPS, { token, data: { id: memberId, notes: 'Updated' } }), 'customer_group.memberships.update');
    await expect.poll(() => list(`${MEMBERSHIPS}?groupId=${group.id}`)).toEqual([expect.objectContaining({ id: memberId, notes: 'Original' })]);
    await undo(await apiRequest(request, 'DELETE', `${MEMBERSHIPS}?id=${memberId}`, { token }), 'customer_group.memberships.delete');
    await expect.poll(() => list(`${MEMBERSHIPS}?groupId=${group.id}`)).toEqual([expect.objectContaining({ id: memberId })]);

    const termsPath = `${GROUPS}/${group.id}/terms`;
    const putTerms = (paymentTermsDays: number) => apiRequest(request, 'PUT', termsPath, { token, data: { paymentTermsDays } });
    async function getTerms() {
      const response = await apiRequest(request, 'GET', termsPath, { token });
      expect(response.status()).toBe(200);
      return (await readJsonSafe<{ terms: { paymentTermsDays: number } | null }>(response))?.terms;
    }
    await undo(await putTerms(15), 'customer_groups.terms.upsert');
    expect(await getTerms()).toBeNull();
    expect((await putTerms(15)).status()).toBe(200);
    await undo(await putTerms(30), 'customer_groups.terms.upsert');
    expect(await getTerms()).toMatchObject({ paymentTermsDays: 15 });

    const second = await createGroup('second', 42);
    await undo(await apiRequest(request, 'POST', `${GROUPS}/reorder`, { token, data: { ids: [second.id, group.id] } }), 'customer_groups.groups.reorder');
    await expect.poll(() => list(`${GROUPS}?id=${group.id}`)).toEqual([expect.objectContaining({ priority: 15 })]);
    await expect.poll(() => list(`${GROUPS}?id=${second.id}`)).toEqual([expect.objectContaining({ priority: 42 })]);

    const deleted = await apiRequest(request, 'DELETE', `${GROUPS}?id=${group.id}`, { token });
    expect(deleted.status()).toBe(200);
    await expect.poll(() => list(`${MEMBERSHIPS}?groupId=${group.id}`)).toEqual([]);
    await undo(deleted, 'customer_groups.groups.delete');
    expect(await getTerms()).toMatchObject({ paymentTermsDays: 15 });
    await expect.poll(() => list(`${MEMBERSHIPS}?groupId=${group.id}`)).toEqual([expect.objectContaining({ id: memberId })]);
  } finally {
    if (actor) {
      for (const id of groupIds) await apiRequest(request, 'DELETE', `${GROUPS}?id=${id}`, { token: actor.token });
      await deleteEntityIfExists(request, actor.token, '/api/customers/people', personId);
    }
    await cleanupSecondTenantActor(request, admin, actor);
  }
});
