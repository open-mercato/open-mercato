import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCustomEntity,
  createRecord,
  deleteCustomEntityIfExists,
  deleteRecordIfExists,
  expectUuid,
  listRecords,
  saveFieldDefinitions,
  uniqueEntityId,
} from './helpers/entitiesApi';

/**
 * TC-ENTITIES-011: PUT /api/entities/records only updates an existing, non-deleted record  [P1] (api + ui)
 *
 * A UUID `recordId` that matches no record, or a soft-deleted one, must be refused with a
 * localized 404 and must not write anything: no record is created under the client-chosen
 * id and a deleted record stays deleted. Updating a live record keeps working. A PUT that
 * carries a stale optimistic-lock version is refused by the lock check first (409), before the
 * existence check runs.
 *
 * Endpoints covered:
 *   - POST   /api/entities/entities, /api/entities/definitions.batch (fixtures)
 *   - POST   /api/entities/records                                    (fixture record)
 *   - PUT    /api/entities/records                                    (update / 404 / 409)
 *   - GET    /api/entities/records[?withDeleted=true]                 (read-back)
 *   - DELETE /api/entities/records, /api/entities/entities            (soft delete + cleanup)
 * UI covered:
 *   - /backend/entities/user/:entityId/records/:recordId — opening a deleted or unknown record renders RecordNotFoundState without an editable form
 */

type RecordRow = { id?: string; title?: unknown; note?: unknown; updated_at?: string; updatedAt?: string };

async function readRecords(
  request: APIRequestContext,
  token: string,
  entityId: string,
  withDeleted: boolean,
): Promise<RecordRow[]> {
  const res = await listRecords(request, token, entityId, withDeleted ? '&withDeleted=true' : '');
  expect(res.status(), 'records list 200').toBe(200);
  const body = await readJsonSafe<{ items?: RecordRow[] }>(res);
  return body?.items ?? [];
}

async function setUpEntity(request: APIRequestContext, token: string, entityId: string): Promise<void> {
  expect((await createCustomEntity(request, token, { entityId, label: 'TC-ENTITIES-011 Entity' })).status()).toBe(200);
  expect(
    (await saveFieldDefinitions(request, token, entityId, [
      { key: 'title', kind: 'text', configJson: { label: 'Title', formEditable: true } },
      { key: 'note', kind: 'text', configJson: { label: 'Note', formEditable: true } },
    ])).status(),
    'field definitions saved',
  ).toBe(200);
}

async function createTitledRecord(
  request: APIRequestContext,
  token: string,
  entityId: string,
  title: string,
): Promise<string> {
  const res = await createRecord(request, token, entityId, { title });
  expect(res.status(), 'record create 200').toBe(200);
  const body = await readJsonSafe<{ item?: { recordId?: string } }>(res);
  return expectUuid(body?.item?.recordId, 'created recordId');
}

function putRecord(
  request: APIRequestContext,
  token: string,
  data: { entityId: string; recordId: string; values: Record<string, unknown> },
  expectedUpdatedAt?: string,
) {
  return apiRequest(request, 'PUT', '/api/entities/records', {
    token,
    data,
    headers: expectedUpdatedAt ? { 'x-om-ext-optimistic-lock-expected-updated-at': expectedUpdatedAt } : undefined,
  });
}

test.describe('TC-ENTITIES-011: record PUT updates existing, non-deleted records only', () => {
  test('API: same-version updates and deletes serialize, and retry merges the winning edit', async ({ request }) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const entityId = uniqueEntityId('put_concurrent');
    let recordId: string | null = null;
    try {
      await setUpEntity(request, token, entityId);
      recordId = await createTitledRecord(request, token, entityId, 'initial');
      const read = async () => (await readRecords(request, token, entityId, false)).find((row) => row.id === recordId);
      const original = await read();
      expect(original?.updatedAt).toBeTruthy();
      const edits = [{ title: 'renamed' }, { note: 'new note' }];
      const results = await Promise.all(edits.map((values) => putRecord(
        request, token, { entityId, recordId: recordId!, values }, original?.updatedAt,
      )));
      expect(results.map((result) => result.status()).sort()).toEqual([200, 409]);
      const winner = await read();
      expect(winner?.updatedAt).not.toBe(original?.updatedAt);
      const retry = edits[results.findIndex((result) => result.status() === 409)];
      expect((await putRecord(request, token, { entityId, recordId, values: retry }, winner?.updatedAt)).status()).toBe(200);
      const merged = await read();
      expect(merged).toMatchObject({ title: 'renamed', note: 'new note' });
      const race = await Promise.all([
        putRecord(request, token, { entityId, recordId, values: { title: 'edited' } }, merged?.updatedAt),
        apiRequest(request, 'DELETE', `/api/entities/records?entityId=${encodeURIComponent(entityId)}&recordId=${recordId}`, {
          token, headers: { 'x-om-ext-optimistic-lock-expected-updated-at': merged!.updatedAt! },
        }),
      ]);
      expect(race.map((result) => result.status()).sort()).toEqual([200, 409]);
      if (race[0].ok()) expect(await read()).toMatchObject({ title: 'edited', note: 'new note' });
      else expect(await read()).toBeUndefined();
    } finally {
      await deleteRecordIfExists(request, token, entityId, recordId);
      await deleteCustomEntityIfExists(request, token, entityId);
    }
  });

  test('API: unknown and soft-deleted ids answer 404 and write nothing; live records still update', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(token);
    const entityId = uniqueEntityId('put_existing');
    let liveId: string | null = null;
    let deletedId: string | null = null;

    try {
      await setUpEntity(request, token, entityId);
      liveId = await createTitledRecord(request, token, entityId, 'live original');
      deletedId = await createTitledRecord(request, token, entityId, 'deleted original');

      const live = await putRecord(request, token, { entityId, recordId: liveId, values: { title: 'live edited' } });
      expect(live.status(), 'PUT on a live record 200').toBe(200);

      const unknownId = randomUUID();
      const unknown = await putRecord(request, token, { entityId, recordId: unknownId, values: { title: 'created via put' } });
      expect(unknown.status(), 'PUT on an unknown UUID 404').toBe(404);
      expect((await readJsonSafe<{ error?: string }>(unknown))?.error, 'localized not-found error').toBe('Record not found');

      const versionBeforeDelete = (await readRecords(request, token, entityId, false))
        .find((row) => row.id === deletedId);
      const staleVersion = String(versionBeforeDelete?.updated_at ?? versionBeforeDelete?.updatedAt ?? '');
      expect(staleVersion.length, 'record exposes updated_at').toBeGreaterThan(0);

      const removed = await apiRequest(
        request,
        'DELETE',
        `/api/entities/records?entityId=${encodeURIComponent(entityId)}&recordId=${encodeURIComponent(deletedId)}`,
        { token },
      );
      expect(removed.status(), 'soft delete 200').toBe(200);

      const readStorage = async () => withClient(async (client) => {
        const result = await client.query<{ entity_id: string; doc: unknown; deleted_at: Date | null; updated_at: Date }>(
          `select entity_id, doc, deleted_at, updated_at from custom_entities_storage
           where entity_type = $1 and tenant_id = $2 and organization_id = $3 and entity_id = any($4::text[])`,
          [entityId, tenantId, organizationId, [unknownId, deletedId]],
        );
        return result.rows;
      });
      const storageAfterDelete = await readStorage();
      expect(storageAfterDelete.map((row) => row.entity_id), 'PUT on unknown id wrote nothing').toEqual([deletedId]);
      expect(storageAfterDelete[0]?.deleted_at, 'record was soft-deleted').toBeTruthy();

      const revive = await putRecord(request, token, { entityId, recordId: deletedId, values: { title: 'revived' } });
      expect(revive.status(), 'PUT on a soft-deleted record 404').toBe(404);
      expect((await readJsonSafe<{ error?: string }>(revive))?.error, 'localized not-found error').toBe('Record not found');

      const staleRevive = await putRecord(
        request,
        token,
        { entityId, recordId: deletedId, values: { title: 'revived with stale version' } },
        staleVersion,
      );
      expect(staleRevive.status(), 'stale-versioned PUT on a deleted record is refused by the lock check').toBe(409);

      const active = await readRecords(request, token, entityId, false);
      expect(active.map((row) => row.id).sort(), 'only the live record is active').toEqual([liveId]);
      expect(active[0]?.title, 'live record updated').toBe('live edited');

      expect(await readRecords(request, token, entityId, true), 'withDeleted cannot expose soft-deleted records').toEqual(active);

      const exported = await listRecords(request, token, entityId, '&withDeleted=true&format=json&exportScope=full');
      expect(exported.status(), 'full export 200').toBe(200);
      expect(exported.headers()['content-disposition']).toMatch(/^attachment;/);
      expect(await readJsonSafe<Array<{ Id: string; Title: string }>>(exported)).toEqual([
        expect.objectContaining({ Id: liveId, Title: 'live edited' }),
      ]);

      expect(await readStorage(), 'deleted record content and version are untouched').toEqual(storageAfterDelete);
    } finally {
      await deleteRecordIfExists(request, token, entityId, liveId);
      await deleteRecordIfExists(request, token, entityId, deletedId);
      await deleteCustomEntityIfExists(request, token, entityId);
    }
  });

  test('UI: opening the edit URL of a deleted or unknown record renders RecordNotFoundState without an editable form', async ({ page, request }) => {
    test.setTimeout(90_000);
    const token = await getAuthToken(request, 'admin');
    const entityId = uniqueEntityId('put_existing_ui');
    let recordId: string | null = null;

    try {
      await setUpEntity(request, token, entityId);
      recordId = await createTitledRecord(request, token, entityId, 'before delete');
      const removed = await apiRequest(
        request,
        'DELETE',
        `/api/entities/records?entityId=${encodeURIComponent(entityId)}&recordId=${encodeURIComponent(recordId)}`,
        { token },
      );
      expect(removed.status(), 'soft delete 200').toBe(200);

      await login(page, 'admin');
      const recordsListPath = `/backend/entities/user/${encodeURIComponent(entityId)}/records`;
      const deletedEditPath = `${recordsListPath}/${encodeURIComponent(recordId)}`;
      await page.goto(deletedEditPath);

      await expect(page.getByText('Record not found').first()).toBeVisible({ timeout: 20_000 });
      const backLink = page.getByRole('link', { name: /back to list/i });
      await expect(backLink).toBeVisible();
      await expect(backLink).toHaveAttribute('href', recordsListPath);
      await expect(page.getByRole('button', { name: /^save$/i })).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);

      const unknownEditPath = `${recordsListPath}/${encodeURIComponent(randomUUID())}`;
      await page.goto(unknownEditPath);

      await expect(page.getByText('Record not found').first()).toBeVisible({ timeout: 20_000 });
      const unknownBackLink = page.getByRole('link', { name: /back to list/i });
      await expect(unknownBackLink).toBeVisible();
      await expect(unknownBackLink).toHaveAttribute('href', recordsListPath);
      await expect(page.getByRole('button', { name: /^save$/i })).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('textbox')).toHaveCount(0);

      const active = await readRecords(request, token, entityId, false);
      expect(active.some((row) => row.id === recordId), 'deleted record stays deleted').toBe(false);
    } finally {
      await deleteRecordIfExists(request, token, entityId, recordId);
      await deleteCustomEntityIfExists(request, token, entityId);
    }
  });
});
