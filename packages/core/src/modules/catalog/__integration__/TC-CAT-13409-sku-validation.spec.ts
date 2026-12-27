import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

type CatalogRecord = { id: string; sku: string; updatedAt?: string; updated_at?: string };
type Resource = 'products' | 'variants';

async function readRecords(request: APIRequestContext, token: string, resource: Resource, query: URLSearchParams) {
  const response = await apiRequest(request, 'GET', `/api/catalog/${resource}?${query}`, { token });
  expect(response.ok()).toBeTruthy();
  const body = await readJsonSafe<{ items: CatalogRecord[] }>(response);
  expect(body?.items).toEqual(expect.any(Array));
  return body!.items;
}

async function readRecord(request: APIRequestContext, token: string, resource: Resource, id: string) {
  const records = await readRecords(request, token, resource, new URLSearchParams({ id }));
  const record = records.find((item) => item.id === id);
  expect(record).toBeDefined();
  return record!;
}

function versionHeaders(record: CatalogRecord) {
  const updatedAt = record.updatedAt ?? record.updated_at;
  expect(updatedAt).toEqual(expect.any(String));
  return { 'x-om-ext-optimistic-lock-expected-updated-at': updatedAt! };
}

for (const resource of ['products', 'variants'] as const) {
  for (const suffix of ['AB-150/5', 'KIT-2+BASE', '1A2B3C#ABB', 'AB 150 5']) {
    test(`${resource} POST and PUT preserve SKU ${suffix}`, async ({ request }) => {
      const token = await getAuthToken(request);
      const stamp = randomUUID();
      let parentId: string | null = null;
      let recordId: string | null = null;
      const sku = `${stamp}-${suffix}`;
      try {
        if (resource === 'variants') {
          parentId = await createProductFixture(request, token, { title: stamp, sku: stamp });
        }
        const data = resource === 'products'
          ? { title: stamp, sku }
          : { productId: parentId, name: stamp, sku };
        const created = await apiRequest(request, 'POST', `/api/catalog/${resource}`, { token, data });
        const body = await readJsonSafe<{ id?: string }>(created);
        recordId = body?.id ?? null;
        expect(created.status()).toBe(201);
        recordId = expectId(recordId, 'Product/variant create should return an id');
        const initial = await readRecord(request, token, resource, recordId);
        expect(initial.sku).toBe(sku);

        const updatedSku = `${sku}-updated`;
        const updated = await apiRequest(request, 'PUT', `/api/catalog/${resource}`, {
          token,
          headers: versionHeaders(initial),
          data: { id: recordId, sku: updatedSku },
        });
        expect(updated.status()).toBe(200);
        expect((await readRecord(request, token, resource, recordId)).sku).toBe(updatedSku);
      } finally {
        if (recordId) await apiRequest(request, 'DELETE', `/api/catalog/${resource}?id=${recordId}`, { token });
        await deleteCatalogProductIfExists(request, token, parentId);
      }
    });
  }

  for (const [label, control] of [['tab', '\t'], ['newline', '\n'], ['NUL', '\u0000']] as const) {
    test(`${resource} reject embedded ${label} on POST and PUT without persistence`, async ({ request }) => {
      const token = await getAuthToken(request);
      const stamp = randomUUID();
      const invalidSku = `${stamp}${control}rejected`;
      let parentId: string | null = null;
      const cleanupIds: string[] = [];
      try {
        if (resource === 'variants') {
          parentId = await createProductFixture(request, token, { title: stamp, sku: stamp });
        }
        const fields = resource === 'products' ? { title: stamp } : { productId: parentId, name: stamp };
        const rejectedCreate = await apiRequest(request, 'POST', `/api/catalog/${resource}`, {
          token, data: { ...fields, sku: invalidSku },
        });
        const rejectedBody = await readJsonSafe<{ id?: string }>(rejectedCreate);
        if (rejectedBody?.id) cleanupIds.push(rejectedBody.id);
        expect(rejectedCreate.status()).toBe(400);
        const query = new URLSearchParams({ search: stamp });
        if (parentId) query.set('productId', parentId);
        const afterRejectedCreate = await readRecords(request, token, resource, query);
        cleanupIds.push(...afterRejectedCreate.map((record) => record.id));
        expect(afterRejectedCreate).toEqual([]);

        const created = await apiRequest(request, 'POST', `/api/catalog/${resource}`, {
          token, data: { ...fields, sku: stamp },
        });
        const createdBody = await readJsonSafe<{ id?: string }>(created);
        if (createdBody?.id) cleanupIds.push(createdBody.id);
        expect(created.status()).toBe(201);
        const recordId = expectId(createdBody?.id, 'Valid create should return an id');
        const initial = await readRecord(request, token, resource, recordId);
        expect(initial.sku).toBe(stamp);
        const rejectedUpdate = await apiRequest(request, 'PUT', `/api/catalog/${resource}`, {
          token,
          headers: versionHeaders(initial),
          data: { id: recordId, sku: invalidSku },
        });
        expect(rejectedUpdate.status()).toBe(400);
        expect((await readRecord(request, token, resource, recordId)).sku).toBe(stamp);
      } finally {
        for (const id of cleanupIds) {
          await apiRequest(request, 'DELETE', `/api/catalog/${resource}?id=${id}`, { token });
        }
        await deleteCatalogProductIfExists(request, token, parentId);
      }
    });
  }
}
